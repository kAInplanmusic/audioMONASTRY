#!/usr/bin/env bash
# =============================================================================
# delete-fleet.sh – audioMONASTRY Hetzner-Flotte KOMPLETT löschen (0 €)
# -----------------------------------------------------------------------------
# Löscht alle 5 Server. Die Floating-IP (3 €/Monat) bleibt bewusst erhalten,
# damit die DNS (audiomonastry.de) weiterhin auf die feste IP zeigen kann.
#
# Zuerst werden die Vast-GPUs geloescht (VAST_API_KEY noetig): mit edge-1 verschwindet der
# Lifecycle-Worker. Ohne Schluessel raeumt sie der GPU-Waechter im Portal ab.
#
# WICHTIG: Nur LÖSCHEN stoppt die Hetzner-Kosten – ausgeschaltete Server
# werden weiter berechnet (Ressourcen bleiben reserviert).
#
# FIREWALL-LEBENSZYKLUS (Entscheid 2026-09-21, INFRA-HETZNER-014):
# Server ja, FIREWALLS NEIN. Sie kosten bei Hetzner nichts, und der naechste
# Aufbau BRAUCHT ihren Regelbestand:
#   * provision.py (`ensure_firewall`) und der Portal-Worker (`ensureFirewall`)
#     finden sie ueber den NAMEN wieder - ein geloeschter Bestand waere nur
#     Mehrarbeit, kein Sicherheitsgewinn;
#   * die Cross-Node-Regeln (app:8080 fuer edge-1, ai:8000 und
#     master:8000 fuer app-1) legt die Provisionierung NICHT an -
#     `firewall-ensure.py` gleicht ausschliesslich VORHANDENE Quell-IPs ab und
#     meldet fehlende Regeln nur. Wer die Regeln beim Abbau entfernt, bekommt
#     beim naechsten CLI-Aufbau einen STUMMEN Block (edge->app-Scrape,
#     app->ai, app->master), bis der Portal-Wake laeuft;
#   * deshalb: der Abbau laesst alles stehen und LISTET die Firewalls hier nur
#     auf (lesend). Veraltete Quell-IPs sind erwartet - Schritt 3/9 von
#     bring-up-fleet.sh gleicht sie auf die neuen Knoten-IPs ab.
#
# Aufruf:
#   bash scripts/hetzner/delete-fleet.sh          (mit Rückfrage)
#   bash scripts/hetzner/delete-fleet.sh --yes    (ohne Rueckfrage)
#   bash scripts/hetzner/delete-fleet.sh --yes --no-snapshot   (bewusst OHNE Snapshot)
#   bash scripts/hetzner/delete-fleet.sh --yes --purge-extras  (loescht ZUSAETZLICH kostenpflichtige Reste)
#
# --purge-extras (nur ausdruecklich, nie Standard) entfernt nach den Servern:
#   * Rollen-Snapshots `audiomonastry-snapshot-<rolle>-…` ausser den zwei neuesten je Rolle,
#   * Floating-IPs, Volumes und Load Balancer mit Label app=audiomonastry, sofern an keinem
#     Server mehr haengend. Volumes sind danach unwiederbringlich weg.
# Geschuetzte (`protection.delete`) und fremde Ressourcen bleiben immer stehen, Firewalls ebenso.
#
# VOR jedem Loeschen laeuft ein Snapshot je Knoten (Betreiberregel 2026-10-12).
# Schlaegt er fehl, bricht der Abbau ab - lieber ein Server zu viel als ein
# unwiederbringlich geloeschter Zustand. Snapshots kosten ~0,01 EUR/GB/Monat.
#
# Die Env-Datei ist per DELETE_FLEET_ENV_FILE umstellbar (Default .env.deploy);
# Tests setzen sie auf eine eigene Datei, damit nie die echte Betreiber-.env
# gelesen wird.
# =============================================================================
set -uo pipefail
cd "$(dirname "$0")/../.."

ENV_FILE="${DELETE_FLEET_ENV_FILE:-.env.deploy}"
if [[ -f "$ENV_FILE" ]]; then set -a; . "$ENV_FILE"; set +a; fi
[[ -n "${HCLOUD_TOKEN:-}" ]] || { echo "HCLOUD_TOKEN fehlt ($ENV_FILE)" >&2; exit 1; }

# NOMEN-P1-001: Namen aus der EINEN Quelle - es gibt nur noch die kanonische
# Schreibweise.
source "$(dirname "$0")/fleet-names.sh"
NAMES=(audiomonastry-app-1 audiomonastry-sfu-1 audiomonastry-ai-1 audiomonastry-master-1
       audiomonastry-edge-1 audiomonastry-media-1)  # media-1 fehlte: blieb beim Abbau 2026-10-12 als
#   einziger Server laufen und kostete weiter (Hetzner rechnet bis zum Loeschen ab).
ALL_NAMES=()
for n in "${NAMES[@]}"; do
  while read -r candidate; do ALL_NAMES+=("$candidate"); done < <(fleet_candidates "$n")
done

# API-Helfer fuer die LESENDEN Aufrufe: der Token steht nur im Header und wird
# nie ausgegeben.
api() {
  local method="$1" path="$2"
  curl -s -X "$method" -H "Authorization: Bearer $HCLOUD_TOKEN" "https://api.hetzner.cloud/v1${path}"
}

#: Snapshot VOR dem Loeschen (Betreiberregel 2026-10-12: "deswegen Snapshots oder
#: sowas immer machen"). Ein Loeschen ohne Snapshot ist unwiederbringlich - der
#: Server ist weg und ein Snapshot laesst sich danach NICHT mehr nachholen. Die
#: Beschreibung folgt der bestehenden Konvention
#: `audiomonastry-snapshot-<rolle>-<datum>`; wird gewartet, bis das Image fertig
#: ist, sonst raeumt die Loeschung die Disk unter dem laufenden Image weg.
#: Abschalten nur bewusst mit --no-snapshot (warnt dann laut).
snapshot_before_delete() {
  local name="$1" id="$2" rolle desc image_id action_id status versuche=0
  rolle="${name#audiomonastry-}"
  desc="audiomonastry-snapshot-${rolle}-$(date +%Y-%m-%d)"
  echo -n "  Snapshot $desc … "
  local antwort
  antwort=$(curl -s -X POST -H "Authorization: Bearer ${HCLOUD_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "{\"type\":\"snapshot\",\"description\":\"${desc}\"}" \
    "https://api.hetzner.cloud/v1/servers/${id}/actions/create_image")
  image_id=$(printf '%s' "$antwort" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('image') or {}).get('id') or '')" 2>/dev/null || true)
  action_id=$(printf '%s' "$antwort" | python3 -c "import sys,json; d=json.load(sys.stdin); print((d.get('action') or {}).get('id') or '')" 2>/dev/null || true)
  if [[ -z "$image_id" ]]; then
    echo "FEHLGESCHLAGEN (keine Image-ID in der Antwort) - Abbruch, damit nichts unwiederbringlich geloescht wird."
    return 1
  fi
  local max_wait="${SNAPSHOT_MAX_WAIT:-60}"   # Testbarkeit: Umgebungsschalter, Default 60
  while (( versuche < max_wait )); do
    status=$(curl -s -H "Authorization: Bearer ${HCLOUD_TOKEN}" \
      "https://api.hetzner.cloud/v1/images?type=snapshot" \
      | python3 -c "import sys,json; d=json.load(sys.stdin); print(next((i.get('status','') for i in d.get('images',[]) if i.get('id')==int('${image_id}')), 'weg'))" 2>/dev/null || echo "?")
    [[ "$status" == "available" ]] && break
    (( versuche++ )) || true
    sleep 5
  done
  if [[ "$status" != "available" ]]; then
    echo "nicht fertig (status=$status) - Abbruch, Server bleibt stehen."
    return 1
  fi
  echo "ok (image=$image_id, action=$action_id)"
  return 0
}

#: Snapshot vor dem Loeschen: Default AN; --no-snapshot schaltet ihn bewusst ab.
SNAPSHOT=1
PURGE_EXTRAS=0
for arg in "$@"; do
  [[ "$arg" == "--no-snapshot" ]] && SNAPSHOT=0
  [[ "$arg" == "--purge-extras" ]] && PURGE_EXTRAS=1
done

#: Waehlt aus einer API-Antwort (stdin) die loeschbaren Reste: Zeilen `id<TAB>Name`.
purge_candidates() {  # $1 = floating_ips | volumes | load_balancers | images
  python3 -c '
import json, re, sys
kind = sys.argv[1]
items = [i for i in json.load(sys.stdin).get(kind) or [] if not (i.get("protection") or {}).get("delete")]
if kind == "images":
    pattern = re.compile(r"audiomonastry-snapshot-(?:audiomonastry-)?(app|sfu|media|edge|ai|master)(?:-1)?-[0-9][0-9A-Za-z:-]*")
    roles = {}
    for i in items:
        m = pattern.fullmatch(i.get("description") or "")
        if m and i.get("type") == "snapshot" and i.get("status") == "available":
            roles.setdefault(m[1], []).append(i)
    items = [i for group in roles.values() for i in sorted(group, key=lambda i: (i["created"], i["id"]), reverse=True)[2:]]
else:
    items = [i for i in items if (i.get("labels") or {}).get("app") == "audiomonastry" and not i.get("server")]
for i in items:
    print("%d\t%s" % (i["id"], i.get("description") if kind == "images" else i.get("name")))
' "$1"
}

purge_extras() {
  local spec kind path id label code
  echo
  echo "== Kostenpflichtige Reste (--purge-extras) =="
  for spec in "images|/images?type=snapshot&per_page=50" "floating_ips|/floating_ips?per_page=50" \
              "volumes|/volumes?per_page=50" "load_balancers|/load_balancers?per_page=50"; do
    kind="${spec%%|*}"; path="${spec#*|}"
    while IFS=$'\t' read -r id label; do
      [[ -n "$id" ]] || continue
      code=$(curl -s -X DELETE -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $HCLOUD_TOKEN" "https://api.hetzner.cloud/v1/${kind}/${id}")
      echo "  Lösche ${kind} ${label} (id=${id}) … ${code}"
    done < <(api GET "$path" | purge_candidates "$kind")
  done
}

if [[ "${1:-}" != "--yes" ]]; then
  echo "Folgende Server werden ENDGÜLTIG gelöscht:"
  printf '  - %s\n' "${ALL_NAMES[@]}"
  echo "Floating-IPs: keine mehr im Projekt (seit 2026-09-21 wird fuer die App-Rolle keine angelegt;"
  echo "  der Portal-Worker loescht vorhandene beim Flotten-Abbau selbst - sie kostete 3 EUR/Monat ohne Funktion)."
  echo "Firewalls und ihre Regeln: bleiben bestehen (kostenlos, Namens-Wiederverwendung beim naechsten"
  echo "  Aufbau; Schritt 3/9 des Flottenstarts gleicht die Quell-IPs ab) - docs/HETZNER_DEPLOY.md,"
  echo "  INFRA-HETZNER-014."
  if [[ "$PURGE_EXTRAS" == "1" ]]; then
    echo "ZUSAETZLICH (--purge-extras): alte Rollen-Snapshots bis auf die zwei neuesten je Rolle sowie"
    echo "  freie Floating-IPs, Volumes und Load Balancer mit Label app=audiomonastry - unwiederbringlich."
  fi
  read -r -p "Wirklich löschen? [j/N] " ans
  [[ "$ans" == "j" || "$ans" == "J" ]] || { echo "Abgebrochen."; exit 0; }
fi

GPU_REST=0
if [[ -n "${VAST_API_KEY:-}" ]]; then
  echo "== Zuerst die GPUs =="
  python3 scripts/fleet-teardown.py --only-pods --yes || true  # massgeblich ist die Schlusspruefung unten
else
  echo "GPUs: kein VAST_API_KEY hier - der GPU-Waechter im Portal loescht vorhandene GPUs in hoechstens 50 Minuten."
fi

for name in "${ALL_NAMES[@]}"; do
  id=$(api GET "/servers?name=$name" \
    | python3 -c "import sys,json; d=json.load(sys.stdin); s=d['servers'][0] if d['servers'] else None; print(s['id'] if s else '')")
  if [[ -n "$id" ]]; then
    if [[ "$SNAPSHOT" == "1" ]]; then
      snapshot_before_delete "$name" "$id" || { echo "  ABBRUCH beim Snapshot von $name - es wird NICHTS geloescht."; exit 1; }
    else
      echo "  WARNUNG: --no-snapshot gesetzt - $name wird OHNE Snapshot geloescht (unwiederbringlich)."
    fi
    echo -n "Lösche $name (id=$id) … "
    code=$(curl -s -X DELETE -o /dev/null -w "%{http_code}" -H "Authorization: Bearer $HCLOUD_TOKEN" "https://api.hetzner.cloud/v1/servers/$id")
    echo "$code"
  else
    echo "Überspringe $name (existiert nicht)."
  fi
done

[[ "$PURGE_EXTRAS" == "1" ]] && purge_extras

# Records auf abgegebene Adressen waeren fuer den naechsten Besitzer der Adresse ein Zertifikat wert.
HCLOUD_TOKEN="$HCLOUD_TOKEN" python3 scripts/production/wire-dns.py --prune 2>/dev/null \
  || echo "⚠ DNS: verwaiste A-Records konnten nicht geloescht werden (python3 scripts/production/wire-dns.py --prune)."

echo
echo "== Verbleibende Server =="
api GET "/servers" \
  | python3 -c "import sys,json; d=json.load(sys.stdin); print('Anzahl Server:', len(d['servers']))"
echo "== Floating-IPs (bleiben) =="
api GET "/floating_ips" \
  | python3 -c "import sys,json; d=json.load(sys.stdin); [print(' ', f['ip'], '| server:', f.get('server')) for f in d['floating_ips']]"

# --- Firewalls: LESEND auflisten (Entscheid im Kopfkommentar) ----------------
# Kein DELETE und kein set_rules: dieser Schritt macht die alte Regel-Lage nur
# sichtbar, damit sie beim naechsten Aufbau nicht als Ueberraschung auftritt.
# Die veralteten Quell-IPs sind der ERWARTETE Zustand nach einem Abbau.
echo "== Firewalls (bleiben bestehen - kein Loeschen, keine Regel-Aenderung) =="
api GET "/firewalls?per_page=50" | python3 -c '
import json, sys
data = json.load(sys.stdin)
firewalls = data.get("firewalls") or []
if not firewalls:
    print("  keine Firewall im Projekt - die Provisionierung legt sie beim naechsten Aufbau an")
for fw in sorted(firewalls, key=lambda f: str(f.get("name", ""))):
    rules = fw.get("rules") or []
    gebunden = len(fw.get("applied_to") or [])
    print("  %-26s %2d Regeln, %d Zuweisung(en)" % (str(fw.get("name")), len(rules), gebunden))
print("  Die Quell-IPs der Cross-Node-Regeln zeigen jetzt auf GELOESCHTE Knoten - das ist")
print("  erwartet; der naechste Flottenstart gleicht sie in Schritt 3/9 ab")
print("  (python3 scripts/hetzner/firewall-ensure.py, Trockenlauf: --dry-run).")
'
echo
echo "✅ Flotte gelöscht – es fallen keine Server-Kosten mehr an."
echo "   Firewalls bleiben bestehen (kostenlos, Namens-Wiederverwendung beim naechsten Aufbau)."
echo "   Wieder hochfahren:  bash scripts/hetzner/bring-up-fleet.sh"
# Schlusspruefung: bis edge-1 weg war, konnte der Lifecycle-Worker noch nachmieten.
if [[ -n "${VAST_API_KEY:-}" ]]; then
  python3 scripts/fleet-teardown.py --only-pods --yes || GPU_REST=1
fi
if [[ "$GPU_REST" == 1 ]]; then
  echo "❌ GPUs: Loeschen NICHT bestaetigt - sie kosten weiter. Bitte in der Vast-Konsole pruefen." >&2
  exit 4
fi

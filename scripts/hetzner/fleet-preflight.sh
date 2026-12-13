#!/usr/bin/env bash
# =============================================================================
# fleet-preflight.sh – Flotten-Stand vor dem manuellen Start prüfen/erneuern
# -----------------------------------------------------------------------------
# Stellt sicher, dass die Hetzner-Flotte mit dem AKTUELLEN Repo-Stand startet:
#   1. check      – zeigt lokalen Commit/Version, Flotten-Status und ob die
#                   Rollen-Snapshots den aktuellen Commit tragen.
#   2. apply      – weckt die Flotte falls nötig, deployed den aktuellen Stand
#                   auf app-1 und erneuert die Rollen-Snapshots (mit Commit-/
#                   Versions-Label).
#   3. dns        – prüft die Cloudflare-DNS-Verdrahtung (NUR GET-Requests,
#                   keine Schreiboperation): Token/Zone/Record. Ohne diese
#                   Verdrahtung liefert https://PORTAL_DOMAIN HTTP 522, weil der
#                   Worker den Origin nicht erreicht (siehe
#                   docs/ORIGIN_TLS_DNS_RUNBOOK.md).
#
# PROD-P1-F4 – Staleness-Gate (real gemessen am 2026-09-20: app-1 lief auf einem
# Image vom 18.09., das Repo stand auf ae5e749 vom 20.09.; /api/health nannte nur
# eine Version, die sich nicht mit jedem Commit aendert):
#   * Der lokale Repo-Commit geht als `expectedCommit` an /api/wake und als
#     `?expected=` an /api/status - der Portal-Worker meldet dann "Flotte laeuft
#     Stand X, Repo ist Y" (state 'stale') statt "ready".
#   * `check`/`apply` vergleichen zusaetzlich den von /api/health gemeldeten
#     Commit des laufenden Knotens (scripts/hetzner/lib/build-parity.sh, dieselbe
#     Bibliothek wie deploy.sh) und enden bei belegter Abweichung mit Exit 1.
#   * Bewusst abweichend weiterfahren: `--allow-stale` (bzw. ALLOW_STALE=1).
#     "Nicht pruefbar" (Image vor F4 ohne commit-Feld) blockiert NICHT - es wird
#     laut gemeldet.
#
# Konfiguration (env oder .env.deploy im Repo-Root):
#   PORTAL_URL         https://audiomonastry.de
#   DEPLOY_DOMAIN      audiomonastry.de
#   ADMIN_USER         Portal-Admin-User
#   ADMIN_PASSWORD     Portal-Admin-Passwort
#   DEPLOY_SSH_KEY     Pfad zum SSH-Key (Default ~/.ssh/id_ed25519)
#   HCLOUD_TOKEN       optional: für Status der übrigen Rollen
#   HETZNER_PRODUCTION_TOKEN/HCLOUD_TOKEN  'dns': liest die Hetzner-DNS-Zone (wird NIE ausgegeben)
#   FLEET_ENV_FILE     Datei statt .env.deploy; "none" laedt gar nichts
#                      (Tests/CI - sonst ueberschreibt die echte .env.deploy des
#                      Betreiber-Rechners die Testwerte)
#   ALLOW_STALE        1 = belegte Commit-Abweichung bewusst erlauben (Default 0)
#
# Aufruf:
#   bash scripts/hetzner/fleet-preflight.sh check
#   bash scripts/hetzner/fleet-preflight.sh apply
#   bash scripts/hetzner/fleet-preflight.sh dns
#   bash scripts/hetzner/fleet-preflight.sh dns --print-config   (ohne Netz)
#   bash scripts/hetzner/fleet-preflight.sh check --allow-stale  (bewusst abweichend)
#
# Betreiber-Schritte bei 'dns'-Fehlern:
#   1. Zone audiomonastry.de im Hetzner-Projekt audioMONASTRY pruefen (Nameserver
#      beim Registrar = Hetzner).
#   2. python3 scripts/production/wire-dns.py --apply (@/www -> app, sfu -> sfu,
#      master -> media; nur Knoten mit Label app=audiomonastry, role=<rolle>).
#   3. Caddy holt die Zertifikate per ACME HTTP-01 (Ports 80/443 offen).
#   4. Verify: curl -sS -o /dev/null -w '%{http_code}\n' https://audiomonastry.de/api/health
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/../.."

# Vergleich der Commits (PROD-P1-F4) - dieselbe Bibliothek wie deploy.sh.
# shellcheck source=scripts/hetzner/lib/build-parity.sh
# shellcheck disable=SC1091
source scripts/hetzner/lib/build-parity.sh

# Aufruf: <check|apply|dns> [--allow-stale] [--print-config (nur dns)];
# ALLOW_STALE=1 wirkt ebenso (env/.env.deploy).
MODE="${1:-check}"
CLI_ALLOW_STALE=0
MODE_ARGS=()
if [[ $# -gt 0 ]]; then shift; fi
for arg in "$@"; do
  case "$arg" in
    --allow-stale) CLI_ALLOW_STALE=1 ;;
    --print-config) MODE_ARGS+=("$arg") ;;
    *) echo "Unbekannte Option: $arg (erlaubt: --allow-stale, --print-config)" >&2; exit 1 ;;
  esac
done

# Konfigurationsdatei laden - mit Test-/CI-Ausweg (gemessen 2026-09-20):
# Auf einem Betreiber-Rechner liegt hier eine ECHTE .env.deploy mit echten
# Tokens. Das FLEET_ENV_FILE-Override (Default .env.deploy, "none" = nichts
# laden) erlaubt Tests und Trockenlaeufen, sich davon zu loesen - sonst haengt
# das Ergebnis von der Maschine ab (3 Tests von tests/test_hetzner_scripts.py
# wurden rot, weil Tokens aus .env.deploy kamen).
FLEET_ENV_FILE="${FLEET_ENV_FILE:-.env.deploy}"
if [[ "$FLEET_ENV_FILE" != "none" && -f "$FLEET_ENV_FILE" ]]; then
  set -a; . "$FLEET_ENV_FILE"; set +a
fi

# Bewusste Freigabe: CLI schlaegt env/Datei (--allow-stale gewinnt).
if [[ "$CLI_ALLOW_STALE" == "1" || "${ALLOW_STALE:-0}" == "1" ]]; then
  ALLOW_STALE=1
else
  ALLOW_STALE=0
fi
# JSON-taugliche Form fuer den Wake-Body (true/false waere hier auch moeglich,
# 1/0 haelt Worker-Seite, Portal und Shell auf derselben Schreibweise).
if [[ "$ALLOW_STALE" == "1" ]]; then ALLOW_STALE_JSON=1; else ALLOW_STALE_JSON=0; fi

PORTAL_URL="${PORTAL_URL:-https://audiomonastry.de}"
DEPLOY_DOMAIN="${DEPLOY_DOMAIN:-audiomonastry.de}"
DEPLOY_SSH_KEY="${DEPLOY_SSH_KEY:-$HOME/.ssh/id_ed25519}"
COOKIE_JAR="/tmp/audiomonastry-portal.cookies"
SSH_OPTS=(-i "$DEPLOY_SSH_KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o BatchMode=yes)


# Toleranter Zustands-Lookup: 'dns' darf nicht davon abhaengen, dass node/git
# im PATH liegen (der Unterbefehl kommt ohne beides aus).
LOCAL_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
VERSION="$(node -p "require('./package.json').version" 2>/dev/null || echo unknown)"

log() { echo "▶ $*"; }
die() { echo "❌ $*" >&2; exit 1; }

need_login_env() {
  [[ -n "${ADMIN_USER:-}" && -n "${ADMIN_PASSWORD:-}" ]] || \
    die "ADMIN_USER/ADMIN_PASSWORD fehlen (env oder .env.deploy)."
}

login() {
  need_login_env
  curl -fsS -c "$COOKIE_JAR" -H 'content-type: application/json' \
    -d "{\"user\":\"$ADMIN_USER\",\"pass\":\"$ADMIN_PASSWORD\"}" \
    "$PORTAL_URL/api/login" >/dev/null || die "Portal-Login fehlgeschlagen."
  log "Portal-Login ok."
}

portal_status() {
  # PROD-P1-F4: der erwartete Repo-Commit geht mit - nur damit kann der Worker
  # "stale" (Flotte laeuft auf einem anderen Stand) von "ready" unterscheiden.
  local url="$PORTAL_URL/api/status?expected=$LOCAL_COMMIT"
  if [[ "$ALLOW_STALE" == "1" ]]; then url="$url&allowStale=1"; fi
  curl -fsS -b "$COOKIE_JAR" "$url" 2>/dev/null || echo '{"state":"unreachable"}'
}

list_snapshots() { curl -fsS -b "$COOKIE_JAR" "$PORTAL_URL/api/snapshots" 2>/dev/null || echo '{"snapshots":[]}'; }

# PROD-P1-F4: Die Paritaetsmeldung aus einer /api/status- bzw. Wake-Antwort.
# Der Wortlaut kommt vom Worker, damit Portal-Konsole, CLI und Log dasselbe sagen.
parity_message() {
  python3 -c 'import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print("")
    sys.exit(0)
print((data.get("parity") or {}).get("message") or "")'
}

snapshot_is_current() {
  python3 -c 'import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print("unknown"); sys.exit(0)
target = sys.argv[1]
app = [s for s in data.get("snapshots", []) if s.get("role") == "app"]
if not app:
    print("missing")
else:
    print("current" if app[0].get("commit") == target else "stale")' "$1"
}

wake_and_wait() {
  local status parity
  status="$(portal_status)"
  if [[ "$status" == *'"state":"off"'* ]]; then
    log "Flotte ist AUS → wecke sie (Portal-Wake, expectedCommit=$LOCAL_COMMIT)."
    # PROD-P1-F4: Der erwartete Commit geht mit - der Worker vergleicht ihn mit
    # den Snapshot-Labels (der laufende Container bootet erst) und meldet eine
    # veraltete Wake-Quelle laut zurueck.
    curl -fsS -b "$COOKIE_JAR" -H 'content-type: application/json' \
      -d "{\"expectedCommit\":\"$LOCAL_COMMIT\",\"allowStale\":$ALLOW_STALE_JSON}" \
      -X POST "$PORTAL_URL/api/wake" > /tmp/audiomonastry-wake.json || die "Wake fehlgeschlagen."
    parity="$(parity_message < /tmp/audiomonastry-wake.json)"
    if [[ -n "$parity" ]]; then log "Wake-Paritaet: $parity"; fi
  fi

  log "Warte auf Flotte (ready + Commit-Paritaet) …"
  for _ in $(seq 1 180); do
    status="$(portal_status)"
    if [[ "$status" == *'"state":"ready"'* ]]; then
      parity="$(printf '%s' "$status" | parity_message)"
      log "Flotte ready.${parity:+ Paritaet: $parity}"
      return 0
    fi
    if [[ "$status" == *'"state":"stale"'* ]]; then
      parity="$(printf '%s' "$status" | parity_message)"
      if [[ "$ALLOW_STALE" == "1" ]]; then
        log "⚠️  ${parity:-Stand abweichend} (bewusst erlaubt: --allow-stale)"
        return 0
      fi
      die "Flotte laeuft auf einem veralteten Stand: ${parity:-unbekannt} — Deploy nachziehen oder bewusst mit --allow-stale starten."
    fi
    sleep 4
  done
  log "Letzter Status: $status"
  die "Flotte wurde nicht rechtzeitig ready (max. 12 min)."
}

# PROD-P1-F4: Nach Deploy/Snapshot-Refresh muss der LAUFENDE Knoten den
# Repo-Commit melden - hier wird der Stand des Knotens direkt gemessen
# (/api/health ueber die Portal-Domain, dieselbe Bibliothek wie deploy.sh).
check_running_parity() {
  log "Pruefe Commit-Paritaet des laufenden Knotens (Repo=$LOCAL_COMMIT) …"
  local have verdict
  have="$(health_commit "$PORTAL_URL")"
  if verdict="$(build_parity_report "$LOCAL_COMMIT" "$have" app-1)"; then
    case "${verdict%% *}" in
      OK) log "✅ ${verdict#* }" ;;
      *) log "⚠️  ${verdict#* } (vor F4 gebaute Images tragen keinen Commit)" ;;
    esac
    return 0
  fi
  if [[ "$ALLOW_STALE" == "1" ]]; then
    log "⚠️  ${verdict#* } (bewusst erlaubt: --allow-stale)"
    return 0
  fi
  die "${verdict#* } — Neu deployen: bash deploy.sh (bzw. '$0 apply') oder bewusst: --allow-stale"
}

app_ip_from_status() {
  python3 -c 'import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    print(""); sys.exit(0)
print(data.get("appIp") or "")'
}

apply_update() {
  local app_ip="$1"
  log "Deploy aktuellen Stand ($LOCAL_COMMIT) auf app-1 ($app_ip) …"
  # Remote-Build-Modus: kein lokales Docker nötig; lokale .env wird NICHT
  # hochgeladen (die Produktions-.env auf dem Server bleibt unangetastet).
  DEPLOY_HOST="$app_ip" \
  DEPLOY_DOMAIN="$DEPLOY_DOMAIN" \
  DEPLOY_SSH_KEY="$DEPLOY_SSH_KEY" \
  DEPLOY_SYNC_ENV=0 \
  DEPLOY_SMOKE=0 \
  DEPLOY_REMOTE_BUILD=1 \
  bash deploy.sh
  log "app-1 ist aktualisiert."
}

refresh_snapshots() {
  log "Erneuere Rollen-Snapshots (commit=$LOCAL_COMMIT, version=$VERSION) …"
  curl -fsS -b "$COOKIE_JAR" -H 'content-type: application/json' \
    -d "{\"commit\":\"$LOCAL_COMMIT\",\"version\":\"$VERSION\"}" \
    "$PORTAL_URL/api/refresh-snapshots" || die "Snapshot-Refresh fehlgeschlagen."
}

cmd_check() {
  echo "Lokal:   commit=$LOCAL_COMMIT  version=$VERSION  allowStale=$ALLOW_STALE_JSON"
  local status
  status="$(portal_status)"
  echo "Portal:  $status"

  # PROD-P1-F4: Was der LAUFENDE Knoten meldet, ist die zweite Haelfte der
  # Paritaet (die Snapshots sind nur die erste - was bootet beim naechsten Wake).
  check_running_parity

  if [[ -n "${ADMIN_USER:-}" && -n "${ADMIN_PASSWORD:-}" ]]; then
    login
    echo "Snapshots (app):"
    list_snapshots | python3 -c 'import json,sys; d=json.load(sys.stdin); [print("  %s: %s · %s · %s · %s" % (s.get("role"), s.get("commit") or "-", s.get("version") or "-", s.get("description"), s.get("status"))) for s in d.get("snapshots", [])]' || true
    echo "App-Snapshot ist: $(list_snapshots | snapshot_is_current "$LOCAL_COMMIT")"
  else
    echo "Hinweis: ohne ADMIN_USER/ADMIN_PASSWORD (.env.deploy) kann der Snapshot-Abgleich nicht geprüft werden."
  fi
  # Einzeiler als Bruecke: der DNS-Zustand ist die zweite haeufige Ursache fuer
  # ein nicht erreichbares Portal (522) und braucht keinen Login.
  echo "Hinweis: Cloudflare-DNS-Verdrahtung pruefen: bash scripts/hetzner/fleet-preflight.sh dns"

  # INFRA-HETZNER-017: Die dritte haeufige Ursache ist ein fehlendes
  # Origin-Zertifikat. Ohne ORIGIN_CERT/ORIGIN_KEY in .env.deploy dekodiert
  # deploy.sh kein certs/origin.crt - Caddy startet dann nicht ('Restarting (1)'
  # in Endlosschleife), Cloudflare liefert 521 und der Flottenstart verbrennt
  # seine ganze T2-Phase. Real passiert am 2026-10-05 (drei Laeufe). Der Check
  # ist bewusst VOR dem Aufbau: er kostet nichts und verhindert den Fehlstart.
  check_origin_certs
}

# INFRA-HETZNER-017: Origin-Zertifikat im Deploy-env pruefen (nicht leer/fehlend).
# Gelesen wird dieselbe Datei wie oben (FLEET_ENV_FILE); "none" (Tests/CI)
# heisst: keine Deploy-Datei vorhanden - dann gibt es nichts zu pruefen.
check_origin_certs() {
  local cert key cert_len key_len problems=0
  local env_file="$FLEET_ENV_FILE"
  if [[ "$env_file" == "none" ]]; then
    echo "Hinweis: Origin-Zertifikat nicht geprueft (FLEET_ENV_FILE=none)."
    return 0
  fi
  cert="$(grep -m1 '^ORIGIN_CERT=' "$env_file" 2>/dev/null | cut -d= -f2- || true)"
  key="$(grep -m1 '^ORIGIN_KEY=' "$env_file" 2>/dev/null | cut -d= -f2- || true)"
  cert_len="${#cert}"; key_len="${#key}"
  if [[ -z "$cert" || -z "$key" ]]; then
    echo "❌ Origin-Zertifikat fehlt in .env.deploy (ORIGIN_CERT=${cert_len}B, ORIGIN_KEY=${key_len}B)."
    echo "   Folge: deploy.sh dekodiert kein certs/origin.crt -> Caddy startet nicht"
    echo "   ('Restarting (1)' in Endlosschleife) -> Cloudflare 521 -> T2 bricht ab."
    echo "   Remediation: die base64-Werte aus .env.portal uebernehmen:"
    echo "     python3 - <<'PY'"
    echo "     import re; p=open('.env.portal').read(); d=open('.env.deploy').read()"
    echo "     for k in ('ORIGIN_CERT','ORIGIN_KEY'):"
    echo "         v=re.search(rf'^{k}=(.*)\$',p,re.M).group(1)"
    echo "         d=re.sub(rf'^{k}=.*\$',f'{k}={v}',d,flags=re.M) if re.search(rf'^{k}=',d,re.M) else d+f'{k}={v}\\n'"
    echo "     open('.env.deploy','w').write(d)"
    echo "     PY"
    problems=1
  elif [[ "$cert_len" -lt 100 || "$key_len" -lt 100 ]]; then
    echo "❌ Origin-Zertifikat in .env.deploy sieht unvollstaendig aus (CERT=${cert_len}B, KEY=${key_len}B)."
    echo "   Erwartet: base64-PEM, typisch >2000 Zeichen je Wert (Vergleich: .env.portal)."
    problems=1
  else
    echo "✅ Origin-Zertifikat in .env.deploy: CERT=${cert_len}B, KEY=${key_len}B"
  fi
  # Gegenprobe mit der zweiten Quelle, damit eine Abweichung auffaellt.
  if [[ -s .env.portal ]]; then
    local pcert pk
    pcert="$(grep -m1 '^ORIGIN_CERT=' .env.portal 2>/dev/null | cut -d= -f2- || true)"
    pk="$(grep -m1 '^ORIGIN_KEY=' .env.portal 2>/dev/null | cut -d= -f2- || true)"
    if [[ -n "$cert" && -n "$pcert" && "$cert" != "$pcert" ]]; then
      echo "⚠ .env.deploy und .env.portal haben UNTERSCHIEDLICHE ORIGIN_CERT-Werte."
      echo "   Gleiche Werte verwenden, sonst weicht das Zertifikat je Pfad ab."
      problems=1
    fi
  fi
  return $problems
}

cmd_apply() {
  need_login_env
  login
  wake_and_wait

  local status app_ip
  status="$(portal_status)"
  app_ip="$(app_ip_from_status <<<"$status")"
  [[ -n "$app_ip" ]] || die "app-1-IP nicht im Status gefunden."

  local snap_state
  snap_state="$(list_snapshots | snapshot_is_current "$LOCAL_COMMIT")"
  if [[ "$snap_state" == "current" ]]; then
    log "App-Snapshot ist bereits aktuell – kein Deploy nötig."
  else
    log "App-Snapshot ist $snap_state (lokal: $LOCAL_COMMIT) → Update + Snapshot-Refresh."
    apply_update "$app_ip"
    refresh_snapshots
  fi

  # PROD-P1-F4: "Fertig" heisst jetzt Health UND Commit-Paritaet. Der Deploy
  # selbst bricht bei belegter Abweichung schon ab (parity_gate in deploy.sh) -
  # hier wird der laufende Knoten danach unabhaengig noch einmal gemessen.
  check_running_parity

  echo "✅ Preflight abgeschlossen. Nächster Flotten-Start nutzt den aktuellen Stand."
}

# =============================================================================
# dns - Hetzner-DNS-Verdrahtung pruefen (Zone audiomonastry.de, nur lesend)
# -----------------------------------------------------------------------------
# Seit 2026-12-13 liegt die Domain bei Hetzner DNS; Caddy holt Zertifikate per
# ACME HTTP-01. Der Unterbefehl delegiert an scripts/production/dns-preflight.py
# (nur GET). Setzen/Korrigieren: scripts/production/wire-dns.py --apply.
# =============================================================================
cmd_dns() {
  if [[ "${1:-}" == "--print-config" || "${DEPLOY_PRINT_CONFIG:-0}" == "1" ]]; then
    local token_state="nein"
    if [[ -n "${HETZNER_PRODUCTION_TOKEN:-${HCLOUD_TOKEN:-}}" ]]; then token_state="ja"; fi
    echo "fleet-preflight.sh dns - effektive Konfiguration (kein Netz)"
    echo "  Provider: Hetzner Cloud DNS, Zone audiomonastry.de"
    printf '  Token gesetzt: %s\n' "$token_state"
    return 0
  fi
  if [[ -z "${HETZNER_PRODUCTION_TOKEN:-${HCLOUD_TOKEN:-}}" ]]; then
    echo "DNS-Verdrahtung fehlt: HETZNER_PRODUCTION_TOKEN/HCLOUD_TOKEN nicht gesetzt" >&2
    exit 2
  fi
  HETZNER_PRODUCTION_TOKEN="${HETZNER_PRODUCTION_TOKEN:-${HCLOUD_TOKEN:-}}" \
    python3 scripts/production/dns-preflight.py
  echo "   Setzen/Korrigieren: python3 scripts/production/wire-dns.py [--apply]"
}

case "$MODE" in
  check) cmd_check ;;
  apply) cmd_apply ;;
  dns) cmd_dns ${MODE_ARGS[@]+"${MODE_ARGS[@]}"} ;;
  *) echo "Nutzung: $0 {check|apply|dns [--print-config]} [--allow-stale]" >&2; exit 1 ;;
esac

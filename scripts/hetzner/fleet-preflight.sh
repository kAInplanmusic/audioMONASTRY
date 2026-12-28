#!/usr/bin/env bash
# =============================================================================
# fleet-preflight.sh – Flotten-Stand prüfen (nur lesend)
# -----------------------------------------------------------------------------
# Starten: Workflow production-deploy.yml (mode=fleet-up) bzw. bring-up-fleet.sh.
#   1. check      – lokaler Commit gegen den laufenden Knoten (/api/health) und
#                   Origin-Zertifikat in .env.deploy.
#   2. dns        – prüft die Hetzner-DNS-Records der Domain (NUR GET-Requests).
#
# PROD-P1-F4 – Staleness-Gate (real gemessen am 2026-09-20: app-1 lief auf einem
# Image vom 18.09., das Repo stand auf ae5e749 vom 20.09.; /api/health nannte nur
# eine Version, die sich nicht mit jedem Commit aendert):
#   * `check` vergleicht den Repo-Commit mit dem von /api/health gemeldeten
#     Commit des laufenden Knotens (scripts/hetzner/lib/build-parity.sh, dieselbe
#     Bibliothek wie deploy.sh) und endet bei belegter Abweichung mit Exit 1.
#   * Bewusst abweichend weiterfahren: `--allow-stale` (bzw. ALLOW_STALE=1).
#     "Nicht pruefbar" (Image vor F4 ohne commit-Feld) blockiert NICHT - es wird
#     laut gemeldet.
#
# Konfiguration (env oder .env.deploy im Repo-Root):
#   PORTAL_URL         Adresse der App (Default https://audiomonastry.de)
#   HETZNER_PRODUCTION_TOKEN/HCLOUD_TOKEN  'dns': liest die Hetzner-DNS-Zone (wird NIE ausgegeben)
#   FLEET_ENV_FILE     Datei statt .env.deploy; "none" laedt gar nichts
#                      (Tests/CI - sonst ueberschreibt die echte .env.deploy des
#                      Betreiber-Rechners die Testwerte)
#   ALLOW_STALE        1 = belegte Commit-Abweichung bewusst erlauben (Default 0)
#
# Aufruf:
#   bash scripts/hetzner/fleet-preflight.sh check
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

# Aufruf: <check|dns> [--allow-stale] [--print-config (nur dns)];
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
PORTAL_URL="${PORTAL_URL:-https://audiomonastry.de}"

# Toleranter Zustands-Lookup: 'dns' darf nicht davon abhaengen, dass node/git
# im PATH liegen (der Unterbefehl kommt ohne beides aus).
LOCAL_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
VERSION="$(node -p "require('./package.json').version" 2>/dev/null || echo unknown)"

log() { echo "▶ $*"; }
die() { echo "❌ $*" >&2; exit 1; }

# PROD-P1-F4: Nach einem Deploy muss der LAUFENDE Knoten den
# Repo-Commit melden - hier wird der Stand des Knotens direkt gemessen
# (/api/health ueber die Domain, dieselbe Bibliothek wie deploy.sh).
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
  die "${verdict#* } — Neu deployen: bash deploy.sh oder bewusst: --allow-stale"
}

cmd_check() {
  echo "Lokal:   commit=$LOCAL_COMMIT  version=$VERSION  allowStale=$ALLOW_STALE"
  # PROD-P1-F4: Was der LAUFENDE Knoten meldet, gegen den Repo-Stand.
  check_running_parity

  # Der DNS-Zustand ist die zweite haeufige Ursache fuer eine nicht erreichbare Domain.
  echo "Hinweis: DNS-Verdrahtung pruefen: bash scripts/hetzner/fleet-preflight.sh dns"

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
  dns) cmd_dns ${MODE_ARGS[@]+"${MODE_ARGS[@]}"} ;;
  *) echo "Nutzung: $0 {check|dns [--print-config]} [--allow-stale]" >&2; exit 1 ;;
esac

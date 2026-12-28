#!/usr/bin/env bash
# =============================================================================
# bring-up-fleet.sh – audioMONASTRY Hetzner-Flotte KOMPLETT hochfahren
# -----------------------------------------------------------------------------
# Ein Befehl nach dem Login – macht alles:
#   1. Flotte provisionieren (5 Server, Firewalls, Floating-IP an app-1)
#   2. IPs ermitteln
#   3. Cross-Node-Firewall-Regeln auf die AKTUELLEN Knoten-IPs abgleichen
#      (INFRA-HETZNER-014; abschaltbar: FLEET_FIREWALL_ENSURE=0)
#   4. Auf Cloud-Init/SSH warten
#   5. app-1 deployen (Caddy + App + Signaling, HTTPS via audiomonastry.de)
#   6. sfu-1 (Mediasoup + master-player), edge-1 (NUR Monitoring-Stack)
#      (v2, 4-Rollen-Layout: app/sfu/media/edge — ai und master entfallen,
#       AI_MODE=off; der master-player laeuft auf dem sfu-Knoten mit)
#   7. RTC-Verdrahtung (F6): SFU-Rolle + coturn/TURN auf sfu-1, TURN- und
#      SFU-Adresse in die App-.env (wire-rtc.sh; oeffentliche IP zur Laufzeit)
#   8. Idle-Auto-Shutdown + Backup-Timer + Watchdog installieren
#      + Lifecycle-Worker der GPUs auf edge-1 (Trockenlauf; LIFECYCLE_APPLY=1 = scharf)
#   9. Smoke-Test + Stresstest + SFU-RTP-Echtpfad-Test
#   (danach: Browser/URL öffnen, sobald alles bereit ist)
#
# Aufruf:
#   bash scripts/hetzner/bring-up-fleet.sh               (mit Rückfrage)
#   bash scripts/hetzner/bring-up-fleet.sh --yes         (ohne Rückfrage)
#   bash scripts/hetzner/bring-up-fleet.sh --print-config (Trockenlauf: Rollen,
#                                                         Typen, Service-Listen,
#                                                         Firewall-Vertrag)
#
# Image-Weg von Schritt 5 (PERF-P1-005): app-1 wird per Default mit
# DEPLOY_REMOTE_BUILD=1 deployt (rsync-Delta + Build auf dem Knoten; gemessen
# ~1 min bei warmem Layer-Cache) statt per Image-Transfer (gemessen ~2,65 GB bei
# ~1 MB/s hoch = 25-40 min je Knoten - die Leitung, nicht der Build, ist der
# Engpass). Abschalten bewusst: DEPLOY_REMOTE_BUILD=0. Der gewaehlte Weg steht
# im Trockenlauf und in Schritt 4 als Klartext im Log.
#
# WICHTIG (Kostenmodell):
#   Hetzner berechnet die Server ab ERSTELLUNG – auch im ausgeschalteten
#   Zustand. Die Flotte kostet netto ca. 39 €/Monat, solange die Server
#   existieren. Nach der Session: Server löschen (nicht nur stoppen), dann
#   fallen 0 € an (nur die Floating-IP bleibt mit 3 €/Monat reserviert).
#   Löschen:  bash scripts/hetzner/delete-fleet.sh
# =============================================================================
set -uo pipefail
cd "$(dirname "$0")/../.."

# --- Konfiguration -----------------------------------------------------------
if [[ -f .env.deploy ]]; then set -a; . ./.env.deploy; set +a; fi

SSH_KEY="${DEPLOY_SSH_KEY:-$HOME/.ssh/id_ed25519}"
DOMAIN="${DEPLOY_DOMAIN:-audiomonastry.de}"
APP_URL="https://$DOMAIN"
# Testflotte (<sub>.audiomonastry.de): DNS, SFU-Host und SFU-Test bleiben in der Subdomain.
# Leer = Produktion; jede andere Domain liegt nicht in unserer Zone und bekommt keine Records.
dns_subdomain() {
  case "$1" in
    audiomonastry.de) ;;
    *.audiomonastry.de) echo "${1%.audiomonastry.de}" ;;
    *) return 1 ;;
  esac
}

# PERF-P1-005 (2026-09-21): der Image-Weg des App-Deploys (Schritt 5).
# Gemessen: die Leitung Betreiber-Rechner -> Knoten macht ~1 MB/s hoch. Der
# Transfer-Weg (`docker save | ssh docker load`) schiebt darueber ~2,65 GB
# (app 1,43 GB + master-player 1,22 GB) - 25-40 min, und zwar NUR fuer einen
# frischen Knoten, bevor ueberhaupt Health/Smoke geprueft werden kann. Der
# Remote-Build (rsync-Delta + Build auf dem Knoten; mit warmem Layer-Cache
# gemessen ~1 min, am 2026-09-21 zweimal live auf app-1) ist in deploy.sh laengst
# implementiert - der Flottenstart hat ihn aber NICHT gesetzt, also lief jeder
# Flottenstart den langsamen Weg. Der Grund fuer den Remote-Build ist die
# Leitung, und die ist beim Flottenstart dieselbe. Default deshalb 1.
# Bewusst zurueck auf den Transfer: DEPLOY_REMOTE_BUILD=0 in der Umgebung
# (z. B. Knoten ohne Bau-RAM/ohne Netz zu den Basis-Images).
DEPLOY_REMOTE_BUILD="${DEPLOY_REMOTE_BUILD:-1}"
# EINE Quelle fuer den Klartext-Namen des Wegs: Trockenlauf UND Schritt 5 melden
# damit denselben Satz - zwei Texte koennten etwas anderes behaupten als das
# Skript tut (und im Log soll lesbar sein, WARUM es schnell/langsam ist).
if [[ "$DEPLOY_REMOTE_BUILD" == "1" ]]; then
  DEPLOY_IMAGE_WEG="Remote-Build auf dem Knoten (rsync-Delta + 'docker compose up -d --build'; gemessen ~1 min bei warmem Layer-Cache)"
else
  DEPLOY_IMAGE_WEG="Image-Transfer ('docker save | ssh docker load'; gemessen ~2,65 GB bei ~1 MB/s = 25-40 min)"
fi

# INFRA-HETZNER-014 (gemessen 2026-09-21): Nach einem Neuaufbau trugen die
# Firewalls app/ai/master noch die Quell-IPs der VORHERIGEN Flotte - der
# Querverkehr edge->app:8080, app->ai:8000 und app->master:8000 war damit
# stumm blockiert (von aussen unsichtbar, weil alles Oeffentliche ueber
# Cloudflare laeuft). Schritt 3 gleicht die Quell-IPs deshalb gegen die
# TATSAECHLICHEN Knoten-IPs ab (idempotent, atomar auf die Quell-IPs begrenzt).
# Abschalten bewusst: FLEET_FIREWALL_ENSURE=0 (z. B. wenn der Abgleich schon im
# Portal-Wake lief und der API-Token hier fehlt).
FLEET_FIREWALL_ENSURE="${FLEET_FIREWALL_ENSURE:-1}"

# NOMEN-P1-001 / F10: Namen der laufenden Installation aufloesen (neu oder
# Altname) - fleet-names.sh ist die EINE Quelle (Servernamen, Container,
# Compose-Projekt, Pfade). Sourcing ist seiteneffektfrei; es steht deshalb VOR
# dem Trockenlauf, damit auch der Projektname ohne Netz belegbar ist.
source "$(dirname "$0")/fleet-names.sh"

# INFRA-HETZNER-006: edge-1 startet NUR den Monitoring-Stack - diese explizite
# Service-Liste ist Pflicht. Ohne Liste zieht die Basisdatei zusätzlich `caddy`
# (128M) + `audiomonastry` (2G) + `master-player` (1G) mit; zusammen mit dem
# Monitoring-Stack sind das 4672 MiB deklarierte Speicher-Limits auf einem cx23
# mit 4096 MiB RAM (Audit-Befund H10: Überbuchung + Rollenvermischung). Die fünf
# Dienste hier sind exakt die Services aus docker-compose.monitoring.yml
# (512+512+128+256+64 = 1472 MiB = 1,44 GiB).
# Ehrlichkeitsgrenze: das sind DEKLARIERTE Compose-Limits. Compose v2 übersetzt
# `deploy.resources.limits` beim Start in `--memory`/`--cpus` - dokumentiertes
# Verhalten, auf den Knoten aber nicht live nachgemessen (kein Knoten läuft).
MONITORING_SERVICES="node-exporter cadvisor prometheus alertmanager grafana"

# NOMEN-P1-001: Namen der laufenden Installation aufloesen (neu oder Altname).
# F6: dazu die RTC-Bausteine (oeffentliche IP, idempotentes .env-Schreiben,
# TURN-URLs, Portbereiche) - dieselbe Quelle benutzt wire-rtc.sh auf den Knoten.
# Beide Bibliotheken werden VOR dem Trockenlauf geladen, damit --print-config die
# echten Portbereiche zeigen kann (und nicht auf Annahmen angewiesen ist).
source "$(dirname "$0")/fleet-names.sh"
source "$(dirname "$0")/lib/rtc-fleet.sh"

# Trockenlauf (INFRA-HETZNER-006/007): Rollen, Typen und Service-Listen ausgeben -
# ohne HCLOUD_TOKEN, ohne API-Aufruf, ohne Rückfrage.
if [[ "${1:-}" == "--print-config" || "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  echo "[dry-run] Flottenstart (keine API-Aufrufe, keine Server):"
  echo "  Typen:     app=${FLEET_TYPE_APP:-cx43} sfu=${FLEET_TYPE_SFU:-cx33} media=${FLEET_TYPE_MEDIA:-cx43} edge=${FLEET_TYPE_EDGE:-cx23}  (Override per FLEET_TYPE_<ROLLE>)"
  # F10: Projektname + Zielpfad sind Teil des Namespace; beide kommen aus
  # fleet-names.sh und werden hier ohne Knoten belegt.
  echo "  Projekt:   COMPOSE_PROJECT_NAME=$(fleet_compose_project)   (Zielpfad $FLEET_HOME, top-level 'name:' in docker-compose.hetzner.yml)"
  echo "  app-1:     deploy.sh (Caddy + App + Signaling) | Backup-Timer | Watchdog"
  # INFRA-HETZNER-025: der Idle-Timer wird nicht nur installiert, sondern
  # nachgelesen (Unit vorhanden, Timer aktiv, Schwellen NICHT auskommentiert).
  echo "  Idle:      Schritt 8/9 installiert + PRUEFT den Timer je Knoten (unit vorhanden, aktiv/enabled, Schwellen aktiv) -> ALARM + Exit 2 bei Fehlen"
  # PERF-P1-005: der gewaehlte Image-Weg steht im Trockenlauf - so ist der
  # Default (Remote-Build) ohne Knoten belegbar und per Umgebung abschaltbar.
  echo "  Image:     DEPLOY_REMOTE_BUILD=$DEPLOY_REMOTE_BUILD  ->  $DEPLOY_IMAGE_WEG"
  # INFRA-HETZNER-014: der Firewall-Abgleich ist ein eigener Schritt (3/9) und
  # muss im Trockenlauf sichtbar sein - inklusive Abschaltbefehl.
  echo "  Firewall:  Schritt 3/9 gleicht die Cross-Node-Quell-IPs ab (FLEET_FIREWALL_ENSURE=$FLEET_FIREWALL_ENSURE; 0 = ueberspringen)"
  echo "             Abschalten: FLEET_FIREWALL_ENSURE=0 bash scripts/hetzner/bring-up-fleet.sh"
  echo "  sfu-1:     docker compose -f docker-compose.hetzner.yml -f docker-compose.sfu.yml up -d caddy audiomonastry | Watchdog"
  echo "  media-1:   R2-Sync-Worker + Audio-Streaming-Cache auf lokaler NVMe | Watchdog"
  echo "  edge-1:    docker compose -f docker-compose.hetzner.yml -f docker-compose.monitoring.yml up -d $MONITORING_SERVICES  (NUR Monitoring) | Watchdog"
  echo "  (v2: keine ai-/master-Rolle - master-player laeuft auf sfu-1 mit; AI_MODE=off)"
  # F6: Rollen-Verdrahtung der RTC-Strecke (SFU + coturn). Die Zeilen kommen aus
  # scripts/hetzner/lib/rtc-fleet.sh (dieselbe Quelle, die wire-rtc.sh benutzt);
  # die IP wird zur LAUFZEIT ermittelt, hier steht bewusst nur der Weg.
  echo "  sfu-1:     RTC: bash scripts/hetzner/wire-rtc.sh sfu  ->  ENABLE_SFU=1, SFU_ANNOUNCED_IP=<oeffentliche IP zur Laufzeit>,"
  echo "             docker compose -f docker-compose.hetzner.yml -f docker-compose.sfu.yml -f docker-compose.turn.yml up -d caddy audiomonastry coturn"
  echo "  app-1:     RTC: SFU_PUBLIC_IP=<sfu-1> bash scripts/hetzner/wire-rtc.sh app  ->  SFU_SIGNALING_URL=http://<sfu-1>, TURN_URLS=$(rtc_turn_urls "<sfu-1>"), ENABLE_SFU=0"
  echo "  TURN:      Secret aus TURN_STATIC_AUTH_SECRET (.env.deploy/Umgebung); fehlt es, wird EINES erzeugt und laut gemeldet"
  echo "             Ports der Rolle sfu: ${RTC_TURN_PORT}/udp+tcp (TURN) und ${RTC_TURN_MIN_PORT}-${RTC_TURN_MAX_PORT}/udp+tcp (Relay) + RTP 40000-40099"
  echo "             Lifecycle-Worker der GPUs: ${LIFECYCLE_ENV_SOURCE:-$HOME/.audiomonastry-lifecycle.env} -> /etc/audiomonastry-lifecycle/worker.env (LIFECYCLE_APPLY=${LIFECYCLE_APPLY:-0}; 0 = Trockenlauf)"
  echo "  Grafana:   ssh -L 3000:127.0.0.1:3000 root@<edge-1-ip>  ->  http://127.0.0.1:3000"
  # INFRA-HETZNER-014: der Soll-Zustand des Firewall-Abgleichs ist selbst ohne
  # Netz pruefbar - das Werkzeug druckt Rolle -> Firewall -> Ports und den Pfad
  # der Env-Datei (kein API-Aufruf, kein Token-Wert).
  echo
  python3 scripts/hetzner/firewall-ensure.py --print-config
  exit 0
fi

[[ -n "${HCLOUD_TOKEN:-}" ]] || { echo "HCLOUD_TOKEN fehlt (.env.deploy)" >&2; exit 1; }

if [[ "${1:-}" != "--yes" ]]; then
  echo "Achtung: Die Flotte wird provisioniert und kostet netto ca. 39 €/Monat,"
  echo "solange die Server existieren (auch ausgeschaltet!)."
  read -r -p "Jetzt hochfahren? [j/N] " ans
  [[ "$ans" == "j" || "$ans" == "J" ]] || { echo "Abgebrochen."; exit 0; }
fi

step() { echo; echo "=============================================================="; echo "▶ $1"; echo "=============================================================="; }
# Fix 2026-09-13: Die Funktion nahm nur $1 (den Host) und verwarf das Kommando
# in $2. Dadurch liefen ALLE Aufrufe (Cloud-Init-Wait, sfu/master/edge-Setup,
# Idle-Shutdown) ins Leere – und weil eine interaktive SSH-Sitzung ohne TTY mit
# Exit 0 endet, sah jede Prüfung wie "OK" aus, obwohl nichts ausgeführt wurde.
# sfu-1/media-1/edge-1 hatten deshalb keine Container, während das Skript
# "Flotte ist bereit" meldete. Jetzt werden alle Argumente weitergegeben.
ssh_host() { local host="$1"; shift; ssh -i "$SSH_KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o BatchMode=yes "root@$host" "$@"; }

# --- Caddyfile als DATEI sicherstellen (INFRA-HETZNER-024) --------------------
# Der Repo-Sync schliesst 'Caddyfile' aus (Knoten-Variante, siehe rsync_repo).
# Fehlt die Datei nach einem Rebuild ganz, legt DOCKER beim Bind-Mount ein
# VERZEICHNIS an: der Caddy-Container bleibt auf "Created", nichts lauscht auf
# 80/443 - und niemand meldet es. Gemessen 2026-10-17: sfu-1 und media-1 standen
# stundenlang ohne Caddy da. Diese Funktion prueft also die DATEI und ersetzt nur
# dann aus dem Repo, wenn wirklich keine regulaere Datei liegt.
ensure_caddyfile() {  # $1 = IP, $2 = lokale Quelle (Repo-relativ)
  local ip="$1" src="$2"
  if ssh_host "$ip" 'test -f /opt/audiomonastry/Caddyfile'; then
    return 0
  fi
  if ssh_host "$ip" 'test -d /opt/audiomonastry/Caddyfile'; then
    echo "  ⚠ Caddyfile auf $ip ist ein VERZEICHNIS (Docker-Mount-Artefakt) - entferne es"
    # rmdir loescht NUR leere Verzeichnisse; alles andere ist ein Befund.
    ssh_host "$ip" 'rmdir /opt/audiomonastry/Caddyfile' \
      || { echo "  ❌ Caddyfile auf $ip ist ein NICHT-leeres Verzeichnis - bitte von Hand pruefen" >&2; return 1; }
  else
    echo "  ⚠ Caddyfile fehlt auf $ip - kopiere $src aus dem Repo"
  fi
  [[ -f "$src" ]] || { echo "  ❌ Caddyfile-Quelle fehlt lokal: $src" >&2; return 1; }
  ssh_host "$ip" 'umask 022; cat > /opt/audiomonastry/Caddyfile' < "$src" \
    || { echo "  ❌ Caddyfile konnte auf $ip nicht geschrieben werden" >&2; return 1; }
  ssh_host "$ip" 'test -f /opt/audiomonastry/Caddyfile' \
    || { echo "  ❌ Caddyfile auf $ip ist nach dem Schreiben keine regulaere Datei" >&2; return 1; }
  echo "  ✓ Caddyfile auf $ip aus $src gesetzt (regulaere Datei)"
}

# app-1: die Origin-Variante nur MIT Zertifikatspaar (sonst startet Caddy in eine
# Absturzschleife); ohne Zertifikate das Repo-Caddyfile (ACME/HTTP).
caddyfile_fuer_app() {
  if ssh_host "$1" 'test -f /opt/audiomonastry/certs/origin.crt && test -f /opt/audiomonastry/certs/origin.key'; then
    printf 'scripts/hetzner/Caddyfile.origin\n'
  else
    printf 'Caddyfile\n'
  fi
}


# NOMEN-P1-001 (Quelle: fleet-names.sh, oben bereits gesourct) - die Funktionen
# fleet_name/fleet_candidates/fleet_compose_project stehen ab hier zur Verfuegung.
# (Quelle steht oben bei MONITORING_SERVICES - sie muss auch fuer den Trockenlauf
# geladen sein.)

get_ip() {
  curl -s -H "Authorization: Bearer $HCLOUD_TOKEN" "https://api.hetzner.cloud/v1/servers?name=$(fleet_name "$1")" \
    | python3 -c "import sys,json; d=json.load(sys.stdin); s=d['servers'][0] if d['servers'] else None; print(s['public_net']['ipv4']['ip'] if s else '')"
}

# --- 1. Provisionieren -------------------------------------------------------
step "1/9 Flotte provisionieren (Server + Firewall + Floating-IP)"
bash scripts/hetzner/provision-fleet.sh

# --- 2. IPs ermitteln ---------------------------------------------------------
step "2/9 IPs ermitteln"
APP_IP=$(get_ip audiomonastry-app-1)
SFU_IP=$(get_ip audiomonastry-sfu-1)
MEDIA_IP=$(get_ip audiomonastry-media-1)
EDGE_IP=$(get_ip audiomonastry-edge-1)
[[ -n "$APP_IP" && -n "$SFU_IP" && -n "$MEDIA_IP" && -n "$EDGE_IP" ]] || {
  echo "❌ Nicht alle IPs gefunden. Läuft die Provisionierung? (app=$APP_IP sfu=$SFU_IP media=$MEDIA_IP edge=$EDGE_IP)" >&2
  exit 1
}
echo "app=$APP_IP sfu=$SFU_IP media=$MEDIA_IP edge=$EDGE_IP"

# --- 2b. veraltete Host-Keys entfernen (INFRA-HETZNER-017) --------------------
# Hetzner recycelt IPs. Traegt die neue Flotte eine IP, die schon einmal ein
# anderer Server hatte, steht dessen Host-Key noch in known_hosts: SSH bricht
# dann mit "REMOTE HOST IDENTIFICATION HAS CHANGED ... Host key verification
# failed" ab, OBWOHL der Knoten erreichbar und bereit ist. 'accept-new' hilft
# dabei nicht - es akzeptiert nur UNBEKANNTE, keinen geaenderten Key. Real
# passiert: Schritt 4/9 lief 3x in einen 7,5- bzw. 21-min-Timeout, weil alle
# fuenf IPs alte Keys trugen; nach dem Entfernen waren beide Knoten sofort
# bereit. Deshalb hier einmal zentral die Keys der aktuellen Flotten-IPs
# verwerfen. Nur Altbestand derselben IP - kein Schluessel wird erzeugt.
step "2b/9 veraltete Host-Keys der Flotten-IPs entfernen (Hetzner recycelt IPs)"
for ip in "$APP_IP" "$SFU_IP" "$MEDIA_IP" "$EDGE_IP"; do
  if ssh-keygen -f "$HOME/.ssh/known_hosts" -R "$ip" >/dev/null 2>&1; then
    echo "  entfernt: $ip (alter Key verworfen)"
  else
    echo "  keine Eintraege: $ip"
  fi
done

# --- 3. Cross-Node-Firewall-Regeln abgleichen (INFRA-HETZNER-014) -------------
# Die Firewalls entstehen beim Provisionieren/Verdrahten aus festen Werten. Nach
# einem Neuaufbau (neue IPs) zeigen ihre Quell-IPs deshalb auf Knoten der
# VORHERIGEN Flotte: app:8080 nur von der alten edge-1 und
# master:8000 nur von der alten app-1. Der Querverkehr edge->app (Monitoring-
# Scrape) und app->master (master-player) war damit
# stumm blockiert - nach aussen unsichtbar, weil alles Oeffentliche ueber
# Cloudflare laeuft. Der Abgleich leitet den Soll-Zustand aus der LAUFENDEN
# Flotte ab und ersetzt ausschliesslich die veralteten Quell-IPs; alles andere
# (ICMP, andere Ports, Cloudflare-Bereiche) bleibt unveraendert und wird frisch
# zurueckgelesen. Idempotent: sind alle Quellen aktuell, faellt kein Schreibaufruf an.
# Abschalten bewusst: FLEET_FIREWALL_ENSURE=0 (dann bleibt die Firewall, wie sie ist).
step "3/9 Cross-Node-Firewall-Regeln auf die aktuellen Knoten-IPs abgleichen"
if [[ "$FLEET_FIREWALL_ENSURE" == "1" ]]; then
  echo "  Soll: app:8080 <- edge-1 | ai:8000 <- app-1 | master:8000 <- app-1"
  echo "  (Trockenlauf dieses Schritts: python3 scripts/hetzner/firewall-ensure.py --dry-run)"
  python3 scripts/hetzner/firewall-ensure.py \
    || echo "  ⚠ Firewall-Abgleich fehlgeschlagen - edge->app:8080 (Scrape), app->ai:8000 und app->master:8000 koennen blockiert bleiben. Grund oben; Einzelheiten: docs/HETZNER_DEPLOY.md (INFRA-HETZNER-014)."
else
  echo "  uebersprungen (FLEET_FIREWALL_ENSURE=0): die Firewall bleibt unveraendert."
  echo "  Achtung: nach einem Neuaufbau koennen die Quell-IPs noch auf die vorherige Flotte zeigen"
  echo "  (edge->app:8080, app->ai:8000, app->master:8000 blockiert)."
fi

# --- 4. SSH-Bereitschaft ------------------------------------------------------
step "4/9 Auf Cloud-Init/SSH warten (kann 2–4 min dauern, Kaltstart bis ~20 min)"
# INFRA-HETZNER-017: Der Kaltstart braucht laenger als 7,5 min. Die Markerdatei
# (cloud-init.yaml:158) ist die LETZTE runcmd-Zeile; bei frischer Provisionierung
# (Paketinstallation, fail2ban, sysctl, zram) faellt sie danach. Fenster daher
# grosszuegig bemessen UND 'cloud-init status = done' als gleichwertigen Beweis
# akzeptieren - sonst bricht der Lauf ab, obwohl der Knoten bereit ist.
WAIT_TRIES="${FLEET_SSH_WAIT_TRIES:-360}"   # 360 x 5 s = 30 min
for ip in "$APP_IP" "$SFU_IP" "$MEDIA_IP" "$EDGE_IP"; do
  echo -n "  $ip … "
  ok=0
  reason=""
  for _ in $(seq 1 "$WAIT_TRIES"); do
    if ssh_host "$ip" 'test -f /root/.audiomonastry-bootstrap-done' 2>/dev/null; then
      ok=1; reason="Markerdatei"; break
    fi
    # Gleichwertiger Beweis: cloud-init ist fertig (und SSH antwortet ueberhaupt).
    if ssh_host "$ip" 'command -v cloud-init >/dev/null 2>&1 && cloud-init status 2>/dev/null | grep -q "status: done"' 2>/dev/null; then
      ok=1; reason="cloud-init done (Markerdatei fehlt)"; break
    fi
    sleep 5
  done
  if [[ "$ok" == "1" ]]; then
    echo "bereit ($reason)"
  else
    echo "TIMEOUT nach $((WAIT_TRIES * 5))s – Knoten nicht bereit."
    echo "  Pruefen: ssh root@$ip 'cloud-init status --long; tail -30 /var/log/cloud-init-output.log'"
    echo "  Fenster verlaengern: FLEET_SSH_WAIT_TRIES=720 $0"
    exit 1
  fi
done

# --- 5. app-1 deployen --------------------------------------------------------
# INFRA-HETZNER-001: DEPLOY_SYNC_ENV bleibt hier - wie im Preflight
# (fleet-preflight.sh, apply_update) - ausdruecklich auf 0. Sonst laedt deploy.sh
# die lokale Repo-.env hoch und ueberschreibt die rollen-skopierte Knoten-.env
# (inkl. TRUST_PROXY=1, das nur die Rolle app bekommen darf) - der Flottenstart
# haette damit die Rollentrennung des Portal-Workers aufgehoben. Beide Pfade
# rufen deploy.sh also mit derselben Einstellung auf; wer bewusst synchronisieren
# will, setzt DEPLOY_SYNC_ENV=1 in der Umgebung dieses Skripts.
step "5/9 app-1 deployen (Caddy + App + Signaling, HTTPS)"
echo "  .env-Sync: DEPLOY_SYNC_ENV=${DEPLOY_SYNC_ENV:-0} (0 = Knoten-.env des Portal-Workers bleibt)"
# TLS-Terminator: Stock-Image caddy:2.9-alpine (ACME HTTP-01/TLS-ALPN,
# Domain audiomonastry.de auf Hetzner DNS). Kein Cloudflare-DNS-Plugin-Build mehr.
ssh_host "$APP_IP" "docker pull -q caddy:2.9-alpine >/dev/null && echo '  ✓ Caddy-Image bereit'" \
    || echo "  ⚠ caddy:2.9-alpine nicht gezogen (Compose-Starts mit caddy scheitern)"

echo "  Image-Weg: DEPLOY_REMOTE_BUILD=$DEPLOY_REMOTE_BUILD  ->  $DEPLOY_IMAGE_WEG"
echo "    gemessen 2026-09-21: ~1 MB/s hoch, Transfer-Weg ~2,65 GB = 25-40 min;"
echo "    Remote-Build mit warmem Layer-Cache ~1 min (zweimal live auf app-1 gefahren)."
DEPLOY_HOST="root@$APP_IP" DEPLOY_DOMAIN="$DOMAIN" DEPLOY_SSH_KEY="$SSH_KEY" \
  DEPLOY_SYNC_ENV="${DEPLOY_SYNC_ENV:-0}" DEPLOY_SMOKE=0 \
  DEPLOY_REMOTE_BUILD="$DEPLOY_REMOTE_BUILD" sg docker -c "bash deploy.sh"

# INFRA-HETZNER-027-Folge: Deploy-Keys NACH dem Deploy auf den Knoten.
RSYNC_E="${RSYNC_E:-ssh -i $SSH_KEY -o StrictHostKeyChecking=accept-new}"
if python3 scripts/hetzner/lib/env_token_override.py > /tmp/.token-override-app; then
  rsync -az -e "$RSYNC_E" /tmp/.token-override-app "root@$APP_IP:/tmp/.token-override"
  rm -f /tmp/.token-override-app
  ssh_host "$APP_IP" 'cd /opt/audiomonastry && grep -vE "^(STUDIO_ACCESS_TOKEN|SCRAPE_TOKEN|AI_MODE)=" .env > .env.tmp && cat /tmp/.token-override >> .env.tmp && mv .env.tmp .env && rm -f /tmp/.token-override'
  echo "  ✓ Deploy-Keys auf app-1 gesetzt"
else
  echo "  ⚠ Token-Override nicht erzeugt" >&2
fi

# INFRA-HETZNER-024: deploy.sh legt Caddyfile.origin selbst ab. Fehlt sie danach
# trotzdem (abgebrochener scp, alter Knoten, Verzeichnis-Artefakt), wird sie hier
# aus dem Repo als DATEI gesetzt - VOR jedem Compose-Start mit `caddy`. Sonst legt
# Docker beim Mount ein Verzeichnis an und Caddy bleibt dauerhaft auf "Created".
ensure_caddyfile "$APP_IP" "$(caddyfile_fuer_app "$APP_IP")" \
  || echo "  ⚠ Caddyfile auf app-1 nicht sichergestellt - der TLS-Terminator startet nicht (siehe oben)."


# --- 5b. Caddy-Image ziehen ---------------------------------------------------
# Rollenunabhaengig, vor jedem Compose-Start mit `caddy` (INFRA-HETZNER-019).
step "5b/9 caddy:2.9-alpine auf ALLEN Knoten ziehen (Voraussetzung fuer die Compose-Starts)"
pull_caddy_image() {
  ssh_host "$1" "docker pull -q caddy:2.9-alpine >/dev/null && echo '  ✓ Caddy-Image bereit'" \
    || echo "  ⚠ caddy:2.9-alpine nicht gezogen (Compose-Starts mit caddy werden scheitern)"
}
pull_caddy_image "$APP_IP"
pull_caddy_image "$SFU_IP"
pull_caddy_image "$MEDIA_IP"

# --- 6. Übrige Rollen ---------------------------------------------------------
step "6/9 sfu-1 (+master-player), media-1, edge-1 einrichten"
RSYNC_E="ssh -i $SSH_KEY -o StrictHostKeyChecking=accept-new"
rsync_repo() {
  # ACHTUNG `--delete`: was hier NICHT ausgeschlossen ist und auf dem Knoten
  # liegt, wird GELOESCHT. Knoten-lokale Laufzeitdaten gehoeren darum in die
  # Ausschlussliste - am 2026-09-21 auf der Flotte gemessen:
  #   runtime/  sfu-1: runtime/coturn/turnserver.conf (0640) - coturn-Konfig mit
  #             dem TURN-Secret, von wire-rtc.sh AUF DEM KNOTEN erzeugt.
  #             docker-compose.turn.yml mountet genau diesen Pfad: weg = kein
  #             TURN mehr (die F6-Verdrahtung waere still rueckgaengig).
  #   certs/    Origin-Zertifikatspaar auf app-1 (deploy.sh setzt es), leer auf
  #             sfu-1/edge-1 - der Pfad muss aber existieren.
  #   media/    app-1: 3,3 GB Overlay-Inhalt (deliver-media.sh) - nicht
  #             reproduzierbar, muesste ueber ~1 MB/s neu geliefert werden.
  #   Caddyfile Knoten-Variante der Rolle nicht ueberschreiben (INFRA-HETZNER-002
  #             fuer app-1, Rollen-Site fuer sfu-1).
  # Wie fleet-deploy-live.sh: gleiche Liste, damit beide Wege denselben Vertrag
  # halten (Test: FleetSyncDeleteGuardTest).
  rsync -az --delete -e "$RSYNC_E" \
    --exclude node_modules --exclude dist --exclude .git --exclude coverage --exclude test-results \
    --exclude public/data/orchestral --exclude public/models --exclude public/music \
    --exclude media --exclude certs --exclude Caddyfile --exclude runtime \
    --exclude target --exclude '.venv*' --exclude .worktrees --exclude .agents --exclude logs \
    --exclude __pycache__ \
    ./ "root@$1:/opt/audiomonastry/"
}
sync_env() {
  rsync -az -e "$RSYNC_E" .env "root@$1:/opt/audiomonastry/.env"
  # INFRA-HETZNER-027 (2): Das Repo-.env haelt ANDERE STUDIO_ACCESS_TOKEN/
  # SCRAPE_TOKEN als .env.deploy - der Portal-Worker (Custom-Domain) validiert
  # gegen die .env.deploy-Werte (gemessen 2026-10-18: /api/fleet-map 200 nur
  # mit .env.deploy-Token). Nach dem rsync setzt deshalb der Override beide
  # Keys neu - identische Tokens auf ALLEN Knoten (Regel fleet-preflight).
  # Die Werte wandern per Datei/ssh-stdin, stehen also in keinem Log-Text.
  local override_file
  override_file="$(mktemp)"
  if ! python3 scripts/hetzner/lib/env_token_override.py > "$override_file"; then
    echo "  ⚠ INFRA-HETZNER-027: Token-Override nicht erzeugt - Knoten behalten Repo-.env-Tokens (Portal-Split moeglich)." >&2
    rm -f "$override_file"
    return 0
  fi
  rsync -az -e "$RSYNC_E" "$override_file" "root@$1:/tmp/.token-override"
  rm -f "$override_file"
  ssh_host "$1" 'cd /opt/audiomonastry && grep -vE "^(STUDIO_ACCESS_TOKEN|SCRAPE_TOKEN)=" .env > .env.tmp && cat /tmp/.token-override >> .env.tmp && mv .env.tmp .env && rm -f /tmp/.token-override'
}

echo "  sfu-1 (Mediasoup) …"
# F10: jeder Rollen-Deploy nennt das Compose-Projekt EXPLIZIT
# (COMPOSE_PROJECT_NAME) - sonst haengt der Projektname am Verzeichnisnamen und
# ein Knoten mit anderem Pfad bekaeme ein zweites Projekt mit eigenen Volumes.
# Ein Bestands-Knoten wird vorher migriert (scripts/hetzner/migrate-project-name.sh).
rsync_repo "$SFU_IP"; sync_env "$SFU_IP"
# INFRA-HETZNER-024: der Sync schliesst 'Caddyfile' aus - auf einem frisch
# aufgebauten Knoten liegt dort also NICHTS. Die rollenrichtige Variante kommt
# aus dem Repo, BEVOR Compose caddy startet (sonst Docker-Verzeichnis + toter
# Caddy). sfu-1 terminiert TLS per DNS-01 -> Caddyfile.sfu.
ensure_caddyfile "$SFU_IP" scripts/hetzner/Caddyfile.sfu \
  || echo "  ⚠ Caddyfile auf sfu-1 nicht sichergestellt - Caddy startet dort nicht (siehe oben)."
# INFRA-HETZNER-027 (1): der fruehere `rsync_repo "$AI_IP"; sync_env "$AI_IP"`
# ist entfernt - die Rolle ai existiert im 4-Rollen-Layout (v2) nicht, $AI_IP
# war leer und rsync scheiterte mit 'Could not resolve hostname :' (2x
# Log-Rauschen pro Start).
# Die RTC-Werte (ENABLE_SFU/SFU_ANNOUNCED_IP) setzt Schritt 7 ueber wire-rtc.sh -
# hier startet nur der Basis-Stack. Das fruehre `grep -q SFU_ANNOUNCED_IP .env ||
# echo ...` liess eine vorhandene LEERE Zeile stehen; genau daran war die
# IP-Ankuendigung im Betrieb leer (F6).
ssh_host "$SFU_IP" "cd /opt/audiomonastry && COMPOSE_PROJECT_NAME=$FLEET_COMPOSE_PROJECT docker compose -f docker-compose.hetzner.yml -f docker-compose.sfu.yml up -d caddy audiomonastry"

echo "  media-1 (R2-Sync-Worker + Audio-Streaming-Cache, lokale NVMe) …"
rsync_repo "$MEDIA_IP"; sync_env "$MEDIA_IP"
# INFRA-HETZNER-024: auch media-1 startet `caddy` - ohne Caddyfile bleibt der
# Container auf "Created". media-1 hat kein Origin-Zertifikat, also die
# Repo-Variante (ACME/HTTP).
ensure_caddyfile "$MEDIA_IP" Caddyfile \
  || echo "  ⚠ Caddyfile auf media-1 nicht sichergestellt - Caddy startet dort nicht (siehe oben)."
# audiomonastry.de zeigt auf app-1: media-1 bekaeme dafuer nie ein Zertifikat und fragte endlos nach
# (alle 10 min, gemessen 2026-12-27). Hier also nur HTTP auf Port 80.
ssh_host "$MEDIA_IP" "cd /opt/audiomonastry && sed -i -E '/^(DOMAIN|WWW_DOMAIN)=/d' .env && echo DOMAIN=:80 >> .env"
ssh_host "$MEDIA_IP" "cd /opt/audiomonastry && COMPOSE_PROJECT_NAME=$FLEET_COMPOSE_PROJECT docker compose -f docker-compose.hetzner.yml up -d caddy audiomonastry"
# PERF-P1-005: das ZWEITE Image (audiomonastry-master-player:hetzner) wird
# NIRGENDS transferiert - es hat einen eigenen Compose-Service mit eigenem
# Build-Kontext (`build: ./services/master-player`, Dockerfile + requirements.lock,
# beide nicht vom rsync ausgeschlossen). Gebaut wird es jeweils auf dem Knoten:
#   * app-1: der Remote-Build-Weg von deploy.sh faehrt `docker compose up -d --build`
#     OHNE Service-Liste - damit baut Compose ALLE Dienste des Default-Profils mit
#     `build:` in einem Aufruf (`docker compose config --services` = audiomonastry,
#     caddy, master-player; nur caddy hat kein `build:`). Das zweite Image ist also
#     erfasst, es braucht keinen eigenen Deploy-Schritt. (Der Transferweg laedt es
#     stattdessen und startet `audiomonastry master-player` mit --no-build.)
#   * media-1: traegt den R2-Sync-Worker + den Audio-Streaming-Cache auf lokaler
#     NVMe. Kein Master-Image mehr: in v2 gibt es keine eigene master-Rolle, der
#     master-player laeuft auf sfu-1 mit (AI_MODE=off).

echo "  edge-1 (Monitoring: Prometheus/Grafana/Alertmanager – NUR der Stack) …"
rsync_repo "$EDGE_IP"; sync_env "$EDGE_IP"
# INFRA-HETZNER-006: explizite Service-Liste (siehe MONITORING_SERVICES oben).
ssh_host "$EDGE_IP" "cd /opt/audiomonastry && COMPOSE_PROJECT_NAME=$FLEET_COMPOSE_PROJECT docker compose -f docker-compose.hetzner.yml -f docker-compose.monitoring.yml up -d $MONITORING_SERVICES"
# Und die Basis-Dienste stoppen, die ein ALTES edge-Snapshot beim Boot per
# `restart: unless-stopped` wieder hochzieht (caddy/audiomonastry/master-player):
# ohne diesen Schritt waere die Limit-Rechnung nur auf frisch provisionierten
# Knoten wahr. `stop` ist idempotent, laesst die Container liegen und ist ohne
# vorhandene Container ein No-Op (Exit 0).
ssh_host "$EDGE_IP" "cd /opt/audiomonastry && COMPOSE_PROJECT_NAME=$FLEET_COMPOSE_PROJECT docker compose -f docker-compose.hetzner.yml -f docker-compose.monitoring.yml stop caddy audiomonastry master-player >/dev/null 2>&1 || true"


# --- 7. RTC-Verdrahtung: SFU-Rolle + TURN (F6) --------------------------------
# Vorher war SFU/TURN nur "vorbereitet": ENABLE_SFU stand bestenfalls im Compose-
# Overlay, SFU_ANNOUNCED_IP wurde per `grep -q ... || echo` gesetzt (eine bereits
# vorhandene LEERE Zeile blieb stehen) und coturn wurde von keinem Flottenskript
# installiert - /api/webrtc-config lieferte deshalb nur STUN, und der Client
# verband die SFU same-origin auf dem App-Knoten (SPA-HTML). Hier wird die Kette
# jetzt vollstaendig verdrahtet; die oeffentliche IP ermittelt der Knoten zur
# Laufzeit (wire-rtc.sh -> lib/rtc-fleet.sh).
step "7/9 RTC-Verdrahtung (ENABLE_SFU + SFU_ANNOUNCED_IP + TURN/coturn)"
# DNS (Hetzner DNS, Zone audiomonastry.de) auf die neuen Knoten setzen (F6)
if TEST_SUBDOMAIN="$(dns_subdomain "$DOMAIN")"; then
  HETZNER_PRODUCTION_TOKEN="${HETZNER_PRODUCTION_TOKEN:-${HCLOUD_TOKEN:-}}" \
    python3 scripts/production/wire-dns.py --apply ${TEST_SUBDOMAIN:+--subdomain "$TEST_SUBDOMAIN"} \
    || echo "  ⚠ DNS-Aktualisierung fehlgeschlagen (pruefen!)"
else
  echo "  ⚠ $DOMAIN liegt nicht in der Zone audiomonastry.de - DNS bleibt unveraendert"
fi
# In der Testflotte gehoert auch die SFU-Adresse zur Subdomain (Caddyfile.sfu, wire-rtc.sh).
SFU_ENV=""
if [[ -n "$TEST_SUBDOMAIN" ]]; then
  SFU_ENV="SFU_PUBLIC_URL=https://sfu.$DOMAIN "
  ssh_host "$SFU_IP" "cd /opt/audiomonastry && sed -i '/^SFU_HOST=/d' .env && echo SFU_HOST=sfu.$DOMAIN >> .env"
fi
TURN_SECRET="${TURN_STATIC_AUTH_SECRET:-}"
if [[ -z "$TURN_SECRET" ]]; then
  TURN_SECRET="$(openssl rand -hex 32)"
  echo "  ⚠ TURN_STATIC_AUTH_SECRET war nicht gesetzt (.env.deploy/Umgebung) - fuer diesen"
  echo "    Flottenstart wurde EINES erzeugt und auf sfu-1 + app-1 verteilt (Wert wird nie"
  echo "    ausgegeben). Beim NAECHSTEN Start ohne gesetztes Secret rotiert es erneut und"
  echo "    laufende Clients verlieren den Relay: dauerhaft in .env.deploy ablegen."
fi
echo "  Secret: gesetzt (${#TURN_SECRET} Zeichen, wird nicht ausgegeben)"

# ssh mit stdin (das Secret laeuft ueber stdin, nicht ueber die Prozessliste).
ssh_host_stdin() {
  local host="$1"; shift
  ssh -i "$SSH_KEY" -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o BatchMode=yes "root@$host" "$@"
}

echo "  sfu-1: ENABLE_SFU=1 + SFU_ANNOUNCED_IP (oeffentliche IP zur Laufzeit) + coturn …"
printf '%s\n' "$TURN_SECRET" | ssh_host_stdin "$SFU_IP" \
  "cd /opt/audiomonastry && ${SFU_ENV}bash scripts/hetzner/wire-rtc.sh sfu --secret-stdin" \
  || echo "  ⚠ RTC-Verdrahtung auf sfu-1 fehlgeschlagen (pruefen!)"
ssh_host "$SFU_IP" "cd /opt/audiomonastry && docker compose -f docker-compose.hetzner.yml -f docker-compose.sfu.yml -f docker-compose.turn.yml up -d caddy audiomonastry coturn" \
  || echo "  ⚠ Compose-Start (inkl. coturn) auf sfu-1 fehlgeschlagen (pruefen!)"

echo "  app-1: SFU-Adresse + TURN_URLS in die .env, App neu hochfahren …"
printf '%s\n' "$TURN_SECRET" | ssh_host_stdin "$APP_IP" \
  "cd /opt/audiomonastry && ${SFU_ENV}SFU_PUBLIC_IP=$SFU_IP bash scripts/hetzner/wire-rtc.sh app --secret-stdin" \
  || echo "  ⚠ RTC-Verdrahtung auf app-1 fehlgeschlagen (pruefen!)"
# INFRA-HETZNER-017: caddy MUSS mit in die Service-Liste. Stand hier nur
# 'audiomonastry', wurde der TLS-Terminator auf app-1 nie erstellt - Schritt 9b
# fand dann keinen Container ("❌ Caddy-Container existiert nicht auf <app-ip>"),
# nichts lauschte auf 443, Cloudflare antwortete 521 und T2 wurde rot, obwohl
# App und Master healthy waren. sfu-1 und edge-1 nennen caddy laengst explizit;
# app-1 fehlte in dieser Liste. Die Reihenfolge ist unkritisch (compose loest
# depends_on selbst auf), caddy wird nach dem Zertifikats-Deploy gestartet.
ssh_host "$APP_IP" "cd /opt/audiomonastry && docker compose -f docker-compose.hetzner.yml up -d caddy audiomonastry" \
  || echo "  ⚠ App-Restart auf app-1 fehlgeschlagen (pruefen!)"
# Beleg direkt nach dem Start: die Antwort MUSS turn:-Eintraege enthalten.
echo "  Kontrolle /api/webrtc-config auf app-1 (erwartet: turn: + sfu.url):"
ssh_host "$APP_IP" "curl -fsS http://127.0.0.1:8080/api/webrtc-config" 2>/dev/null \
  | python3 -c 'import json,sys

try:
    data = json.load(sys.stdin)
except Exception as exc:
    print("    ⚠ Antwort nicht lesbar:", exc); raise SystemExit(0)
turn = data.get("turn") or {}
sfu = data.get("sfu") or {}
print("    turn.available=%s urls=%s" % (turn.get("available"), turn.get("urls")))
print("    sfu.ready=%s url=%s" % (sfu.get("ready"), sfu.get("url")))
if not turn.get("available"):
    print("    ⚠ Kein Relay aktiv - Grund:", turn.get("reason"))
if not sfu.get("ready"):
    print("    ⚠ Keine SFU-Adresse - Grund:", sfu.get("reason"))' \
  || echo "  ⚠ Kontrolle nicht moeglich (Antwort/curl auf app-1)"

# --- 7b. R2-Kaltstart-Sync (nicht-blockierend, parallel zum Container-Start) ---
# Supabase -> R2 (einmalig) -> Knoten-NVMe via aria2c -x16 -s16, SHA256-geprüft,
# presignierte URL ohne Keys auf dem Knoten. Läuft im Hintergrund, damit Container-Start nicht blockiert.
step "7b/9 R2-Medien-Kaltstart-Sync starten (nicht-blockierend)"
{
  echo "  Starte Medien-Sync (Supabase→R2→NVMe) in Hintergrund ..."
  ssh_host "$APP_IP" "cd /opt/audiomonastry && nohup bash scripts/hetzner/deliver-media.sh --via-r2 --no-start > /var/log/audiomonastry-media-sync.log 2>&1 &"
  echo "  Medien-Sync läuft asynchron, Log: /var/log/audiomonastry-media-sync.log"
} || echo "  ⚠ Medien-Sync konnte nicht gestartet werden"

# --- 8. Idle-Auto-Shutdown + Backup-Timer -------------------------------------
# PROD-P3-F9: Der Idle-Timer wird auf ALLEN Knoten installiert (Muster: der
# Watchdog unten). Die Kommandozeile des Installers hatte frueher ein stilles
# `2>/dev/null || true` - ein Fehlschlag war damit unsichtbar, obwohl ein Knoten
# ohne Timer die teuerste Fehlerart ist (er laeuft weiter, nichts schaltet ab).
# Jetzt nennt jeder Fehlschlag den Grund: der Installer bricht KLARTEXT ab, wenn
# auf dem Knoten kein Token erreichbar ist (dann waere der Timer strukturell
# blind); wer das bewusst will, setzt IDLE_ALLOW_TOKEN_LESS=1.
step "8/9 Idle-Auto-Shutdown installieren (spart Ressourcen; Kosten nur durch Löschen!)"
echo "  Idle-Shutdown-Timer auf allen Knoten installieren …"
IDLE_FEHLER=()
# GEMESSEN 2026-12-22: Jeder Knoten fragte nur seine EIGENE App. sfu-1 hat keine eigenen Nutzer und
# schaltete sich nach 30 Minuten ab, waehrend das Studio lief (Ton-Weg tot). Massgeblich ist app-1.
# Frist 24 h: Hetzner berechnet auch ausgeschaltete Server, und nach einer Pause fehlte sonst der Ton-Weg.
for ip in "$APP_IP" "$SFU_IP" "$MEDIA_IP" "$EDGE_IP"; do
  if [ "$ip" = "$APP_IP" ]; then
    ssh_host "$ip" 'bash /opt/audiomonastry/scripts/hetzner/install-idle-shutdown.sh'
  else
    ssh_host "$ip" "sed -i -E '/^[# ]*(IDLE_MINUTES|IDLE_CHECK_URL)=/d' /etc/audiomonastry/idle-check.env 2>/dev/null && printf 'IDLE_MINUTES=1440\nIDLE_CHECK_URL=$APP_URL/api/idle-signal\n' >> /etc/audiomonastry/idle-check.env; IDLE_MINUTES=1440 IDLE_CHECK_URL=$APP_URL/api/idle-signal bash /opt/audiomonastry/scripts/hetzner/install-idle-shutdown.sh"
  fi || echo "  ⚠ Idle-Timer konnte auf $ip nicht installiert werden (Grund oben; Einzelheiten: docs/OPS_RUNBOOK.md Abschnitt 2)."
done
# INFRA-HETZNER-025: Nachweis statt Zusage. Gemessen 2026-10-17 fehlte auf app-1
# die Unit KOMPLETT ("could not be found") und auf allen vier Knoten standen die
# Schwellen in /opt/audiomonastry/.env AUSKOMMENTIERT (#IDLE_SHUTDOWN_MINUTES=15,
# #IDLE_MINUTES=30) - der Auto-Stop waere still nie angelaufen (Betreiber-Kosten).
# Der Check prueft deshalb DREI Dinge: Unit vorhanden, Timer aktiv/enabled und die
# Schwellen aktiv (nicht auskommentiert). Jeder Fehlschlag ist ein ALARM.
echo "  Kontrolle des Idle-Shutdown-Timers (Unit vorhanden, Timer aktiv, Schwellen aktiv):"
for ip in "$APP_IP" "$SFU_IP" "$MEDIA_IP" "$EDGE_IP"; do
  if ssh_host "$ip" 'bash /opt/audiomonastry/scripts/hetzner/check-idle-shutdown.sh'; then
    echo "  ✓ $ip: Idle-Shutdown ist wirksam"
  else
    IDLE_FEHLER+=("$ip")
    echo "  ❌ ALARM (INFRA-HETZNER-025): Idle-Shutdown auf $ip NICHT wirksam -" >&2
    echo "     dieser Knoten schaltet sich NICHT ab, die Kosten laufen weiter (Grund oben)." >&2
  fi
done
# Nachweis statt Zusage: der Timer auf app-1 wird nachgelesen (der Installer
# legt ihn nur an - aktiv ist er erst, wenn systemd ihn fuehrt).
echo "  Kontrolle des Idle-Timers auf app-1:"
ssh_host "$APP_IP" 'systemctl list-timers audiomonastry-idle-shutdown.timer --no-pager' \
  || echo "  ⚠ Idle-Timer auf app-1 nicht abfragbar (Installation oben pruefen!)."

# INFRA-HETZNER-008: Das Backup lief bisher in KEINEM Flottenskript - nur die
# Server-Snapshots beim Stop (CLI) sicherten etwas. Der Timer laeuft auf app-1
# (dort liegt der Zustand: dist/public + Knoten-.env mit den Off-Site-Keys) und
# laeuft 15 min nach jedem Flotten-Start einmal sowie danach taeglich.
# Ohne Off-Site-Zugangsdaten meldet der Lauf das laut ins Log und sichert lokal
# weiter (Details: scripts/hetzner/systemd/backup-run.sh).
echo "  Backup-Timer auf app-1 installieren …"
ssh_host "$APP_IP" 'bash /opt/audiomonastry/scripts/hetzner/install-backup-timer.sh' \
  || echo "  ⚠ Backup-Timer konnte auf app-1 nicht installiert werden (prüfen!)."

# INFRA-HETZNER-005: Der Watchdog (auto-repair.sh) existierte, wurde aber von
# keinem Flottenskript installiert - ein Timer, den nie jemand aktiviert hat.
# Er laeuft jetzt auf ALLEN Knoten: Container-Health-Restart gilt ueberall,
# die App-/Caddy-Diagnose greift nur dort, wo die Container tatsaechlich laufen
# (der Watchdog prueft das selbst und ueberspringt sonst).
echo "  Auto-Repair-Watchdog auf allen Knoten installieren …"
for ip in "$APP_IP" "$SFU_IP" "$MEDIA_IP" "$EDGE_IP"; do
  ssh_host "$ip" 'bash /opt/audiomonastry/scripts/hetzner/install-auto-repair.sh' 2>/dev/null \
    || echo "  ⚠ Watchdog konnte auf $ip nicht installiert werden (prüfen!)."
done

# Lifecycle-Worker der GPUs: nur auf edge-1, eigene Datei, nie auf app-1. Die Quelle liegt
# ausserhalb des Repos, damit rsync_repo den Vast-Schluessel nicht auf alle Knoten kopiert.
LIFECYCLE_ENV_SOURCE="${LIFECYCLE_ENV_SOURCE:-$HOME/.audiomonastry-lifecycle.env}"
if [[ -s "$LIFECYCLE_ENV_SOURCE" ]]; then
  echo "  Lifecycle-Worker auf edge-1 installieren …"
  ssh_host_stdin "$EDGE_IP" 'install -d -m 700 /etc/audiomonastry-lifecycle && umask 077 && cat > /etc/audiomonastry-lifecycle/worker.env' < "$LIFECYCLE_ENV_SOURCE" \
    && ssh_host "$EDGE_IP" "bash /opt/audiomonastry/scripts/hetzner/install-vast-lifecycle-worker.sh $([[ "${LIFECYCLE_APPLY:-0}" == 1 ]] && echo --apply)" \
    || echo "  ⚠ Lifecycle-Worker laeuft NICHT auf edge-1 (Grund oben): ausgefallene GPU-Rollen werden nicht ersetzt."
else
  echo "  Lifecycle-Worker: uebersprungen ($LIFECYCLE_ENV_SOURCE fehlt, siehe docs/OPS_RUNBOOK.md)."
fi

# --- 9. Tests -----------------------------------------------------------------
step "9/9 Smoke-, Stress- und SFU-RTP-Echtpfad-Tests"
echo "  Smoke-Test $APP_URL …"
bash scripts/hetzner/smoke-test.sh "$APP_URL" || echo "  ⚠ Smoke-Test fehlgeschlagen (prüfen!)"
echo "  Stresstest gegen $APP_URL …"
BASE_URL="$APP_URL" node scripts/hetzner/stress-test.mjs || echo "  ⚠ Stresstest fehlgeschlagen (prüfen!)"
# GEMESSEN 2026-12-22: Der Stresstest loest absichtlich die Zugriffsbremse aus (429). Ohne Pause
# scheiterten SFU-Ticket und TLS-Pruefung daran und der Start meldete faelschlich "nicht erreichbar".
sleep "${STRESS_COOLDOWN_SECONDS:-70}"
echo "  SFU-RTP-Echtpfad gegen sfu-1 ($SFU_IP) …"
# INFRA-HETZNER-027: Der SFU-Handshake ist fail-closed. Der Studio-Token aus
# .env.deploy (oben mit set -a gesourced) wird explizit an den Runner gereicht;
# sfuRtpPageUrl() haengt ihn als ?token= an die Test-URL, die Testseite
# uebergibt ihn als auth:{token} im socket.io-Handshake.
# GEMESSEN 2026-10-20: die NAKTE IP (http://$SFU_IP) laeuft in den Caddy-308
# auf https und scheitert am Zertifikats-Mismatch (das ACME-Zertifikat gilt
# fuer sfu.audiomonastry.de, nicht fuer die IP) - der Test braucht die
# SFU-DOMAIN. Voraussetzung ist der SIGNALING_ALLOWED_ORIGINS-Eintrag fuer den
# Runner-Origin (http://127.0.0.1:8123, in .env.deploy + Override) und der
# DNS-Eintrag sfu.audiomonastry.de (wire-dns.py), sonst holt Caddy kein Zertifikat.
SIGNALING_URL="https://sfu.$DOMAIN"
STUDIO_ACCESS_TOKEN="${STUDIO_ACCESS_TOKEN:-}" BASE_URL="$SIGNALING_URL" node scripts/hetzner/sfu-rtp-run.mjs || echo "  ⚠ SFU-RTP-Test fehlgeschlagen (prüfen!)"

# --- 9b. TLS-Terminator: PRUEFEN, nicht annehmen (PROD-P0-F1) -------------------
# GEMESSEN AM 2026-09-24: der Start meldete stundenlang "bereit", waehrend auf
# app-1 Caddy in einer Absturzschleife lag (fehlendes Origin-Zertifikat). Nichts
# horte auf 80/443, Cloudflare antwortete 521/525 - die Instanz war oeffentlich
# unerreichbar, obwohl alle App-Container healthy waren. KEINE der bisherigen
# Pruefungen sah den TLS-Terminator an.
# Das Skript baut das noetige Caddy-Image, wenn es fehlt, und prueft dann:
# Container stabil (nicht "Restarting"), 443 lauscht, Ursprung 200, OEFFENTLICH 200.
# Das Ergebnis ist verbindlich: ohne gesunden Terminator gibt es kein "bereit".
step "9b/9 TLS-Terminator pruefen (Caddy, 443, Zertifikat, oeffentliche Erreichbarkeit)"
if APP_IP="$APP_IP" DOMAIN="$DOMAIN" bash scripts/hetzner/ensure-tls-terminator.sh; then
  TLS_TERMINATOR_OK=1
else
  TLS_TERMINATOR_OK=0
  echo
  echo "  ⚠ Der TLS-Terminator ist NICHT gesund - die Flotte laeuft, ist aber von aussen"
  echo "    nicht erreichbar. Die Ursache steht oben; die Reihenfolge zum Pruefen auch."
fi

# --- 9c: Medienports auf dem SFU-Knoten ---------------------------------------
# GEMESSEN AM 2026-09-24: der SFU-Echtpfadtest meldete 92 RTP-Pakete, und TROTZDEM
# war TURN von aussen nicht erreichbar. Der Grund ist eine Falle, die man von innen
# nicht sieht: mediasoup laeuft als Container mit veroeffentlichten Ports, und
# Docker setzt eigene iptables-Regeln VOR ufw - diese Ports sind deshalb auch bei
# geschlossenem ufw erreichbar. coturn laeuft dagegen im Netzwerkmodus host und
# unterliegt ufw direkt. Nur ein Blick in die Host-Firewall zeigt den Unterschied.
if [ -n "${SFU_IP:-}" ]; then
  step "9c/9 Medienports auf dem SFU-Knoten pruefen (ufw, TURN, Relay)"
  # Vorher stand hier `ssh "${SSH_OPTS[@]}"` - SSH_OPTS wird in diesem Skript
  # NIRGENDS gesetzt, und `set -u` brach den Lauf an dieser Stelle ab. Damit
  # erreichte kein Fehlerbericht mehr das Ende (u. a. der Idle-Alarm aus -025).
  if ssh_host "$SFU_IP" "bash -s" < scripts/hetzner/check-media-ports.sh; then
    echo "  ✓ Medienports in Ordnung."
  else
    echo
    echo "  ⚠ Auf dem SFU-Knoten ist mindestens ein Medienport auf dem HOST gesperrt."
    echo "    Die Flotte laeuft und der Medienpfad kann trotzdem gehen - TURN faellt"
    echo "    aber still aus, und nur Clients hinter strengem NAT merken es."
    echo "    Dauerhaft beheben: scripts/hetzner/cloud-init.yaml (Abschnitt runcmd)."
  fi
fi

# --- Fertig -------------------------------------------------------------------
echo
echo "=============================================================="
if [ "${TLS_TERMINATOR_OK:-0}" = "1" ]; then
  echo "✅ audioMONASTRY-Flotte ist bereit (TLS-Terminator geprueft, oeffentlich erreichbar):"
else
  echo "⚠️  audioMONASTRY-Flotte LAEUFT, ist aber NICHT oeffentlich erreichbar:"
  echo "    Der TLS-Terminator ist nicht gesund (siehe Schritt 9b). Die App-Container"
  echo "    sind in Ordnung - der Fehler liegt davor (Caddy, Zertifikat, DNS, Worker)."
fi
echo "   (Hinweis: dieser Abschluss hing frueher an KEINER Pruefung - deshalb meldete"
echo "    der Start 'bereit', waehrend die Instanz unerreichbar war.)"
echo "   App:      $APP_URL"
echo "   SFU:      http://$SFU_IP   (RTP 40000–40099, Signalisierung /sfu-signaling)"
echo "   TURN:     turn:$SFU_IP:3478 (udp+tcp), Relay-Ports ${RTC_TURN_MIN_PORT}-${RTC_TURN_MAX_PORT}"
echo "   RTC-Check: curl -s https://$DOMAIN/api/webrtc-config | python3 -m json.tool   (turn: + sfu.url)"
# INFRA-HETZNER-006/007: Grafana ist nur auf 127.0.0.1 des edge-Knotens
# veroeffentlicht (keine 3000er-Firewall-Regel, kein oeffentlicher Port) -
# der Zugriff laeuft ueber einen SSH-Tunnel.
echo "   Grafana:  ssh -L 3000:127.0.0.1:3000 root@$EDGE_IP  ->  http://127.0.0.1:3000"
echo "   Media:    http://$MEDIA_IP   (R2-Sync-Worker + Audio-Streaming-Cache)"
echo "=============================================================="

# INFRA-HETZNER-025: Ein Knoten ohne wirksamen Idle-Shutdown ist ein
# KOSTEN-Befund (Server laufen weiter, nichts schaltet ab), kein Schoenheitsfehler.
# Der Lauf endet deshalb nicht mit 0, sondern mit einem lauten Alarm.
if [[ ${#IDLE_FEHLER[@]} -gt 0 ]]; then
  echo
  echo "❌ ALARM (INFRA-HETZNER-025): Idle-Shutdown NICHT wirksam auf: ${IDLE_FEHLER[*]}"
  echo "   Diese Knoten schalten sich NICHT ab - die Kosten laufen weiter."
  echo "   Nachziehen: ssh root@<ip> 'bash /opt/audiomonastry/scripts/hetzner/install-idle-shutdown.sh'"
  echo "   Nachweis:   ssh root@<ip> 'bash /opt/audiomonastry/scripts/hetzner/check-idle-shutdown.sh'"
  exit 2
fi

if command -v xdg-open >/dev/null 2>&1 && [[ -n "${DISPLAY:-}" ]]; then
  echo "Öffne $APP_URL im Browser …"
  xdg-open "$APP_URL" >/dev/null 2>&1 || true
else
  echo "Bitte im Browser öffnen: $APP_URL"
fi

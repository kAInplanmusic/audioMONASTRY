# vasttodo.md – Vast-GPU-Flotte: konsolidierter Plan

Stand: 29.11.2026 · Grundlage: Repo `kAInplanmusic/audioMONASTRY`, `main` @ `52ec5cc` (28.11.2026), nur gelesen. Es wurde nichts gemietet, kein Vast-Konto abgefragt (kein API-Key in dieser Umgebung).

**Status dieses Dokuments:** Arbeitsplan, kein Abnahmebeleg. Jede Zahl nennt ihre Quelle. Was nicht belegt ist, steht als „offen“ da.

---

## 0. Zusammenführung: Was wurde verglichen

Drei Meinungen, die dritte besteht aus zwei Teilen:

- **M1 – 4-Pod-Kalkulation:** 8 Rollen auf 4 Instanzen (Brain-Core, Studio+Ears, Audio-Gen, Visuals), Host-RAM-Swap, Ziel 2,10–3,02 €/h.
- **M2 – Änderungsliste „Fleet Manager“:** Fortschritt neu definieren (BUILD / GPU / APP), dynamisches GPU-Ranking, zentraler Fleet Manager, Modell-Registry, Healthchecks, Teststrategie, Phasenplan.
- **M3 – Schwachstellenliste:** Lazy-Start statt Alles-oder-Nichts-Gate, Konsolidierung, Network Volumes, Degraded Mode, CPU-Fallback trennen, studio-Whitelist entschlacken.
- **M4 – Blockerliste (Teil von M3):** Vast-Key, Guthaben, CPU-Fallback aus, vis entkoppeln, Staged Rollout, Retry, Healthcheck, Definition-of-Done statt Prozentwert.

Ergebnis in einem Satz: **Architektur (8 Rollen) vorerst behalten, Betriebslogik umbauen, Fortschritt nur noch per Definition-of-Done messen, Konsolidierung verworfen (29.11.), vorher: nach Messung entscheiden.** Begründung je Vorschlag in Abschnitt 2.

---

## 1. Ausgangslage mit Evidenz

| # | Befund | Quelle |
|---|---|---|
| E1 | Konfiguration steht auf `PLANNED_NOT_GPU_VERIFIED`. Acht Rollen, 22 Modell-IDs (seit S1-U 21), sieben Images (voice und music teilen eins). | `deploy/gpu/pod-fleet.json` (`deploymentStatus`) |
| E2 | Ein gemeinsamer 8-Rollen-Lauf ist nie bestanden. Letzter echter Lauf 18.11.: 4 von 8 bereit (audio-brain, ears, song, vis). | `docs/FLEET_INTERFACES_AND_GATES.md` §4b |
| E3 | Nicht bereit am 18.11.: brain (kein C-Compiler für Triton), voice (kein C-Compiler für Inductor), studio (`/opt/sonic-venv` fehlte), music (Container nach 29 min nicht gestartet). Korrekturen sind im Image-Build #19, **live nicht erprobt**. | ebd. §4b, `docs/GOLDEN_MASTER_STARTUP_PLAN.md` §2e |
| E4 | Brain-Ursache 18.11. belegt: `brotli < 1.2.0` zusammen mit `httpx2`/`huggingface-hub` ergibt `TypeError` bei jedem Hub-Download mit Content-Encoding br. | `GOLDEN_MASTER_STARTUP_PLAN.md` §2d |
| E5 | Vast-Konto stand am 19.11. im Minus (Guthaben 0, −0,28 $), Mieten gesperrt. Aktueller Kontostand unbekannt. | `GOLDEN_MASTER_STARTUP_PLAN.md` §2e |
| E6 | Der Vast-Key liegt nicht auf dem App-Server. `fleetAutostop.ts` und `fleetWake.ts` brechen ohne Key mit Fehler ab. | `FLEET_INTERFACES_AND_GATES.md` I11; `fleetAutostop.ts:231,254` |
| E7 | vis ist nicht in die App verdrahtet (kein Aufruf an den Pod). Die App nutzt ihre eigene Pipeline (VisualMONK). | `FLEET_INTERFACES_AND_GATES.md` I10 |
| E8 | Pseudo-GPU-CPU-Fallback (27.11.): Im Modus `pseudo-gpu` meldet `isRoleAllowed` alle Rollen als erlaubt, `VastProvider.available` ist `false`, Vast-Aufrufe werden still unterdrückt. | `aiGate.ts:186-210`, `vastProvider.ts`, Commit `5ec5e42` |
| E9 | **Die Build-/QA-Workflows wurden am 21.11. gelöscht:** `vast-fleet-images.yml`, `vast-http-fleet-qa.yml`, `vast-eight-preflight.yml`, `vast-image-metadata.yml`. Unter `.github/workflows/` liegen nur noch ci, deep-audit, live-stress, nightly, production-deploy, release-output, sonarcloud, spatial-monk. | Commit `9a1a881` (`git show --stat`) |
| E10 | Kosten real: 8 Verträge beobachtet 6,0557 €/h und 5,6273 €/h inkl. Disk, Steuer- und Reserveannahme (12.11.). Preflight-Summe 7,181 €/h vor Reserve (11.11.). | `docs/VAST_MIGRATION_STATUS_2026-11-11.md`, `docs/VAST_EIGHT_ROLE_TEST_PLAN_2026-11-11.md` |
| E11 | Kaltstart ist von Image-Pull und Gewichten bestimmt, nicht von Modellgröße allein. Pull 45 s bis über 8 min bei verschiedenen Hosts. Gemeldete Bandbreite sagt es nicht voraus (4928 Mbit/s: über 8 min; ca. 900 Mbit/s: 201 s). Gewichte: 13,5 GB in 120 s; music-Gewichte allein 556 s. | `GOLDEN_MASTER_STARTUP_PLAN.md` B1–B3, §2b |
| E12 | Zweit-Host (Hedge) war in 4 von 7 Fällen schneller. Standard AUS, nicht live erprobt. | `GOLDEN_MASTER_STARTUP_PLAN.md` §2b; `docs/FLEET_EVIDENCE.md` |
| E13 | Der Messweg aus der Cloud-Sandbox zu Pods ist wegen Proxy-TLS-Block ungültig. Gemessen wird von Hetzner oder GitHub Actions aus. | `GOLDEN_MASTER_STARTUP_PLAN.md` B4/B5 |
| E14 | Einzel-GPU-Nachweise der Modelle liegen nur von Runpod (A40 u. a.), 22/22 am 11.11. Auf Vast mit den aktuellen Images gibt es keine Inferenz-Nachweise. | `docs/FLEET_READINESS_WORKLOG_2026-11-11.md` |
| E15 | studio hat nur 2 Europa-Kandidaten (RTX PRO 6000 S/WS), die übrigen Rollen 6 bis 51. | `docs/VAST_EIGHT_ROLE_TEST_PLAN_2026-11-11.md` |

---

## 2. Bewertung der Vorschläge (übernehmen / anpassen / verwerfen)

### 2.1 Von 8 auf 4 Instanzen konsolidieren (M1, M3) → **verworfen (Betreiber, 29.11.)**

Gegen eine sofortige Umstellung:

- **Kostenargument trägt nicht.** M1/M3 rechnen 8 × ~1,15 € = 9,20 €/h und „Limit verletzt“. Beobachtet wurden 5,63–6,06 €/h (E10), also unter dem 8-€/h-Deckel. Der Spareffekt (6 → ca. 2,6–3,8 €/h) ist kleiner als behauptet und beruht auf nicht belegten Preisen (A40 0,55–0,70 €/h; Preflight 11.11. weist A40 mit 0,828 €/h inkl. Disk und Steuerannahme aus).
- **VRAM-Spielraum für brain ist zu knapp.** Ein Brain-Lauf auf A40 (48 GB) scheiterte mit CUDA-OOM beim Profiling (768 MiB gefordert, 668 MiB frei; Runpod-Lauf 42980967894). Erst `max_num_seqs=1` und `max_num_batched_tokens=1024` lösten es. Zusätzlich qwen3-4b auf dieselbe Karte zu legen, ist ungemessen riskant. Das Profil verlangt für brain 47 GiB inkl. Reserven.
- **Latenz:** audio-brain ist als `latencyPriority: high` markiert (Executor für DAW-Befehle). Ein gemeinsamer Prozess mit dem 27B-Modell kann das verschlechtern.
- **Vertragsänderung:** Die Runtime startet mit `AI_RESIDENT_ONLY=1`, `/ready` verlangt alle Modelle geladen (`pod_start.py`, `FLEET_READINESS_WORKLOG`). Mehrere Rollen pro Pod oder ein RAM-Swap ändern Image-Recipe, Readiness-Vertrag und Attestierung. Das sind Eingriffe in die Pins („kein stiller Modellwechsel“).
- **M1-Größenangaben sind unbelegt.** M1 summiert 156 GB; das Repo-Profil verlangt 305 GiB VRAM inkl. Sicherheitsmargen und Reserven (brain 47, ears 42, voice 45, music 33, studio 76, audio-brain 19, song 23, vis 20; nach S1-U studio 72, Summe 301).

Was an M1 trotzdem richtig ist: Weniger Pods heißt weniger Image-Pulls (E11) und weniger Einzelpunkte. Es gibt zwei naheliegende Testkandidaten (siehe Phase 4): **voice + music** (teilen Image und `acestep-v15-shared`) und **studio ohne Dauerresidenz** (2.6).

### 2.2 Lazy-/On-Demand-Start statt Alles-oder-Nichts (M3) → **übernehmen, mit Tiers**

- Der Mechanismus existiert: `startTrigger` kennt `always | aiGeneration | stemMONK`, `fleetWake` hat Lazy-Wake je Pod (`podStartTriggers.ts`). Der Betreiber hat am 17.11. alle acht auf `always` gestellt.
- Gegenargument gegen reines Lazy: Gemessene Kaltstarts sind lang (voice-Pull 548 s, music bereit nach 19,6 min auf dem Zweit-Host; E11/§2b). Ein On-Demand-Start von music/voice/studio hieße 10–20 min Wartezeit im UI.
- Deshalb **Tiers statt Alles-oder-Nichts** (Abschnitt 3). Der Kostenvorteil ist belegbar: Tier 0/1 (brain + ears + audio-brain) = 0,828 + 0,828 + 0,464 = **2,12 €/h** gegenüber 7,18 €/h für alle acht (Preflight 11.11., Europa, vor Reserve; Preise sind Momentaufnahmen).

### 2.3 Zeitgate pro Rolle differenzieren (M3, M4) → **übernehmen, Test-Gate von Betriebsregel trennen**

- Das Repo hat bereits rollenbezogene Transferfristen (`transfer_deadline_minutes(role)` in `scripts/vast_transfer_budget.py`) und eine 15-min-Regel mit +15 min Grace für genau eine Rolle (`deploy/gpu-provider.json`: `coldStartTargetMinutes 15`, `coldStartGraceMinutes 15`, `maxTestMinutes 32`).
- Bestätigt: Ein explizites Readiness-`failed` oder ≥ 2 verspätete Rollen beenden den ganzen Lauf mit Cleanup (`wait_ready` in `scripts/vast-pods.py`, Urteile `abort_multiple`/`abort_hard`). Für **Testläufe** ist das als Kostenwächter richtig. Für den **Betrieb** darf eine Rolle den Rest nicht mitreißen.
- Umsetzung: zwei Regelsätze. Test-Gate bleibt hart (Kosten). Betriebs-Gate arbeitet je Rolle unabhängig mit eigenem Timeout und Retry (2.9).

### 2.4 Network Volumes statt R2-Downloads (M3) → **verwerfen**

- Vast-Volumes sind **maschinengebunden**: physisch an die Maschine gebunden, nicht verschiebbar, nur an Instanzen derselben Maschine anhängbar; getrennte Abrechnung (https://docs.vast.ai/volumes, https://docs.vast.ai/guides/instances/storage/types). Vast ist ein Marktplatz: ob genau diese Maschine zum Startzeitpunkt frei ist, ist nicht garantiert. Runpod-Network-Volumes lösen das, Vast nicht.
- Der Engpass ist laut Messung oft der **Image-Pull** (E11), den ein Gewichts-Volume nicht beschleunigt.
- Kostenreferenz: 1.280 GB lokale Disks über 8 Rollen ≈ 362 €/Monat (hochgerechnet, `docs/VAST_ON_DEMAND_BETRIEB_2026-11-12.md`). Gestoppte Disks kosten weiter.
- Stattdessen (belegt bzw. im Repo vorhanden): Hedge-Hosts (E12), Host-Messwerte (`host-observations.jsonl`) zur Hostwahl nach Messung statt nach gemeldeter Bandbreite, Image-Größen reduzieren (komprimiert zusammen ca. 51 GB, `VAST_ON_DEMAND_BETRIEB`), späte Ersatzmiete nach 6 min ohne Container (`VAST_LATE_HEDGE_SECONDS`).

### 2.5 Degraded Mode je Rolle (M3, M2) → **übernehmen**

- Ansatz im Code vorhanden: `VastProvider.available` prüft je Rolle URL und Token (`vastProvider.ts`). Es fehlt die Kette bis zum UI (Buttons „Offline“, Zustände wie in M2 §7) und ein Orchestrator, der Rollen unabhängig meldet.
- Ein ausgefallenes studio darf Mastering/Stems sperren, aber nicht ears, audio-brain, brain.

### 2.6 studio-Whitelist entschlacken, Modelle nicht dauerhaft resident (M3, M1) → **als Experiment übernehmen**

- Warum 76 GiB (vor S1-U, jetzt 72; Test `test_vast_fleet_plan.py`): Das Profil addiert alle sechs resident geladenen Modelle plus Reserve 12 und Marge 8 GB (`pod-fleet.json`, studio). Das ist ein Residenz-Bedarf, kein Einzelbedarf.
- Hinweis für Machbarkeit: Die Runpod-Einzeltests für studio-Modelle liefen auf 48-GB-A40-Karten, z. B. BS-RoFormer-SW (Peak 1.913.979.392 B, 13,1 s inkl. Laden) und SonicMaster (Läufe 43038786137, 43035829050).
- Gegenseite: SonicMaster läuft als persistenter isolierter Prozess mit eigenem venv; ein Swap über Prozessgrenzen ist nicht trivial. Außerdem ändert es den Readiness-Vertrag (`residentOnly`).
- Nutzen: Poolerweiterung von 2 auf viele Karten (E15). Das ist der größte belegbare Verfügbarkeitsgewinn. Aber erst nach Phase 1.

### 2.12 UniverSR und mel-roformer-dereverb auf studio (Betreiberfrage 29.11.) → **UniverSR streichen, Dereverb optional verschieben**

- UniverSR akzeptiert nur 8/12/16/24 kHz Eingang und liefert 48 kHz (`handlers_fleet2026.py`, `universr_enhance`); bei 44,1/48 kHz lehnt der Handler ab. Für hochwertige FLAC-Dateien ist er unbrauchbar (derselbe Fehler stoppte vis am 12.11.). Gewichte nur ca. 0,23 GB, GPU-only. Im App-Code nur Routing/Konfiguration, kein Plugin-Aufruf gefunden (nur per Suche geprüft).
- mel-roformer-dereverb entfernt Hall (erzeugt keinen); der Hall-Effekt der App kommt aus eigener DSP (`partitionedConvolver.ts`). Gewichte ca. 0,91 GB, könnte bei ears oder voice mitlaufen. Kein Plugin-Aufruf gefunden.
- Wirkung auf studio: gering. Die Residenzgrenze (76, jetzt 72 GiB) entsteht überwiegend durch SonicMaster (ca. 11,4 GB Gewichte), BS-RoFormer, MVSep, BVE. Gemessene VRAM-Werte fehlen. Den eigentlichen Hebel bietet Experiment 4.3.
- Korrektur 29.11. nach Codeprüfung: `mel-roformer-dereverb` ist **nicht** unbenutzt. `handlers_stems.py` ruft es auf Wunsch (`payload.dereverb`) in der Stem-Trennung auf. Es bleibt deshalb auf studio. Nur UniverSR entfällt: 22 → 21 IDs (Pin-/Manifeständerung = Betreiberfreigabe, daher als offene Entscheidung in Abschnitt 6, Punkt 8).

### 2.7 CPU-Fallback und Vast-Key trennen (M3, M4) → **übernehmen**

- E8: Der Fallback unterdrückt Vast-Aufrufe global. Pro Rolle ein Schalter `local-cpu | vast-ondemand | vast-warm` statt eines globalen Modus.
- **Wichtige Präzisierung zu M4:** `/ready` bezeichnet den Pod-Endpunkt. Dort gibt es keinen CPU-Fallback. Gemeint sein muss der **App-seitige Fleet-Status**. Er muss bei aktivem Fallback `degraded` melden und darf nie als GPU-Integration zählen.
- Offen: Standardwert des Modus (`defaultAiOperatingMode()`) wurde nicht ausgelesen. In Phase 0 prüfen.
- Key: Den Vast-Key **nicht** auf den App-Server legen (größere Angriffsfläche). Besser ein isolierter Lifecycle-Worker, der Start, Wake, Idle-Löschung und Aufräumen hält. Ansätze existieren: `scripts/fleet-idle-teardown.py`, `fleet-teardown.py`, `fleet_manager.py`, getrennter Watchdog mit 30-min-Karenz (`docs/AI_FLEET_STARTPLAN.md`). Inhalt von `fleet_manager.py` wurde nicht geprüft.

### 2.8 Prozentraster ersetzen (M2, M4) → **übernehmen, sofort**

- Mein früherer Wert „≈ 74 %“ war ein selbst gewähltes Raster und suggeriert zu viel (kein gemeinsamer Lauf, `PLANNED_NOT_GPU_VERIFIED`). **Zurückgezogen.** Ersatz: Definition-of-Done-Matrix (Abschnitt 5). Prozent höchstens abgeleitet, nie führend.

### 2.9 Retry, Ersatz-GPU, Healthcheck (M2, M4) → **übernehmen, Lücken präzise**

Im Repo vorhanden: bis zu 2 Wiederholungen bei `no_such_ask` (Geister-Angebote), Host-Sperrliste (7 Tage), optionaler Zweit-Host, späte Ersatzmiete nach 6 min ohne gestarteten Container.
Fehlt (nach Code-Lektüre von `vast-pods.py`, nicht belegt als vorhanden): destroy + Neumiete nach `/ready`-Fehler, periodischer Healthcheck (30–60 s) mit Ersatzbeschaffung im Betrieb, Backoff mit Fehlerdiagnose.

### 2.10 2-€/h-Cap pro GPU (M4: „schließt A100/PRO 6000 aus“) → **nicht der Engpass, Cap beibehalten**

- Evidenz: RTX PRO 6000 S 1,755 €/h im Plan (unter 2 €/h); A100 PCIe 80 GiB und PRO 6000 WS je 0,9488 €/h in der Unter-1-€-Abfrage vom 12.11. (`docs/VAST_GPU_ALTERNATIVEN_UNTER_1EUR_2026-11-12.md`). Der Engpass ist die **Menge verfügbarer Hosts** (E15), nicht der Preis.
- Aktion: Cap nicht anheben. Phase 0 plant mit `scripts/vast-fleet-plan.py` neu (rein lesend), um zu sehen, ob sich das geändert hat.

### 2.11 Weitere Punkte

- **Staged Rollout statt Big Bang (M4)** → übernehmen (Phase 1). Der Mechanismus `VAST_ONLY_ROLES` existiert.
- **Start-Inferenz als hartes Gate (M4)** → übernehmen. Das Repo prüft bereits Start-Inferenz in `/ready`; Gate soll im Deploy-Prozess verbindlich werden.
- **Dynamisches GPU-Ranking (M2)** → teilweise vorhanden (`gpuPriority`, Preis-/Transferrangfolge, `fresh_offer`). Neu: Startzeit-Erwartung aus `host-observations.jsonl`. Niedrige Priorität.
- **Modell-Registry (M2)** → weitgehend vorhanden: `model_manifest.json` (22 Einträge, Revisionen, Gewichte), `deploy/vast/images.json`, `image-attestation.json`. Lücke: Inferenztest je Modell als Feld.
- **Idle je Rolle (M2)** → übernehmen in Phase 4. Aktuell 30 min pauschal.
- **Alle Rollen in App, Endpunkte dynamisch (M2)** → übernehmen. Aktuell setzt `VAST_POD_URL_<ROLLE>` feste Adressen (I1).
- **Keine neuen Modelle/Rollen vorerst (M2)** → übernehmen.

---

### 2.13 Vorschlag „vis als AI-VJ mit großer GPU“ (Prüfung 29.11.) → **teils überholt, Rest als Phase V**

Der Vorschlag geht davon aus, dass vis nur „abfilmt“ und eine kleine Karte (RTX 3060) reicht. Gegen den Repo-Stand:

| Behauptung | Befund | Quelle |
|---|---|---|
| vis ist nur ein Encoder | Falsch für den Ist-Stand. vis ist ein Live-Renderer: Chromium + ffmpeg, 25 Shader-Effekte, Medien-Effektstufe, API `/visual/session|features|effects|stream` | `docs/VIS_RENDERER_PLAN.md` |
| Kleine Karte crasht an VFX/VRAM | Nicht belegt. Rendern ist billig (1080p-Frame 26 ms ohne, 27–32 ms mit Effekten, GPU-Seite je Frame < 1 ms). Engpass war JPEG-Kodierung und Playwright-Overhead, nicht VRAM. VRAM-Spitze und Auslastung wurden **nicht** gemessen. Eine 3060 ist ungemessen, 12 GB sind unbelegt | `docs/VIS_GPU_MESSUNG.md` |
| Zu schwach für 24–30 fps | Nach Umbau (Rohframe-Pfad, eigener CDP-Treiber) auf RTX 4090 mit NVENC: 1080p@30 29,4 fps, 1440p@30 28,9 fps, `stop()` unter 0,6 s | `VIS_GPU_MESSUNG.md` (zehn Läufe) |
| Karte wählen: 4090/L40S/6000 Ada, A40/A6000 meiden | 4090 ist die gemessene Karte und Erstwahl im Profil. A40, L40, 5090, A6000, 6000 Ada stehen als Alternativen, **ungemessen**. Wichtiger als der Kartentyp ist der Host: NVENC fehlte bei 3 von 4 getesteten 4090-Hosts (Fallback `libx264`, dann 13–14 fps) | `VIS_GPU_MESSUNG.md`, `pod-fleet.json` (`visPod`) |
| AI-Regie mit Embeddings (CLIP/SigLIP) live auf vis | Der Regisseur ist bewusst **kein** KI-Modell, sondern deterministischer Code im Browser (Beat-Sync braucht Frame-Timing, eine Remote-Instanz brächte Latenz und Kosten). Das Pool-Manifest trägt schon Stimmung und Energie je Clip. Ein Vision-Modell ist nicht im 22er-Manifest und wäre eine Modellfreigabe | `src/visuals/visualDirector.ts`, `poolManifest.ts` |
| Diffusion/ControlNet/Style-Transfer live | Würde Modelle brauchen, die nicht in der Flotte sind. FLUX/Wan wurden bewusst entfernt, „keine Wiederherstellung“ | `docs/AI_FLEET_STARTPLAN.md` (Runde 4) |
| Dual-NVENC/AV1 nötig | Ein H.264-Strom reicht, 1 NVENC-Engine genügt laut Profilkommentar | `pod-fleet.json` (`$commentVisGpu`) |
| Offline vorbereiten (Tags, Manifest, Videoformat) | Richtig und kostenlos. Teilweise vorhanden (Pool-Manifest, Clip-Varianten), Vorladen der nächsten Szene und HAP-Format sind nicht belegt | siehe Phase V |
| 4-Pod-Plan 2,9–3,5 €/h | Gehört zu M1 und ist nicht übernommen (2.1) | – |

### 2.14 Zweite 4-Pod-Fassung (Prüfung 29.11.) → **verworfen, nur Einzelteile übernommen**

Dieselbe Idee wie 2.1, jetzt mit Rechnung und drei Repo-Schritten. Gegen den Ist-Stand:

| Punkt | Befund | Quelle |
|---|---|---|
| Schritt 1: „8 Einzel-Images zu 4 Kombi-Images“ | Es gibt **ein** Image-Repo (`audiomonastry-ai-runtime-vast`), die Rolle kommt per `AI_ROLE`. voice und music nutzen schon **denselben Digest**. Ein Kombi-Image brächte nur bei Rollen mit verschiedenem Digest etwas | `deploy/vast/images.json`, `app.py` (`AI_ROLE`) |
| „Ein FastAPI-Wrapper routet /brain/*, /audio-brain/*“ | Nicht passend: brain und audio-brain laufen über vLLM (`modelService: vllm`), nicht als Handler im selben Prozess. Zwei Rollen in einem Pod hieße zwei vLLM-Server mit geteiltem VRAM. Rollen-Routing in einem Prozess gibt es nicht, `AI_ROLE` leer ist der Legacy-Modus „alle Modelle“ | `pod-fleet.json`, `app.py` |
| Schritt 2: neuer „ModelSlotManager“, ca. 60 Zeilen | Der Kern existiert: `ModelManager` mit LRU-Eviction, exklusiven VRAM-Gruppen und Resident-Modus. Er **entlädt**; ein Verschieben in den Host-RAM habe ich dort nicht gefunden. Das ist die eigentliche Lücke und größer als 60 Zeilen (Pinned-Memory, Fehlerpfade, Readiness) | `services/audiomonastry-ai-runtime/model_manager.py` |
| „Wechsel in unter 1,5 s“ | Rechnerisch plausibel für ca. 14 GB über PCIe, **nicht gemessen**. Dazu kommen Initialisierung, SonicMaster-Isolation und RAM-Bedarf (studio verlangt schon 88 GB RAM) | siehe 2.6 |
| Schritt 3: Gate 5–8 min für Pod 1+2 | Nicht haltbar. Gemessen: Pull 45 s bis über 8 min, voice-Pull 548 s, music-Gewichte allein 556 s; brain hat allein ca. 28 GB Gewichte. Repo-Gate: 15 min (+15 Grace für eine Rolle) | E11, `gpu-provider.json` |
| „Pod 3 und 4 erst auf Klick“ | Richtig als Tier-Idee (2.2), aber der erste Klick wartet dann 10–20 min | 2.2 |
| „Kein User rendert gleichzeitig song, music, voice“ | Betreiber 29.11.: Vier Nutzer arbeiten parallel, aber jedes Plugin samt Modell ist nur einmal belegbar (außer aiMONK). Das passt zu `concurrency 1` je Rolle. Entscheidend ist die Belegungslogik (4.8) | `pod-fleet.json` |
| Zahlen im Papier | Intern uneinig: Tabelle 2,10–3,02 €/h, Text 2,60 €/h, 4 h „7,50–9,50 €“ (4 × 2,60 = 10,40). „156 GB“ ist die Kartensumme, nicht der Bedarf (Profil: 305 GiB inkl. Reserven). A40 mit 0,55–0,70 €/h widerspricht 0,828 €/h im Preflight. Richtig: brain braucht FP8-fähige Karten (Ada/Blackwell), A40 fällt raus, passt zur Repo-Liste | E10, `pod-fleet.json` |

Entscheidung 29.11.: Es bleibt bei 8 Rollen. Übernommen aus dem Papier: rollenweises Gate, Tiers, Queue-Test für vier Nutzer (4.8) und der RAM-Cache nur als Hilfe für studio (4.6, 4.7 gehören zu 4.3). Verworfen: Kombi-Images, Routing-Wrapper, Gate 5–8 min, Zusammenlegen von Rollen.

## 3. Zielbild (nach Phase 3)

**Tier 0 – sofort bei Session-Start:** audio-brain, ears. Kaltstart belegt 6–10 min (audio-brain), ears `/ready` 13–22 s nach Messbeginn.
**Tier 1 – bei Session-Start, nicht blockierend:** brain (Kaltstart unbelegt, vLLM + 39 GB Payload).
**Tier 2 – On-Demand, UI zeigt „Wecke GPU…“ mit Zeitschätzung:** studio, music, voice, song, vis. Auslöser: Plugin öffnen/triggern, optional Vorwärmen bei Hover.
**Fleet Manager / Lifecycle-Worker** (einzige Stelle mit Vast-Key): Angebote bewerten, mieten, Gewichte/Readiness prüfen, Endpunkte registrieren, Health, Ersatz, Idle-Löschung, Protokoll. Die App fragt eine Funktion an und kennt keine GPU-Typen.
**App:** Zustände je Rolle: Modell nicht verfügbar · GPU nicht verfügbar · Instanz startet · Modell lädt · bereit · Inferenz läuft · Inferenz fehlgeschlagen.
**Routing je Rolle:** `local-cpu | vast-ondemand | vast-warm`, Fallback nie als GPU-Erfolg gewertet.

Kostenrahmen (Preflight-Preise, nur Richtwerte): Tier 0/1 ≈ 2,12 €/h, alle acht ≈ 7,18 €/h vor Reserve 0,40 €/h; harte Obergrenze unverändert 8 €/h (`deploy/gpu-provider.json`), Betriebsziel 5–7,5 €/h.

---

## 4. Phasenplan

Legende: **[B]** Betreiber, **[A]** Agent/Repo. „Akzeptanz“ ist das, was belegt sein muss, bevor der Haken gesetzt wird.

### Phase 0 – Blocker und Ist-Aufnahme (zuerst, ohne GPU-Kosten wo möglich)

- [ ] **0.1 [B] Vast-Guthaben prüfen/aufladen.** Richtwert ≥ 10 €, Empfehlung 15 € (`GOLDEN_MASTER_STARTUP_PLAN` §2e). Akzeptanz: `vast-pods.py preflight` meldet positives Guthaben.
- [x] **0.2 [A] Image-Workflows klären (E9) – erledigt 29.11.:** die vier Vast-Workflows wurden byte-identisch aus `9a1a881^` wiederhergestellt (Commit `e7adb8a`, nach `main` gepusht). Ursprüngliche Aufgabe: `vast-fleet-images.yml`, `vast-http-fleet-qa.yml`, `vast-eight-preflight.yml`, `vast-image-metadata.yml` wurden am 21.11. gelöscht (Commit `9a1a881`). Entscheiden: wiederherstellen (mit `build-contract.json`, Attestierung) oder lokalen/anderen Build-Weg dokumentieren. Akzeptanz: ein Image-Rebuild ist reproduzierbar auslösbar und schreibt `images.json`/`image-attestation.json`.
- [ ] **0.3 [A] Ist-Inventur read-only:** `python3 scripts/gpu-lifecycle-preflight.py --check-r2`, `python3 scripts/gpu-pods.py status`, `python3 scripts/vast-fleet-plan.py --region global`. Akzeptanz: Datei mit aktuellen Angeboten/Preisen, 0 Instanzen bestätigt.
- [ ] **0.4 [A] CPU-Fallback absichern:** Standardmodus ermitteln; App-Fleet-Status meldet `degraded`; Fallback zählt nie als GPU-Erfolg; Test dafür (`tests/`). Akzeptanz: Test schlägt fehl, wenn `pseudo-gpu` „ready“ liefert.
- [ ] **0.5 [A] Key-Konzept entscheiden:** Lifecycle-Worker mit Vast-Key statt Key auf App-Server (2.7). Akzeptanz: Entscheidung dokumentiert, Berechtigungsumfang beschrieben.
- [ ] **0.6 [A] Messort festlegen (E13):** Hetzner-Messserver (`scripts/measure-from-hetzner.py`, `pod_reach_probe.py`) oder GitHub Actions. Nie aus der Sandbox messen.
- [ ] **0.7 [A] Status je Rolle als Datei führen** (z. B. `deploy/gpu/fleet-status.json`: Rolle, Kriterium, Ergebnis, Datum, Beleg-Link). Der Gesamtstatus wird aus Abschnitt 5 abgeleitet.

### Phase 1 – Einzelrollen-Verifikation auf echter Vast-GPU (Staged, nicht Big Bang)

Je Rolle: mieten (`VAST_ONLY_ROLES=<rolle>`), Image ziehen, Gewichte laden, Start-Inferenz, `/ready` + `/models` von außen messen, Zeiten ins `docs/COLD_START_LOG.md` (`scripts/cold-start-report.py`), danach `down` mit bestätigten 0 Instanzen. Kosten je Lauf grob: Stundenpreis × ≤ 28 min plus Transfer. Die Transfer-Obergrenze für die gesamte Flotte war 0,85 € (≈ 180 GB, Stand 12.11., erneuern mit `vast-transfer-inventory.py`).

Reihenfolge (billig und bekannt zuerst):
1. **audio-brain** (0,46 €/h): zusätzlich Executor-Funktionsprobe mit 50 echten Befehlen (`executor_functional_probe`).
2. **song**, 3. **ears** (SongFormer-Importe nach Fix live bestätigen), 4. **vis** (NVENC-Host, Render ≥ 29 fps bei 1080p30 laut Erfolgskriterium `GOLDEN_MASTER_STARTUP_PLAN` §6).
5. **brain** (gcc, brotli, `max_num_seqs=1`; Kompilier- und OOM-Risiko beobachten).
6. **voice** (`OfflineModeIsEnabled`-Fix, MOSS-SFX/Inductor mit gcc, Qwen3-TTS-Lader).
7. **music** (Pull-Hänger; Hedge/Late-Hedge testen).
8. **studio** (SonicMaster-venv, Blackwell-sm_120-Prüfung im Build, Host-Knappheit).

Akzeptanz je Rolle: DoD-Kriterien D3 und D4 (Abschnitt 5) mit Datum und Beleg. Die Rolle gilt erst dann als „gebaut“, wenn sie auf Vast einmal Inferenz geliefert hat.

- [x] **S1 Festlegung (Betreiber, 29.11.): studio-Modelle werden geändert**, damit studio leichter zu provisionieren ist. Empfohlene Fassung: UniverSR entfällt (Manifest 22 → 21 IDs), `mel-roformer-dereverb` bleibt vorerst auf studio, bis der Betreiber den Ort bestätigt (2.12).
- [x] **S1-U [A] Umsetzung im Repo (Code, 29.11.):** UniverSR entfernt aus `model_manifest.json`, `pod-fleet.json`, `build-contract.json`, `transfer-inventory.json`, `aiInfrastructure.ts`, `podRouting.ts`, Handler (`handlers.py`, `handlers_fleet2026.py`), `runtime_probe.py`, `MODEL_WEIGHT_MATRIX.csv` und den zugehörigen Tests. Python-Tests des Runtime-Ordners und der Vast-Tests grün (21 statt 22 IDs, studio 72 statt 76 GiB). Nicht ausgeführt: TypeScript-Tests (kein `node_modules`), `test_vast_render.py` und `test_runtime_probe.py` scheitern an fehlenden Paketen, schon vor der Änderung. **Noch offen:** studio-Image neu bauen und attestieren (AI_INSTALL_UNIVERSR fehlt im Build-Vertrag, Dockerfile-Arg bleibt mit Default 0 und kann später entfallen), R2-Gewichte `universr` nicht mehr nötig, die App-Aufgabe `audio.upsample` hat kein GPU-Modell mehr (Pseudo-GPU-Fallback bleibt). **Wirkung:** studio braucht weiter mehr als 48 GiB (72), die Provisionierung wird nur wenig leichter; der Hebel bleibt 4.3.
- [x] **S2 Festlegung (Betreiber, 29.11.): zwei Startmodi.** **AI simulation** (simulierte GPU-Instanz, kein Vast-Aufruf) und **AI on** (alle 8 Vast-Rollen provisioniert).
- [ ] **S2-U [A] Umsetzung im Server.** Akzeptanz: Modus beim Start wählbar und im Status sichtbar, Simulation ruft Vast nie auf und wird nie als „bereit“ gezählt, AI on startet nur mit gültigem Key und Guthaben, Modellwechsel mit klarer Meldung. Hängt an I10 und dem CPU-Fallback vom 27.11.

### Phase 2 – Betriebsregeln und gemeinsamer Lauf

- [ ] **2.1 [A] Zwei Regelsätze:** Test-Gate (hart, Kosten) und Betriebs-Gate (je Rolle eigene Frist, kein Abbruch der anderen).
- [ ] **2.2 [A] Retry:** bei Timeout/`/ready`-Fehler destroy + Neumiete, max. 2–3 Versuche, Backoff, Fehlerdiagnose (Ursache aus `/ready`-Text und Pod-Log, keine Rohlogs mit Geheimnissen).
- [ ] **2.3 [A] Health-Check alle 30–60 s:** Rolle bei Ausfall aus dem Router nehmen, Ersatz mieten, erst nach Verifikation wieder aufnehmen.
- [ ] **2.4 [B/A] Hedge-Entscheidung** (`VAST_HEDGE_ROLES`): nach Phase-1-Daten. Belegt ist nur der 4-von-7-Effekt (E12).
- [ ] **2.5 [A] Gemeinsamer Acht-Rollen-Lauf** (Test-Gate). Akzeptanz: alle acht `/ready` + `/models` ok, echte Inferenz je Modell mit normalen Defaults, Audio endlich/nicht leer, Zeiten und Kosten protokolliert, `down` bestätigt 0 Instanzen.
- [ ] **2.6 [A] Wiederholung:** dreimal hintereinander erfolgreich (M2 §8).

### Phase 3 – App-Integration und Lifecycle

- [ ] **3.1 [A] Lifecycle-Worker/Fleet Manager** (Key dort): Start, Wake, Idle-Löschung nach Rollenfrist, Aufräumen bei Timeout oder 0 € Guthaben. Akzeptanz: Wake und Autostop laufen live (I11 geschlossen).
- [ ] **3.2 [A] Dynamische Endpunkte** statt fester `VAST_POD_URL_*`; Wiederverbindung nach Neustart; `vast-promote-runtime.py` und CA-Übernahme nutzen (nur nach Readiness und Inventarabgleich).
- [ ] **3.3 [A] Restore-Pfad live prüfen (I9):** `scripts/hetzner/app-from-snapshot.py` aus Snapshot 457927664; DNS durch Betreiber.
- [ ] **3.4 [A] vis entweder verdrahten (I10) oder bewusst aus dem Start nehmen** und als Tier 2 führen. Ein nicht verdrahteter Dienst darf nie den gemeinsamen Start blockieren.
- [ ] **3.5 [A] UI-Zustände** je Rolle (Abschnitt 3) und „Offline“-Buttons je Funktion.
- [ ] **3.6 [A] Routing-Schalter je Rolle** statt globalem Override.

### Phase 4 – Kosten, Tiering (ohne Konsolidierung der Rollen)

- [ ] **4.1 [B] Tier-Strategie entscheiden:** always-on (≈ 6 €/h) oder Tiers mit Wartezeit für Tier 2.
- [ ] **4.3 Experiment: studio ohne Dauerresidenz (eigener Pod bleibt, nur andere Karte möglich).** Akzeptanz: Modellwechselzeit gemessen, SonicMaster-Isolation geklärt, Readiness-Vertrag angepasst und getestet, Modell- und Revisions-Pins unverändert.
- [ ] **4.6 [A] Mikro-Messung Host-RAM-Cache:** auf einer 48-GB-Karte ein 14-GB-Modell aus Pinned-RAM in den VRAM schieben und freigeben (10 Wiederholungen). Akzeptanz: Zeit, VRAM-Rest, Speicherlecks dokumentiert. Danach erst 4.3 entscheiden.
- [ ] **4.7 [A] `ModelManager` um RAM-Cache erweitern** (nur wenn 4.6 trägt): Verschieben in Pinned-RAM statt `unload`, `/ready` und Resident-Vertrag anpassen, Pins unverändert. Akzeptanz: Tests, kein Wechsel von Modell-/Revisions-Pins.
- [ ] **4.8 [A] Belegung je Plugin prüfen:** Betriebsmodell (29.11.): bis zu vier Nutzer arbeiten gleichzeitig, aber jeder mit einem **anderen** Plugin samt Modell. Ein Plugin/Modell kann nur von einem Nutzer belegt sein. Ausnahme ist aiMONK (kleines LLM, führt aus), das alle nutzen. Akzeptanz: Belegungssperre im Code belegt (Fundstelle), zweiter Nutzer auf demselben Plugin sieht „belegt“, vier Nutzer auf vier verschiedenen Rollen laufen parallel ohne Abbruch, aiMONK-Last (audio-brain) mit vier Nutzern gemessen.
- [ ] **4.5 Idle je Rolle**, Kosten je Job erfassen, VRAM-/Auslastungsmonitoring.

### Phase V – Visuals (vis), parallel zu Phase 1–3

- [ ] **V1 [A] Messung am gebauten vis-Image** (offener Punkt 4 in `VIS_GPU_MESSUNG.md`): 1080p@30 und 1440p@30 auf 4090 und auf A40/L40/5090 mit **VRAM-Spitze, GPU-Auslastung, NVENC-Check**. Akzeptanz: ≥ 29 fps bei 1080p30 (Kriterium `GOLDEN_MASTER_STARTUP_PLAN` §6), Zahlen ins Messdokument.
- [ ] **V2 [A] Hostwahl vis:** NVENC-Prüfung und Hostwechsel bei `encoderFallback` live bestätigen (laut Doku umgesetzt, live nur teilweise belegt). Keine Karte ohne Messung ins Profil (auch keine 3060).
- [ ] **V3 [B/A] Entscheidung Renderer-Ort:** Pod-Renderer (`/visual/*`) oder weiter Browser-Pipeline (VisualMONK). Heute nutzt die App den Pod nicht (I10). Akzeptanz: Entscheidung dokumentiert; bei Pod: App sendet Features, zeigt `/visual/stream`, Ausfall von vis blockiert nichts (Degraded).
- [ ] **V4 [A] Feature-Schnittstelle prüfen:** `/visual/features` trägt onset/energy/bass/rms/bpm. Ob Songstruktur (`songformer`) und Beat-Grid (`beat-this`) aus ears dort ankommen, ist nicht belegt. Akzeptanz: Ist-Stand dokumentiert, Lücke als Aufgabe.
- [ ] **V5 [A] Preload/VRAM bei mehreren Layern messen** (Behauptung aus 2.13 prüfen): mehrere Clips + Effekte, VRAM-Verlauf, Frame-Drops beim Szenenwechsel. HAP oder Vorladen nur bei gemessenem Bedarf.
- [ ] **V6 [A] Offline-Asset-Tagging** mit vorhandenen Mitteln (Pool-Manifest-Felder Stimmung/Energie). Ein Vision-Modell (CLIP/SigLIP) nur nach Betreiberfreigabe als neue Modell-ID.

### Phase 5 – Produktionstest und Freigabe

- Belastungstest mit parallelen Anfragen, Ausfalltest (GPU fällt im Betrieb aus), Wiederanlauf nach vollständigem Löschen, Kosten des Testzyklus dokumentiert, 30-min-Idle-Löschung live auf dem echten System geprüft (`scripts/hetzner/check-idle-shutdown.sh`).
- Erst danach `PRODUCTION_READY`. Schlüsseltausch erst, wenn das System zu 100 % steht (Betreiberablauf, `GOLDEN_MASTER_STARTUP_PLAN` §2e).

---

## 5. Definition-of-Done je Rolle (ersetzt das Prozentraster)

Kriterien (aus M2 und M4 zusammengeführt):
- **D1** Image gebaut und Digest attestiert
- **D2** Gewichte in R2 mit SHA256
- **D3** Start-Inferenz auf echter Vast-GPU bestanden
- **D4** `/ready` + `/models` auf Vast ok, alle Modelle geladen
- **D5** In App verdrahtet und von der App aufrufbar
- **D6** Im gemeinsamen Lauf live erreichbar

Gesamtstatus je Rolle: `PLANNED` → `BUILD_READY` (D1+D2) → `GPU_VERIFIED` (D3+D4) → `APP_CONNECTED` (D5) → `PRODUCTION_READY` (D6 plus Phase 5).

Stand 29.11.2026 (Belege: `FLEET_INTERFACES_AND_GATES` §4b, `VAST_STATUS_EVIDENCE_2026-11-12.json`, `FLEET_READINESS_WORKLOG`, `deploy/vast/images.json`):

- **brain:** D1 ✓ · D2 ✓ · D3 ✗ (nur Runpod ✓) · D4 ✗ (12.11. ready mit altem Image, 18.11. Fehler) · D5 ✓ Code · D6 ✗ → **BUILD_READY**
- **ears:** D1 ✓ · D2 ✓ · D3 ✗ (nur Runpod ✓) · D4 ✓ Build #18, nach Rebuild #19 neu bestätigen · D5 ✓ Code · D6 ✗ → **BUILD_READY**
- **voice:** D1 ✓ · D2 ✓ · D3 ✗ (nur Runpod ✓) · D4 ✗ (nie bereit) · D5 ✓ Code · D6 ✗ → **BUILD_READY**
- **music:** D1 ✓ · D2 ✓ · D3 ✗ (nur Runpod ✓) · D4 ◐ (nur Zweit-Host nach 19,6 min) · D5 ✓ Code · D6 ✗ → **BUILD_READY**
- **studio:** D1 ✓ · D2 ✓ · D3 ✗ (nur Runpod ✓) · D4 ✗ (nie bereit) · D5 ✓ Code · D6 ✗ → **BUILD_READY**
- **audio-brain:** D1 ✓ · D2 ✓ · D3 ? (Executor-Probe geplant, Ergebnis nicht belegt) · D4 ✓ Build #18 · D5 ✓ Code · D6 ✗ → **BUILD_READY** (D4 neu bestätigen)
- **song:** D1 ✓ · D2 ✓ · D3 ✗ (nur Runpod ✓) · D4 ✓ Build #18 · D5 ✓ Code · D6 ✗ → **BUILD_READY** (D4 neu bestätigen)
- **vis:** D1 ✓ · D2 n/a (Renderer, keine Gewichte) · D3 ✗ · D4 ✓ Build #18 · D5 ✗ nicht verdrahtet (I10) · D6 ✗ → **BUILD_READY**

**Flotte gesamt: 0 von 8 `GPU_VERIFIED` im Sinne von D3+D4 mit den aktuellen Images, 0 von 8 `PRODUCTION_READY`.** Der Unterschied zu „4 von 8 bereit“: Diese vier Rollen waren mit den Images von Build #18 bereit. Die aktuellen Digests stammen aus dem Rebuild (`image-attestation.json`, Lauf 44421685965) und sind live ungeprüft.

---

## 6. Offene Entscheidungen für den Betreiber

1. Guthaben aufladen (Betrag, Zeitpunkt).
2. Tier-Betrieb (Tier 2 mit Wartezeit) oder weiter alle acht always-on?
3. Image-Workflows aus E9: wiederherstellen oder ersetzen?
4. Hedge-Hosts (Zweitmiete je Rolle) im Betrieb aktivieren, nach Phase-1-Daten?
5. Messort: Hetzner-Messserver, GitHub Actions oder beides?
6. Entscheidung gefallen (29.11.): **keine Konsolidierung von 8 auf 4 Instanzen.** Offen bleibt nur das studio-Experiment 4.3.
7. Vast-Key: isolierter Lifecycle-Worker statt Key auf dem App-Server?
8. studio-Modelle: Betreiber hat die Änderung zur besseren Provisionierung entschieden (29.11.). Offen: Umsetzung im Repo (Manifest 22 → 21 IDs durch UniverSR-Wegfall, Dereverb-Ort) siehe Phase 1 Punkt S1.
9. vis: Renderer im Pod oder weiter im Browser (V3)?
10. Vision-Modell für Asset-Tagging als neue Modell-ID freigeben oder bei manuellen Tags bleiben (V6)?

## 7. Nicht-Ziele und Leitplanken

- Keine neuen Modelle oder Rollen vor stabilem Betrieb. Keine Modellwechsel oder Pin-Änderungen ohne Dokumentation der Identität.
- Gesamtgrenze 8 €/h und 2 €/h je GPU bleiben; Betriebsziel 5–7,5 €/h (`deploy/gpu-provider.json`, `pod-fleet.json`).
- Löschen statt Stoppen als Standard (gestoppte Disks kosten weiter; `VAST_ON_DEMAND_BETRIEB`).
- Kein Hugging-Face-Inference-Endpoint, kein CPU-Fallback als GPU-Nachweis, keine Schlüssel in Chat oder Repo, TLS-Prüfung nicht abschalten.
- Keine Live-Läufe ohne ausdrückliche Betreiberfreigabe (`GOLDEN_MASTER_STARTUP_PLAN`, Regel ab 18.11.).

## 8. Zuordnung der Meinungen zu Entscheidungen

- 8 → 4 Pods (M1, M3): **verworfen** auf Betreiberentscheidung 29.11. (bleibt bei 8 Rollen)
- Lazy/Core-Tier (M3): **übernommen** (Abschnitt 3, 4.1)
- Rollenfristen statt Gate (M3, M4): **übernommen** (2.1)
- Network Volumes (M3): **verworfen** (2.4)
- Degraded Mode (M3, M2): **übernommen** (3.5, 2.2, 2.3)
- studio nicht resident (M3, M1): **Experiment** (4.3)
- CPU-Fallback je Rolle (M3, M4): **übernommen** (0.4, 3.6)
- Isolierter Key-Worker (M3): **übernommen** (0.5, 3.1)
- Prozentraster ersetzen (M2, M4): **übernommen** (Abschnitt 5, 0.7)
- Staged Rollout, Start-Inferenz-Gate (M4): **übernommen** (Phase 1)
- Retry, Health, Ersatz (M2, M4): **übernommen** (2.2, 2.3)
- Cap pro GPU anheben (M4): **nicht nötig** (2.10)
- Fleet Manager (M2): **übernommen**, auf vorhandenen Skripten aufbauen (3.1)
- Neue Modelle vorerst nicht (M2): **übernommen** (Abschnitt 7)

## 9. Quellen

Repo (Pfade relativ zum Root, `main` @ `52ec5cc`): `deploy/gpu-provider.json`, `deploy/gpu/pod-fleet.json`, `deploy/vast/{images,image-attestation,build-contract}.json`, `scripts/vast-pods.py`, `scripts/vast_transfer_budget.py`, `services/audiomonastry-ai-runtime/{pod_start,vast_start}.py`, `src/core/ai/{aiGate.ts,orchestrator/vastProvider.ts,orchestrator/fleetAutostop.ts,orchestrator/fleetWake.ts,orchestrator/podStartTriggers.ts,orchestrator/podRouting.ts}`, `docs/{FLEET_INTERFACES_AND_GATES,GOLDEN_MASTER_STARTUP_PLAN,FLEET_EVIDENCE,FLEET_READINESS_WORKLOG_2026-11-11,VAST_MIGRATION_STATUS_2026-11-11,VAST_ON_DEMAND_BETRIEB_2026-11-12,VAST_EIGHT_ROLE_TEST_PLAN_2026-11-11,VAST_GPU_ALTERNATIVEN_UNTER_1EUR_2026-11-12,AI_FLEET_STARTPLAN}.md`, `docs/VAST_STATUS_EVIDENCE_2026-11-12.json`. Commits `9a1a881` (Workflow-Cleanup), `5ec5e42` (Pseudo-GPU).

Extern: Vast Volumes sind maschinengebunden – https://docs.vast.ai/volumes · https://docs.vast.ai/guides/instances/storage/types

Grenzen: Preise sind Momentaufnahmen vom 11./12.11. und nicht neu abgefragt. Der Standardwert des AI-Betriebsmodus und der Inhalt von `scripts/fleet_manager.py` wurden nicht geprüft. Kein Live-Zugriff auf Vast oder die Server.

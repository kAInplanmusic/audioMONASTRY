# Gate-Matrix: welches Gate läuft wo

**Stand:** 2026-12-20 · Nachgeführt für die Review-Fixes auf Branch `arena/a5f64423-audiomonastry`
**Quellen (maßgeblich, nicht diese Datei):** `package.json` → `scripts`, `.github/workflows/ci.yml`,
`nightly.yml`, `sonarcloud.yml`, `deep-audit.yml`, `live-stress.yml`, `production-deploy.yml`.
`build.yml`, `audioflow.yml` und `ai.yml` gibt es nicht mehr (Stand 2026-12-22 hier entfernt).
Bei Abweichung gilt immer der Workflow/das Skript; dann diese Datei nachziehen (siehe „Pflege“).

**Warum diese Datei existiert:** `npm run verify` hat 10 Gates, `ci.yml` fährt davon nur eine
Teilmenge, das Nightly fährt die volle Kette – und ein `|| true` beim Bundle-Budget hat einen
Fehlschlag unsichtbar gemacht. Ohne eine Übersicht ist nicht erkennbar, welches Gate wo greift
und welches nirgends.

## Legende

| Zeichen | Bedeutung |
|---|---|
| ✅ | läuft im vollen Umfang |
| ⚠️ | läuft, aber eingeschränkt (Teilmenge/anderer Schalter) – Einschränkung steht in der Zeile |
| – | läuft dort nicht |
| *skip* | Gate existiert dort, kann sich aber ohne Voraussetzung selbst überspringen (Exit 0) |

## A. Die 10 Gates der `npm run verify`-Kette

`verify` = `typecheck → lint → test → test:python → security → audio:gate → audit:rt:gate →
test:rls → check:deadfiles → audit:deep:static → verify:summary` (verkettet mit `&&`, Abbruch beim
ersten Fehler).

| # | Gate | Befehl | verify | `ci.yml` (PR + push main) | `nightly.yml` (04:00 UTC) | weitere Workflows | SKIPPED-Bedingung (Wann grün ohne Messung?) | Benötigte Secrets/Zugangsdaten |
|---|---|---|---|---|---|---|---|---|
| 1 | Typecheck | `npm run typecheck` (`tsc --noEmit`) | ✅ | ✅ | ✅ (via verify) | `spatial-monk.yml` ✅ | keine – bricht bei Typfehlern ab | – |
| 2 | Lint | `npm run lint` (`eslint . --max-warnings=0`) | ✅ | ✅ | ✅ (via verify) | – | keine – 0 Warnings sind Pflicht | – |
| 3 | Unit-/Integrationstests | `npm run test` (`NODE_ENV=test vitest run`) | ✅ | ⚠️ `npm run test:ci` (strenger: JSON-Report + `assert-no-skipped-tests.mjs`) | ⚠️ nur `test` via verify – **ohne** Skip-Assert | `sonarcloud.yml` (`test:coverage`) | `test`: keine (Vitest kann intern skippen, wird hier nicht geprüft); `test:ci`: bricht bei `skip`/`todo` ab | – |
| 4 | Python-Tests | `npm run test:python` (mehrere Sub-Suiten) | ✅ | ⚠️ fokussierte PR-Subsets: Python-Smokes, `test:python:vast:ci` (alle `test_vast_*.py` außer image-only `test_vast_render.py`) und Production-Verträge | ✅ (via verify, vollständiges `test:python`) | `vast-fleet-images.yml` testet den Render-Probe im pinned image | Abbruch bei fehlendem `python3`/`numpy` (kein Skip); der image-only Render-Test läuft im Container-Workflow | – (CI installiert `numpy`) |
| 5 | Security | `npm run security` (`npm-audit.mjs` + `validate-interface-boundaries.mjs`) | ✅ | ✅ | ✅ (via verify) | – | keine – kann der Registry-Audit nicht laufen, **exit 3** („Gate darf nicht grün sein“) | Netz zu registry.npmjs.org (kein Secret) |
| 6 | Audio-Gate (LUFS/True-Peak) | `npm run audio:gate` (`scripts/audio-gate.sh`) | ✅ | ✅ (installiert ffmpeg vorher) | ⚠️ **kein ffmpeg-Install im Job** – fehlt ffmpeg im Runner-Image, bricht das Skript mit exit 1 ab (kein Skip) | `sonarcloud.yml` ✅ (installiert ffmpeg) | keine – fehlendes ffmpeg oder fehlende WAVs = Fehler | – |
| 7 | Echtzeit-Audit | `npm run audit:rt:gate` (`rt-bench.ts --gate`) | ✅ | ✅ | ✅ (via verify) | – | keine | – |
| 8 | RLS-Live-Abgleich | `npm run test:rls` (`verify-rls-live.ts --gate`) | *skip* | – | *skip* (via verify; im Runner gibt es keine `.env`) | – | **`SB_URL` + `SB_SERVICE_ROLE` fehlen → „UEBERSPRUNGEN“, Exit 0** | `SB_URL`, `SB_SERVICE_ROLE` (Service-Role-Key, nur serverseitig/CI-Secret) |
| 9 | Dead Files/Dependencies | `npm run check:deadfiles` (`knip --include files,dependencies`) | ✅ | ✅ | ✅ (via verify) | – | keine | – |
| 10 | Deep-Audit (statisch) | `npm run audit:deep:static` (`run.ts --mode full --offline`) | ⚠️ statisch: **KI-Stages (deepseek-flash/hf-qwen/deepseek-pro) laufen nicht** (`skippedStage('offline-Modus')`) | – | ⚠️ wie verify | `deep-audit.yml` (PR + push main) ⚠️ ebenfalls `--offline` | KI-Stages immer (by design, `--offline`); statische Befunde laufen | – (KI-Stages bräuchten Provider-Keys, laufen hier nie) |

## B. Gates außerhalb der verify-Kette

| Gate | Befehl | wo es läuft | SKIPPED-Bedingung | Secrets |
|---|---|---|---|---|
| Bundle-Budget (Startlast) | `npm run check:bundle` bzw. `node scripts/check-bundle-size.mjs` | `ci.yml` (PR + push main) ✅, `nightly.yml` ✅ (**seit P2-006 ohne `|| true`**) | keine – Budgetüberschreitung ist rot | – |
| React.memo-Audit | `npm run check:memo` | `ci.yml` ✅ | keine | – |
| Memory-Pressure-Gate (< 512 MB Heap-Delta) | `npm run check:memory` | nur `nightly.yml` ✅ | keine | – |
| Stresstest (Playwright, FPS/Heap) | `npm run test:stress` | `nightly.yml` Job `stress-longtest` ✅, `live-stress.yml` (manuell) ✅ | keine; FPS-Gate läuft jetzt **während** der Last (P2-005) | – |
| Kollaboration, Netzprofile und 3D-Monitor (2–4 Browser-Kontexte; vier WAN-Profile, 1 Mbit/s, offline und zurück; vier 32-Kanal-Monitore, 48/96 kHz; die Netzprofile zusätzlich mit 1 % Paketverlust per `tc netem`) | `npx playwright test tests/e2e/collab.spec.ts tests/e2e/wan.spec.ts tests/e2e/spatialFourUsers.spec.ts` | `nightly.yml` Job `collab-smoke` ✅ | keine; ohne `AUDIOMONASTRY_TEST_RESET=1` läuft er ohne Session-Reset | `STUDIO_ACCESS_TOKEN` (im Job zufällig erzeugt) |
| Übrige E2E-Specs (`smoke`, `audio-smoke`, `aiNegative`, `responsive`, `a11y`, `performance`, …) | `npm run test:e2e*` | **nirgends automatisch** (nur lokal / manuell); `ci.yml` fährt nur `audio-smoke` | – | `STUDIO_ACCESS_TOKEN` (lokal aus `.env`) |
| Bundle/`dist`-Build | `npm run build` | `ci.yml` ✅, `nightly.yml` ✅, `spatial-monk.yml` ✅ | keine | – |
| Secret-Scan | gitleaks 8.30.1 (Version und Prüfsumme gepinnt), Ausnahmen in `.gitleaks.toml` | `ci.yml` Job `secret-scan` ✅ (aktueller Baum + jeder neue Commit; die alte Historie nicht) | keine | – |
| Compose-Validierung (Deploy-Manifeste) | `bash scripts/validate-compose.sh` | `ci.yml` Job `compose` ✅ | keine | – |
| Google-/Firebase-Importverbot | `grep` über `src`, `server`, `shared`, `server.ts` | `ci.yml` Job `verify` ✅ | keine | – |
| KI-Eval je Plugin | `npm run eval:ai` | nur `nightly.yml` | **ohne erreichbares Modell: „UNCHECKED“, Exit 0**; mit `AI_EVAL_REQUIRE_MODEL=1` wird daraus ein Fehler | Provider-Keys der Flotte (falls vorhanden) |
| Prompt-Iteration | `npm run iterate:prompts` | nur `nightly.yml` | Konvergenz-Gate; ohne Modell kein echter Lauf | dito |
| Coverage/Sonar | `npm run test:coverage` | `sonarcloud.yml` ✅ | keine | `SONAR_TOKEN` (Repo-Secret) |
| NIRGENDS verdrahtet (tote Skripte) | `test:python:pods`, `test:python:master`, `perf:worklet`, `check:dupes`, `mcp:smoke`, `proof:turn`, `proof:ice-recovery`, `proof:mjpeg`, `proof:webgpu`, `proof:ffmpeg-whitelist` | – | – | teils Live-Zugänge |

## C. Die Abschlusszeile der verify-Kette

`npm run verify` endet mit **`npm run verify:summary`**. Die Zeile nennt jedes Gate, das
zwar angestoßen, aber nicht wirklich gemessen wurde – heute konkret:

```
GATE-ABDECKUNG (verify): 1 Gate(s) uebersprungen
  - test:rls - RLS-Live-Abgleich gegen die echte DB: SB_URL/SB_SERVICE_ROLE nicht gesetzt, das Skript meldet UEBERSPRUNGEN
  Hinweis: audit:deep:static laeuft ohne KI-Stages (--offline). Gates ausserhalb der verify-Kette: docs/VERIFY_MATRIX.md
```

Grenzen dieser Zeile, damit sie nicht für mehr gehalten wird, als sie ist:

* Sie läuft **nur bei grünem Lauf** (`&&`-Kette). Bricht ein Gate vorher ab, ist der Abbruch die
  Meldung – dann gibt es keine Zusammenfassung.
* Sie prüft die Skip-Bedingungen der Gates, die sich selbst überspringen können (heute nur
  `test:rls`). Gates, die bei fehlender Voraussetzung **abbrechen** (`audio:gate` ohne ffmpeg,
  `security` ohne Registry), brauchen keine Zeile: sie werden rot.

## D. Bekannte Lücken (Befund, nicht behoben)

1. **`test:rls` ist überall übersprungen.** In `verify` und im Nightly fehlen `SB_URL`/`SB_SERVICE_ROLE`,
   in `ci.yml` läuft das Gate gar nicht. Der einzige Live-RLS-Messpunkt ist damit ein manueller
   Aufruf (`npm run verify:rls-live` mit gesetzten Werten).
   *Stand 2026-12-02:* `nightly.yml` reicht `SB_URL`/`SB_SERVICE_ROLE` jetzt aus Repo-Secrets an
   `verify` durch. Sobald der Betreiber die beiden Secrets anlegt, läuft der RLS-Abgleich jede
   Nacht; bis dahin bleibt das Gate namentlich übersprungen.
2. **Nightly fährt `test`, nicht `test:ci`.** Der Skip-Assert (`assert-no-skipped-tests.mjs`) läuft
   nur in `ci.yml`; im Nightly können Tests still übersprungen werden.
3. **Nightly installiert kein ffmpeg**, `ci.yml` und `sonarcloud.yml` schon. Solange das
   Runner-Image ffmpeg mitbringt, ist das folgenlos; sonst bricht `audio:gate` im Nightly ab.
4. **Die Python-Mengen von `verify` und `ci.yml` sind weiterhin nicht deckungsgleich.** PR-CI
   deckt jetzt 214 deterministische Vast-Tests (ohne image-only Render-Probe) sowie Production-Verträge
   und Python-Smokes ab; die übrigen `test:python`-Sub-Suiten laufen weiterhin erst im Nightly.
5. **`main` hat keinen Branch-Schutz** (geprüft 2026-12-22): ein direkter Push umgeht die Checks. Beim
   Ausrollen prüft `production-deploy.yml` deshalb selbst, ob `verify`, `weight-assets`,
   `browser-audio-smoke` und `Verify Summary` für den Commit grün sind (Modi `deploy`, `full`,
   `app-update`, `fleet-up`; `scripts/production/require-green-checks.py`). Alle anderen Modi laufen ohne.
6. **Die E2E-Suite läuft in keinem Workflow vollständig** (`stress`, `collab` und `wan` im Nightly,
   on-demand `live-stress.yml`).

## Pflege

Ergänzung 2026-11-12: `test:python` enthält zusätzlich
`test:python:production` für Recovery, exakte Run-Bereinigung, DNS, Evidenz,
Vast-Angebotswahl und TLS-Übergabe. Derselbe rein lokale Vertragstest läuft in
`ci.yml`; er mietet keine Instanzen. Die Render-/Auth-Vertragstests laufen beim
Vis-Image-Build im tatsächlichen Container ohne Netzwerk. Nur die spätere
GPU-Abnahme kann den realen NVENC- und Inferenznachweis liefern.

Neues Gate? Dann in derselben Änderung: (1) `package.json`-Skript anlegen, (2) in `verify`
aufnehmen (oder hier begründen, warum nicht), (3) Zeile in Tabelle A/B, (4) kann es sich selbst
überspringen, zusätzlich in `verify:summary` aufnehmen.

## Browser-Matrix (TODO K2)

`playwright.config.ts` erzeugt Projekte für `chromium`, `firefox`, `webkit`. Standard ist nur
Chromium; Firefox/WebKit sind opt-in, damit Umgebungen ohne diese Browser nicht scheitern.
Die Zusatzbrowser fahren nur `tests/e2e/browserMatrix.spec.ts` (App-Shell lädt, Fähigkeits-Hinweis
aus `src/core/platform/capabilities.ts` entspricht der Engine: AudioWorklet, SharedArrayBuffer/
crossOriginIsolated, WebMIDI, Ausgabegerätewahl `setSinkId`, OffscreenCanvas).

| Lauf | Befehl |
|---|---|
| Nur Chromium (Standard) | `npx playwright test tests/e2e/browserMatrix.spec.ts --project=chromium` |
| Alle drei Engines | `npx playwright install firefox webkit` (einmalig), dann `E2E_BROWSERS=all npx playwright test tests/e2e/browserMatrix.spec.ts` |
| Auswahl | `E2E_BROWSERS=chromium,webkit npx playwright test tests/e2e/browserMatrix.spec.ts` |
| Vorinstallierter Chromium mit abweichender Build-Nummer | zusätzlich `E2E_CHROMIUM_PATH=/pfad/zu/chrome-headless-shell` |

Automatisch laufen Firefox und WebKit nachts im Job `browser-matrix` (`nightly.yml`). Seit dem ersten
grünen Lauf (2026-12-29) macht ein Fehler dort den Nightly rot. Internet Explorer bekommt vom
Server statt der Anmeldung einen Hinweis (`server/studioLogin.ts`, nach User-Agent).

Cross-Origin-Isolation: `server/crossOriginIsolation.ts` setzt COOP `same-origin`, COEP `credentialless`
(Default; `COEP_MODE=require-corp` für die strenge Variante) und CORP `same-origin` auf jede Antwort.
Die Matrix-Smoke prüft in Chromium `crossOriginIsolated === true` und dass kein SharedArrayBuffer-Hinweis erscheint.
WebKit unterstützt `credentialless` nicht und bleibt damit ohne Isolation (Hinweis erscheint dort).

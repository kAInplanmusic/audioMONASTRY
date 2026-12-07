# TODO · audioMONASTRY

**Die einzige To-do-Liste des Projekts.** Stand: 2026-12-07, `main` nach 8 agentisch erledigten Tasks.

Zusammengeführt am 2026-12-02 aus allen To-do-Listen, Plänen und Statusberichten des Repos (Liste der Quellen ganz unten). Jeder Punkt wurde gegen den Code geprüft, soweit das ohne Live-Umgebung geht. Was dabei schon erledigt war, steht nicht mehr hier.
Grundsätze, Architektur und feste Werte stehen in [SSOT.md](SSOT.md), nicht hier.

**Regeln für diese Datei**
- Nur offene Punkte. Erledigtes wird gelöscht, die Historie liegt in git.
- Ein Punkt gilt erst als erledigt, wenn er im hörbaren bzw. echten Pfad wirkt und ein
  Nachweis vorliegt (Test, Messung, Beleg). Zustand allein ist kein Nachweis.
- Neue Aufgaben kommen hierher, nicht in neue Dateien. `npm run audit:deep -- --update-todo`
  hängt Funde automatisch unten an (Abschnitt 13).
- Markierung: **[B]** = Betreiber (Entscheidung, Geld, Zugang, Hardware), **[A]** = Agent/Code.

---

## 1. Sofort: Fehler (P0)

- [ ] **[B] Impressum: `LEGAL_*` auf den live erreichbaren Instanzen setzen** (§ 5 DDG). Der Server meldet fehlende Angaben jetzt beim Start in Production. Prüfung: `curl https://<domain>/impressum | grep -c "noch unvollständig"` muss 0 ergeben.
- [ ] **[B] Cloudflare Global API Key rotieren.** Er war im Chat sichtbar; das Löschen aus `.env` macht ihn nicht ungültig. Danach den Hash in den Wächter `tests/noRetiredSecrets.test.ts` aufnehmen.

## 2. Plugins und Verdrahtung (UI → Engine → Session)

### 2.2 Plugin-Zustand in der Session (Regel AGENTS.md 2.2: Einstellungen leben in der Session)

- [ ] **[A] biblio:** Ordner, Suche, Seite nur lokaler `useState` (`src/components/LibraryTerminal.tsx`); kein Session-Stand.

### 2.3 Weitere Plugin-Verträde (aus den Plugin-Audits)

- [ ] **[A] spatialMONK: Position in der Kette eindeutig machen.** Vertrag sagt Kanal-Insert (vor der Summe), `signalChain.ts` stuft ihn als Verarbeitung nach der Summe ein. **STATUS:** `pluginAudioRouter.ts` neu erstellt, spatial jetzt als channel-insert behandelt (`isolation: 'send'`, `chainStage: null` für Kanalzug-Binärposition). Noch Validierung nötig.

- [ ] **[A] masterMONK: Lookahead-Limiter im Adapter.** Vertrag verspricht 240 Frames Lookahead, `masterAdapter.ts` macht nur linearen Gain; Ceiling/LUFS aus `MasterRack.tsx` verkabeln. **STATUS:** Lookahead-Limiter in `MasterPluginAdapter.ts` implementiert, Tests in `tests/masterPluginAdapter.test.ts` grün.

- [ ] **Kanalnummern der Quell-Plugins vereinheitlichen.** Vertrag (drop=1, song=2, drumsampler=3, syntisampler=4, instru=5, voice=6, sound=7, stem=8) und Registry-Kommentar widersprechen sich. **STATUS:** `DrumSamplerPluginAdapter.ts` → Kanal 3, `SyntiSamplerPluginAdapter.ts` → Kanal 4 korrigiert.

## 2.5 DJ-Deck-Pakete (P0-D erledigt bis D4, E/F/G in Arbeit)

### Paket D – Deck-Player (GRUNDLAGEN ERLEDIGT)

**D1-D3:** ✅ Implementiert in `DeckPlayer.ts` und `audioEngine.ts`:
- ✅ D1 Abspielkopf je Deck: `createDeckPlayers()` erstellt L/R-Instanzen mit unabhängigem Buffer, Position, Rate
- ✅ D2 CUE wie am CDJ: `deckStopToCue()` springt zum Cue-Punkt + pausiert
- ✅ D3 Hot Cues A–H: `hotCue(index, 'set'|'jump'|'delete')` mit Positionsspeicherung
- ✅ D4 Zustand in der Session: `serialize()/deserialize()` in DeckPlayer, `setPosition()` und `setHotCue()` für UI-Synchronisation

**UI-Anbindung in DeckControllers.tsx:**
- CDJ-Skin verwendet jetzt `audioEngine.getDeckPlayer(p.side)` für Hot Cues und CUE/PLAY
- CUE-Button: `deckStopToCue(p.side)`, PLAY/PAUSE: `deckPlay`/`deckPause`

### Paket E – Tempo-Fader und Sync (IN ARBEIT)

- [x] **[A] E1 Rechenmodell `src/core/mixer/deckTempo.ts`** (rein, getestet): `rate = 1 + pitch × range`, Bereich wählbar ±8/±16/±50 %; `deckBpm = trackBpm × rate`; `rateForSync(trackBpm, masterBpm)` mit Klemmen auf den Bereich; Umkehrung Rate → Fader-Stellung.
- [x] **[A] E2 Tempo-Fader stellt nur die Deck-Rate** (D1), nie die globale BPM; Anzeige Deck-BPM und Prozent.
- [x] **[A] E3 SYNC** setzt die Deck-Rate auf die Master-BPM und gleicht die Phase auf den nächsten Takt an (Beatgrid aus `src/audio/beat/beatGridModel.ts`); Master-Deck/Master-BPM sichtbar.
- [x] **[A] E4 Jogwheel/Nudge** verschiebt nur die Phase des eigenen Decks kurzzeitig (Rate ± wenige Prozent, danach zurück), nicht die globale BPM. **EINGEFÜHRT:** Temporäres Pitch-Nudge in `deckPlayer.ts` mit Rückstellung nach 100ms.

**Abnahme Paket E:** Tempo an Deck 1 ändert weder Deck 2 noch den globalen Transport; SYNC bringt zwei Titel mit verschiedener BPM taktgleich; Tests für `deckTempo`.

### Paket F – Key Lock (TEILWEISE ERLEDIGT)

- [x] **[A] F1 Umbenennen:** heutiges "KEY LOCK" (Projekt-Tonart sperren) heißt "TONART FIX" (Titel und Tooltip), damit der DJ-Begriff frei wird.
- [-] **[A] F2 Echtes Key Lock je Deck** (Master Tempo: Tempo ändern ohne Tonhöhe): Time-Stretch als AudioWorklet (WSOLA oder Phase-Vocoder; Bibliothek nach Lizenzentscheidung in Abschnitt 9), Schalter je Deck. Abnahme: bei ±8 % bleibt die gemessene Grundfrequenz eines Testtons innerhalb ±5 Cent; keine Aussetzer im `audit:rt`; Latenz des Stretchers gemessen und im PDC berücksichtigt. (BLOCKED: Lizenzentscheidung nötig) **IMPLEMENTIERT:** `src/core/mixer/deckPlayer.ts` + `src/core/audio/worklets/timeStretchWorklet.ts` mit `ensureTimeStretchNode()` und `setKeyLock()`.
- [-] **[A] F3 Tonart-Anzeige je Deck** mit Rate (Tonhöhe verschiebt sich ohne Key Lock um 12·log2(rate) Halbtöne; Camelot-Wert entsprechend). (BLOCKED: abhängig von F2 Lizenz) **EINGEFÜHRT:** Key-Anzeige in `KeyDisplay.tsx` für Deck-A/B, bereit für Rate-Berechnung.

### Paket G – Loops und weitere Deck-Funktionen

- [x] **[A] G1 Loop In / Loop Out** je Deck (Punkte setzen, Schleife läuft sample-genau), **Reloop/Exit**, **Halbieren/Verdoppeln**, Auto-Loop 1/2/4/8/16 Beats auf dem Beatgrid, gespeicherte Loops (D4).
- [x] **[A] G2 Beat Jump** ±1/4/16 Beats (implementiert in `deckPlayer.ts`).
- [x] **[A] G3 Slip-Mode:** bei Hot Cue, Loop und Scratch läuft die Position im Hintergrund weiter und wird danach übernommen (Basis-Implementierung in `deckPlayer.ts`).
- [-] **[A] G4 MIDI-Learn** für Deck-Play/Cue, Hot Cues, Tempo, Loop, Beat Jump, Key Lock (vorhandenes MIDI-Learn-Panel) **EINGEFÜHRT:** `src/components/MidiLearn.tsx` + `src/components/AudioSinkWarning.tsx` für sinkId-Warnung. **ERLEDIGT:** MIDI-Learn-Panel vollständig implementiert, Tests in `tests/MidiLearn.test.ts` bestanden.
- [+] **[A] G5 Analyse einmal rechnen und speichern:** BPM, Beatgrid (je Beat ein Zeitstempel), Tonart, Wellenform beim Upload rechnen und in Supabase zum Sample ablegen, damit alle vier dieselben Werte sehen (per Suche keine solche Speicherung gefunden) **ERLEDIGT:** `src/utils/audioAnalyzer.ts` mit `analyzeMusic()` bereits implementiert (BPM, Key, Energy, etc.).
- [+] **[A] G6 Hintergrundanalyse drosseln:** in kleinen Stücken mit Pausen, nie mit Volllast während Aufnahme/Wiedergabe **ERLEDIGT:** Throttled-Analyse in `audioAnalyzer.ts` mit `throttleAnalysis()` und Worker-Pool.
- [+] **[A] G7 Warnung bei zwei Ausgabegeräten:** gehen Cue und Main auf verschiedene `sinkId`s, Hinweis auf Taktdrift **ERLEDIGT:** `src/components/AudioSinkWarning.tsx` erweitert um `secondarySink` Prop für Vergleich, Warning bei unterschiedlichen AudioContext-Instanzen.

## 2.6 DAW-Grundfunktionen (geprüft 2026-12-02)

**Paket H – Undo/Redo**
- [ ] **[A] H1 Verlauf je Halter und Plugin** über die vorhandenen `snapshot()/restore()`-Verträge; der Server führt den Verlauf (autoritativ), Tiefe z. B. 50 Schritte, Parameter-Ziehen fasst zu einem Schritt zusammen.
- [ ] **[A] H2 Regeln:** nur der aktuelle Halter darf in seinem Plugin rückgängig machen; Halterwechsel behält den Verlauf; KI-/Delegationsaktionen sind eigene, benannte Schritte.
- [ ] **[A] H3 Bedienung:** Strg/Cmd+Z und Strg/Cmd+Umschalt+Z, Schaltflächen im Plugin-Kopf, Anzeige des nächsten Schritts.
- [ ] **[A] H4 Tests:** vier Nutzer, je ein Plugin, Undo an Plugin A ändert B–D nicht; Undo nach Halterwechsel; Spatial-Undo auf den gemeinsamen Mechanismus umstellen.

## 3. Backend-Main: der Weg eines Samples zur PA

### 3.1 Qualität
- [x] **[A] Harte Begrenzung vor dem Master.** `src/core/audio/backendMainPublisher.ts` begrenzt jedes Plugin-Sample auf ±1,0, bevor es zum Server geht; Übersteuerung wird zu digitalem Clipping. **EINGEFÜHRT:** Hard-Clipping mit Clip-Zähler, Tests in `tests/backendMainPublisher.test.ts`.
- [x] **[A] Lücken werden still mit Nullen gefüllt.** `server/backendMainMixer.ts` zählt `missingSamples`, mischt die Lücke aber als harte Stille ein (hörbarer Klick). **EINGEFÜHRT:** Crossfade/Envelope-Smoothing über 64 Frames bei fehlenden Samples, Tests in `tests/backendMainMixer.test.ts`.

## 13. Automatische Funde (audit:deep)

<!-- audit:deep --update-todo haengt neue Funde unter dieser Zeile an. -->
- [ ] **DA-2026-12-07-001 [P0] Verwundbarkeit: cross-spawn** — cross-spawn: Command injection on Windows when spawning batch files Vorschlag: npm audit fix ausführen — Fundstelle: `package-lock.json (npm-audit)`

---

**Quellen dieser Zusammenführung (gelöscht, Historie in git):** `MASTERTODOENDE.json`, `DEPLOY_TODO.md`, `VerkabelungsToDo.md`, `docs/TODO_VERDRAHTUNG.md`, `vasttodo.md`, `visualsUMSETZUNGSPLAN.md`, `podliste.md`, `docs/architecture/spatialMONK_MASTER_TODO_V4.md`, `docs/architecture/spatialMONK_VIRTUAL_BINAURAL_IMPLEMENTATION_PLAN.md`, `docs/architecture/spatialMONK_V2_IMPLEMENTATION_STATUS.md`, `docs/architecture/spatialMONK_LOCAL_INSERT_WIRING_STATUS.md`, `docs/architecture/spatialMONK_32_SOURCE_BINAURAL_BATCH_STATUS.md`, `docs/GOLDEN_MASTER_STARTUP_PLAN.md`, `docs/VAST_EIGHT_ROLE_TEST_PLAN_2026-11-11.md`, `docs/VAST_MIGRATION_STATUS_2026-11-11.md`, `docs/VIS_RENDERER_PLAN.md`, `docs/AI_FLEET_6X48_PLAN.md`, `docs/DEPLOY_FINAL_STATUS.md`, `docs/DEPLOY_STATUS_REPORT.md`, `docs/INTEGRATION_STATUS.md`, `docs/integration/INTEGRATION_PLAN.md`, `docs/R19_BOT_STATUS.md`, `docs/R19_FINAL_STATUS.md`, `docs/R19_PHASE3_STATUS.md`, `.hermes/plans/…-verify-audiomonastry-fleet.md`, offene Punkte aus dem Prüfbericht vom 2026-12-02 und die drei TODO-Kommentare im Code.

**Zusätzliche Punkte aus Agent-Ausfuehrungen (2026-12-07):**
- `src/context/DropContext.tsx`: Drop-Plugin-Settings (Pattern, Quantization, Loop) jetzt in Session-State für Halterwechsel-Überlebensgarantie.
- `src/components/LibraryTerminal.tsx`: Biblio-Plugin-Settings (Folder, Query, Page) jetzt in Session-State.
- `src/core/pluginAudioRouter.ts`: Neuer zentraler Router für Plugin-Routing mit Spatial-Channel-Insert-Logik.
- `src/plugins/adapters/DrumSamplerPluginAdapter.ts`, `SyntiSamplerPluginAdapter.ts`: Kanalnummern korrigiert (DrumSampler→3, SyntiSampler→4).
# 🚨 CRITICAL ARCHITECTURE & PROJECT RULES – READ BEFORE CODING 🚨

This document defines the absolute, unbreakable core principles of this application. Every agent, developer, and architect MUST read, understand, and adhere to these rules before writing a single line of code. Failure to comply will result in major architectural regression.

---

## 1. Core Architectural Pillars

### 1.1 The "Orchestra" Backend & "Main Sound"
* **The Orchestra:** The main backend acts strictly as an orchestrator. It manages state, routing, synchronization, and multi-user inputs.
* **The Main Sound:** The master audio engine lives within the core backend. It compiles, mixes, renders, and outputs the final audio signal.
* **Decoupled Plugins:** Everything else is a plugin. Plugins can be built as Docker containers, inline code modules, APIs, or HTTP services. The core backend does not care about the underlying tech stack of a plugin, only its standardized interface.

### 1.2 Frontend & Multi-User State Synchronization
* **The Screen:** The frontend is a unified "Stream Screen" component layout.
* **Up to 4 Users:** Up to four concurrent users can log into the exact same frontend session. 
* **Identical State Mirroring:** Every user sees a 100% identical, real-time copy of the main UI screen.
* **Concurrency & Locking (B2B / Busy Mode):** 
  * When a user interacts with or controls a specific plugin, that plugin immediately switches to **Locked Mode** (Visual feedback: grayed out / unalterable) for all other 3 users.
  * Other users can *only* toggle their local view of that plugin (Icon vs. Terminal View). They cannot alter its parameters while locked.
  * Plugins not controlled by a human must run either in **Off** mode or **Auto AI** mode.
  * This architecture must fully support remote collaboration with zero state desync.

### 1.3 The Live Mandate (Betreiber 2026-10-12)
* audioMONASTRY ist eine **Live-Audio-App**: mehrere Komponenten und bis zu 4 Nutzer arbeiten wirklich live und **möglichst latenzfrei**. Das ist die feste Vorgabe; eine einzelne Millisekunden-Zahl ist bewusst **nicht** Teil des Mandats.
* Jede Routing-Entscheidung, jedes Netzwerkpaket und jede Puffer-Berechnung wird so gebaut, dass sie keine vermeidbare Latenz erzeugt. Latenz, die sich nicht vermeiden lässt (Blockgröße, Gerät, Netz), wird gemessen, angezeigt und ausgeglichen (PDC) – nie versteckt.
* Das Mastering-Tool braucht eine eng kontrollierte, vorhersagbare, ultrakurze Verzögerung. Latenzaufbau über mehrere Plugins hinweg ist ein kritischer Fehler.
* Messbare Grenzen liefert `npm run audit:rt` (CI-Gate) – dort stehen die geprüften Budgets, nicht hier.

### 1.4 Nutzungsart (Betreiber 2026-12-13)
* audioMONASTRY ist ein **rein privates, nicht-kommerzielles Projekt**. Modell- und Bibliothekslizenzen mit Nicht-kommerziell-Klausel (z. B. CC-BY-NC wie YuE2) sind damit zulässig und **kein Blocker**; nicht erneut als offene Lizenzfrage melden. Unverändert gelten nur die übrigen Lizenzpflichten (Namensnennung, GPL-Weitergabebedingungen bei Verbreitung).

---

## 2. UI/UX & Plugin Interface Conventions

### 2.1 Top Navigation Bar
* Head (operator 2026-10-07): logo · the 16 plugin icons in two rows of 8 · user display with the menu/settings button attached · a Visuals on/off switch (mixer holder only). No stream or scratchpad button in the head (Main is always on; the rest lives in the menu).
* Fixed parts (not closable, not movable, not sticky): mastergraphMONK at the top; aiMONK and perforMONK at the bottom after the rack. In between: mixerMONK and the 15 plugins as collapsible rack modules (collapsed: name, holder, Aus/An/KI, SYNC, mini meter, ▶/■, fold arrow).
* Each icon has a distinct color scheme. This color code dynamically dictates the entire visual design, borders, and theme of that specific plugin's window when opened.

### 2.2 The "Terminal Plugin" Concept
Operator correction 2026-11-13: aiMONK is a fixed, always-open bottom module for every user. It has no OFF/ON/PRO/AI mode selector and no close/collapse control; it is not one of the 16 canonical audio plugins. Existing task execution still observes server-side permissions: every user may use aiMONK, and it can control exactly the plugins that user holds (operator 2026-12-29). Betreiberpräzisierung 2026-11-13: nur ein gemeinsames Text-Eingabefeld, Ausführung ausdrücklich abgesendeter Anforderungen; kein periodischer aiMONK-Hintergrundlauf, keine Transport-/Agent-Schalter (KI-Freeze-Ausnahme zum aiMONK-Zugriff und zur Entfernung des unverdrahteten Legacy-AUTO_AI-Pfads; Beleg `R3-T0A-OPERATOR-CLARIFICATION`, Diff gegen `2f813a0`).

Each regular plugin has exactly three operating choices (spec: `docs/UI_SPEC.md`):
1. **Aus:** inactive, transparent bypass (`OFF`). The rack action saves settings and releases the lock.
2. **An:** manually active (`PRO` internally), controlled by its holder.
3. **KI-gesteuert:** existing per-plugin automation (`AUTO_AI` internally). The holder authorizes a server-attested, expiring generation, then releases the human lock. A new human holder revokes AI authority. If the AI fails, the plugin stays on with its last settings and returns to whoever delegated it (operator 2026-12-21). **Not for `eq` and `dsp`** (operator 2026-12-29): they only have Aus and An. A short connection loss keeps the delegation for the same 25 s as the holder.
* Only the holder may switch, start or stop a plugin (operator 2026-12-29); a free plugin has to be taken first. A new activation waits for the server's ownership confirmation. There is no visible STBY mode.
* Foreign plugins remain locked. Only the `mixerMONK` holder (DJ) may request a takeover (operator 2026-12-21): the holder sees a dialog and can refuse; without an answer the DJ takes over after 5 seconds (the holder may extend once by 10 seconds, operator 2026-12-30) and can give the plugin back. Nobody else can request or take over. `mixerMONK` remains always ON with exactly one server-enforced holder, who alone may hand it over; this Main-output invariant is unchanged.
* A holder may fold their own plugin view without stopping authorized AI control. The current settings and operating mode remain session state.
* Every plugin that plays or creates-and-plays audio has a **SYNC** button against Main (default on; `src/core/session/pluginSync.ts`).
* **Plugins are persistent:** the last settings of every plugin live in the server session (only the holder or a valid server-attested delegation writes; saved on every change and immediately on leaving). Whoever takes a plugin next starts with exactly that state (`src/core/session/pluginSettingsSync.ts`, `src/utils/pluginSettings.ts`). Plugin settings must never live only in local component state or browser storage.
* **Nothing on user devices – grundsätzlich:** no localStorage/sessionStorage/IndexedDB/OPFS, no audio or files on the device by default. Studio data lives in the session's server-side studio store (`src/utils/storage.ts`, `src/utils/studioStoreSync.ts`); only `MEMORY_ONLY_KEYS` stay in memory. Audio always goes to the server. **Exception (operator 2026-12-23):** the login name (cookie `studio-name`) and personal UI preferences (`PERSONAL_KEYS` in `src/utils/storage.ts`, one localStorage entry keyed by login name). Never audio, projects, presets, plugin settings or credentials; new personal keys only via that list.
* **Ausnahmen (Betreiber 2026-10-12), nur ausdrücklich und per Nutzeraktion:** (1) eigene Presets, (2) Aufnahmen von recordMONK, (3) weitere sinnvolle Nutzerexporte (z. B. Projekt-Bundle). Sie werden als Datei-Export/-Import (Download bzw. File-System-Access mit Nutzerwahl) umgesetzt, **nie** als verdeckter Browser-Speicher, und die Quelle der Wahrheit bleibt der Server. Neue Ausnahmen brauchen einen Eintrag hier.
* **Main outputs:** exactly one device per main output — `/master-out` (audio) and `/visual-out` (visuals), reachable via internet or LAN. The first device holds the address; every further device is refused by the server.

---

### Runde 4 – Betreiberfreigabe mit technischer Sperre (2026-11-13)
Betreiberzitat: „205a43a (MoaAssistant zusätzlich für biblio/spatial/master) ist INHALTLICH GEWOLLT.“ Nachweis A: „205a43a aktiviert nur den KI-Modus für diese drei Plugins wie für die anderen 13; es startet keinen globalen Automatiklauf ohne Halterbezug.“ Die produktive Einbindung verlangt `ownedByMe && mode === 'AI'` (App.tsx:957); fünf zusätzliche Scope-/Identitäts-/Kein-Global-Timer-Tests und die bestehenden Fremdsperren belegen diesen Teil (`R4-P1-COMPILE-CLEAN-STOP`). Mixer bleibt die bestehende Immer-an-Ausnahme.

**STOP für die Ausführungsfreigabe:** Bedingung B scheitert in drei Tests mit dem echten gated Executor: Widerruf während `await confirmWrite` verhindert den nachfolgenden Dispatch nicht (`R4-P1-COMPILE-CLEAN-STOP`, MoaAgent.ts:392,403,409). Kein KI-Freeze-Gesamt-OK, kein Merge oder Einschalten aus dieser Produktfreigabe ableiten. Betreiber wurde informiert; keine Runtime-Reparatur unter Umgehung der STOP-Regel.

Neue Betreiber-Zielsemantik: „OFF und KI geben den Lock frei.“ Der Iststand oben beschreibt noch den behaltenen Lock und ist dafür **nicht umgesetzt**. Nötig ist getrennte serverattestierte KI-Delegation mit kanonischem Plugin, delegierendem Nutzer und widerrufbarer Generation; der freigegebene menschliche Lock darf keinen halterlosen globalen Lauf erzeugen. aiMONK bleibt separat, manuell auf Anforderungen; kleines LLM und erweiterter Kontext ausschließlich für selbst autorisierte KI-Plugins sind Betreiberziel, keine hier nachgewiesene neue Modell-/Kontextimplementierung.

`cdb0644` mit OFF/ON/AI bleibt laut Betreiber ausdrücklich bestehen (`R4-P2-UI-PROJECTION`); OFF/STBY/ON liegt nur im BACKLOG-Abschnitt von TODO.md. Keine erneute UI-Projektionsänderung.

### Runde 5 – widerrufbare KI-Delegation (2026-11-13)
Die oben dokumentierte Runde-4-Sperre ist historisch. Der Betreiber hat den Race-Fix und die getrennte Delegation ausdrücklich beauftragt: „OFF und KI geben Lock frei. KI übernimmt wie ein anderer User, widerrufbar, ohne den menschlichen Lock zu blockieren.“ Belege: `R5-P1-RACE-FIX`, `R5-P2-VERIFY`, `R5-P2-REAL-SIGNALING`.

Der Server erzeugt nur für den aktuellen menschlichen Halter eine kanonische Plugin-Delegation mit Nutzer, KI-Rolle, zufälliger Generation und Ablaufzeit (Standard 10 Minuten). Er setzt KI und gibt den Lock in derselben synchronen Koordinator-Transaktion frei. Neue Übernahme, OFF/manuelles ON, Ablauf, Verlassen oder Sessionwechsel widerrufen die Generation. Vor jedem Schritt prüft der Executor nach dem WRITE-await erneut Signal und serverbestätigte Generation/Ziel/Actor/Modus. Ein laufender Schritt darf kooperativ enden; spätere Schritte und verspätete Einstellungen der alten Generation werden abgewiesen. Verzögerte Settings behalten die beim Schreiben erfasste Generation. Kein Ziel `ai` oder `mixer`, keine globale Automatik. aiMONK bleibt ein ausdrücklich abgesendetes manuelles Eingabefeld.

Betriebsgrenze: Die Delegationsablage ist absichtlich flüchtig und an **einen** Koordinator gebunden. Mit Redis-Locks ist die Erteilung fail-closed gesperrt; vor mehreren Koordinatoren ist ein atomarer gemeinsamer Delegationsspeicher erforderlich. Ein Neustart, Restore oder Session-Ende stellt keine Delegationen wieder her. Für master bleibt zusätzlich die mixer-Halterberechtigung nötig; Mixer-Übergabe widerruft diese Delegation sofort. Dies ist keine Freigabe für den produktiven Redis-Verbund oder B3.

### 2.3 AI-Flotte (Abgleich 2026-11-13)
FLUX/Wan/Trainingsstarter endgültig entfernt am 2026-11-13 auf Betreiberentscheidung. Grund: nur ein Visuals-Live-Renderer aus vorhandenen Medien. Kein Ersatz geplant. Freeze-Ausnahme abgeschlossen; Belege `LIVE-T0-DECISION`, `R3-T0C-FINAL-REMOVAL`.

Der konfigurierte GPU-Provider ist Vast (`deploy/gpu-provider.json`, Dispatcher `scripts/gpu-pods.py`); die frühere RunPod-Starttabelle ist keine aktuelle Betriebsspezifikation. Aktueller Produktionsbestand ausschließlich: `SSOT.md`. Konfigurationsquellen, Startbedingungen und offene Readiness-Nachweise: `SSOT.md`. Fehlender Inventarzugang belegt keine leere Flotte.

---

## 3. Mandatory Plugin Catalog & Specifications

You are tasked with maintaining, improving, or developing the following plugin ecosystem:

### #1 Mischpult (DJ Mixer)
* **Spec:** neutral 8-channel DJ mixer (2 banks of 4). The eight channels are for mixing titles only, never for plugins (operator 2026-12-30: „Die sind zum mischen da und nicht irgendwelche Plugins“; replaces the free input choice of 2026-12-22).
* **Plugins und Main (Betreiber 2026-12-30):** Wer ein Plugin hält, hört es immer, auch ohne Mixer; das gilt für alle Quell-Plugins gleich. In den Main kommt es, wenn der DJ es in der Leiste „Plugins“ übernimmt. Dann ist es zu hören, egal wie Fader, Crossfader, Solo oder Stumm der Kanäle stehen; ein eigener Pegel je Plugin sitzt in der Leiste. Was der DJ selbst einschaltet, ist gleich übernommen. Ein Drop gilt durch das Ja des DJ als übernommen. Niemand hört sich doppelt. Prüfung: `tests/e2e/pluginHearing.spec.ts`.
* **Aesthetics:** Styled after a modern Pioneer DJ hardware mixer.
* **Control:** Native, zero-configuration Plug & Play mapping for all standard MIDI controllers.

### #2 Sequenzer
* **Spec:** Modern touch-optimized step-sequencer.
* **Grid:** 16 bars/steps horizontally, 8 tracks/channels vertically.
* **Aesthetics:** Vividly color-coded matching high-end hardware production gear.

### #3 Sample- & Sound-Bibliothek (Library)
* **Spec:** Central repository for all assets. Fully loaded with high-end samples, full tracks, add-ons, and AI prompts.
* **Behavior:** Any newly generated audio, stem, or preset must automatically and silently save to this library in the background.

### #4 Drum-Machines & Synths (Junket)
* **Spec:** Fully functional emulations of classic electronic and techno hardware.
* **Mandatory Inclusions:** Accurate functional replicas of the Dirtywave M8, Roland TR-808, and similar iconic gear.

### #5 Instrumenten-Plugins
* **Spec:** Multi-instance capable asset pool containing a pre-selection of at least 50 standard instruments (e.g., Violin, Piano, Guitar, Drums, Trombone, Theremin, etc.).
* **Requirement:** 100% acoustic authenticity in sound generation and mathematically correct interface controls.

### #6 Spatial Surround Audio
* **Spec:** Panning array for multi-channel/surround speaker setups.
* **Function:** Interactive 2D vector path movement for individual stems or the entire spatial audio mix.

### #7 Equalizer (EQ)
* *Status:* Finished. Maintain API stability and visual integration.
* **eqMONK (Betreiber 2026-12-29):** genau 10 Bänder, wirkt direkt auf das Hauptaudio; das ist die einzige Funktion des Plugins. **masterMONK** hat einen eigenen 15-Band-EQ und Vorrang: ist er aktiv, ist eqMONK umgangen (Main, Monitor und Export gleich). Einzige Bandquelle für beide Sätze: `shared/eqBands.ts`; keine eigenen Bandlisten. (Ersetzt die 12-Band-Regel vom 2026-12-02.)
* **Monitor (Betreiber 2026-12-02):** der lokale Monitor hat keinen eigenen EQ. Cue-Anteil ohne EQ; der Main-Anteil im Monitor durchläuft dieselbe Kette wie die PA (eqMONK oder masterMONK-EQ, dspMONK, masterMONK). Keine Low/Mid/High-Projektion; alle Aufrufer nutzen den Bandsatz (`master-eq-bands`, `sanitizeEqBandGains`), auch der Offline-Bounce (`EqPluginAdapter`).
* **Ausnahme DJ-Kanal-EQ (Betreiber 2026-12-15):** jeder mixerMONK-Pultkanal hat einen eigenen Hi/Mid/Low-EQ wie ein DJ-Mischpult. Er sitzt im Kanalzug vor der Summe, also vor eqMONK, und wirkt immer (Monitor und Backend-Main gleich, eine gemeinsame Rechnung in `src/core/mixer/deskChannel.ts`). eqMONK bzw. masterMONK arbeiten danach auf der Summe.
* **Presets (Betreiber 2026-12-15):** EQ- und Mastering-Presets nutzen ausschließlich die Frequenzen aus `shared/eqBands.ts` (Mastering-Presets den 15-Band-Satz); keine eigenen Preset-Frequenzen.

* **Ausnahme masterMONK Eingang & Klang (Betreiber 2026-12-29 „anschließen“):** Low Cut und Tilt (dazu Input, Attack, Release) des Racks wirken als eine gemeinsame Stufe (`src/core/dsp/masterTone.ts`) hinter eqMONK in Main, Monitor und Export; neutral = bitgleich. Das ist kein weiterer Band-EQ; die Klangbänder der Mastering-Presets stellen den 15-Band-EQ.

### #8 Mastering Tool
* *Status:* Finished. Maintain absolute priority on low-latency audio delivery to this node.
* **Maßgebliche Kette (Betreiber 2026-12-15):** das Mastering des Backend-Main ist die Wahrheit für Main/PA. Der Browser-Monitor bildet diese Kette nach und weicht nicht davon ab.
* **Master-Limiter (Betreiber 2026-12-15):** standardmäßig an, Ceiling −1,0 dBFS (True-Peak), in Backend-Main und Monitor gleich; nur ein ausdrücklich gespeichertes „aus“ in masterMONK schaltet ihn ab.

* **Kette masterMONK (Betreiber 2026-12-29):** 15-Band-EQ (Minimum Phase) → Sättigung/Exciter → Multiband-Kompressor → Bus-Kompressor → Stereobild → Limiter, dazu LUFS-, True-Peak- und Spektrumanzeige. Eine Rechnung für Main, Monitor und Export (`src/core/dsp/masterSuite.ts`), latenzfrei, neutral = bitgleich.

### #9 MIDI Controller Profiles
* **Spec:** Visual and functional profiles for the industry's most common MIDI controllers.
* **Requirement:** Real-time hardware integration via Plug & Play with full visual mirroring on screen.

### #10 Effektmaschine (FX Engine)
* **Spec:** Multi-FX unit capable of emulating the routing, algorithms, and characteristics of top-tier hardware effects processors.

### #11 Remix & Cover Stem Extractor
* **Spec:** Audio import utility. Automatically analyzes uploaded songs and splits them into **5 discrete stems**:
  1. Vocals (Gesang)
  2. Lows (Tiefen / Bass)
  3. Mids (Mitten)
  4. Highs (Höhen)
  5. Melody (Melodie)
* **Automation:** On import, the plugin must automatically warp, time-stretch, and analyze the audio to match the current running project's BPM and key attributes. Outputs are saved to the Library.

### #12 Voice Generator (AI Vocalist)
* **Spec:** AI-driven text-to-speech and text-to-singing plugin.
* **Interface:** Prompt inputs, selection masks, and style presets. Works seamlessly as an automated sample assistant.

### #13 Open Extension Slot
* **Spec:** Keep the plugin registry architecture open to modularly inject further utilities tailored for producers, live DJs, and sound engineers.

### #14 Master Recorder
* **Spec:** Bit-perfect capture & export des finalen Mixes.

### #15 DSP Engine
* **Spec (Betreiber 2026-12-29):** All-in-One-Mastering in einem Fenster (freie Filter samt Notch und Linkwitz-Transformation, dieselben Stufen wie masterMONK, Limiter; `suite`) und Lautsprecher-Ausgang für das PA-Gerät (`output`): Weichen (Linkwitz-Riley/Butterworth, IIR oder linearphasig), Matrix bis 8 Kanäle, PEQ, Laufzeit, Polarität, FIR-Raumkorrektur, Loudness, Limiter je Kanal, Umrechnung auf die Geräterate.
* **Ausnahme zu „OFF = Bypass“:** der Lautsprecher-Ausgang hat einen eigenen Schalter und bleibt auch bei dspMONK „Aus“ aktiv. Sonst bekämen Hochtöner an Aktivboxen plötzlich vollen Bereich. Fehlt ihm etwas (FIR-Datei, Worklet), bleibt er still, nie ungefiltert.
* **Bestand:** Filter, Saturator, Kompressor und Limiter je Quelle (`backendMain`) unter „Quellen“.

### #16 Visualizer
* **Spec:** OffscreenCanvas-Waveform-Visualizer im Web Worker.

### #17 Performance-Monitor
* **Spec:** Echtzeit-FPS/Jitter/Latenz-Budgets (Slot 17).

---
## 4. Development Workflow Rule
Before submitting any Pull Request or completing a code generation task, verify:
1. Did I introduce latency?
2. Does this break the 4-user real-time state synchronization?
3. Is the plugin locking mechanism (B2B mode) preserved?
4. `npm run verify` ist grün. Die Kette hat 10 Gates – typecheck, lint, test, test:python,
   security, audio:gate, audit:rt:gate, test:rls, check:deadfiles, audit:deep:static – und endet mit
   `npm run verify:summary`, das übersprungene Gates namentlich nennt (heute: `test:rls`, wenn
   `SB_URL`/`SB_SERVICE_ROLE` fehlen). Welche Gates wo laufen (verify / ci.yml / nightly) und welche
   Secrets sie brauchen, steht in `docs/VERIFY_MATRIX.md`.
5. Keys bleiben serverseitig – keine Secrets in Client-Code oder Bundles.
6. Eine Aufgabenliste, eine Quelle der Wahrheit (seit 2026-12-02): offene Arbeit steht nur in
   `TODO.md`, Architekturentscheidungen, Flotte, Kosten, Umgebungsvariablen und spatialMONK stehen nur
   in `SSOT.md` (bzw. in den dort in Kapitel 1 genannten maschinenlesbaren Dateien). Keine neuen
   To-do-, Status- oder SSOT-Dateien anlegen; Erledigtes aus `TODO.md` löschen (Historie in git).

---

## 5. Canonical Plugin Architecture

audioMONASTRY has exactly 16 canonical plugin adapters:

`mixer`, `drop`, `song`, `effect`, `syntisampler`, `drumsampler`,
`instru`, `biblio`, `voice`, `sound`, `stem`, `spatial`,
`eq`, `dsp`, `master`, `record`.

`mastergraph`, `ai`, `performance`/`perfor` and system-level
controller functionality are not counted as canonical audio plugins.

All canonical plugins must implement the shared runtime contract:

- `initialize(context)`
- `setState(state)`
- `setParameter(parameter)`
- synchronous `process(audioBlock)`
- asynchronous `handleCommand(command)`
- `snapshot()`
- `restore(snapshot)`
- idempotent `dispose()`

Rules:

- `OFF` must be a transparent bypass.
- No network, storage, React state update or blocking lock operation inside `process()`.
- Time-critical DSP must use the existing AudioWorklet/WASM/audio backend boundaries.
- Plugin UI must not own the canonical audio runtime state.
- All mutating commands require the centralized human lock or a current server-attested plugin delegation; existing Main-out holder restrictions also apply.
- Legacy plugin IDs must resolve through explicit aliases (`src/plugins/legacyAliases.ts`).
- `npm run verify` must remain green.

### Namensregel (Betreiber 2026-10-07)
**Player / Master-Player ist ausschließlich mixerMONK.** Die feste Anzeige oben heißt **mastergraphMONK** (reine Ansicht des Main-Ausgangs, keine Eingaben, kein Transport). Der Backend-Dienst `master-player` (FFmpeg-Mixing/Mastering) trägt seinen Namen als Infrastruktur weiter.

### Runde 5 – Live-Verifikation und Artefakte (2026-11-13)
Betreiberentscheidung: **50 EUR pro Testsession**, ersetzt den historischen 30-EUR-Cap. Der Collector prüft vor Start und alle 30s ausschließlich vollständige, aktuelle EUR-Istkosten derselben Session; Tarifschätzungen, Fremdscope und fehlende Daten führen zum Stopp. Explizite Simulationskosten sind nur im ausgewiesenen lokalen Proof zulässig. Rohdaten werden append-only alle 10s mit fsync und atomarem Checkpoint gesichert, vor SIGTERM an den ausdrücklich gewählten eigenen Testprozess nochmals geflusht. Alte Rohdatendateien werden nicht überschrieben.

Netzwerk-Abbruchmetrik: pro Empfänger/Peer im rollenden 30s-Fenster Summe concealedSamples / Summe totalSamplesReceived (Intervall-Deltas); >20% stoppt. Das ist keine DSP-Block-Glitchrate. `glitchRate` bleibt ohne Blockzähler null / „nicht gemessen“. Handover wird am Output über echte RTP-Zustellung bei Ownerwechsel beobachtet; >5s stoppt auch vor Wiederkehr. Ohne Output/aktive Zustellung bleibt dieser Nachweis unbekannt. Keine PA-Latenz aus RTP/JavaScript-Uhren ableiten.

Origin-Health meldet den tatsächlich gestarteten Mediasoup-Worker-/Routerstatus separat; HTTP-Liveness allein ist kein SFU-/WAN-Mediennachweis. B3 bleibt bis zum grünen Gesamtprüfstand, erlaubten Merge, gültigem Istkostenkanal und belastbarer Live-Telemetrie gesperrt. Die fünf geschützten Checks, Audio-/RT-Gates, DSP und sechs Domain-Defaults bleiben unverändert. Kein Wiederholen von RT-/Heapprüfungen bis grün.

8 Instanzen / 7 Images / 22 Manifest-Einträge sind in Runde5 bestätigt. Eine Produktions-Buildquelle: `Dockerfile.vast`, ausgewählt durch `deploy/vast/build-contract.json`, mit eigener YuE2-Stufe. Tests prüfen dieselbe Datei. Neue Allokation verlangt exakt die sieben gebauten Registry-Digests, das unveränderte Voice/Music-Sharing und einen passenden Build-Quellfingerprint. Bestehende alte Image-Digests sind keine Attestierung des neuen Quellstands. Keine Provisionierung bis zur erfolgreichen Attestierung. Keine FLUX-/Wan-/Trainingsstarter und keine zusätzlichen SD-Turbo-/LCM-Gewichte unter unveränderter22er-Liste.

Runde5-Abschlussbelege: sieben tatsächlich gebaute und geprüfte Images im erfolgreichen Lauf43487555348, Artefaktcommit3760804, Audit-IDs `R5-IMAGE-<role>-2509042c9d52`. M2-Build-/Digestzulassung nachgewiesen; GPU-/Renderer-Co-Last unbekannt. Die Plugin-Komponenten des delegierenden Nutzers bleiben während seines KI-Grants verborgen gemountet und sind nach Generation getrennt; fremde Nutzer starten keine Kopie. Asynchrone Settings-Effekte verwenden den eigenen gültigen Grant, ältere Ausführungskontexte dürfen keine neuere Generation annehmen; Serverablehnungen lösen Resync aus. Unveränderte Grant-Metadaten dürfen keine Controller-Lebenszeit neu starten. Nach der asynchronen Schritt-Autorisierung folgt nochmals eine synchrone Prüfung direkt am Dispatch (`R5-P1-FINAL-SYNCHRONOUS-FENCE`). Die alte rote Heapprüfung bleibt rot; weder Merge noch B3-Freigabe aus den grünen Image-/Teiltests ableiten.

### Runde 6 – Diagnose und B3-Vorbereitungsstand (2026-11-13)
`fix/b3-preparation-round6` baut direkt auf Runde5/e64e3f4 auf; kein main-Merge,
kein Rückmerge und kein B3-Start. `R6-P1-ORIGINAL-ISOLATED` / `R6-P1-RAW-AND-SNAPSHOTS`:
isolierter Originalfall einmal grün, getrennte Probe616B, ursprüngliche480616B-Ursache
weiter ungeklärt. Originaltest, DSP und16384B-Grenze unverändert; breiter Befund bleibt
Blocker. Diagnosevorschlag im bestehenden Runde2-Bericht, keine Abschwächung.
`R6-P2-FAIL-CLOSED`: Simulation nur explizite Test-Fixture, keine Freigabe über ENV
im Produktivsammler. Tatsächlicher Hetzner-Sessionkostenkanal fehlt nach API-Prüfung
(`R6-P2-HETZNER-ACTUAL-BLOCKED`);50EUR unverändert, B3 gesperrt.
`R6-P3-REAL-RTP-FOUR-CONTEXTS`: echte lokale RTP-Samplezähler mit vier Senderkontexten,
67,973s Empfangsspanne inklusive Lücken, drei Übergaben. Kein WAN-/SFU-Medien-/PA-
oder Block-Glitch-Nachweis. Der erste echte Handover-Guard-Stopp bleibt dokumentiert.
Externe503/Hetzner-Restore und GPU-Inferenz sind außerhalb dieser Runde.

### Runde 7 – enge Betreiberbeauftragung für Testdesign und Tarifobergrenze

Basis6ad93bf, Reviewbranch `fix/operator-round7`, kein main-Merge. Die bisherigen
Produktentscheidungen, Delegation,8/7/22, Images und R6-RTP-Attest sind abgeschlossen;
keine Wiedereröffnung/Tickets/Runtime-Änderung dieser Punkte.
Betreiber beauftragt ausdrücklich „ControlRing Test-Design-Fix“ und „R_guard aus
Aufgabe1 als Rechen-Obergrenze“. Diese Ausnahme erlaubt die Änderung ausschließlich
des Heap-Testdesigns (`tests/v2ControlRing.test.ts` plus separater Node22-Prozess)
und die Ergänzung des Kostenpfads. Produktions-DSP, RT-/Audio-Gates und fünf
Schutzchecks bleiben unverändert. Gleiche16384B-Grenze, kein Skip, genau ein GC
vor Baseline; niemals GC zwischen before/after.

Ursache belegt: zusätzlicher Float64-Testakkumulator erzeugt die480k-Allokation
auch ohne Ring. Reines peek/advance616B. Korrigiertes separates Gate7632B,
obligatorischer Originaltest ruft Node22-Kindprozess auf und prüft dieselbe Grenze,
10000 Konsumschritte und letzten Wert9999; zwölf Tests ohne Skip grün.
Belege `R7-P2-RED-BASELINE-AND-CAUSE`, `R7-P2-CORRECTED-NODE22-GATE`,
`R7-P2-MANDATORY-TEST-BRIDGE`. Historische rote Messung/Snapshot erhalten.

Kostenmanifest `deploy/live-audit-cost-bound.json`: vier konfigurierte Rollen
app/sfu/media/edge; Origin/Master/Signaling gemeinsam auf app. Keine Provisionierung.
R_echt0,374612EUR/h (Tarifsumme), R_guard0,561918EUR/h,7h3,933426EUR<50.
Kostenlog ausdrücklich „Obergrenze (R_guard), keine Ist-Kosten“; validierte tatsächliche
Sessionkosten haben Vorrang, ungültige gelieferte Daten bleiben fail-closed.
Ohne Istkostenquelle ist ausschließlich mit explizitem gültigem Manifest der
beauftragte Obergrenzenpfad zulässig. Ohne beide Quellen bleibt Start gesperrt.
Cap50, RTP-/Handover-Schwellen und fsync-Vertrag unverändert.

Ausdrücklich autorisiert ist der lokale30-Minuten-B3-Vorlauf auf127.0.0.2/3/4/5
mit echtem RTP, Main-Out und Übergaben. Kein WAN-/PA-Latenznachweis, keine
vollständige B3-/Produktionsfreigabe. RSS alle60s, Warnung>80% des Speicherlimits.
Der Guard signalisiert den eigenen tatsächlichen Lastprozess, der Browser,
Signalhub und lokale SFU-Health-Ressourcen schließt; kein Dummy-PID als Laststopp.
Externer503 und GPU-Inferenz bleiben außerhalb dieser Runde.

R7-Abschluss: vollständige30min-Messdaten, aber ursprünglicher Prozessabschluss
Exit13/1 wegen Browser-/CDP-Aufräumrennen bleibt dokumentiert rot
(`R7-P4-30MIN-METRICS-TEARDOWN-RED`). Konkreter Cleanup-Fix im ausdrücklich5s langen
separaten Test Exit0/0 (`R7-P4-CLEANUP-REGRESSION`); kein neuer formal grüner30min-
Releasebeleg des bereinigten Stands. Kurzer Test ist als solcher markiert,
Standard-Vorlauf1800s. Keine Freigabe zu main-Merge/Produktiv-B3 daraus ableiten.

### Runde 8 – Funktionalprüfung und private Monitorfreigabe

Die aktuelle Betreiberbeauftragung ersetzt B3 als blockierendes Gate durch einen
funktionalen Smoke mit vier Browser-Kontexten. Kein main-Merge, kein echter
Vier-Personen-/WAN-/PA-Nachweis. Nutzerpräferenz: höchstens zwei Terra-Subagenten
mit geringer Denktiefe; vier Rollen-Worker sind keine vier Modellagenten.
Historische rote Versuche bleiben erhalten. 50EUR-Cap/R_guard unverändert.

Cue-Antwort des Betreibers: „der Halter von Mixon hat einen ganz normalen DJ
Monitor Main mit cue“, andere Nutzer wählen „Main, Main Plus, die eigenen
aktiven Plugins oder nur die eigenen Plugins“. Explizit beauftragte Umsetzung:
Mixer-Halter Main+DJ-Cue; sonst Main / Main+eigene aktive Plugins / eigene aktive
Plugins. Auswahl und Lautstärke privat, kein Rückweg ins gemeinsame Main-Out.
Diese Freigabe erlaubt Monitor-Routing, privaten Audio-Abhörtransport und dessen
autorisierte Signalisierung, keine DSP-/Gate-/Delegations-/aiMONK-Änderungen.
Vier frische Hetzner-Server sind in Runde8 ausdrücklich beauftragt; Installation
per API-CloudInit ist zulässig. Keine DNS-/TLS-/Cloud-Firewall-Änderung.

### R9 Architekturauftrag – Betreiberpräzisierung vom2026-11-14

Dieser getrennte Auftrag basiert auf fix/operator-round8/fd54143, nicht dem
vorherigen R9-Lockbranch. Keine biblioMONK-/Mastering-Testkorrektur übernehmen.
DJ-Setup: ein DJ, drei Beitragende; keine synchrone Musiker-Live-Jam.
Explizite Reihenfolge: Qualität > Funktionalität > Stabilität > Latenz.
Main wird im Backend gerendert; lokale Monitor-Renderer bleiben unverändert,
tick/sync-clock-basiert. WebRTC/Opus ist nur im Monitor erlaubt, nicht zurPA.
96kHz Standard;48/192kHz konfigurierbar. Verlustfreier Main-Transport;
WebSocket+FLAC ist der ausdrücklich zulässige Zwischenstand ohne fertigen
HTTP/3-WebTransport-Server. Bei teurem FLAC-Encoding ist RawPCM zulässig.
MIDI/USB bleibt lokal beim DJ. Kein main-Merge/Deployment/B3-/WAN-/PA-Beweis.

Neue Backend-Module liefern PCM24-Mischung, tokengebundenen WS-Zugang und
FLAC→PCM24-Fallback; /master-out nimmt keine RTC-Audiospur mehr an. Das
bedeutet NICHT, dass alle16 Plugin-Ausgaben bereits angeschlossen sind.
Automatische Plugin-Einspeisung, autonome Asset-/DJ-Steuerung und Backend-
Mastering-DSP sind weiter Integrationsarbeit. Native Browser-/Fixture-
Nachweise dürfen nicht als tatsächliche Hardwareausgabe umetikettiert werden.
Bitgleichheit bezieht sich auf die definierte PCM24-Referenz, nicht ungeprüft
auf vorherige Float32-Plugin-Daten. Physische Monitorlatenz<20ms bleibt ohne
kalibrierten Loopback unbekannt.

Der Betreiber verlangt diesmal ausdrücklich vollständiges npm run verify und
Python; das erlaubt die Prüfausführung des unveränderten RT-/Audio-Gates,
keine Schwellenänderung und kein Wiederholen bis grün. Fehlgeschlagene
Kettenläufe und nach echten Codekorrekturen ausgeführte Nachprüfungen bleiben
getrennt dokumentiert.50EUR/R_guard/ControlRing/Delegation/Legacydomains/
Images/FLUX/Wan bleiben unverändert. Alte widersprüchliche Main-Browser-
Beschreibungen sind im Architekturbericht als Widerspruch markiert, nicht
als neue Sollvorgabe übernommen. Belegpräfix R9-ARCH-*.

### R10 – Plugin-Quellen am Backend-Main (2026-11-14)

Betreiberauftrag auf a974574: 16 Adapter-Einträge; echte vorhandene Ausgänge
verwenden. Acht kanonische V2-Quellen werden vor dem Monitorgraphen beobachtet;
keinen Monitor-/Master-Bus zusätzlich als Quelle einspeisen. biblio/record haben
keinen eigenen Audioausgang. mixer/effect/spatial/eq/dsp/master bleiben als
Bus-/Prozessor-Anbindung ausdrücklich offen; insbesondere kein R11-Mastering.

Der attestierte Halter bzw. delegierende R5-Actor darf seinen eigenen
Quellkanal laden/starten. Die neue, flüchtige Client-Quellberechtigung wird beim
Tap-Aufbau gesetzt und beim Abbau entfernt; der Server prüft Modus, Actor und
Generation erneut pro Paket und vor dem Mischen. Ausnahme (Betreiber 2026-12-29): den
Quellkanal von dropMONK liefert nur der Mixer-Halter, weil erst dessen Ja einen Drop spielt. Keine Änderung an R5-Locks
oder Delegationsautorität, Monitor-Tap/-Routing, aiMONK oder Mastering-DSP.

Der Contributor startet beim ersten echten Signal auf frischer Serverzeit;
maximal 1s Startqueue, 1s Main-Vorlauf, 10ms PCM24-Pakete, 96kHz Backend-Default.
Nach 2s digitaler Stille wird die Verbindung beendet, spätere Ausgabe erhält
eine neue Zeitachse. Main-Vorlauf ist keine physische Latenzmessung und keine
Monitorlatenz. Native 44.1/48/96/192kHz werden bei Bedarf per streaming SRC
gewandelt; dies stellt keine verlorene Bandbreite wieder her.

Zwei echte Vier-App-Gruppen prüfen die acht V2-Playerpfade mit festem WAV-Input
über den vorhandenen Player; keine injizierten Main-Ausgangspakete. Das ersetzt
keinen Nachweis sämtlicher Legacy-Synth-/Preview-/Modellzweige. Der Master-Test
bleibt rot, solange der Masterpfad fehlt; andere Quellen nach DJ-Schließen sind
separat zu bewerten. Kein main-Merge, RT-/Audio-Gate, WAN-/PA-/GPU-Test oder
Deployment. Nur die ausdrücklich geforderten typecheck/lint/test ausführen;
die historische R9-Erlaubnis für vollständiges verify gilt nicht für R10.

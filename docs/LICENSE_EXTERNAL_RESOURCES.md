# Externe Library-Ressourcen – Lizenz-Register

> Stand: 2026-09-03 · Quelle: „Open-Source Audio Technology Audit (2026-09-03)"
> (Klasse D = externe Ressource, Klasse G = Lizenzproblem).

Dieses Register dokumentiert alle im Audit bewerteten **externen** Sample-/
Instrument-Bibliotheken. Sie sind **keine** Bestandteile von audioMONASTRY:
Es wird kein Audiomaterial, kein Installer und kein abgeleitetes Preset dieser
Anbieter im Repository, im Container-Image oder in der `biblioMONK`-Library
ausgeliefert.

## Grundregeln

1. **Keine Redistribution.** Externe Libraries werden ausschließlich vom
   Nutzer selbst beim Anbieter bezogen und lokal eingebunden (Drag & Drop in
   `dropMONK`/`biblioMONK`).
2. **Keine Bündelung ohne Prüfung.** Ein Bündeln (Repo, Docker-Image, OPFS-
   Preset-Paket, Snapshot) ist erst nach dokumentierter Lizenzfreigabe
   zulässig. Bis dahin gilt `LICENSE_REVIEW_REQUIRED`.
3. **Keine Derivate ohne Freigabe.** Aus ND-lizenziertem Material (z. B.
   CC-BY-ND) dürfen keine Stems, Slices, Presets oder AI-Trainingsdaten
   erzeugt und weitergegeben werden.
4. **Namensnennung.** Wo die Lizenz eine Attribution verlangt (CC-BY), muss
   sie beim Export/Release der Session mitgeführt werden.
5. **CC0 ist die einzige Ausnahme**, bei der ein Bündeln grundsätzlich
   möglich ist (siehe VSCO 2 CE).

## Register

| Ressource | Anbieter | Lizenz-/Nutzungslage | Status | Umgang in audioMONASTRY |
|---|---|---|---|---|
| BBC Symphony Orchestra Discover | Spitfire Audio | Proprietäre EULA, kostenlos nach Registrierung; keine Weitergabe der Samples | `LICENSE_REVIEW_REQUIRED` | Nur nutzerseitig installiert; kein Bündeln, keine Preset-Weitergabe mit Audioinhalt |
| LABS | Spitfire Audio | Proprietäre EULA, kostenlos; Nutzung in Produktionen erlaubt, Weitergabe der Samples nicht | `LICENSE_REVIEW_REQUIRED` | Wie oben; nur Verweis in der Doku, kein Repo-Inhalt |
| Virtual Playing Orchestra | Virtual Playing | Aggregat aus mehreren Free-Libraries mit gemischten Lizenzen | `LICENSE_REVIEW_REQUIRED` | Nicht bündeln; Einzelquellen wären je Sample zu prüfen |
| Sonatina Symphonic Orchestra | Mattias Westlund | CC-BY 3.0 (Attribution) | Attribution nötig | Nutzerseitig; bei Weitergabe wäre Namensnennung verpflichtend |
| Berlin Free Orchestra | Orchestral Tools | Proprietäre EULA (SINE-Player-gebunden) | `LICENSE_REVIEW_REQUIRED` | Nur externer Player; keine Integration, kein Bündeln |
| The Alpine Project | Versilian/Community | CC-BY-**ND** (keine Bearbeitung) | Blockiert für Derivate | Keine Stems/Slices/Presets daraus; kein Bündeln |
| Pacific Percussion | Community | Lizenz unklar/nicht eindeutig dokumentiert | `LICENSE_REVIEW_REQUIRED` | Nicht verwenden, bis die Lizenz belegt ist |
| VSCO 2 Community Edition | Versilian Studios | CC0 (Public Domain Dedication) | Frei | Einzige Library, die als CC0-Subset gebündelt werden darf (Orchestral-CC0-Library) |
| Demo-Tracks `public/music` (48 Dateien, 382 MB) | verschiedene Rechteinhaber (kommerzielle Aufnahmen) | **keine freie Lizenz** – Auslieferung nur mit ausdrücklicher Betreiber-Freigabe | **freigegeben 2026-09-21** (Betreiber, `deliver-media.sh --with-music`) | Nicht im Git-Index (aus dem Repo entfernt); Auslieferung ausschliesslich auf den Flotten-Knoten als READ-ONLY-Overlay (`docker-compose.media.yml`), nie ins Image, nie in ein Release-Artefakt |
| MIT KEMAR HRTF, compact-Satz (Elevation 0°, Azimut 0–180° in 5°) | MIT Media Lab, Bill Gardner & Keith Martin (1994), https://sound.media.mit.edu/resources/KEMAR.html | „Copyright 1994 by the MIT Media Laboratory. It is provided free with no restrictions on use, provided the authors are cited“ | Frei mit Namensnennung (gebündelt seit 2026-12-15) | Abgeleitetes Asset `src/core/spatial/v2/hrir/kemarCompactHrir.ts` (37 Richtungen, auf 48/96 kHz resampelt, 128/256 Taps, Diffusfeld-normiert, Int16), erzeugt mit `scripts/spatial/build-kemar-hrir.py`; nur Binaural-Kopfhörermonitor. Zitat: Gardner, W. G., Martin, K. D.: HRTF Measurements of a KEMAR Dummy-Head Microphone, MIT Media Lab Perceptual Computing Technical Report #280, 1994. |

## Abgrenzung zu Code-Referenzen (Klasse G)

Für quelloffene **Software** (Surge XT, Dexed, LSP Plugins, LinuxSampler,
ZynAddSubFX u. a.) gilt zusätzlich: GPL/LGPL-Code wird **nicht** eingebettet.
Diese Projekte dienen ausschließlich als Algorithmus-/Architektur-Referenz;
jede Umsetzung in audioMONASTRY ist Eigencode (siehe Audit-Abschnitte A–C).
Offene **Formate** (SFZ, DX7-SysEx, SF2, EXS24) sind davon
nicht betroffen und dürfen nativ implementiert werden.

## Prüf-Checkliste vor jedem Release

- Kein Audiomaterial der oben gelisteten Anbieter im Repo/Image/Snapshot.
- Keine Presets, die fremde Samples einbetten (nur Referenzen auf lokale
      Nutzerpfade/OPFS-Einträge).
- Attribution für CC-BY-Quellen im Export dokumentiert.
- Neue Fremdressourcen zuerst hier eintragen, dann verwenden.

## Gebündelte Code-Bibliotheken (Drittanbieter)

| Bibliothek | Version / Quelle | Lizenz | Status | Umgang in audioMONASTRY |
|---|---|---|---|---|
| Rubber Band Library (WASM-Build `rubberband-wasm`) | 3.3.0, npm `rubberband-wasm@3.3.0` (Daninet/rubberband-wasm), Breakfast Quay | GPL-2.0-or-later (Paket: „GPLv2“; Lizenztext `node_modules/rubberband-wasm/LICENSE`) | **freigegeben 2026-12-16** (Betreiber; privat, nicht-kommerziell, AGENTS 1.4) | Key-Lock-Stretcher (R3, Echtzeit) im v2SinkProcessor (`src/core/audio/live/rubberBandKeyLock.ts`); `rubberband.wasm` wird als Asset ausgeliefert. Bei Weitergabe gelten die GPL-Pflichten (Quelltext + Lizenztext mitgeben); kommerzielle Nutzung bräuchte eine Breakfast-Quay-Lizenz. |

## Gebündelte Modelldaten

| Ressource | Anbieter | Lizenz | Umgang in audioMONASTRY |
|---|---|---|---|
| `services/semantic-lexicon/lexicon.bin` (10,7 MB) | Auszug aus `minishlab/potion-multilingual-128M`, Revision `73908c3438cf03b6a01bcb9611d62b23d0726f08` | MIT, © MinishLab | Deutsch-englischer Wortschatz der KI-Simulation, nur auf dem App-Server. Neubau: `scripts/build-semantic-lexicon.py`, Prüfsumme in `lexicon.json` |

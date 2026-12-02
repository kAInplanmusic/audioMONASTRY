# AI-Flotte – Konfiguration und Startbedingungen

Abgleich: 2026-11-13 UTC. Aktueller Produktionsbestand ausschließlich in
[SERVER_FLEET.md](SERVER_FLEET.md). Kein Start und keine Infrastrukturänderung
wurde im Rahmen dieses Abgleichs ausgeführt.

> **Stand 2026-12-02 (Audit-Abgleich):** Maßgeblich ist allein `deploy/gpu/pod-fleet.json`. Seit der Betreiberentscheidung S1 vom 29.11.2026 (vasttodo.md 2.12) gibt es **21** eindeutige Modell-IDs: `universr` ist entfernt, `mel-roformer-dereverb` liegt auf studio, vis hat keine Modelle. Die Tabellen mit 22 Einträgen und `universr` weiter unten sind **historisch** (Runde 4/5).

## Konfigurationsquellen

- `deploy/gpu-provider.json`: Provider `vast`, globale Regionssuche, 8 EUR/h
  Gesamtgrenze ohne Hetzner/Supabase, höchstens 28 Minuten Testlauf,
  Runtime-Übernahme erst nach Readiness.
- `deploy/gpu/pod-fleet.json`: Rollen und Modellzuordnung.
- `services/audiomonastry-ai-runtime/model_manifest.json`: Modellidentitäten.
- `scripts/gpu-pods.py`: aktiver Provider-Dispatcher. Die frühere RunPod-
  Starttabelle mit festen Immer-an-Triggern ist keine aktuelle Spezifikation.

Die Dateien beschreiben Konfiguration, keine nachgewiesene Produktion. Der
Planer kann Provider-Abfragen ausführen und lokalen Controller-State schreiben;
sein Aufruf ist keine rein lokale Live-Inventur.

## Vor einer gesondert autorisierten Inbetriebnahme

Gewichte, gepinnte Images, frische Angebote, vollständige Kosten einschließlich
Transfer sowie Secrets prüfen. Private Runtime-Adressen erst nach
authentifizierter Readiness und exaktem geladenem Modellinventar übernehmen;
anschließend echte Inferenz mit normalen Handler-Defaults und den separaten
Chromium/NVENC-Nachweis prüfen. Ein Containerstatus genügt nicht.

Der datierte Migrations-/Testverlauf steht in
[VAST_MIGRATION_STATUS_2026-11-11.md](VAST_MIGRATION_STATUS_2026-11-11.md);
Betriebskonzept und historische Bereinigungen in
[VAST_ON_DEMAND_BETRIEB_2026-11-12.md](VAST_ON_DEMAND_BETRIEB_2026-11-12.md).
Frühere Buchungen und Cleanup-Meldungen belegen keinen heutigen Accountbestand.


# Runde4 – historische8/7/22 und konkrete Bestätigungsvorlage (2026-11-13)
Keine Provisionierung. Belege `R4-P3-*`. Historische vollständige Matrix: `475f5c63712e0a2b7259f0b7bdce9a75e06e7822`. Acht Rollen-SSOT in0ad9ffd,22 zugewiesene eindeutige Einträge in603a27f, bereinigtes22er-Manifest ohne alte Generatoren in5d85488, sieben immutable Digestbindungen in475f5c6, providerneutraler Pfad ineb672f9. Die heutige Rollen-/Modell-/Revisionsbelegung stimmt damit überein. Keine künstlichen Ersatzmodelle nötig.
**Zählung:**8 Instanzen,7 logische native Zielimages,22 eindeutige Manifest-IDs,23 Rollenladungen. ACEshared wird in voice/music geladen und nur einmal gezählt. dsp-analysis ist ein CPU-DSP-Paket ohne neuronalen Checkpoint; BasicPitch ist CPU-ONNX. Das sind ausdrücklich nicht22 GPU-Checkpoints.
## Acht Slots zur Bestätigung

| Instanz | Rolle | Zielimage | Exakte Manifest-IDs | FLUX/Wan / Ersatz |
|---|---|---|---|---|
| 1 | brain | I1 | `qwen38-27b-fp8` | nicht betroffen; kein Ersatz |
| 2 | ears | I2 | `moss-music-8b-instruct`, `clap-music`, `beat-this`, `songformer`, `dsp-analysis`, `basic-pitch` | nicht betroffen; kein Ersatz |
| 3 | voice | I3 | `qwen3-tts-17b`, `qwen3-tts-voicedesign`, `moss-soundeffect-v2.0`, `acestep-v15-xl-base`, `acestep-v15-shared` | nicht betroffen; kein Ersatz |
| 4 | music | I3 | `acestep-v15-xl-turbo`, `acestep-5hz-lm-4b`, `acestep-v15-shared` | nicht betroffen; kein Ersatz |
| 5 | studio | I4 | `sonicmaster`, `bs-roformer-sw-6stem`, `mvsep-mega-53`, `mel-roformer-bve`, `universr`, `mel-roformer-dereverb` (Audio-Restaurierung, 2026-11-17 aus vis umgezogen) | nicht betroffen; kein Ersatz |
| 6 | audio-brain | I5 | `qwen3-4b` | nicht betroffen; kein Ersatz |
| 7 | song | I6 | `yue2-3b` | nicht betroffen; kein Ersatz |
| 8 | vis | I7 | keine Modelle: Live-Visual-Renderer (Chromium + ffmpeg/NVENC), siehe `docs/VIS_RENDERER_PLAN.md` | Renderer-Rolle (`renderer: true` im Manifest) |

## Sieben native Zielimages und historische Herkunft

**Diese Zielidentitäten sind geplant, nicht gebaut oder als pullbar attestiert.** Native Output-Digests sind unbekannt. Tagform: `ghcr.io/kainplanmusic/audiomonastry-ai-runtime-vast:<role>-f551f689d55a0564052928be41b971f5d5a2f575`, bestehende Recipe `services/audiomonastry-ai-runtime/Dockerfile.vast`. Die folgenden historischen Digests sind ausschließlich Herkunft/aktuelle Buildinputs, **keine startfreigegebenen nativen Images**. Opake Inhalte wurden nicht inspiziert; besonders I7 ist nicht aufgrund seines Namens als generatorfrei oder als laufender Renderer bewiesen. M2 bleibt offen. Unzulässige alte Inhalte verlangen sauberen nativen Neubau, keine Wiederherstellung von FLUX/Wan.

| Image | Rollen | geplantes natives Tag-Suffix | historischer Basis-Digest |
|---|---|---|---|
| I1 | brain | `brain-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:a6250cbcca6e2b0a8c1d054664d77dc79890ce625ab943b5950625a349e56fbd` |
| I2 | ears | `ears-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:59d39cdf86c3c0c18e58169a46f3bdd569c546ea28afa4d5444704ffa2bc0703` |
| I3 | voice, music | `voice-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:af5c29843a962150469632bfdc6efc035539d3cd88cf53b7776fa6144adbff4b` |
| I4 | studio | `studio-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:e6824ff420bf73574236c51ed2ec946ec332737a2a5881ac03c61afd2ddb330e` |
| I5 | audio-brain | `audio-brain-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:be8316d6b572a303839420914d0b0dbdc119fd81debf2dd397097634cfa4dff8` |
| I6 | song | `song-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:40f724c3648b1b3528cb330ff86a6b65c6f8389b51b0da55f88af1bc05e3132b` |
| I7 | vis | `vis-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:bb500964583d7e0e793316205831553a6b8625c4396d8ae5447866c6c9734a19` |

Slot8 heißt historisch vis, aber UniversR erledigt Audio-Upsampling und mel-roformer-dereverb Audio-DeReverb. Der Drei-Dateien-Check (`R4-P3-VIS-RENDERER-BOUNDARY`) liefert keinen laufenden Produktionsrenderer: vast_start delegiert den Supervisor; vast_app bietet eine Renderdiagnose, kein attestiertes dauerhaftes Renderer-Servicebinding. Genau ein vorhandene-Medien-Renderer bleibt Betreiberziel; eine Modellliste allein beweist dessen Start nicht.

## Entfernte Legacy-Slots bleiben entfernt

| Frühere Metadatenrolle | entfernte IDs / Funktion | Ersatzvorschlag |
|---|---|---|
| imageHq | flux1-dev | keiner; kein Bildgenerator |
| videoReal | wan22-t2v-a14b | keiner; kein Videogenerator |
| videoAbstract | ltx-video-13b | keiner; kein Videogenerator |
| Trainingsstarter | ausgemusterter Workflow, kein zusätzlicher Modell-/Instanzslot | keiner |

Diese Legacy-Rollen gehören nicht zur bereits bereinigten8/7/22-Matrix. Kein Platzhalter, keine Wiederbelegung.

## Exakte22 Identitäten und Revisionen (historisch, Stand Runde 4/5 – aktuell 21 IDs, siehe Hinweis oben)

| ID | Repository | Revision | Rolle(n) |
|---|---|---|---|
| `acestep-5hz-lm-4b` | `ACE-Step/acestep-5Hz-lm-4B` | `0a3ec94b557aea7d508da38b31cfe7341f6ff737` | music |
| `acestep-v15-shared` | `ACE-Step/Ace-Step1.5` | `19671f406d603126926c1b7e2adc169acbcade22` | voice, music |
| `acestep-v15-xl-base` | `ACE-Step/acestep-v15-xl-base` | `220c1166efbdd9583eafcb12eb160594bbfcb241` | voice |
| `acestep-v15-xl-turbo` | `ACE-Step/acestep-v15-xl-turbo` | `d4a0b288b83ebb7e25a8c0b32c573c22e134e8ee` | music |
| `basic-pitch` | `spotify/basic-pitch` | `9991303bba609a3b93089d13ec80d1d495083596` | ears |
| `beat-this` | `CPJKU/beat_this` | `ad7974846029835307ba19a3d5cefbf40b243041` | ears |
| `bs-roformer-sw-6stem` | `FractalSurfer/BS-RoFormer-SW-6stem` | `2b98254b19bdab07ce225d884ec4aa9dd8aafce1` | studio |
| `clap-music` | `laion/larger_clap_music` | `a0b4534a14f58e20944452dff00a22a06ce629d1` | ears |
| `dsp-analysis` | `libAudioFlux/audioFlux` | `cpu-only` | ears |
| `mel-roformer-bve` | `Gonzaluigi/Mel-Band-Roformer-BVE-Gonzaluigi` | `c73a679a87e568133b7e7387f58c9d3186a51ad4` | studio |
| `mel-roformer-dereverb` | `anvuew/dereverb_mel_band_roformer` | `cef05ad2b5b3145ea5c149d3ad5d1f8439b34d06` | vis |
| `moss-music-8b-instruct` | `OpenMOSS-Team/MOSS-Music-8B-Instruct` | `fce7f8304e96cc2d3398b8106456cbb2ecec3139` | ears |
| `moss-soundeffect-v2.0` | `OpenMOSS-Team/MOSS-SoundEffect-v2.0` | `e35df4d82fbe87fcd5d14e5d100e349c0c3c076d` | voice |
| `mvsep-mega-53` | `ZFTurbo/Music-Source-Separation-Training` | `ea7eb9c20ea0e3f94368a30fc1654b51cdd55789` | studio |
| `qwen3-4b` | `Qwen/Qwen3.5-4B` | `851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a` | audio-brain |
| `qwen3-tts-17b` | `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` | `0c0e3051f131929182e2c023b9537f8b1c68adfe` | voice |
| `qwen3-tts-voicedesign` | `Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign` | `5ecdb67327fd37bb2e042aab12ff7391903235d3` | voice |
| `qwen38-27b-fp8` | `Qwen/Qwen3.8-27B-FP8` | `017b9c7af6b5689d5dd426a76e0bc077eb5ca20a` | brain |
| `songformer` | `ASLP-lab/SongFormer` | `a75880ed1b7375ac71860ec6c4fc9c899cf99515` | ears |
| `sonicmaster` | `amaai-lab/SonicMaster` | `93c7fa73c4dd446c9e656af34524b5f6a416afda` | studio |
| `universr` | `woongzip1/universr-audio` | `1c3294844285af851b6ffa56cbde4e43cd41fc2b` | vis |
| `yue2-3b` | `m-a-p/YuE2-3B` | `8f24312f187763b9854adeec87e437e2b03bbff1` | song |

**Historische Runde-4-Bestätigungsfrage (in Runde5 ausdrücklich beantwortet):** Diese22 Modelle/Manifest-Einträge in diesen7 geplanten nativen Images auf diesen8 Instanzen – bestätigen? Die Bestätigung gilt für diese konkrete Belegung einschließlich des offengelegten CPU-DSP-Eintrags, nicht als Beleg bereits verfügbarer Image-Digests oder geschlossener M2-Prüfung. Vor Provisionierung sind native Artefakte/Inhalte, Modellidentitäten, Angebote und Kosten zu prüfen. Nichts provisioniert.

**Getrennte Spur:** B3 braucht nach aktueller Betreiberanweisung Hetzner/SFU und Netzwerk-B1, keine Vast-GPUs; diese Modell-/Imagebestätigung ist keine B3-Startbedingung.

Konkreter vorgeschlagener Build-Quellstand dieser Bestätigung: `f551f689d55a0564052928be41b971f5d5a2f575` (Runde3, native Runtime-/Manifestdateien in Runde4 unverändert). Die sieben oben genannten Tag-Namen sind geplante Ausgabeartefakte dieses Quellstands, keine existierenden oder inhaltsgeprüften Digests. Repositories/Revisionen sind Git-Sollwerte; Verfügbarkeit der Remote-Gewichte und Inferenz werden damit nicht behauptet.

## Runde 5 – bestätigte Belegung, gemeinsame Buildquelle, vis-Grenze

Die Betreiberbestätigung gilt für die oben vollständig aufgeführten **8 Instanzen / 7 Images / 22 Manifest-Einträge**. Keine erneute Listenfreigabe nötig; Manifest, Modellpins und Flottenbelegung sind unverändert. Die frühere Frage und historischen Digests sind Herkunftsbelege, keine aktuellen Buildatteste.

Build und Dependency-/Packaging-Verträge lesen jetzt `services/audiomonastry-ai-runtime/Dockerfile.vast` (`deploy/vast/build-contract.json`). Sechs Images verwenden die native Runtime-Stufe mit expliziten Rollen-Abhängigkeiten; das siebte Image song bleibt in einer eigenen YuE2-Stufe mit getrennten Torch-/Transformer-Abhängigkeiten. Voice/Music teilen weiterhin exakt ein Image. Die früheren Basisrezepte sind Historie; Tests gegen eine andere Datei beweisen nicht mehr diesen Build.

`vast_image_attestation.py` bindet die sieben tatsächlich von Docker/Registry ausgegebenen Digests an die kompletten versionierten Runtime-Quellen, Buildauswahl, Workflow und Attestierungslogik. CI prüft die realen Image-Inhalte/Importe, erzeugt danach die acht Rollenreferenzen inklusive Voice/Music-Alias und Auditbelege. Vor jedem bezahlten Vast-Aufruf verlangt der Starter eine exakt passende `image-attestation.json`; fehlender/staler Fingerprint, abweichende Digests oder Aliasdrift sperren die Allokation. Ein vorhandenes altes images.json allein reicht nicht. Es wurde keine Allokation ausgeführt.

Lokal: Docker verfügbar, vfs-Treiber, rund5.2GB frei. Die frisch gelesene öffentliche PyTorch-Basis hat bereits3,748,077,342 komprimierte Layerbytes; die historischen sieben Images zusammen45,682,711,213 Bytes. Diese historischen Größen sind kein neuer Buildnachweis. Sieben vollständige CUDA-Images wurden deshalb nicht auf die kleine lokale Platte gezogen; Docker `--check` validierte die tatsächliche Runtime-Stufe ohne Warnungen. Der beauftragte reale Sieben-Image-Build läuft stattdessen über GitHub Actions (Belege und finales Ergebnis im Runde5-Bericht).

### vis teilt die Instanz mit Audio-Post

Unverändert auf vis: `universr` und `mel-roformer-dereverb`. Konfiguration:48GB VRAM-Budget,6GB Sicherheitsreserve, geschätzte8GB Audio-Modelllast, maxConcurrentInference=1. Rein rechnerisch verbleiben34GB nach diesen Sollwerten; **das ist keine Messung** von Spitzenlast, CUDA-Workspace, Fragmentierung, Frames, Decoder oder Echtzeitlatenz. Hier gibt es weder /dev/nvidia* noch nvidia-smi. Gemeinsame GPU-/VRAM-Last und Eignung einer konkreten Vast-Karte sind daher **unbekannt**, keine Freigabe „passt“.

| Komponente | Stand / Konsequenz unter unveränderter22er-Liste |
|---|---|
| Audio-reaktive GLSL | Vorhandene Feature-/Shaderpfade (`src/core/visual/audioReactive.ts`, `webglRenderer.ts`, `featureBus.ts`) verwenden Medien und Live-Audio ohne neue Modellgewichte. Vorschlag: diesen Pfad als getrennten Rendererprozess auf der vis-Instanz binden, Audio-Post priorisieren und Frames/Resolution begrenzen. Ein dauerhafter Producer auf dieser Instanz und dessen GPU-Last sind noch nicht attestiert. |
| StreamDiffusion mit SD-Turbo/LCM | Die dafür benötigten Neuralgewichte sind **nicht** unter den bestätigten22 Einträgen. Deshalb nicht installiert/heimlich ergänzt. Der komplette vorgeschlagene Hybrid ist unter dieser unveränderten Liste nicht freigegeben. Kein Text-zu-Bild-Pfad. |
| ComfyUI-API-Fallback | Nur bereits vorhandene/vorgerenderte Medien beziehungsweise Komposition ohne zusätzlichen Diffusionscheckpoint wären mit der festen Liste vereinbar. Kein produktives API-Binding/Modell-Rendering hier behauptet. |
| CPU-Fallback | Vorhandene Canvas-/FFmpeg-Pfade, reduzierte Auflösung/Bildrate; benötigen keine neuen Modellslots. CPU-/Latenzgrenzen müssen auf dem Zielhost gemessen werden. |

Empfehlung innerhalb der bestätigten8/7/22: zunächst modellfreier GLSL-/Medienrenderer plus CPU-Fallback. Vor Scharfschaltung beide Audio-Post-Modelle und Renderer gemeinsam auf der konkreten GPU messen: Peak allocated/reserved VRAM, Render-Frametime und Audio-Inferenzlatenz, auch bei gleichzeitigem Laden;6GB Reserve und Audiopriorität beibehalten. Falls das nicht passt: reduzierte Renderauflösung/Framerate oder CPU. Eigener GPU-Slot bzw. kleinere/zusätzliche Neuralmodelle erfordern eine neue Betreiberentscheidung, da sie8/7/22 verändern würden. Kein FLUX/Wan und kein Trainingsstarter.

### Runde5 – tatsächlicher Buildabschluss

[Build43487555348](https://github.com/kAInplanmusic/audioMONASTRY/actions/runs/43487555348) auf2509042: **sieben Imagejobs erfolgreich**, CPU-Import-/Modellidentitäts-/Renderer-Vertragstests im tatsächlichen Container bestanden. Brain und audio-brain prüfen jetzt die **wirklich gepinnten** `qwen3_5`-Konfigurationen; kein alter Qwen3-14B-Stellvertreter. Jeder Imagejob attestiert seinen eigenen Quellfingerprint; Aggregation sperrt nachträgliche Quelldrift. Sieben Digests plus Voice/Music-Alias sind im Artefaktcommit3760804 festgehalten und lokal erneut gegen Source-SHA256 `41517517421edc053cce061fe8aa174f245b1d580edbbc1d447c8960d2077401` geprüft. Vollständige Referenzen: `deploy/vast/images.json`, `deploy/vast/image-attestation.json`; Belege `R5-IMAGE-<role>-2509042c9d52`.

Das schließt den Build-/Digestteil von M2. Keine GPU wurde bestellt/gestartet. Der reale native Hostprobeaufruf meldet keine sichtbare GPU (`R5-VIS-GPU-UNAVAILABLE`). Gemeinsame UniversR-/DeReverb-/Renderer-Spitzenlast, Zieltreiber-/CUDA-Verträglichkeit, native Inferenz und ein laufender Visual-Producer bleiben unbestätigt. Die bestätigte22er-Liste bleibt unverändert; zusätzliche Style-Transfer-Gewichte wurden nicht eingebaut.

## Start, Snapshot-Stopp und Warmstart (2026-11-17)

`python scripts/gpu-pods.py <befehl> --yes` (Secrets wie bisher nur serverseitig: `VAST_API_KEY`,
`AI_POD_TOKEN`, `GHCR_USERNAME`/`GHCR_PASSWORD`, R2-Zugang, `HF_TOKEN`):

| Befehl | Wirkung | Kosten danach |
|---|---|---|
| `up` | Neuanmietung aller acht Rollen, Image-Pull + Gewichte aus R2 | GPU + Disk |
| `stop` | Snapshot-Stopp: alle acht Instanzen gestoppt, Disks (Image + geprüfte Gewichte) bleiben | nur Disk |
| `resume` | Warmstart aus dem Snapshot: kein Image-Pull, Gewichte aus dem Cache; gleiche Digest-, Attestierungs-, Token- und Manifestprüfung wie `up` | GPU + Disk |
| `down` | alles löschen | 0 EUR/h |

Schlägt `resume` fehl, wird wieder gestoppt statt gelöscht. Fehlt eine Snapshot-Instanz (z. B. durch den
Auto-Stop der App, der weiterhin löscht), gilt `down` + `up`. Mit `VAST_APP_ENV` (optional `VAST_CA_DIR`)
übernehmen `up`/`resume` die geprüften Pod-URLs per `scripts/vast-promote-runtime.py` in die App-Umgebung;
danach Node neu starten. GPU-Auswahl: 5–6 Typen je Rolle (`gpuPriority` in `deploy/gpu/pod-fleet.json`).
Nicht auf echter Vast-Hardware geprüft.

### Kosten Snapshot-Stopp vs. Neustart (Vast-Doku + Angebotsdaten 2026-11-12)

Laut Vast-Doku (Billing, Managing Instances): Speicher wird in jedem Zustand außer `offline` berechnet,
auch gestoppt; Datenverkehr wird pro Byte in jedem Zustand berechnet; „Loading“ (Image-Pull) wird nicht
berechnet; ein Neustart wartet in `SCHEDULING` auf die ursprüngliche GPU, notfalls unbegrenzt.
`resume` bricht deshalb nach 300 s ohne `running` ab und stoppt wieder.

Flotte: 1280 GB Disk gesamt, Kaltstart-Download 219 GB (Images + Gewichte, `transfer-inventory.json`).
`storage_cost` in $/GB/Monat aus 306 aufgezeichneten Angeboten: Median 0,20, Spanne 0,004–1,0.
Umrechnung wie im Budget (0,92 EUR/USD × 1,19):

| Speicherpreis | gestoppt EUR/h | EUR/Tag |
|---|---|---|
| Minimum 0,004 $/GB/Monat | 0,01 | 0,19 |
| Median 0,20 | 0,39 | 9,34 |
| hoch 0,50 | 0,97 | 23,36 |

Neustart per `up`: Download-Gebühr im Median ca. 0,69 EUR (höchstens ca. 10,56 EUR) plus GPU-Zeit,
während die Gewichte laden. Faustregel: `stop`/`resume` lohnt sich nur für Pausen von wenigen
Stunden; über Nacht oder länger ist `down` günstiger. Der Auto-Stop der App bleibt deshalb beim Löschen.

### Schneller Kaltstart für brain und audio-brain (2026-11-17)

- Pod (`pod_start.py`): Dateien ab 1 GiB werden über 8 parallele Range-Verbindungen (64-MiB-Teile,
  `AI_WEIGHTS_RANGE_STREAMS`) geladen, danach SHA-256 über die ganze Datei; ohne HTTP 206 Rückfall auf
  einen Strom. Vorher: ein Strom je Datei (brain = eine 30,9-GB-Datei).
- Hostsuche: `minDownloadMbps` je Rolle (brain, audio-brain: 800 Mbit/s) filtert auf `inet_down`.
- Rechnung: brain 39,4 GB (Image 8,5 + Gewichte 30,9) braucht für 10 min im Mittel ca. 525 Mbit/s, audio-brain
  13,5 GB ca. 180 Mbit/s. Das ist Theorie, gemessen ist nichts.
- ACHTUNG: `pod_start.py` gehört zum Image-Quellstand. Die Attestierung ist dadurch veraltet; `up`/`resume`
  verweigern den Start, bis die Images neu gebaut und attestiert sind.

## GPU-Auswahl nach Zahlenformat, Grafik und Kodierer (2026-11-17)

Quellen: Modell-Manifest (`quantization`), vLLM-Dokumentation (FP8), NVIDIA Video Encode and Decode Support Matrix
(Abruf 2026-11-17), Preise aus `deploy/gpu/pod-fleet.json` (Umfrage vom 12.11., USD/h, ohne Gewähr).

**Zahlenformate im Einsatz:** nur `qwen38-27b-fp8` (brain, vLLM) ist FP8. Alles andere ist bf16/fp16/fp32 und läuft auf jeder
Ampere-Karte oder neuer. FP8 rechnet laut vLLM nativ (W8A8) ab Rechenfähigkeit 8.9 (Ada, Hopper, Blackwell); auf Ampere (A40,
A6000, 3090) läuft es nur als Gewichts-FP8 über Marlin (W8A16): läuft, aber ohne FP8-Beschleunigung. Deshalb steht brain nur
auf Ada- und Blackwell-Karten (RTX 6000 Ada, L40, L40S, RTX PRO 5000/6000 Blackwell).

| Karte | VRAM | Rechenfähigkeit | FP8 nativ | NVENC (Quelle NVIDIA) | USD/h (Repo) |
|---|---|---|---|---|---|
| RTX A6000 | 48 | 8.6 Ampere | nein (Marlin) | 1 Engine, 7. Gen, kein AV1 | 0,33 |
| A40 | 48 | 8.6 Ampere | nein (Marlin) | 1 Engine, 7. Gen, kein AV1 | 0,35 |
| L40 | 48 | 8.9 Ada | ja | 3 Engines, 8. Gen, AV1 | 0,69 |
| RTX 6000 Ada | 48 | 8.9 Ada | ja | 3 Engines, 8. Gen, AV1 | 0,74 |
| L40S | 48 | 8.9 Ada | ja | 3 Engines, 8. Gen, AV1 | 0,79 |
| RTX PRO 5000 Blackwell | 48 | 12.x | ja | 9. Gen (Familie) | 0,82 |
| A100 80GB | 80 | 8.0 Ampere | nein (Marlin) | **keine NVENC** | 1,19 |
| RTX PRO 6000 Blackwell | 96 | 12.x | ja | 4 Engines, 9. Gen, AV1 | 1,64-1,69 |
| RTX 4090 | 24 | 8.9 Ada | ja | 2 Engines, 8. Gen, AV1 | 0,34-0,59 |
| RTX 5090 | 32 | 12.x | ja | 3 Engines, 9. Gen, AV1 | 0,31-0,69 |

Rechenfähigkeiten: allgemein bekannt, in dieser Sitzung nicht einzeln geprüft (Ada 8.9 und "Blackwell 12.x" für RTX/Workstation
stehen in der vLLM-Doku). Grafik (WebGL) für vis geht nur auf Karten mit Grafikfähigkeit (RTX/Quadro-Klasse, L40, A40, 4090/5090);
A100/H100 scheiden aus (bekannt, nicht geprüft).

**vis:** ein H.264-Strom braucht nur 1 NVENC-Engine, deshalb genügen A40/A6000. Wunschkarte ist die RTX 4090 (beste
Shaderleistung je Euro), dann 5090. `universr`/`mel-roformer-dereverb` sind nach studio umgezogen (2026-11-17); vis hat keine Modelle mehr. Standardkarten bleiben
A40 und L40 (Betreiber); **erste Wahl ist die RTX 4090** (Betreiber 2026-11-17), danach A40, L40, 5090; der Planer nimmt das billigste passende Angebot. Wahrscheinlicher Engpass bei vis ist die CPU
(JPEG-Kodierung, Clip-Dekodierung), nicht die Shaderleistung: Hosts mit mindestens 8 Kernen wählen. Ungemessen.

**Budget (alle 8, Repo-Formel USD x 0,92 x 1,19 + 0,4 EUR Reserve + 0,39 EUR Disk-Median):**
- erste Wahlen: 5,99 USD/h = **7,35 EUR/h**
- Sparprofil (ears und music auf RTX A6000): 5,17 USD/h = **6,45 EUR/h**
- jede Rolle auf ihrer teuersten Ausweichkarte: 10,67 EUR/h; das verhindert der Planer, er bricht bei Plänen über 8 EUR/h ab.


### MOSS-Audio: Stand 2026-11-17 (nur Befund, nichts geändert)
Im Repo laufen für ears `moss-music-8b-instruct` (OpenMOSS-Team/MOSS-Music-8B-Instruct, bf16, ca. 9,05 Mrd. Parameter, Architektur `moss_music`:
Musikverständnis, Liedtext-ASR, Musikbeschreibung, Akkorderkennung) und im Kandidatenkatalog `moss-music-8b-thinking`. Die neuere Familie **MOSS-Audio**
(Architektur `moss_audio`, Veröffentlichung 2026-04-13, Apache-2.0, Technikbericht arXiv 2606.01802) steht in keinem davon:
- **4B-Instruct, 4B-Thinking** (Qwen3-4B + MOSS-Audio-Encoder, ca. 4,6 Mrd.) und **8B-Instruct, 8B-Thinking** (Qwen3-8B, ca. 8,6-9,05 Mrd.), bf16.
- Allgemein: Sprache, Umgebungsgeräusche, Musik, Audiobeschreibung, zeitbezogene Fragen, Schlussfolgern, ASR mit Zeitstempeln (im Repo ist STT ausgeschlossen).
- Im Bericht liegt 8B-Thinking mit durchschnittlich 71,08 vorn (4B-Thinking 68,37; 8B-Instruct 66,32; 4B-Instruct 64,04). 8B-Thinking hat bei Hugging Face
  ca. 109.000 Abrufe gegen ca. 13.600 für MOSS-Music-8B-Instruct. Einen direkten Vergleich der beiden Familien auf Musikaufgaben habe ich nicht gefunden.
- VRAM-Folge: 8B belegt wie MOSS-Music-8B etwa 26 GB (Manifest-Schätzung); 4B etwa 10 GB. Beide laufen mit `trust_remote_code` (Custom-Code).
Andere neue OpenMOSS-Modelle (nicht relevant, weil generativ oder Video): MOSS-Image (Okt 2026), MOSS-VL-Realtime (Sep 2026), MOSS-Transcribe-preview-2B (nur ASR).
Offen: als Kandidat in `deploy/gpu/frontier-candidates.json` aufnehmen (gepinnte Revision, R2-Spiegel) und gegen MOSS-Music auf eigenen Tracks vergleichen.

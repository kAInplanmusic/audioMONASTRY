# vis-Regie-Agent (2026-11-17, angeschlossen 2026-12-29)

Ein kleiner Agent steuert den **Look** des Live-Visual-Renderers (`TODO.md`): Effektwahl und -anzahl, Preset,
Medien-Stimmung/-Energie, Überblendung, Standzeit. Er arbeitet im Takt von Sekunden, nie pro Frame: die Frame-Ebene bleibt der
deterministische Effekt-Regisseur (`src/core/visual/effects/registry.ts`). Code: `src/core/visual/visAgent.ts`
(Kern, rein, getestet) und `visAgentLlm.ts` (Anbindung an die zwei Modelle).

## So läuft die Regie
- **Kern ohne Modell:** `src/core/visual/visDirection.ts`. Er rechnet im Bildtakt der Vorschau beim Mixer-Halter mit (kein eigener
  Zeitgeber, nichts im Audio-Thread) und entscheidet bei jedem Abschnittswechsel, sonst alle 16 Takte: Stil (Preset), 1 bis 3 Effekte mit
  Stärke, Szenen-Energie, Überblendung, Standzeit. Grundlage sind Abschnitt/Phase, geglättete Energie, Tempo/Takt und Melodieklarheit.
- **Taktgenau und ruhig:** Wechsel nur auf der Taktgrenze (Höchstwartezeit 4 s), mindestens 4 s zwischen zwei Looks, mindestens 2 s zwischen
  zwei Szenen; `glitch` und `twitch` (8 bis 18 Hz) sind für die Regie gesperrt. Bei Stille ändert sich nichts.
- **Vorrang des Halters:** ein Stil-Knopf wirkt sofort, ein Textwunsch auf dem nächsten Takt; beides bleibt 60 s stehen, „automatisch“ gibt es frei.
- **Ein Look für alle Ausgänge:** `useVisualDirection` gibt ihn an Vorschau und Effektstufe (damit an `/visual-out`) und über
  `visPodClient.setLook` an den vis-Pod.
- **Schalter:** „REGIE AN/AUS“ im Visuals-Fenster, Session-Speicher `am.visuals.direction`, Standard an. Sie läuft nur beim Mixer-Halter und
  nur bei eingeschaltetem Visuals-Schalter.
- **Modellhilfe:** `POST /api/visual/director` → `server/visDirector.ts` → `VisAgent`. Gefragt wird nur eine Rolle, die ohnehin läuft; geweckt
  wird nichts. Ein Textwunsch darf immer fragen, Abschnittswechsel nur in den 10 Minuten nach einem beantworteten Wunsch, zusammen höchstens
  60 Fragen je Stunde (jede Frage hält den Pod wach). Zeitüberschreitung, kaputte oder erfundene Antwort: verworfen, Regeln laufen weiter.

## Aufgabenteilung und Verzweigung (Betreiber 2026-11-17)
- **Kleines Modell = Steuerung:** Audio-/DAW-Verständnis, muss alle App-Komponenten verstehen und nutzen können. Es bekommt den Überblick über
  alle Komponenten im Prompt (`AgentContext.components`, z. B. `moaCommandCatalog()`), darf aber nur den Visual-Look ändern.
- **Großes Modell = Gehirn:** Wissen, Einordnung (Genre, Epoche, Stimmung) und Grounding gegen den **tatsächlich vorhandenen** Medienkatalog
  (es darf nichts wählen, was es nicht gibt), Set-Planung.

| Stufe | Modell | Wann | Zeitlimit |
|---|---|---|---|
| rules | keins | Rückfall bei Ausfall/Zeitüberschreitung/ungültiger Antwort; Grundlinie | sofort |
| small | `qwen3-4b` (audio-brain) | **Anforderung des Mixer-Halters in Worten** (mind. 3 s Abstand), Abschnittswechsel der Musik, sonst alle 12 s | 1,5 s |
| large | `qwen38-27b-fp8` (brain) | Set-Planung alle 5 min; wenn das kleine Modell Wissen braucht (`{"escalate": true}`, z. B. "passend zu dunklem Hardcore der 90er"); nach 2 Fehlern des kleinen Modells | 8 s |

- Meldet das kleine Modell `escalate`, entscheidet das große im selben Schritt (sofern 15 s Abstand). Scheitert das große oder ist der Abstand
  nicht erreicht, gilt der Vorschlag des kleinen Modells, sonst die Regeln.
- Ein Aufruf zur Zeit (`busy`), die jüngste Lage gewinnt: kommt eine Antwort nach einem Abschnittswechsel, wird sie verworfen (veraltet).
- Das kleine Modell läuft über `gui.execute` im Format `vis_director` (`handlers_fleet2026.gui_execute`, getestet), das große über den
  allgemeinen Router (`complexity: 'moderate'`). Beides mit Schema für geführte Ausgabe (`DECISION_JSON_SCHEMA`).

## Warum vis (noch) nicht im gemeinsamen Befehlskatalog steht
`PLUGIN_COMMAND_CATALOG` (`src/utils/prompts.ts`) beschreibt alle Plugins für den Executor (`gui.execute`, Format `daw_commands`), aber nicht die
Visuals. Eine Aufnahme (etwa `visuals: effects(mode), look(preset), agent(on|off)`) würde die Prüfmatrix (`PLUGIN_EVAL_MATRIX`, fest 18) und die
Eval-Tests betreffen und braucht eine Antwort auf die Sperrenfrage: vis hat keine Plugin-Sperre, der Halter schaltet die Visuals. Bis dahin steuert
der Agent über sein eigenes, enges Format.

## Sicherheit
Modellantworten sind unvertraut: festes Schema, Werte auf zulässige Bereiche begrenzt (Effekt-IDs aus der Registry, `maxEffects` 1..4,
Überblendung 0..4 s, Standzeit 2..30 s, Preset nur aus dem Katalog, unbekannte Felder verworfen), nichts wird ausgeführt, kein Zugriff auf
Audio, Sitzung oder Sperren. Der Freitext des Halters steht im Prompt als zitierte Daten. Der Pod prüft als letzte Instanz noch einmal
(`validate_effects`, `validate_look`). Modus `off` = Handbetrieb: dann gibt es keine Modellaufrufe.

## Anbindung an den Pod (vorhanden)
| Look-Feld | Pod-Schnittstelle |
|---|---|
| `effects`, `maxEffects` | `POST /visual/effects` |
| `presetId`, `fadeS`, `minDwellS` | `POST /visual/look`; `minDwellS` setzt dort auch `maxSceneS` (mindestens 6 s), gewechselt wird auf dem Takt (`quantize: bar`) |
| Szenenwechsel bei neuem Abschnitt oder Textwunsch | `POST /visual/look` mit `maxSceneS: 2` für 0,4 s, danach wieder der normale Look |
| `mood`, `energy` | keine; nur die Vorschau wählt damit die nächste Szene. Der Pod geht seine Liste der Reihe nach durch |

## Szenenliste des Pods
Beim Start gibt der Server dem Pod neun Clips aus der eigenen Bank mit (`server/visPodScenes.ts`), je drei ruhige, mittlere und harte im
Wechsel. Erst damit wirkt dort die Effektkette; ohne Medien zeigt der Pod nur das generative Feld. Der Browser kann keine URLs beisteuern. Der
Pod bekommt je Clip eine Lese-URL auf genau dieses Objekt, 15 Minuten gültig, keine Schlüssel oder Tokens, und prüft Schema und Zieladresse
wie bisher selbst. Bis die Clips geladen sind (höchstens 60 s), beliefert der Browser `/visual-out` weiter. Lehnt der Pod die Clips ab, startet
er ohne sie; ohne R2 gibt es keine Liste.

## Grenzen
- **Nur mit neuem Pod-Image:** die nächste Szene nach Energie und Stimmung wählen. `validate_look` und `setLook` in `podScene.ts` kennen weder
  `energy` noch `mood` und verwerfen `show.seed`. Nötig wären diese Felder dort und der Aufruf von `steerScene` nach `tickShow`.
- Die Auswahl der neun Clips gilt für die ganze Pod-Sitzung.

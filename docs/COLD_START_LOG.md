# Kaltstart-Messprotokoll der Vast-Flotte

Dieses Log nimmt tatsächliche Messläufe aus dem Fleet-Runbook auf. Der
[vorhandene Messbericht vom 18. November](FLEET_INTERFACES_AND_GATES.md)
ist die historische Referenz. Neue Messungen ergänzen eine eigene Zeile je
Rolle mit Image-/Modellrevision, Ready-Zeit, Kosten und Teardown-Nachweis.

Einen bereits erfassten Lauf über sein lokales JSON eintragen:

```bash
python3 scripts/cold-start-report.py <state-dir>/cold-start-report.json
```

Betrieb und Freigabegates stehen im [Fleet-Runbook](FLEET_RUNBOOK.md).

## 2026-12-26: Miete 2, Lauf 51979757166, alle 8 Rollen

Summe Mietzeit 14.2 min, gebucht 5.56 EUR/h (ohne Zweit-Hosts), danach 0 Instanzen bestaetigt.

| Rolle | bereit nach (min) | GPU | gemeldet Mbit/s | Gewinner |
| --- | --- | --- | --- | --- |
| audio-brain | 2.94 | RTX 3090 |  | Zweit-Host |
| brain | 10.05 | RTX PRO 5000 | 1864.4 | Erst-Host |
| ears | 6.23 | RTX A6000 | 2356.0 | Erst-Host |
| music | 13.47 | A100 PCIE |  | Zweit-Host |
| song | 4.21 | RTX A6000 | 835.5 | Erst-Host |
| studio | 5.67 | A100 PCIE |  | Zweit-Host |
| vis | 3.91 | RTX A6000 | 1316.5 | Erst-Host |
| voice | 8.86 | A40 | 8620.6 | Erst-Host |

Direkt am Pod 22/22, ueber die App 18/26. Die App-Fehler kamen vom Router (falscher Pod geprueft), seither behoben.

## 2026-12-26: Miete 3, Lauf 51982606349, 6 von 8 Rollen

Summe Mietzeit 17.9 min, gebucht 5.87 EUR/h (ohne Zweit-Hosts), danach 0 Instanzen bestaetigt.

| Rolle | bereit nach (min) | GPU | gemeldet Mbit/s | Gewinner |
| --- | --- | --- | --- | --- |
| audio-brain | 15.67 | RTX 3090 | 853.9 | Erst-Host |
| brain | 6.88 | RTX PRO 5000 | 1917.2 | Erst-Host |
| ears | 3.65 | RTX A6000 | 2181.2 | Erst-Host |
| music | 13.01 | A100 PCIE | 1964.6 | Erst-Host |
| song | nicht bereit | RTX 5000Ada | 661.7 | - |
| studio | 6.8 | A100 SXM4 | 782.6 | Erst-Host |
| vis | nicht bereit | RTX 4090 | 855.4 | - |
| voice | 10.8 | A40 | 8620.6 | Erst-Host |

Direkt am Pod 19/19, ueber die App 20/23. song: Host ohne DNS, vis: Image-Download abgebrochen; beide Hosts gesperrt.

## 2026-12-26: Miete 4, Lauf 51988344243, 6 von 8 Rollen

Summe Mietzeit 21.0 min, gebucht 5.65 EUR/h (ohne Zweit-Hosts), danach 0 Instanzen bestaetigt.

| Rolle | bereit nach (min) | GPU | gemeldet Mbit/s | Gewinner |
| --- | --- | --- | --- | --- |
| audio-brain | 8.04 | RTX 3090 |  | Zweit-Host |
| brain | 6.95 | RTX PRO 5000 | 1917.2 | Erst-Host |
| ears | nicht bereit | RTX 6000Ada | 305.6 | - |
| music | 11.64 | A100 PCIE |  | Zweit-Host |
| song | 5.22 | RTX PRO 4500 | 2065.2 | Erst-Host |
| studio | 5.83 | A100 PCIE |  | Zweit-Host |
| vis | 7.06 | RTX 4090 |  | Zweit-Host |
| voice | nicht bereit | RTX 6000Ada | 498.7 | - |

Direkt am Pod 11/12, ueber die App 15/16. ears und voice (ohne Zweit-Host) luden bis zum Zeitlimit; song: Host mit rund 130 KB/s Upload, Ergebnis ging an der 30-s-Frist verloren. Alle drei Hosts gesperrt.

## 2026-12-26: Miete 5, Lauf 51999350536, 7 von 8 Rollen

Summe Mietzeit 13.6 min, gebucht 5.88 EUR/h (ohne Zweit-Hosts), danach 0 Instanzen bestaetigt.

| Rolle | bereit nach (min) | GPU | gemeldet Mbit/s | Gewinner |
| --- | --- | --- | --- | --- |
| audio-brain | 7.07 | RTX 3090 | 831.9 | Erst-Host |
| brain | 10.14 | RTX PRO 5000 | 1751.5 | Erst-Host |
| ears | 7.21 | RTX 6000Ada |  | Zweit-Host |
| music | 7.39 | A40 | 10917.3 | Erst-Host |
| song | 3.44 | RTX A6000 | 761.5 | Erst-Host |
| studio | nicht bereit | A100 PCIE | 545.1 | - |
| vis | 4.7 | RTX 4090 | 694.5 | Erst-Host |
| voice | 8.39 | A40 | 8833.1 | Erst-Host |

Direkt am Pod 16/17, ueber die App 20/21. studio: Image-Download des Hosts hing, kein Zweit-Host (Angebot vergriffen); vis: Host ohne nutzbares NVENC. Beide Hosts gesperrt, Nachlauf in Miete 6.

## 2026-12-26: Miete 6, Lauf 52002127528, nur studio und vis

Summe Mietzeit 16.9 min, gebucht 5.79 EUR/h (ohne Zweit-Hosts), danach 0 Instanzen bestaetigt.

| Rolle | bereit nach (min) | GPU | gemeldet Mbit/s | Gewinner |
| --- | --- | --- | --- | --- |
| studio | 14.29 | RTX PRO 6000 Max-Q | 611.8 | Erst-Host |
| vis | nicht bereit | RTX 4090 | 592.0 | - |

Direkt am Pod 0/5, ueber die App 0/5. studio: beide Hosts RTX PRO 6000 (Blackwell), torch im Image ohne passende Kernel, kein Modell ladbar; Planer sperrt das jetzt. vis: Image-Download auf beiden Hosts (592/641 Mbit/s) riss ab.

## 2026-12-26: Miete 7, Lauf 52005307692, nur studio und vis

Summe Mietzeit 6.1 min, gebucht 6.73 EUR/h (ohne Zweit-Hosts), danach 0 Instanzen bestaetigt.

| Rolle | bereit nach (min) | GPU | gemeldet Mbit/s | Gewinner |
| --- | --- | --- | --- | --- |
| studio | 4.95 | A100 SXM4 | 802.4 | Erst-Host |
| vis | 1.31 | RTX 4090 |  | Zweit-Host |

Direkt am Pod 7/7, ueber die App 6/7. studio vollständig grün auf A100. vis: NVENC aktiv, 1080p30 mit 30,6 fps, 1440p30 nur 16,8 fps (48 ms je Bild; Host mit EPYC 7763, 3,5 GHz). In Miete 4 schaffte ein Ryzen 5 7600X (5,4 GHz) 1440p30 mit 22 ms je Bild.

## 2026-12-31: Abnahme 1 von 2, Lauf 52959561856, alle 8 Rollen

Summe Mietzeit 23.2 min, gebucht 6.10 EUR/h (ohne Zweit-Hosts), danach 0 Instanzen bestaetigt.

| Rolle | bereit nach (min) | GPU | gemeldet Mbit/s | Gewinner |
| --- | --- | --- | --- | --- |
| audio-brain | 6.47 | RTX 3090 | 3930.5 | Erst-Host |
| studio | 4.55 | A100 PCIE | 5126.0 | Zweit-Host |
| brain | 7.47 | RTX PRO 5000 | 7731.6 | Zweit-Host |
| ears | 4.57 | A40 | 9114.5 | Zweit-Host |
| voice | 8.42 | RTX 6000Ada | 2129.0 | Zweit-Host |
| music | 22.3 | A100 PCIE | 1709.9 | Zweit-Host |
| song | 1.84 | RTX 5000Ada | 1831.8 | Erst-Host |
| vis | 3.52 | RTX 4090 | 2316.4 | Erst-Host |

Direkt am Pod 22/22, ueber die App 27/27. vis mit NVENC, beim Empfaenger 1080p30 28,5 fps und 1440p30 28,6 fps. music: Das Laden der Gewichte dauerte auf diesem Rechner allein 681 s; im zweiten Lauf war die Rolle nach 5,8 min bereit.

## 2026-12-31: Abnahme 2 von 2, Lauf 52964165132, alle 8 Rollen

Summe Mietzeit 9.83 min, gebucht 6.37 EUR/h (ohne Zweit-Hosts), danach 0 Instanzen bestaetigt.

| Rolle | bereit nach (min) | GPU | gemeldet Mbit/s | Gewinner |
| --- | --- | --- | --- | --- |
| audio-brain | 6.8 | RTX 3090 | 1251.4 | Erst-Host |
| studio | 2.75 | A100 PCIE | 8678.4 | Zweit-Host |
| brain | 9.17 | RTX PRO 5000 | 1786.9 | Zweit-Host |
| ears | 4.55 | A40 | 8353.4 | Zweit-Host |
| voice | 6.15 | L40S | 2838.7 | Zweit-Host |
| music | 5.77 | A40 | 9114.5 | Erst-Host |
| song | 1.88 | RTX 5000Ada | 1831.8 | Erst-Host |
| vis | 3.54 | RTX 4090 | 12073.3 | Erst-Host |

Direkt am Pod 22/22, ueber die App 27/27. vis mit NVENC, beim Empfaenger 1080p30 und 1440p30 je 30,4 fps.

## 2026-12-31: Nachweis des scharfen Wächters, Lauf 52971969220, alle 8 Rollen

`production-deploy.yml` mit `mode=gpu-proof` an der laufenden Hetzner-Flotte. Alle Rollen bereit 15,4 min nach dem Start, danach 0 Instanzen bestätigt.
Der App-Container lief ab der Miete ohne Neustart durch.

| Schritt | Ergebnis |
| --- | --- |
| Adressen aller acht Rollen an die App gemeldet | ja, ohne Neustart |
| ears absichtlich gelöscht | Ersatz nach 4,8 min gemietet, nach 12,6 min bereit, echter Auftrag über die App beantwortet |
| voice untätig (Grenze im Test 4 min) | pausiert |
| Auftrag an die pausierte voice | beim ersten Versuch beantwortet, 114 s samt Wecken |
| Host von studio hing beim Start | nach rund 10 min auf einen anderen Host gewechselt |
| vis ungeplant ausgetauscht | Fehler der App: Gesundheitsprüfung verlangte ein geladenes Modell, vis hat keines; behoben, noch nicht live wiederholt |

Vorher behoben: Auf edge-1 scheiterte jede Ersatzmiete am Image-Nachweis (Kopie ohne `.git`), und der Dienst durfte die Deploy-Sperre in `/tmp` nicht schreiben.

## 2026-12-31: Startknopf der App, Lauf 52987694492, alle 8 Rollen

`mode=gpu-proof`, `target=button`, an der unveränderten Installation von main. Kosten rund 4,00 $.

| Schritt | Ergebnis |
| --- | --- |
| Knopf „Starten“ bis alle 8 Karten gemietet | rund 2 min |
| Sechs Rollen bereit | 12,4 min |
| brain bereit | 22,8 min, erster Host nach 600 s aufgegeben |
| music bereit | 31,7 min, zwei Hosts nach je 600 s aufgegeben |
| KI an | 33,3 min, danach tts und Musikanalyse beantwortet |
| Ganzer Song (yue2-3b, 5500 Tokens) | 156 s Musik in 122 s |
| Ungeplante Tausche in 5,8 min | keine, auch vis nicht |
| Knopf „Ausschalten“ bis 0 Karten | rund 40 s |

# Branching

Trunk-basiert. `main` ist der einzige langlebige Branch und immer deploybar.

## Regeln

- Kurzlebig. Ein Branch lebt Stunden bis wenige Tage, dann ist er in `main` oder weg.
- Klein. Ein Branch, ein Thema. MIDI, Upload und Deploy nicht mischen.
- Kein `develop`, kein `release/*`, kein `hotfix/*`. Ein Fix geht denselben Weg wie ein Feature.
- Direkt auf `main` ist erlaubt, wenn die Änderung klein ist und CI grün bleibt.

## Namen

`art/kurz-thema`

| Art | Beispiel |
|-----|----------|
| feat | `feat/push-pads` |
| fix | `fix/chunk-lock` |
| chore | `chore/sentinel-smoke` |

## Weg

```
git checkout -b feat/push-pads
# arbeiten, committen
git push -u origin feat/push-pads
gh pr create --base main
```

CI läuft auf dem PR und auf `main`. Merge erst, wenn CI grün ist. Danach Branch löschen.

## Warum nicht GitFlow

Zwei langlebige Branches verdoppeln den Merge-Aufwand und veralten. Hier deployt `main`. Ein Release ist ein Tag auf `main`, kein eigener Branch.

## Schutz

`main` verlangt einen Pull Request und den Check `branch-gate`. Der ist nur grün, wenn Assets, Verify, Secret-Scan, Compose und Sentinel-Smoke grün sind. Kein Force-Push, kein Löschen. Admins können im Notfall vorbeigehen.

#!/usr/bin/env python3
"""Erzeugt das kompakte HRIR-Asset fuer den Binaural-Monitor (TODO 5.2).

Quelle: MIT Media Lab KEMAR, "compact" Satz (Gardner & Martin 1994),
https://sound.media.mit.edu/resources/KEMAR/compact.zip
Lizenz: "provided free with no restrictions on use, provided the authors are
cited" (Register: docs/LICENSE_EXTERNAL_RESOURCES.md).

Nur Elevation 0 deg, Azimut 0..180 deg in 5-deg-Schritten (37 Richtungen); die
linke Haelfte ist im compact-Satz die gespiegelte rechte (Ohren tauschen).
Kanal 0 = linkes Ohr, Kanal 1 = rechtes Ohr, +Azimut = rechts (im Uhrzeigersinn).

Verarbeitung: bandbegrenzte Kaiser-Sinc-Interpolation 44.1 kHz -> 48/96 kHz,
Kuerzen auf 128 bzw. 256 Taps (Halb-Hann-Ausblendung der letzten 1/8),
Diffusfeld-Leistungsnormierung (Mittel ueber Richtungen und Ohren = 1),
Int16 mit Skalenfaktor je Rate, Base64.

Aufruf: python3 -I scripts/spatial/build-kemar-hrir.py <entpacktes-compact-Verzeichnis>
"""
import base64
import sys
import wave
from pathlib import Path

import numpy as np

SRC_RATE = 44100
STEP = 5
AZIMUTHS = list(range(0, 181, STEP))
TARGETS = {48000: 128, 96000: 256}
OUT = Path(__file__).resolve().parents[2] / 'src/core/spatial/v2/hrir/kemarCompactHrir.ts'


def read_pair(root: Path, az: int) -> np.ndarray:
    with wave.open(str(root / 'elev0' / f'H0e{az:03d}a.wav')) as w:
        assert w.getnchannels() == 2 and w.getsampwidth() == 2 and w.getframerate() == SRC_RATE
        data = np.frombuffer(w.readframes(w.getnframes()), '<i2').reshape(-1, 2).astype(np.float64)
    return data.T / 32768.0  # [ohr][n]


def resample(x: np.ndarray, rate: int, taps: int) -> np.ndarray:
    ratio = rate / SRC_RATE
    half = 32
    beta = 8.6
    t = np.arange(taps) / ratio  # Zeitpunkte in Quellsamples
    k = np.arange(len(x))
    d = t[:, None] - k[None, :]
    r = np.clip(d / half, -1.0, 1.0)
    w = np.where(np.abs(d) <= half, np.i0(beta * np.sqrt(1 - r * r)) / np.i0(beta), 0.0)
    y = (np.sinc(d) * w) @ x
    fade = taps // 8
    y[-fade:] *= 0.5 * (1 + np.cos(np.pi * np.arange(1, fade + 1) / fade))
    return y


def main() -> None:
    root = Path(sys.argv[1])
    raw = [read_pair(root, az) for az in AZIMUTHS]
    lines = [
        '/* eslint-disable */',
        '/**',
        ' * GENERIERT von scripts/spatial/build-kemar-hrir.py – nicht von Hand aendern.',
        ' * MIT KEMAR compact HRTF (Gardner & Martin, MIT Media Lab 1994), Elevation 0,',
        ' * Azimut 0..180 in 5-Grad-Schritten (links = gespiegelt). Ohr 0 = links, 1 = rechts.',
        ' * Kaiser-Sinc 44.1 kHz -> Zielrate, Diffusfeld-Leistung = 1, Int16 * scale.',
        ' * Lizenz/Quelle: docs/LICENSE_EXTERNAL_RESOURCES.md.',
        ' */',
        f'export const KEMAR_AZIMUTH_STEP_DEG = {STEP};',
        f'export const KEMAR_AZIMUTH_COUNT = {len(AZIMUTHS)};',
        'export interface KemarHrirBlob { sampleRate: number; taps: number; scale: number; int16Base64: string }',
        'export const KEMAR_COMPACT_HRIR: readonly KemarHrirBlob[] = [',
    ]
    for rate, taps in TARGETS.items():
        res = np.array([[resample(p[e], rate, taps) for e in range(2)] for p in raw])  # [az][ohr][n]
        # Diffusfeld ueber den vollen Kreis: 0 und 180 einfach, Rest doppelt (Spiegelung).
        weights = np.array([1 if a in (0, 180) else 2 for a in AZIMUTHS], dtype=np.float64)
        energy = (res ** 2).sum(axis=2).mean(axis=1)
        res /= np.sqrt((energy * weights).sum() / weights.sum())
        scale = float(np.abs(res).max()) / 32767.0
        q = np.round(res / scale).astype('<i2')
        b64 = base64.b64encode(q.tobytes()).decode('ascii')
        lines.append(f"  {{ sampleRate: {rate}, taps: {taps}, scale: {scale!r}, int16Base64: '{b64}' }},")
    lines.append('];')
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text('\n'.join(lines) + '\n')
    print(f'wrote {OUT} ({OUT.stat().st_size} bytes)')


if __name__ == '__main__':
    main()

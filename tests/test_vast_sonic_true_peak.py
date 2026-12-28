"""sonicmaster gibt nie mehr als -1 dBTP aus (gemessen 2026-12-27: +0,8 dB, Peak 1,0)."""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'services/audiomonastry-ai-runtime'))
from sonic_engine import limit_true_peak, true_peak  # noqa: E402

RATE = 44100


def sine(freq, gain, phase=0.0, seconds=0.5):
    t = np.arange(int(RATE*seconds))/RATE
    wave = gain*np.sin(2*np.pi*freq*t+phase)
    fade = np.minimum(1, np.minimum(t, t[::-1])/0.05)
    return np.stack([wave*fade, wave*fade*0.5], axis=1).astype(np.float32)


def db(x):
    return 20*np.log10(x)


class SonicTruePeakTest(unittest.TestCase):
    def test_peaks_between_samples_are_seen(self):
        # fs/4 mit 45 Grad: die Samples erreichen nur 0,707, die Kurve dazwischen 1,0.
        audio = sine(RATE/4, 1.0, np.pi/4)
        self.assertLess(db(np.abs(audio).max()), -2.9)
        self.assertAlmostEqual(0.0, db(true_peak(audio)), delta=0.1)

    def test_too_loud_output_is_lowered_evenly(self):
        audio = np.clip(sine(997, 1.6), -1, 1)
        out = limit_true_peak(audio)
        self.assertEqual((np.float32, audio.shape), (out.dtype, out.shape))
        self.assertAlmostEqual(-1.0, db(true_peak(out)), delta=0.01)
        loud = np.abs(audio) > 0.01
        ratio = out[loud]/audio[loud]
        self.assertLess(float(ratio.max()-ratio.min()), 1e-5)   # nur leiser, keine neue Verformung

    def test_quiet_output_and_silence_stay_untouched(self):
        quiet = sine(440, 0.5)
        self.assertIs(quiet, limit_true_peak(quiet))
        silence = np.zeros((1000, 2), dtype=np.float32)
        self.assertIs(silence, limit_true_peak(silence))

    def test_engine_writes_only_the_limited_signal(self):
        source = (Path(__file__).resolve().parents[1]/'services/audiomonastry-ai-runtime/sonic_engine.py').read_text()
        self.assertEqual(1, source.count('sf.write('))
        self.assertIn("sf.write(request['output'], limit_true_peak(output)", source)


if __name__ == '__main__':
    unittest.main()

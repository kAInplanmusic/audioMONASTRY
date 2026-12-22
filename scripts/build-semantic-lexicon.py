"""Baut services/semantic-lexicon/lexicon.bin: kleiner DE/EN-Ausschnitt eines statischen Sprachmodells.

Quelle: minishlab/potion-multilingual-128M (MIT), Revision unten fest. Statisches Modell: Satzvektor = Mittel
der Wortteil-Vektoren, keine Inferenz, keine GPU. Übernommen werden nur Wortteile, die in den häufigsten
deutschen und englischen Wörtern sowie im Studio-Wortschatz vorkommen; Vektoren als int8.

Aufruf:  pip install wordfreq tokenizers safetensors numpy
         python3 scripts/build-semantic-lexicon.py <ordner mit tokenizer.json und model.safetensors>

Format (little endian): "SLX1", u32 Anzahl, u32 Dimension, je Eintrag u8 Länge + UTF-8, dann f32 Score je
Eintrag, f32 Skala je Eintrag, int8-Matrix Anzahl x Dimension.
"""
import hashlib
import json
from pathlib import Path
import struct
import sys

import numpy as np
from safetensors.numpy import load_file
from tokenizers import Tokenizer
from wordfreq import top_n_list

REVISION = '73908c3438cf03b6a01bcb9611d62b23d0726f08'
ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'services/semantic-lexicon'
WORDS_PER_LANGUAGE = 30000
STUDIO = '''bpm tempo equalizer eq bass bässe tiefen mitten höhen druckvoll fetter wärmer dumpf schrill mumpfig kick
snare hihat hi-hat clap percussion drumkit drumpad breakbeat four-on-the-floor sidechain kompressor compressor limiter
mastering lautheit lufs reverb hall delay echo flanger phaser chorus filter sweep cutoff resonanz synth synthesizer
sampler sample loop stem stems vocals gesang acapella spatial surround binaural lautsprecher subwoofer crossfade
crossfader fader pegel lautstärke gain bounce mixdown aufnahme recorder midi controller mapping preset pattern drop
techno house dubstep trance ambient dub minimal warehouse schranz drumandbass jungle hiphop trap lofi einblenden
ausblenden einfaden ausfaden stummschalten solo panorama tonart akkord melodie arpeggio oktave halbton pitch
wiedergabe abspielen playback transport loslegen anhalten pausieren würfeln zufällig synchronisieren bibliothek'''.split()


def main(source):
    tokenizer = Tokenizer.from_file(str(source / 'tokenizer.json'))
    raw = json.loads((source / 'tokenizer.json').read_text())['model']
    assert raw['type'] == 'Unigram'
    vocab = raw['vocab']
    tensors = load_file(str(source / 'model.safetensors'))
    matrix = tensors['embeddings'].astype(np.float32)
    assert matrix.shape == (len(vocab), 256), matrix.shape
    words = {w.lower() for lang in ('de', 'en') for w in top_n_list(lang, WORDS_PER_LANGUAGE)} | set(STUDIO)
    used = set()
    for encoding in tokenizer.encode_batch(sorted(words), add_special_tokens=False):
        used.update(encoding.ids)
    # Einzelzeichen als Rückfall, damit jedes Wort zerlegbar bleibt.
    for index, (piece, _) in enumerate(vocab):
        if len(piece.lstrip('▁')) <= 1 and (piece == '▁' or piece.lstrip('▁') in 'abcdefghijklmnopqrstuvwxyzäöüß0123456789.,:-+%&?!'):
            used.add(index)
    ids = sorted(i for i in used if vocab[i][0] not in ('<s>', '<pad>', '</s>', '<unk>'))
    selected = matrix[ids]
    scale = np.maximum(np.abs(selected).max(axis=1), 1e-9) / 127
    quantized = np.rint(selected / scale[:, None]).astype(np.int8)
    names = b''.join(struct.pack('<B', len(b)) + b for b in (vocab[i][0].encode() for i in ids))
    blob = (b'SLX1' + struct.pack('<II', len(ids), 256) + names
            + np.array([vocab[i][1] for i in ids], '<f4').tobytes() + scale.astype('<f4').tobytes() + quantized.tobytes())
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'lexicon.bin').write_bytes(blob)
    (OUT / 'lexicon.json').write_text(json.dumps({
        'source': 'minishlab/potion-multilingual-128M', 'revision': REVISION, 'license': 'MIT',
        'pieces': len(ids), 'dimensions': 256, 'bytes': len(blob), 'sha256': hashlib.sha256(blob).hexdigest(),
    }, indent=2) + '\n')
    print(len(ids), 'Wortteile,', round(len(blob) / 1e6, 2), 'MB')


if __name__ == '__main__':
    main(Path(sys.argv[1]))

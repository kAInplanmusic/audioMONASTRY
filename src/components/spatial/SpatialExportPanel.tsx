import React, { useState, useSyncExternalStore } from 'react';
import { spatialRecorder, SPATIAL_RECORD_MAX_S } from '../../audio/spatial/spatialRecorder';
import { isMovingDemo, startDemo, type DemoMotionState } from '../../core/spatial/v2/demoMotion';
import { interleave24, multichannelWavBlob, type WavSpeaker } from '../../core/spatial/v2/multichannelWav';
import { OFFLINE_SAMPLE_RATE, outputSpeakers, renderChannelIdTrack, renderMotionOffline, testNoise } from '../../core/spatial/v2/offlineRender';
import type { SpatialRoomSetup } from '../../core/spatial/v2/roomSetup';
import { saveBlobToUserFile, WAV_FILE_TYPE } from '../../utils/userExport';

const MOTION_TEST_MAX_S = 20;

/**
 * Mehrkanal-Dateien aus dem Browser: Testspuren (gerechnet) und Mitschnitt des
 * virtuellen Ausgangs. Reine Nutzeraktion, der Raum wird dabei nicht verändert.
 */
export function SpatialExportPanel({ room, demo }: { room: SpatialRoomSetup; demo?: DemoMotionState }) {
  const rec = useSyncExternalStore(spatialRecorder.subscribe, spatialRecorder.getState);
  const [notice, setNotice] = useState<string | null>(null);
  const save = async (name: string, chunks: Uint8Array<ArrayBuffer>[], speakers: WavSpeaker[], rate: number) => {
    const file = `spatialmonk-${name}-${speakers.length}ch-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.wav`;
    const r = await saveBlobToUserFile(multichannelWavBlob(chunks, speakers, rate, `spatialMONK ${name}`), file, WAV_FILE_TYPE);
    setNotice(r === 'cancelled' ? 'Speichern abgebrochen.' : `Gespeichert: ${file}`);
    return r !== 'cancelled';
  };
  const run = (work: () => Promise<unknown>) => { setNotice(null); work().catch((e: unknown) => setNotice(`Export fehlgeschlagen: ${(e as Error).message}`)); };
  const channelId = () => run(async () => {
    const speakers = outputSpeakers(room);
    await save('kanal-id', [interleave24(renderChannelIdTrack(speakers))], speakers, OFFLINE_SAMPLE_RATE);
  });
  const motion = () => run(async () => {
    const state = demo && isMovingDemo(demo.kind) ? demo : startDemo('circle', 'channel1', 0);
    const seconds = Math.max(1, Math.min(MOTION_TEST_MAX_S, state.path?.duration ?? state.periodSec * (state.endPhase ?? 1)));
    await save('bewegung', [interleave24(renderMotionOffline(room, state, testNoise(Math.round(seconds * OFFLINE_SAMPLE_RATE))))],
      outputSpeakers(room), OFFLINE_SAMPLE_RATE);
  });
  const result = rec.result;
  return <section aria-label="Mehrkanal-Export" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
    <button type="button" className="am-tg" title="Jeder Ausgang piept der Reihe nach seine Nummer" onClick={channelId}>TESTSPUR KANAL-ID</button>
    <button type="button" className="am-tg" title="Rauschen auf der aktuellen Demo-Bahn, sonst im Kreis" onClick={motion}>TESTSPUR BEWEGUNG</button>
    {rec.recording
      ? <button type="button" className="am-tg" aria-pressed="true" onClick={() => spatialRecorder.stop()}>STOPP ({rec.seconds} s)</button>
      : <button type="button" className="am-tg" disabled={!rec.ready} title={`Alle Lautsprecherkanäle, höchstens ${SPATIAL_RECORD_MAX_S} s`}
        onClick={() => { setNotice(null); spatialRecorder.start(outputSpeakers(room)); }}>MITSCHNITT</button>}
    {result && <button type="button" className="am-tg" onClick={() => run(async () => {
      if (await save('mitschnitt', result.chunks, result.speakers, result.sampleRate)) spatialRecorder.discard();
    })}>MITSCHNITT SPEICHERN ({Math.round(result.seconds)} s)</button>}
    <span className="am-hint" role="status">
      {notice ?? (result?.missingBlocks ? `${result.missingBlocks} Blöcke fehlen im Mitschnitt (als Stille eingesetzt).`
        : rec.ready || rec.recording ? 'WAV 24 Bit mit Lautsprecherangaben (ADM).' : 'Mitschnitt geht, sobald eine Quelle im Raum läuft.')}
    </span>
  </section>;
}

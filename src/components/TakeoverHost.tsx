import React, { useRef } from 'react';
import type { TakeoverAsk, TakeoverNotice } from '../hooks/usePluginTakeover';

/**
 * R17: the holder decides inside five seconds and may ask once for ten more. The countdown is driven by the server
 * deadline, so a manipulated client clock cannot stretch the window.
 */
export function TakeoverHost({ ask, secondsLeft, notices, onAnswer, onExtend }: {
  ask: TakeoverAsk | null;
  secondsLeft: number;
  notices: TakeoverNotice[];
  onAnswer: (accept: boolean) => void;
  onExtend: () => void;
}) {
  const keep = useRef<HTMLButtonElement | null>(null);
  const title = ask ? `Der DJ möchte ${ask.pluginId}MONK übernehmen` : '';
  return (
    <>
      {ask && (
        <div className="am-modal-backdrop" data-takeover-modal={ask.pluginId} role="dialog" aria-modal="true" aria-label={title}>
          <div className="am-modal" style={{ maxWidth: 420 }}>
            <h3 style={{ marginTop: 0 }}>{title}</h3>
            <p>Ohne Antwort geht es in <b className="am-big" data-takeover-countdown>{secondsLeft} s</b> an den DJ. Deine Einstellungen bleiben erhalten.</p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              {/* Der Knopf verschwindet nach der Verlängerung: den Fokus vorher auf die sichere Wahl legen. */}
              {!ask.extended && (
                <button type="button" className="am-btn" style={{ marginRight: 'auto' }} data-takeover-extend
                  onClick={() => { keep.current?.focus(); onExtend(); }}>Mehr Zeit</button>
              )}
              <button type="button" className="am-btn" autoFocus ref={keep} data-takeover-reject onClick={() => onAnswer(false)}>Behalten</button>
              <button type="button" className="am-btn am-primary" data-takeover-accept onClick={() => onAnswer(true)}>Abgeben</button>
            </div>
          </div>
        </div>
      )}
      <div className="am-toasts" aria-live="polite">
        {notices.map(notice => (
          <div key={notice.id} className={`am-toast ${notice.tone === 'error' ? 'am-toast-error' : ''}`} data-takeover-notice role="status">
            {notice.text}
          </div>
        ))}
      </div>
    </>
  );
}

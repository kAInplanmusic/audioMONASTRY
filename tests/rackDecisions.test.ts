import { describe, expect, it } from 'vitest';
import { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import { PluginDelegationAuthority } from '../server/pluginDelegation';
import { friendlyAiError } from '../src/utils/friendlyAiError';
import { undoLabelText } from '../src/utils/undoLabel';

function delegated() {
  const session = new AuthoritativeSession();
  session.acquireLock('effect', 'u1');
  const authority = new PluginDelegationAuthority(() => session, () => true);
  return { session, authority, record: authority.start('effect', 'u1') };
}

describe('KI-Abbruch: letzter Stand läuft weiter', () => {
  it('bleibt an und geht an den Freigebenden zurück', () => {
    const { session, authority, record } = delegated();
    expect(session.lockOwner('effect')).toBeNull();
    expect(authority.handBack(record, 'u1')).toBe(true);
    expect(session.snapshot().modules.effect?.state).toBe('PRO');
    expect(session.lockOwner('effect')).toBe('u1');
    expect(authority.get('effect')).toBeNull();
    expect(authority.handBack(record, 'u1')).toBe(false);
  });

  it('fremde Nutzer, alte Freigaben und ein neuer Halter bekommen nichts zurück', () => {
    const a = delegated();
    expect(a.authority.handBack(a.record, 'u2')).toBe(false);
    expect(a.authority.handBack({ pluginId: 'effect', generationId: 'alt' }, 'u1')).toBe(false);
    expect(a.authority.get('effect')).not.toBeNull();
    const b = delegated();
    b.session.acquireLock('effect', 'u2');
    expect(b.authority.handBack(b.record, 'u1')).toBe(false);
    expect(b.session.lockOwner('effect')).toBe('u2');
  });
});

describe('verständliche Texte', () => {
  it('zeigt keine Rohantworten und Variablennamen', () => {
    expect(friendlyAiError('Fehler: AI-API HTTP 502: {"error":"x"}')).toBe('KI-Dienst antwortet nicht (502).');
    for (const raw of ['Preis für Pod song fehlt (VAST_POD_EUR_PER_HOUR_SONG)', 'VAST_POD_URL_STUDIO fehlt', 'x {"a":1}']) {
      expect(friendlyAiError(raw)).not.toMatch(/VAST_|\{/);
    }
  });
  it('nennt die Rolle, deren Preis oder Server fehlt', () => {
    expect(friendlyAiError('Preis für Pod song fehlt; Preis für Pod audio-brain fehlt (VAST_POD_EUR_PER_HOUR_SONG)'))
      .toBe('KI startet nicht: Für song, audio-brain ist kein Stundenpreis hinterlegt.');
    expect(friendlyAiError('Rolle vis ist nicht gestartet (VAST_POD_URL fehlt).')).toBe('KI-Server vis ist nicht gestartet.');
  });
  it('übersetzt Undo-Felder', () => {
    expect(undoLabelText('gains, qs …')).toBe('EQ-Bänder, Bandbreite …');
    expect(undoLabelText('KI: foo, bar')).toBe('KI: Einstellungen');
    expect(undoLabelText(null)).toBe('');
  });
});

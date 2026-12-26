/** Wartezeiten zwischen den Versuchen; der letzte Wert gilt danach dauerhaft. */
export const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
/** Erst eine Verbindung, die so lange gehalten hat, setzt die Wartezeit zurück. */
export const RECONNECT_STABLE_MS = 30_000;

export interface Reconnector {
  /** Verbindung steht (Beginn der Haltezeit). */
  connected(): void;
  /** Verbindung verloren oder nicht zustande gekommen: nächsten Versuch planen. */
  lost(): void;
  /** Sofort versuchen, z. B. nach dem Wiederbeitritt zur Session. */
  now(): void;
  stop(): void;
}

/** Wiederholt `attempt` mit wachsender Wartezeit, höchstens ein geplanter Versuch zur Zeit. */
export function createReconnector(attempt: () => void): Reconnector {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tries = 0, connectedAt: number | null = null, stopped = false;
  const cancel = (): void => { if (timer) clearTimeout(timer); timer = null; };
  return {
    connected() { connectedAt = Date.now(); },
    lost() {
      if (stopped || timer) return;
      if (connectedAt !== null && Date.now() - connectedAt >= RECONNECT_STABLE_MS) tries = 0;
      connectedAt = null;
      const delay = RECONNECT_DELAYS_MS[Math.min(tries, RECONNECT_DELAYS_MS.length - 1)];
      tries += 1;
      timer = setTimeout(() => { timer = null; attempt(); }, delay);
    },
    now() { if (stopped) return; cancel(); attempt(); },
    stop() { stopped = true; cancel(); },
  };
}

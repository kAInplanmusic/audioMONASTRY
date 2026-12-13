export type PluginState = 'OFF' | 'AUTO_AI' | 'PRO';
export interface LockStatus {
  lockedBy: string | null;
  timestamp: number;
  active: boolean;
  /** Lock auto-expires after TTL (ms). Default 5 minutes. */
  ttl?: number;
}

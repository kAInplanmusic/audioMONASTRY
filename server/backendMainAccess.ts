import { randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Server, Socket } from 'socket.io';
import { resolveCanonicalPluginId } from '../src/plugins/legacyAliases';
import { isDeskLine } from '../src/plugins/sourceChannels';
import type { BackendMainRole } from '../src/core/transport/backendMainProtocol';
import type { BackendMainAccess, BackendMainAuthEvent } from './backendMainTransport';

const TICKET_LIFETIME_MS = 30_000;
const MAX_TICKETS = 1024;
export type MainDelegationProof = { pluginId: string; generationId: string };
export interface MainTicketPrincipal { socket: Socket; userId: string; session: string; role: BackendMainRole; plugin?: string; delegation?: MainDelegationProof }
type Ticket = { principal: MainTicketPrincipal; expiresAt: number };
/** Beitrag eines kanonischen Plugins oder eines Pultkanals. */
const isContributorId = (id: string): boolean => isDeskLine(id) || resolveCanonicalPluginId(id) === id;
type TicketAck = (response: { ok: false } | { ok: true; ticket: string; session: string; role: BackendMainRole; plugin?: string; expiresAt: number }) => void;

/**
 * Tickets bind Main access to an existing joined signaling socket. Only human
 * lock holders and valid server-attested AI delegations may contribute.
 */
export function attachBackendMainAccess(io: Server, options: {
  resolveLockOwner: (pluginId: string) => Promise<string | null> | string | null;
  resolveMode?: (pluginId: string) => Promise<string | null | undefined> | string | null | undefined;
  validateDelegation?: (proof: MainDelegationProof, actorId: string, target: string) => Promise<boolean> | boolean;
  /** Mixer-Halter für Pult-Beiträge (Titelkanäle, Drops): dann darf nur er; sonst null. */
  deskContributor?: (pluginId: string) => string | null;
  /** Synchronous final check of current mode and owner or delegation, immediately before authorization returns. */
  confirmAuthority?: (principal: MainTicketPrincipal) => boolean;
  /**
   * R16 §P2: who may listen to the finished backend Main. The monitor role used to be
   * granted to every joined member; it is now fail-closed and must be authorised
   * (mixerMONK holder, masterMONK holder, or an explicitly allowed listener).
   */
  authorizeMonitor?: (userId: string) => Promise<boolean> | boolean;
  /**
   * Redis lock mirror (TODO 3.2 rest): false while the shared lock store's state is unknown
   * (e.g. Redis degraded to process memory, so a release on another coordinator never
   * arrives). Contributors are then refused (fail-closed). Wire e.g.
   * `() => runtime.lockBackend() !== 'redis-degraded'`. Viewers are unaffected.
   */
  lockMirrorFresh?: () => boolean;
  /** Max age of the last fresh lock-owner answer a cached contributor verdict may rely on (default 1000 ms = transport backstop). */
  lockMirrorMaxAgeMs?: number;
  /** Source of synchronous authority events (locks, modes, delegations, session switch). */
  authorityEvents?: (listener: (reason: string, pluginId?: string) => void) => () => void;
}): {
  authenticate(request: IncomingMessage): MainTicketPrincipal | null;
  authorize(access: BackendMainAccess<MainTicketPrincipal>): Promise<boolean>;
  /** Present only with `authorityEvents`; enables the transport's event-driven cache. */
  authorizationEvents?: (invalidate: (event: BackendMainAuthEvent) => void) => () => void;
  confirmCached(access: BackendMainAccess<MainTicketPrincipal>): boolean;
  close(): void;
} {
  const tickets = new Map<string, Ticket>();
  const handlers = new Map<Socket, (payload: unknown, ack: TicketAck) => void>();
  let closed = false;
  // Time of the last fresh owner answer per human (PRO) contributor principal. The synchronous
  // fence reads the local lock mirror; with a shared store that mirror can lag a release on
  // another coordinator, so a cached verdict older than this bound is not confirmed.
  const ownerResolvedAt = new WeakMap<MainTicketPrincipal, number>();
  const mirrorMaxAgeMs = Math.max(1, options.lockMirrorMaxAgeMs ?? 1000);
  const mirrorFresh = (): boolean => { try { return !options.lockMirrorFresh || options.lockMirrorFresh() === true; } catch { return false; } };
  function joined(p: MainTicketPrincipal): boolean {
    const s = p.socket;
    return !closed && s.connected && s.data.sessionUserId === p.userId && s.data.sessionRoom === p.session && s.rooms.has(`session:${p.session}`)
      && (p.role === 'pa' ? s.data.sessionMode === 'master-out' : s.data.sessionMode === 'member');
  }
  async function authorize(access: BackendMainAccess<MainTicketPrincipal>): Promise<boolean> {
    const p = access.principal;
    if (!p || p.session !== access.session || p.role !== access.role || p.plugin !== access.plugin || !joined(p)) return false;
    if (p.role === 'monitor') {
      if (!options.authorizeMonitor) return false;
      try {
        if (await options.authorizeMonitor(p.userId) !== true) return false;
      } catch { return false; }
      // confirmAuthority is the plugin-scoped (contributor) fence; a monitor ticket has
      // no plugin, its authority is the mixer/master holder check right above.
      return joined(p);
    }
    if (p.role !== 'contributor') return true;
    if (!p.plugin || !isContributorId(p.plugin)) return false;
    try {
      if (!mirrorFresh()) return false;
      const mode = options.resolveMode ? await options.resolveMode(p.plugin) : 'PRO';
      let resolvedAt = 0;
      const deskHolder = options.deskContributor?.(p.plugin) ?? (isDeskLine(p.plugin) ? '' : null);
      const allowed = deskHolder !== null
        ? !p.delegation && deskHolder === p.userId && (resolvedAt = performance.now()) > 0
        : mode === 'PRO' && !p.delegation
        ? await options.resolveLockOwner(p.plugin) === p.userId && (resolvedAt = performance.now()) > 0
        : mode === 'AUTO_AI' && !!p.delegation && !!options.validateDelegation
          && await options.validateDelegation(p.delegation, p.userId, p.plugin);
      if (!allowed || !joined(p) || (options.resolveMode && await options.resolveMode(p.plugin) !== mode)) return false;
      if (!joined(p) || !mirrorFresh() || (options.confirmAuthority && options.confirmAuthority(p) !== true)) return false;
      if (resolvedAt) ownerResolvedAt.set(p, resolvedAt);
      return true;
    } catch { return false; }
  }
  // Socket-level events (disconnect, room leave = session leave/switch) plus the
  // runtime's authority events feed the transport cache. Any event invalidates all.
  const invalidators = new Set<(event: BackendMainAuthEvent) => void>();
  const notify = (event: BackendMainAuthEvent): void => { for (const fn of [...invalidators]) { try { fn(event); } catch { /* notification only */ } } };
  const onLeaveRoom = () => notify({ type: 'session-leave' });
  const adapter = (io as unknown as { of?: (nsp: string) => { adapter?: { on?: (e: string, f: () => void) => void; off?: (e: string, f: () => void) => void } } }).of?.('/')?.adapter;
  adapter?.on?.('leave-room', onLeaveRoom); adapter?.on?.('delete-room', onLeaveRoom);
  const unsubscribeAuthority = options.authorityEvents?.((reason, pluginId) => notify({ type: reason, plugin: pluginId }));
  function confirmCached(access: BackendMainAccess<MainTicketPrincipal>): boolean {
    const p = access.principal;
    if (!p || p.session !== access.session || p.role !== access.role || p.plugin !== access.plugin || !joined(p)) return false;
    if (p.role !== 'contributor') return true;
    if (!mirrorFresh()) return false;
    if (!p.delegation) {
      // Unknown or expired mirror state: no confirmation, the transport asks `authorize` afresh.
      const at = ownerResolvedAt.get(p);
      if (at === undefined || performance.now() - at >= mirrorMaxAgeMs) return false;
    }
    return !options.confirmAuthority || options.confirmAuthority(p) === true;
  }
  const onConnection = (socket: Socket) => {
    const handler = (payload: unknown, ack: TicketAck) => {
      if (typeof ack !== 'function') return;
      const request = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
      const role = request.role;
      if (role !== 'contributor' && role !== 'pa' && role !== 'monitor') { ack({ ok: false }); return; }
      const plugin = request.plugin;
      if ((role === 'contributor' && (typeof plugin !== 'string' || !isContributorId(plugin))) || (role !== 'contributor' && plugin !== undefined)) { ack({ ok: false }); return; }
      const proof = request.delegation;
      if (proof !== undefined && (role !== 'contributor' || !proof || typeof proof !== 'object'
        || (proof as Record<string, unknown>).pluginId !== plugin
        || typeof (proof as Record<string, unknown>).generationId !== 'string'
        || !(proof as Record<string, unknown>).generationId)) { ack({ ok: false }); return; }
      const userId = socket.data.sessionUserId, session = socket.data.sessionRoom;
      if (typeof userId !== 'string' || !userId || typeof session !== 'string' || !session) { ack({ ok: false }); return; }
      const principal: MainTicketPrincipal = { socket, userId, session, role, ...(role === 'contributor' ? { plugin: plugin as string } : {}),
        ...(proof ? { delegation: { pluginId: plugin as string, generationId: (proof as MainDelegationProof).generationId } } : {}) };
      void authorize({ principal, session, role, plugin: principal.plugin }).then(allowed => {
        if (!allowed || !joined(principal)) { ack({ ok: false }); return; }
        const now = Date.now();
        for (const [key, value] of tickets) if (value.expiresAt <= now || !joined(value.principal)) tickets.delete(key);
        if (tickets.size >= MAX_TICKETS) { ack({ ok: false }); return; }
        const ticket = randomBytes(32).toString('base64url'); const expiresAt = now + TICKET_LIFETIME_MS;
        tickets.set(ticket, { principal, expiresAt });
        ack({ ok: true, ticket, session, role, ...(principal.plugin ? { plugin: principal.plugin } : {}), expiresAt });
      }).catch(() => ack({ ok: false }));
    };
    handlers.set(socket, handler); socket.on('backend-main-ticket', handler);
    socket.once('disconnect', () => { handlers.delete(socket); notify({ type: 'session-leave', userId: socket.data?.sessionUserId }); });
  };
  io.on('connection', onConnection);
  return {
    authenticate(req) {
      if (closed) return null;
      const origin = req.headers.origin, host = req.headers.host;
      if (!origin || !host) return null;
      try { const parsed = new URL(origin); if (!['http:', 'https:'].includes(parsed.protocol) || parsed.host.toLowerCase() !== host.toLowerCase() || parsed.username || parsed.password) return null; } catch { return null; }
      const token = new URL(req.url ?? '/', 'http://localhost').searchParams.get('ticket');
      if (!token) return null;
      const found = tickets.get(token); tickets.delete(token);
      if (!found || found.expiresAt <= Date.now() || !joined(found.principal)) return null;
      return found.principal;
    },
    authorize,
    ...(options.authorityEvents ? { authorizationEvents: (invalidate: (event: BackendMainAuthEvent) => void) => { invalidators.add(invalidate); return () => { invalidators.delete(invalidate); }; } } : {}),
    confirmCached,
    close() { closed = true; notify({ type: 'closed' }); invalidators.clear(); unsubscribeAuthority?.(); adapter?.off?.('leave-room', onLeaveRoom); adapter?.off?.('delete-room', onLeaveRoom); io.off('connection', onConnection); for (const [socket, handler] of handlers) socket.off('backend-main-ticket', handler); handlers.clear(); tickets.clear(); },
  };
}

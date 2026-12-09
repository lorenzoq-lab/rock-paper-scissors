/**
 * WebSocket connection: typed send/receive, automatic reconnect with jittered backoff,
 * ping/pong clock sync. No UI, no game logic — stores subscribe to `onMessage`.
 */
import { parseServerMessage, type ClientMessage, type ServerMessage } from '@jnp/shared';
import { createClockSync, type ClockSync } from './clock';
import { createStore, type Store } from './store';

/** The subset of the browser WebSocket API we use (lets tests inject a fake). */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type SocketFactory = (url: string) => SocketLike;

const OPEN = 1;
/** Server close codes that mean "don't reconnect". */
const FINAL_CLOSE_CODES = new Set([4001, 4002, 1008]);

export type ConnectionStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface ConnectionState {
  status: ConnectionStatus;
  /** Set when the server ended the connection for good (replaced by another tab, logged out). */
  closedReason: string | null;
}

export interface ConnectionOptions {
  url: string;
  createSocket?: SocketFactory;
  pingIntervalMs?: number;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
  random?: () => number;
}

export interface Connection {
  store: Store<ConnectionState>;
  clock: ClockSync;
  /** Current time on the server's clock. */
  serverNow(): number;
  connect(): void;
  disconnect(): void;
  /** Returns false if not connected (the message is dropped, never queued). */
  send(message: ClientMessage): boolean;
  onMessage(handler: (message: ServerMessage) => void): () => void;
}

export function createConnection(options: ConnectionOptions): Connection {
  const {
    url,
    createSocket = (u) => new WebSocket(u) as unknown as SocketLike,
    pingIntervalMs = 5_000,
    minBackoffMs = 500,
    maxBackoffMs = 8_000,
    now = () => Date.now(),
    random = Math.random,
  } = options;

  const store = createStore<ConnectionState>({ status: 'idle', closedReason: null });
  const clock = createClockSync();
  const handlers = new Set<(m: ServerMessage) => void>();

  let socket: SocketLike | null = null;
  let wanted = false;
  let attempt = 0;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const setStatus = (status: ConnectionStatus, closedReason: string | null = null) =>
    store.set({ status, closedReason });

  function sendRaw(message: ClientMessage): boolean {
    if (!socket || socket.readyState !== OPEN) return false;
    socket.send(JSON.stringify(message));
    return true;
  }

  const ping = () => sendRaw({ t: 'ping', d: { clientTs: now() } });

  function stopTimers() {
    if (pingTimer) clearInterval(pingTimer);
    if (retryTimer) clearTimeout(retryTimer);
    pingTimer = retryTimer = null;
  }

  function open() {
    stopTimers();
    setStatus(attempt === 0 ? 'connecting' : 'reconnecting');
    const s = createSocket(url);
    socket = s;

    s.onopen = () => {
      if (socket !== s) return;
      attempt = 0;
      setStatus('open');
      ping();
      pingTimer = setInterval(ping, pingIntervalMs);
    };

    s.onmessage = (ev) => {
      if (socket !== s || typeof ev.data !== 'string') return;
      const parsed = parseServerMessage(ev.data);
      if (!parsed.ok) return; // unknown/malformed server message: ignore rather than crash
      const message = parsed.value;
      if (message.t === 'pong') clock.sample(message.d.clientTs, message.d.serverTs, now());
      for (const h of [...handlers]) h(message);
    };

    s.onclose = (ev) => {
      if (socket !== s) return;
      socket = null;
      stopTimers();
      if (!wanted) return setStatus('idle');
      if (FINAL_CLOSE_CODES.has(ev.code)) {
        wanted = false;
        return setStatus('closed', ev.reason || 'Disconnected');
      }
      const base = Math.min(maxBackoffMs, minBackoffMs * 2 ** attempt);
      attempt++;
      setStatus('reconnecting');
      retryTimer = setTimeout(open, base * (0.5 + random() / 2));
    };

    s.onerror = () => {
      /* onclose follows and handles reconnect */
    };
  }

  return {
    store,
    clock,
    serverNow: () => now() + clock.offset,
    connect() {
      if (wanted && socket) return;
      wanted = true;
      attempt = 0;
      open();
    },
    disconnect() {
      wanted = false;
      stopTimers();
      const s = socket;
      socket = null;
      s?.close(1000, 'Client disconnect');
      setStatus('idle');
    },
    send: sendRaw,
    onMessage(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
}

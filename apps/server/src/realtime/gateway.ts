/**
 * WebSocket gateway (context.md §6). The only code that touches sockets.
 *
 * - Auth at the HTTP upgrade: session cookie (same as HTTP) + Origin check (blocks
 *   cross-site WebSocket hijacking). Unauthenticated upgrades never become sockets.
 * - One live socket per user: a new connection replaces the old one.
 * - Every inbound frame: size-capped, rate-limited, JSON-parsed and zod-validated before
 *   it reaches a service. Outbound frames are schema-checked outside production.
 * - Heartbeat pings terminate dead connections.
 */
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import {
  MAX_WS_MESSAGE_BYTES,
  parseClientMessage,
  serverMessageSchema,
  SESSION_COOKIE,
  WS_PATH,
  type ClientMessage,
  type ServerMessage,
} from '@rps/shared';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import type { SessionService, SessionUser } from '../auth/sessions';
import type { Config } from '../config';
import { AppError } from '../http/errors';
import { isAllowedOrigin } from '../http/origin';
import type { Outbox } from './outbox';
import { TokenBucket } from './rate-limit';

export interface ConnectionContext {
  user: SessionUser;
  /** Reply to this socket only (e.g. pong, errors). */
  reply(message: ServerMessage): void;
}

export type MessageHandler = (
  ctx: ConnectionContext,
  message: ClientMessage,
) => Promise<void> | void;

export interface GatewayHooks {
  /** First message(s) to send on connect — e.g. the session:state snapshot. */
  onConnect(ctx: ConnectionContext): Promise<void>;
  /** Last socket for this user closed. */
  onDisconnect(userId: string): void;
  onMessage: MessageHandler;
}

interface Client {
  ws: WebSocket;
  user: SessionUser;
  alive: boolean;
  bucket: TokenBucket;
  violations: number;
}

type Log = {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
};

const HEARTBEAT_MS = 30_000;
const CLOSE_REPLACED = 4001;
const CLOSE_LOGGED_OUT = 4002;
const CLOSE_POLICY = 1008;
const MAX_RATE_VIOLATIONS = 50;

export class Gateway implements Outbox {
  private readonly clients = new Map<string, Client>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE_BYTES });
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private hooks: GatewayHooks | null = null;
  private readonly checkOutbound: boolean;

  constructor(
    private readonly config: Config,
    private readonly sessions: SessionService,
    private readonly parseCookie: (header: string) => Record<string, string | undefined>,
    private readonly log: Log,
  ) {
    this.checkOutbound = !config.isProd;
  }

  // ── Outbox ─────────────────────────────────────────────────────────────

  send(userId: string, message: ServerMessage): void {
    const client = this.clients.get(userId);
    if (client) this.write(client, message);
  }

  broadcast(message: ServerMessage): void {
    const frame = this.serialize(message);
    for (const client of this.clients.values()) {
      if (client.ws.readyState === client.ws.OPEN) client.ws.send(frame);
    }
  }

  get connectedCount(): number {
    return this.clients.size;
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  attach(server: Server, hooks: GatewayHooks): void {
    this.hooks = hooks;
    server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket, head).catch((err) => {
        this.log.error({ err }, 'websocket upgrade failed');
        rejectUpgrade(socket, 500, 'Internal Server Error');
      });
    });
    this.heartbeat = setInterval(() => this.beat(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  /** Closes a user's socket (e.g. on logout). */
  kick(userId: string, reason = 'Logged out'): void {
    this.clients.get(userId)?.ws.close(CLOSE_LOGGED_OUT, reason);
  }

  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    for (const c of this.clients.values()) c.ws.terminate();
    this.clients.clear();
    this.wss.close();
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== WS_PATH) return rejectUpgrade(socket, 404, 'Not Found');

    if (!isAllowedOrigin(req.headers.origin, this.config)) {
      return rejectUpgrade(socket, 403, 'Forbidden');
    }

    const token = this.parseCookie(req.headers.cookie ?? '')[SESSION_COOKIE];
    const user = await this.sessions.resolve(token);
    if (!user) return rejectUpgrade(socket, 401, 'Unauthorized');

    this.wss.handleUpgrade(req, socket, head, (ws) => void this.onConnection(ws, user));
  }

  private async onConnection(ws: WebSocket, user: SessionUser) {
    const previous = this.clients.get(user.id);
    const client: Client = {
      ws,
      user,
      alive: true,
      bucket: new TokenBucket(20, 10),
      violations: 0,
    };
    this.clients.set(user.id, client);
    if (previous) previous.ws.close(CLOSE_REPLACED, 'Replaced by a newer connection');

    const ctx: ConnectionContext = { user, reply: (m) => this.write(client, m) };

    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data, isBinary) => void this.onFrame(client, ctx, data, isBinary));
    ws.on('close', () => {
      // Only the current socket's close counts — a replaced socket closing changes nothing.
      if (this.clients.get(user.id) === client) {
        this.clients.delete(user.id);
        this.hooks?.onDisconnect(user.id);
      }
    });
    ws.on('error', (err) => this.log.warn({ err, userId: user.id }, 'websocket error'));

    try {
      await this.hooks?.onConnect(ctx);
    } catch (err) {
      this.log.error({ err, userId: user.id }, 'onConnect failed');
      ws.close(1011, 'Server error');
    }
  }

  private async onFrame(client: Client, ctx: ConnectionContext, data: RawData, isBinary: boolean) {
    if (!client.bucket.take()) {
      client.violations++;
      if (client.violations > MAX_RATE_VIOLATIONS) {
        client.ws.close(CLOSE_POLICY, 'Too many messages');
        return;
      }
      ctx.reply({ t: 'error', d: { code: 'RATE_LIMITED', message: 'Slow down.' } });
      return;
    }
    if (isBinary) {
      ctx.reply({
        t: 'error',
        d: { code: 'BAD_REQUEST', message: 'Binary frames are not supported.' },
      });
      return;
    }

    const parsed = parseClientMessage(rawToString(data));
    if (!parsed.ok) {
      ctx.reply({ t: 'error', d: { code: 'BAD_REQUEST', message: parsed.error } });
      return;
    }
    const message = parsed.value;

    try {
      await this.hooks?.onMessage(ctx, message);
    } catch (err) {
      const appError = err instanceof AppError ? err : null;
      if (!appError) this.log.error({ err, userId: ctx.user.id, t: message.t }, 'handler failed');
      ctx.reply({
        t: 'error',
        ...(message.rid && { rid: message.rid }),
        d: {
          code: appError?.code ?? 'INTERNAL',
          message: appError?.message ?? 'Something went wrong.',
        },
      });
    }
  }

  private write(client: Client, message: ServerMessage) {
    if (client.ws.readyState !== client.ws.OPEN) return;
    client.ws.send(this.serialize(message));
  }

  private serialize(message: ServerMessage): string {
    if (this.checkOutbound) {
      const check = serverMessageSchema.safeParse(message);
      if (!check.success) {
        // A server bug, not a client problem: fail loudly in dev/tests.
        throw new Error(`Invalid outbound message ${message.t}: ${check.error.message}`);
      }
    }
    return JSON.stringify(message);
  }

  private beat() {
    for (const client of this.clients.values()) {
      if (!client.alive) {
        client.ws.terminate();
        continue;
      }
      client.alive = false;
      client.ws.ping();
    }
  }
}

function rejectUpgrade(socket: Duplex, status: number, text: string) {
  if (socket.writable) {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }
  socket.destroy();
}

function rawToString(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return data.toString('utf8');
}

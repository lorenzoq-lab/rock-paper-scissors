import type { ServerMessage, ServerMessageOf, ServerMessageType } from '@jnp/shared';
import type { Outbox } from '../realtime/outbox';

/** Records every message so tests can assert exactly what each player was told. */
export class RecordingOutbox implements Outbox {
  readonly sent: { to: string | '*'; message: ServerMessage }[] = [];

  send(userId: string, message: ServerMessage) {
    this.sent.push({ to: userId, message });
  }
  broadcast(message: ServerMessage) {
    this.sent.push({ to: '*', message });
  }

  /** Messages delivered to one user (including broadcasts). */
  to(userId: string): ServerMessage[] {
    return this.sent.filter((s) => s.to === userId || s.to === '*').map((s) => s.message);
  }

  ofType<T extends ServerMessageType>(userId: string, t: T): ServerMessageOf<T>[] {
    return this.to(userId).filter((m): m is ServerMessageOf<T> => m.t === t);
  }

  last<T extends ServerMessageType>(userId: string, t: T): ServerMessageOf<T> | undefined {
    return this.ofType(userId, t).at(-1);
  }

  clear() {
    this.sent.length = 0;
  }
}

/** Polls until `predicate` is true (real timers; rounds in tests are a few hundred ms). */
export async function waitFor(predicate: () => boolean, timeoutMs = 5_000, label = 'condition') {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Like waitFor, for async checks (e.g. polling the database). */
export async function waitForAsync(
  predicate: () => Promise<boolean>,
  timeoutMs = 5_000,
  label = 'condition',
) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

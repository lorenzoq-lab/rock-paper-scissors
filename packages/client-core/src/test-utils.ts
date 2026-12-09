/** Test helpers (not exported from the package index). */
import type { ClientMessage, ServerMessage } from '@rps/shared';
import type { SocketLike } from './connection';

export class FakeSocket implements SocketLike {
  static instances: FakeSocket[] = [];
  readyState = 0;
  readonly sent: ClientMessage[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;

  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  static latest(): FakeSocket {
    const s = FakeSocket.instances.at(-1);
    if (!s) throw new Error('no socket created');
    return s;
  }
  static reset() {
    FakeSocket.instances = [];
  }

  send(data: string) {
    this.sent.push(JSON.parse(data) as ClientMessage);
  }
  close(code?: number, reason?: string) {
    this.closedWith = { code, reason };
    this.readyState = 3;
  }

  // ── Server side of the fake ──
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(message: ServerMessage) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  serverClose(code: number, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

export const UUID_A = '3f2b8c4e-9d1a-4e7b-8f6c-2a5d9e0b1c3d';
export const UUID_B = '7a1c2e3f-4b5d-4c6e-8f90-1a2b3c4d5e6f';
export const MATCH_ID = '11111111-2222-4333-8444-555555555555';
export const opponent = { id: UUID_B, username: 'bob', avatar: 'square' as const };

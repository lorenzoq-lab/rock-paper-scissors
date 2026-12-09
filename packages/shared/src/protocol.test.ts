import { describe, expect, it } from 'vitest';
import { parseClientMessage, parseServerMessage } from './protocol';

const uuid = '3f2b8c4e-9d1a-4e7b-8f6c-2a5d9e0b1c3d';

describe('parseClientMessage', () => {
  it('accepts a valid queue:join', () => {
    const r = parseClientMessage(JSON.stringify({ t: 'queue:join', rid: '1', d: { pool: 500 } }));
    expect(r).toEqual({ ok: true, value: { t: 'queue:join', rid: '1', d: { pool: 500 } } });
  });

  it('rejects a pool that does not exist', () => {
    const r = parseClientMessage(JSON.stringify({ t: 'queue:join', d: { pool: 700 } }));
    expect(r.ok).toBe(false);
  });

  it('rejects unknown message types', () => {
    const r = parseClientMessage(JSON.stringify({ t: 'wallet:give_me_money', d: {} }));
    expect(r.ok).toBe(false);
  });

  it('rejects extra fields (clients send intents only)', () => {
    const r = parseClientMessage(
      JSON.stringify({ t: 'match:pick', d: { matchId: uuid, round: 1, card: 'rock', won: true } }),
    );
    expect(r.ok).toBe(false);
  });

  it('rejects an invalid card', () => {
    const r = parseClientMessage(
      JSON.stringify({ t: 'match:pick', d: { matchId: uuid, round: 1, card: 'lizard' } }),
    );
    expect(r.ok).toBe(false);
  });

  it('rejects challenge wagers outside limits or not whole dollars', () => {
    for (const wagerCents of [0, 50, 150, 999_999]) {
      const r = parseClientMessage(
        JSON.stringify({ t: 'challenge:send', d: { toUserId: uuid, wagerCents } }),
      );
      expect(r.ok, `wager ${wagerCents}`).toBe(false);
    }
  });

  it('rejects hearts outside 3–5', () => {
    const r = parseClientMessage(
      JSON.stringify({ t: 'challenge:send', d: { toUserId: uuid, wagerCents: 500, hearts: 9 } }),
    );
    expect(r.ok).toBe(false);
  });

  it('rejects malformed JSON', () => {
    expect(parseClientMessage('{nope')).toEqual({ ok: false, error: 'Invalid JSON' });
  });
});

describe('parseServerMessage', () => {
  it('accepts a round result that reports auto-picked cards', () => {
    const r = parseServerMessage(
      JSON.stringify({
        t: 'match:round_result',
        d: {
          matchId: uuid,
          round: 2,
          cards: { me: 'rock', opp: 'paper' },
          autoPicked: { me: false, opp: true },
          loser: 'me',
          hearts: { me: 2, opp: 3 },
        },
      }),
    );
    expect(r.ok).toBe(true);
  });
});

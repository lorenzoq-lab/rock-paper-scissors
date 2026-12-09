import { formatCents, type ChallengeNotice } from '@rps/client-core';
import {
  CHALLENGE_WAGER_MAX_CENTS,
  CHALLENGE_WAGER_MIN_CENTS,
  HEARTS_MAX,
  HEARTS_MIN,
  type PublicPlayer,
} from '@rps/shared';
import { useState, type FormEvent } from 'react';
import { realtime } from '../client';
import { useServerNow } from '../hooks/useServerNow';
import { useStore } from '../hooks/useStore';

const secondsLeft = (expiresAt: number, now: number) =>
  Math.max(0, Math.ceil((expiresAt - now) / 1000));

/** Wager + hearts form for challenging one player. */
export function ChallengeForm({
  target,
  defaultHearts,
  balanceCents,
  onClose,
}: {
  target: PublicPlayer;
  defaultHearts: number;
  balanceCents: number;
  onClose(): void;
}) {
  const maxDollars = Math.min(CHALLENGE_WAGER_MAX_CENTS, balanceCents) / 100;
  const [dollars, setDollars] = useState(Math.min(5, Math.max(1, Math.floor(maxDollars))));
  const [hearts, setHearts] = useState(defaultHearts);
  const { busy } = useStore(realtime.challenges.store);
  const tooPoor = maxDollars < CHALLENGE_WAGER_MIN_CENTS / 100;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    realtime.challenges.intents.send(target.id, dollars * 100, hearts);
    onClose();
  };

  return (
    <form className="challenge-form" onSubmit={submit} data-testid="challenge-form">
      <p className="challenge-form__title">
        Challenge <strong>{target.username}</strong>
      </p>
      <label className="field">
        <span>Stake (each player)</span>
        <div className="money-input">
          <span>$</span>
          <input
            className="input"
            type="number"
            min={CHALLENGE_WAGER_MIN_CENTS / 100}
            max={Math.floor(maxDollars)}
            step={1}
            value={dollars}
            onChange={(e) => setDollars(Math.trunc(Number(e.target.value)))}
            data-testid="challenge-wager"
            required
          />
        </div>
      </label>
      <label className="field">
        <span>Hearts</span>
        <select
          className="input"
          value={hearts}
          onChange={(e) => setHearts(Number(e.target.value))}
          data-testid="challenge-hearts"
        >
          {Array.from({ length: HEARTS_MAX - HEARTS_MIN + 1 }, (_, i) => HEARTS_MIN + i).map(
            (h) => (
              <option key={h} value={h}>
                {h} hearts
              </option>
            ),
          )}
        </select>
      </label>
      <p className="muted">Winner takes {formatCents(dollars * 200)}.</p>
      {tooPoor && <p className="form__error">You need at least $1 to challenge.</p>}
      <div className="row">
        <button className="button" type="button" onClick={onClose}>
          Cancel
        </button>
        <button
          className="button button--primary"
          type="submit"
          disabled={busy || tooPoor}
          data-testid="challenge-send"
        >
          Send challenge
        </button>
      </div>
    </form>
  );
}

/** Your outgoing challenge, while waiting for an answer. */
export function OutgoingChallenge() {
  const { pending } = useStore(realtime.challenges.store);
  const now = useServerNow();
  if (!pending || pending.direction !== 'out') return null;
  return (
    <div className="banner banner--info" role="status" data-testid="challenge-outgoing">
      <span>
        Waiting for <strong>{pending.other.username}</strong> — {formatCents(pending.wagerCents)}{' '}
        stake, {pending.hearts} hearts · {secondsLeft(pending.expiresAt, now)}s
      </span>
      <button className="button" onClick={realtime.challenges.intents.cancel}>
        Cancel
      </button>
    </div>
  );
}

/** Modal for a challenge you received. */
export function IncomingChallenge() {
  const { pending, busy, error } = useStore(realtime.challenges.store);
  const now = useServerNow();
  if (!pending || pending.direction !== 'in') return null;
  const { other, wagerCents, hearts, expiresAt } = pending;

  return (
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="incoming-title">
      <div className="modal__card" data-testid="challenge-incoming">
        <h2 id="incoming-title" className="card__title">
          {other.username} challenges you!
        </h2>
        <p>
          {formatCents(wagerCents)} stake each · {hearts} hearts · winner takes{' '}
          {formatCents(wagerCents * 2)}
        </p>
        <p className="muted">Expires in {secondsLeft(expiresAt, now)}s</p>
        {error && (
          <p className="form__error" role="alert">
            {error.message}
          </p>
        )}
        <div className="row">
          <button
            className="button"
            onClick={realtime.challenges.intents.decline}
            disabled={busy}
            data-testid="challenge-decline"
          >
            Decline
          </button>
          <button
            className="button button--primary"
            onClick={realtime.challenges.intents.accept}
            disabled={busy}
            data-testid="challenge-accept"
          >
            Accept
          </button>
        </div>
      </div>
    </div>
  );
}

const NOTICE_TEXT: Record<ChallengeNotice['outcome'], (n: ChallengeNotice) => string> = {
  declined: (n) =>
    n.direction === 'out'
      ? `${n.other.username} declined your challenge.`
      : `You declined ${n.other.username}'s challenge.`,
  expired: (n) =>
    n.direction === 'out'
      ? `${n.other.username} didn't answer in time.`
      : `${n.other.username}'s challenge expired.`,
  cancelled: (n) =>
    n.direction === 'out' ? 'Challenge cancelled.' : `${n.other.username} cancelled the challenge.`,
  insufficient_funds: (n) =>
    n.direction === 'out'
      ? "You couldn't cover the stake anymore, so the match didn't start."
      : `${n.other.username} couldn't cover the stake, so the match didn't start.`,
};

/** One-line outcome of the last challenge, plus any refused request. */
export function ChallengeNoticeBar() {
  const { notice, error, pending } = useStore(realtime.challenges.store);
  // Errors for an incoming challenge show inside its modal.
  const text = notice
    ? NOTICE_TEXT[notice.outcome](notice)
    : !pending && error
      ? error.message
      : null;
  if (!text) return null;
  return (
    <div className="banner" role="status" data-testid="challenge-notice">
      <span>{text}</span>
      <button className="button" onClick={realtime.challenges.intents.clearNotice}>
        OK
      </button>
    </div>
  );
}

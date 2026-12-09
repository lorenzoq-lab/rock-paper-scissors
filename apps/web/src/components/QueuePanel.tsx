import { formatCents } from '@jnp/client-core';
import { QUEUE_POOLS_CENTS } from '@jnp/shared';
import { realtime, session } from '../client';
import { useStore } from '../hooks/useStore';

export function QueuePanel() {
  const { counts, pool, pending, error } = useStore(realtime.matchmaking.store);
  const { balanceCents } = useStore(session.store);
  const { status } = useStore(realtime.connection.store);
  const online = status === 'open';
  const { join, leave } = realtime.matchmaking.intents;

  return (
    <section className="card" aria-labelledby="queue-title">
      <h2 id="queue-title" className="card__title">
        Quick match
      </h2>

      <div className="pools">
        {QUEUE_POOLS_CENTS.map((p) => {
          const queued = pool === p;
          const affordable = (balanceCents ?? 0) >= p;
          return (
            <div key={p} className="pool" data-queued={queued} data-testid={`pool-${p}`}>
              <span className="pool__stake">{formatCents(p)}</span>
              <span className="pool__count" data-testid={`pool-${p}-count`}>
                {counts[p]} waiting
              </span>
              {queued ? (
                <button className="button" onClick={leave} data-testid={`pool-${p}-leave`}>
                  Cancel
                </button>
              ) : (
                <button
                  className="button button--primary"
                  onClick={() => join(p)}
                  disabled={!online || pending || !affordable}
                  title={affordable ? undefined : 'Not enough balance'}
                  data-testid={`pool-${p}-join`}
                >
                  Play
                </button>
              )}
            </div>
          );
        })}
      </div>

      {pool !== null && (
        <p className="muted" role="status" data-testid="searching">
          Searching for an opponent in the {formatCents(pool)} pool…
        </p>
      )}
      {error && (
        <p className="form__error" role="alert">
          {error.message}
        </p>
      )}
      {!online && (
        <p className="muted">{status === 'reconnecting' ? 'Reconnecting…' : 'Connecting…'}</p>
      )}
    </section>
  );
}

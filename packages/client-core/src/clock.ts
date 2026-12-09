/**
 * Server clock estimation from ping/pong (NTP-style). Countdown timers use `serverNow()`
 * so every player sees the same deadline regardless of their device clock.
 *
 *   offset = serverTs − (sentAt + receivedAt) / 2
 *
 * The sample with the lowest round-trip time is the most accurate, so we keep the best of
 * the last few samples.
 */
export interface ClockSync {
  sample(sentAt: number, serverTs: number, receivedAt: number): void;
  /** Estimated `serverTime − localTime` in ms (0 until the first sample). */
  readonly offset: number;
  /** Best recent round-trip time in ms, or null before the first sample. */
  readonly rtt: number | null;
}

export function createClockSync(window = 8): ClockSync {
  const samples: { rtt: number; offset: number }[] = [];
  let best: { rtt: number; offset: number } | null = null;

  return {
    sample(sentAt, serverTs, receivedAt) {
      const rtt = receivedAt - sentAt;
      if (rtt < 0) return;
      samples.push({ rtt, offset: serverTs - (sentAt + receivedAt) / 2 });
      if (samples.length > window) samples.shift();
      best = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    },
    get offset() {
      return best?.offset ?? 0;
    },
    get rtt() {
      return best?.rtt ?? null;
    },
  };
}

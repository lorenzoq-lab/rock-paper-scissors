import { useEffect, useState } from 'react';
import { realtime } from '../client';

/** Server time, re-rendering every `intervalMs` (for countdowns). */
export function useServerNow(intervalMs = 250): number {
  const [now, setNow] = useState(() => realtime.connection.serverNow());
  useEffect(() => {
    const t = setInterval(() => setNow(realtime.connection.serverNow()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

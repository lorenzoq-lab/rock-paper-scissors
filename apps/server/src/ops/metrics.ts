/**
 * Minimal Prometheus-compatible metrics (no dependency): counters, gauges (read on scrape)
 * and histograms. Exposed at GET /api/metrics.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';

type Labels = Record<string, string>;
const fmtLabels = (l: Labels | undefined) =>
  l && Object.keys(l).length
    ? `{${Object.entries(l)
        .map(([k, v]) => `${k}="${v.replace(/["\\\n]/g, '_')}"`)
        .join(',')}}`
    : '';

export interface Counter {
  inc(by?: number, labels?: Labels): void;
}
export interface Histogram {
  observe(value: number): void;
}

/** Latency buckets in milliseconds. */
export const MS_BUCKETS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000];

export class Metrics {
  private readonly lines: (() => string[])[] = [];

  counter(name: string, help: string): Counter {
    const values = new Map<string, number>();
    this.lines.push(() => [
      `# HELP ${name} ${help}`,
      `# TYPE ${name} counter`,
      ...(values.size ? [...values].map(([l, v]) => `${name}${l} ${v}`) : [`${name} 0`]),
    ]);
    return {
      inc(by = 1, labels) {
        const key = fmtLabels(labels);
        values.set(key, (values.get(key) ?? 0) + by);
      },
    };
  }

  /** `collect` runs at scrape time: a number, or a value per label. */
  gauge(
    name: string,
    help: string,
    collect: () => number | { label: string; values: Record<string, number> },
  ): void {
    this.lines.push(() => {
      const v = collect();
      const body =
        typeof v === 'number'
          ? [`${name} ${v}`]
          : Object.entries(v.values).map(([k, n]) => `${name}${fmtLabels({ [v.label]: k })} ${n}`);
      return [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...body];
    });
  }

  histogram(name: string, help: string, buckets: number[] = MS_BUCKETS): Histogram {
    const counts = new Array<number>(buckets.length).fill(0);
    let sum = 0;
    let count = 0;
    this.lines.push(() => [
      `# HELP ${name} ${help}`,
      `# TYPE ${name} histogram`,
      ...buckets.map((b, i) => `${name}_bucket{le="${b}"} ${counts[i]}`),
      `${name}_bucket{le="+Inf"} ${count}`,
      `${name}_sum ${sum}`,
      `${name}_count ${count}`,
    ]);
    return {
      observe(value) {
        sum += value;
        count++;
        for (let i = 0; i < buckets.length; i++) if (value <= buckets[i]!) counts[i]!++;
      },
    };
  }

  render(): string {
    return `${this.lines.flatMap((f) => f()).join('\n')}\n`;
  }
}

/** Process-level gauges: memory and event-loop delay (the first sign of an overloaded node). */
export function registerProcessMetrics(metrics: Metrics): () => void {
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  metrics.gauge(
    'process_resident_memory_bytes',
    'Resident memory',
    () => process.memoryUsage().rss,
  );
  metrics.gauge('nodejs_heap_used_bytes', 'V8 heap used', () => process.memoryUsage().heapUsed);
  metrics.gauge('nodejs_eventloop_delay_p99_ms', 'Event loop delay p99 since last scrape', () => {
    const p99 = loop.percentile(99) / 1e6;
    loop.reset();
    return Number.isFinite(p99) ? Math.round(p99 * 100) / 100 : 0;
  });
  return () => loop.disable();
}

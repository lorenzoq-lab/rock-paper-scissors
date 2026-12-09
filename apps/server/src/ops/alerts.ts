/**
 * Operational alerts: things a human must look at (money stuck, books unbalanced).
 * Today they are error logs tagged `alert: <event>` — point a log-based alert (or a
 * Slack/PagerDuty sink implementing this interface) at that tag.
 */
export interface Alerts {
  alert(event: AlertEvent, details: Record<string, unknown>): void;
}

export type AlertEvent = 'settlement_failed' | 'ledger_invariant_violation' | 'maintenance_failed';

export function logAlerts(log: { error(obj: object, msg: string): void }): Alerts {
  return {
    alert: (event, details) => log.error({ alert: event, ...details }, `ALERT ${event}`),
  };
}

/** Collects alerts in memory (tests). */
export class RecordingAlerts implements Alerts {
  readonly raised: { event: AlertEvent; details: Record<string, unknown> }[] = [];
  alert(event: AlertEvent, details: Record<string, unknown>) {
    this.raised.push({ event, details });
  }
}

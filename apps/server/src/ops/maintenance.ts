/**
 * Background jobs:
 *  - Ledger audit (every 5 min + on boot): checks the books balance; alerts if not.
 *  - Session purge (hourly): deletes expired sessions.
 * A failed job alerts rather than crashing the server.
 *
 * Note: the ledger audit scans the whole ledger. Fine for now; make it incremental
 * (per-txn checks since the last run) before the ledger gets large.
 */
import type { SessionService } from '../auth/sessions';
import type { Executor } from '../db/client';
import { checkLedgerInvariants, type LedgerViolation } from '../services/ledger-invariants';
import type { Alerts } from './alerts';

export interface MaintenanceOptions {
  ledgerAuditMs?: number;
  sessionPurgeMs?: number;
  log?: { info(obj: object, msg: string): void };
}

export class Maintenance {
  private timers: ReturnType<typeof setInterval>[] = [];

  constructor(
    private readonly db: Executor,
    private readonly sessions: SessionService,
    private readonly alerts: Alerts,
    private readonly options: MaintenanceOptions = {},
  ) {}

  start(): void {
    this.stop();
    void this.auditLedger();
    this.every(this.options.ledgerAuditMs ?? 5 * 60_000, () => this.auditLedger());
    this.every(this.options.sessionPurgeMs ?? 60 * 60_000, () => this.purgeSessions());
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** Returns the violations found (empty = books balance). Never throws. */
  async auditLedger(): Promise<LedgerViolation[]> {
    try {
      const violations = await checkLedgerInvariants(this.db);
      if (violations.length > 0) {
        this.alerts.alert('ledger_invariant_violation', {
          count: violations.length,
          violations: violations.slice(0, 20),
        });
      } else {
        this.options.log?.info({ job: 'ledger_audit' }, 'ledger balanced');
      }
      return violations;
    } catch (err) {
      this.alerts.alert('maintenance_failed', { job: 'ledger_audit', error: String(err) });
      return [];
    }
  }

  async purgeSessions(): Promise<void> {
    try {
      await this.sessions.purgeExpired();
    } catch (err) {
      this.alerts.alert('maintenance_failed', { job: 'session_purge', error: String(err) });
    }
  }

  private every(ms: number, job: () => Promise<unknown>) {
    const t = setInterval(() => void job(), ms);
    t.unref();
    this.timers.push(t);
  }
}

/**
 * Server-side sessions. The browser holds a random token in an httpOnly cookie;
 * the DB stores only its SHA-256, so a leaked DB dump can't be used to log in.
 * The same lookup authenticates the WebSocket upgrade in Phase 3.
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, lte } from 'drizzle-orm';
import type { Db } from '../db/client';
import { sessions, users } from '../db/schema';

export interface SessionUser {
  id: string;
  username: string;
  avatar: (typeof users.$inferSelect)['avatar'];
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export class SessionService {
  constructor(
    private readonly db: Db,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  async create(userId: string): Promise<{ token: string; expiresAt: Date }> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(this.now() + this.ttlMs);
    await this.db.insert(sessions).values({ id: hashToken(token), userId, expiresAt });
    return { token, expiresAt };
  }

  /** Returns the user for a valid, unexpired token, or null. */
  async resolve(token: string | undefined): Promise<SessionUser | null> {
    if (!token || token.length > 128) return null;
    const [row] = await this.db
      .select({ id: users.id, username: users.username, avatar: users.avatar })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.id, hashToken(token)), gt(sessions.expiresAt, new Date(this.now()))));
    return row ?? null;
  }

  async revoke(token: string | undefined): Promise<void> {
    if (!token) return;
    await this.db.delete(sessions).where(eq(sessions.id, hashToken(token)));
  }

  /** Deletes expired sessions. Run periodically. */
  async purgeExpired(): Promise<void> {
    await this.db.delete(sessions).where(lte(sessions.expiresAt, new Date(this.now())));
  }
}

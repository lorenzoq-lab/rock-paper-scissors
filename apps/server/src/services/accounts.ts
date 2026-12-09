/** Account lifecycle: signup (user + wallet + bonus, atomically), login, profile. */
import type { Avatar, MeResponse } from '@jnp/shared';
import { eq, sql } from 'drizzle-orm';
import { verifyAgainstDummy, hashPassword, verifyPassword } from '../auth/password';
import { PG_UNIQUE_VIOLATION, pgErrorCode, type Db } from '../db/client';
import { users, wallets } from '../db/schema';
import { AppError } from '../http/errors';
import type { WalletService } from './wallet';

export class AccountService {
  constructor(
    private readonly db: Db,
    private readonly wallet: WalletService,
  ) {}

  async signup(input: { username: string; password: string; avatar: Avatar }): Promise<MeResponse> {
    const passwordHash = await hashPassword(input.password);
    try {
      return await this.wallet.transaction(async (tx) => {
        const [user] = await tx
          .insert(users)
          .values({ username: input.username, passwordHash, avatar: input.avatar })
          .returning({ id: users.id, username: users.username, avatar: users.avatar });
        if (!user) throw new Error('user insert returned nothing');
        const balanceCents = await this.wallet.openAccount(tx, user.id);
        return { user, balanceCents };
      });
    } catch (err) {
      if (pgErrorCode(err) === PG_UNIQUE_VIOLATION) {
        throw new AppError('USERNAME_TAKEN', 'That username is taken.');
      }
      throw err;
    }
  }

  /** Returns the user id on success. Same error and similar timing for unknown user / bad password. */
  async verifyCredentials(username: string, password: string): Promise<string> {
    const [user] = await this.db
      .select({ id: users.id, passwordHash: users.passwordHash })
      .from(users)
      .where(eq(sql`lower(${users.username})`, username.toLowerCase()));

    const ok = user
      ? await verifyPassword(user.passwordHash, password)
      : await verifyAgainstDummy(password);
    if (!user || !ok) throw new AppError('INVALID_CREDENTIALS', 'Wrong username or password.');
    return user.id;
  }

  async getMe(userId: string): Promise<MeResponse> {
    const [row] = await this.db
      .select({
        id: users.id,
        username: users.username,
        avatar: users.avatar,
        balanceCents: wallets.balanceCents,
      })
      .from(users)
      .innerJoin(wallets, eq(wallets.userId, users.id))
      .where(eq(users.id, userId));
    if (!row) throw new AppError('NOT_FOUND', 'Account not found.');
    const { balanceCents, ...user } = row;
    return { user, balanceCents };
  }

  async updateAvatar(userId: string, avatar: Avatar): Promise<MeResponse> {
    await this.db.update(users).set({ avatar }).where(eq(users.id, userId));
    return this.getMe(userId);
  }
}

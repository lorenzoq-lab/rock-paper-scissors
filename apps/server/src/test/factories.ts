import { randomUUID } from 'node:crypto';
import type { Db } from '../db/client';
import { matches, users } from '../db/schema';
import type { WalletService } from '../services/wallet';

let counter = 0;

/** Creates a user with a funded wallet (signup bonus) — same path as real signup. */
export async function createUser(_db: Db, wallet: WalletService, username?: string) {
  const name = username ?? `user_${++counter}_${randomUUID().slice(0, 6)}`;
  return wallet.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ username: name, passwordHash: 'not-a-real-hash' })
      .returning();
    if (!user) throw new Error('user insert failed');
    await wallet.openAccount(tx, user.id);
    return user;
  });
}

export async function createMatch(db: Db, wagerCents: number) {
  const [match] = await db
    .insert(matches)
    .values({ source: 'queue', wagerCents, potCents: wagerCents * 2, hearts: 3 })
    .returning();
  if (!match) throw new Error('match insert failed');
  return match;
}

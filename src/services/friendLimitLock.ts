import { Prisma } from '@prisma/client';

// Shared per-user row lock for the 5,000-friend cap (2026-12-02).
//
// Both operations that can grow a user's mutual-friend count must take
// this lock before checking the count:
//   - acceptRequest (friendRequestService) — accepting a request
//     creates follows in both directions.
//   - toggleFollow (followService) — following a user who already
//     follows back creates a mutual friendship.
//
// Why one shared helper: the cap is only airtight if every path that
// can grow the count contends for the SAME lock on the SAME user row.
// If accept locked the row but toggleFollow did not, the two could
// both read 4,999, both pass their checks and both insert, pushing a
// user to 5,001. With the shared helper, the second operation blocks
// on the row lock until the first commits, then re-reads the count
// and rejects with FRIEND_LIMIT_REACHED.
//
// Why sequential single-row reads: a single
// `SELECT ... WHERE id IN (...) ORDER BY id FOR UPDATE` does NOT
// guarantee lock acquisition order — ORDER BY orders the RESULT, not
// the locks (the optimizer's execution plan decides the access path).
// Issuing one locking read per id, sequentially, in ascending order
// makes the intended order explicit, so two transactions locking the
// same pair of users always acquire the locks in the same order and
// cannot deadlock each other on those rows.
//
// The lock must be held for the whole count-check + follow-create
// (i.e. acquired inside the transaction, before counting, and the
// transaction must not commit until the follows are written).
export async function lockUserRowsForFriendCheck(
  tx: Prisma.TransactionClient,
  userIds: string[],
): Promise<void> {
  // Dedupe (a caller must never lock the same row twice) and sort
  // ascending, so every caller acquires the locks in the same order.
  const sorted = [...new Set(userIds)].sort();
  for (const id of sorted) {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${id} FOR UPDATE`;
  }
}

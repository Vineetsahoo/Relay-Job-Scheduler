import { Db } from 'mongodb';

/**
 * Per-queue token bucket (spec 6.10, R5, R7).
 *
 * The bucket lives on the queue document as `tokens` and `refilled_at`. Every
 * change is ONE findOneAndUpdate with an aggregation-pipeline update, so refill,
 * the "is there a token" test and the decrement are a single atomic step, and
 * concurrent workers can never overdraw. Invariants:
 *
 *   - Elapsed time is `$$NOW - refilled_at`, both on the database clock; the
 *     worker clock never enters the maths (R7).
 *   - Tokens are capped at `rate_limit.max` on every refill and every refund,
 *     so lowering `max` clamps the bucket lazily and a refund never overfills.
 *   - A bucket with no `tokens`/`refilled_at` starts full (lazy init). Clearing
 *     `rate_limit` makes both calls no-ops without touching the document; the
 *     route unsets the bucket state then, so setting a limit again starts full.
 *   - `last_take_ok` is written in the same pipeline and read from the returned
 *     document, so whether this call decremented is never inferred from a race.
 */

const LIMITED = { $type: 'object' } as const;

/** Returns true when a token was taken, or when the queue has no rate limit. */
export async function takeToken(db: Db, queueId: string): Promise<boolean> {
  const max = '$rate_limit.max';
  const doc = await db.collection('queues').findOneAndUpdate(
    { id: queueId, rate_limit: LIMITED },
    [
      {
        $set: {
          _refilled: {
            $min: [
              max,
              {
                $add: [
                  { $cond: [{ $isNumber: '$tokens' }, '$tokens', max] },
                  {
                    $divide: [
                      {
                        $multiply: [
                          {
                            $max: [
                              0,
                              { $subtract: ['$$NOW', { $cond: [{ $eq: [{ $type: '$refilled_at' }, 'date'] }, '$refilled_at', '$$NOW'] }] },
                            ],
                          },
                          max,
                        ],
                      },
                      { $multiply: ['$rate_limit.per_seconds', 1000] },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
      {
        $set: {
          last_take_ok: { $gte: ['$_refilled', 1] },
          tokens: { $cond: [{ $gte: ['$_refilled', 1] }, { $subtract: ['$_refilled', 1] }, '$_refilled'] },
          refilled_at: '$$NOW',
        },
      },
      { $unset: '_refilled' },
    ],
    { returnDocument: 'after' }
  );
  if (!doc) return true; // no rate limit (or no such queue: claim handles that)
  return doc.last_take_ok === true;
}

/** Gives back one token, capped at max. A no-op for a queue without a rate limit. */
export async function refundToken(db: Db, queueId: string): Promise<void> {
  await db.collection('queues').updateOne({ id: queueId, rate_limit: LIMITED }, [
    {
      $set: {
        tokens: {
          $min: ['$rate_limit.max', { $add: [{ $cond: [{ $isNumber: '$tokens' }, '$tokens', '$rate_limit.max'] }, 1] }],
        },
      },
    },
  ]);
}

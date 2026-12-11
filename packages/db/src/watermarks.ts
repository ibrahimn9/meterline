import type { Tx } from './tx.ts';

/**
 * Records that every offset of (topic, partition) below `committedOffset` is stored (LLD 3 §3.1,
 * §4). Called inside the sink's batch transaction, so the watermark never runs ahead of the
 * registry and ClickHouse.
 *
 * The LLD writes this as an UPDATE; an upsert also creates the row the first time a partition is
 * seen. GREATEST keeps it monotonic: a batch redelivered after a crash can come back shorter (the
 * broker chose other boundaries), and the barrier must never see the watermark move backwards.
 */
export async function advanceWatermark(
  tx: Tx,
  topic: string,
  partition: number,
  committedOffset: bigint,
): Promise<void> {
  await tx.query(
    `INSERT INTO sink_watermarks AS w (topic, partition, committed_offset)
     VALUES ($1, $2, $3)
     ON CONFLICT (topic, partition) DO UPDATE
       SET committed_offset = GREATEST(w.committed_offset, EXCLUDED.committed_offset),
           updated_at = now()`,
    [topic, partition, committedOffset.toString()],
  );
}

/** committed_offset per partition of `topic` (the close barrier's input, LLD 3 §4). */
export async function readWatermarks(tx: Tx, topic: string): Promise<Map<number, bigint>> {
  const { rows } = await tx.query<{ partition: number; committed_offset: string }>(
    'SELECT partition, committed_offset FROM sink_watermarks WHERE topic = $1',
    [topic],
  );
  return new Map(rows.map((row) => [row.partition, BigInt(row.committed_offset)]));
}

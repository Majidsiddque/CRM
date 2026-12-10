import type pg from 'pg';
import type { PoolClient } from 'pg';

export async function recordOutboxEvent(
  client: PoolClient,
  eventKey: string,
  kind: string,
  payload: unknown,
): Promise<void> {
  await client.query(
    `insert into outbox_events (event_key, kind, payload)
     values ($1, $2, $3::jsonb) on conflict (event_key) do nothing`,
    [eventKey, kind, JSON.stringify(payload)],
  );
}

/** Atomically hands one saved outbox event to the durable job queue. */
export async function runOneOutboxEvent(pool: pg.Pool, eventKey?: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const result = await client.query(
      `select id, kind, payload from outbox_events
       where published_at is null and ($1::text is null or event_key=$1)
       order by created_at for update skip locked limit 1`,
      [eventKey ?? null],
    );
    const event = result.rows[0] as { id: string; kind: string; payload: unknown } | undefined;
    if (!event) {
      await client.query('commit');
      return false;
    }
    await client.query(
      `insert into jobs (kind, payload, outbox_event_id)
       values ($1, $2::jsonb, $3) on conflict (outbox_event_id) do nothing`,
      [event.kind, JSON.stringify(event.payload), event.id],
    );
    await client.query('update outbox_events set published_at=now(), last_error=null where id=$1', [event.id]);
    await client.query('commit');
    return true;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

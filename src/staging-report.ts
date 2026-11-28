import { readFileSync } from 'node:fs';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL must be injected by ECS');
const caPath = process.env.RDS_CA_CERT_PATH;
const pool = new pg.Pool({
  connectionString,
  ...(caPath ? { ssl: { ca: readFileSync(caPath, 'utf8'), rejectUnauthorized: true } } : {}),
});

async function main() {
  try {
    const [raw, clean, processed, storage, videos, jobs, failures] = await Promise.all([
      pool.query(`select id, received_at, device_serial, method, url, headers,
                         octet_length(body) as body_bytes, encode(body, 'base64') as body_base64
                    from raw_punches
                   where device_serial like 'FAKE-%' or device_serial like 'CI-%'
                   order by id desc limit 100`),
      pool.query(`select id, raw_punch_id, device_serial, employee_pin, device_time,
                         device_time_utc, lag_seconds, clock_offset_seconds, corrected_time,
                         clock_flag, batch_size
                    from punches
                   where device_serial like 'FAKE-%' or device_serial like 'CI-%'
                   order by id desc limit 100`),
      pool.query(`select p.raw_punch_id, p.kind, p.lines, p.inserted, p.duplicates, p.bad_lines, p.error
                    from processed_raw_punches p
                    join raw_punches r on r.id = p.raw_punch_id
                   where r.device_serial like 'FAKE-%' or r.device_serial like 'CI-%'
                   order by p.raw_punch_id desc limit 100`),
      pool.query('select used_bytes from storage_usage where id = 1'),
      pool.query('select id, object_key, size_bytes, content_type, created_at from video_objects order by created_at desc limit 100'),
      pool.query('select id, kind, status, attempts, run_at, last_error from jobs order by created_at desc limit 100'),
      pool.query('select job_id, kind, attempts, error, failed_at, replayed_at from failed_jobs order by failed_at desc limit 100'),
    ]);

    const report: Record<string, unknown> = {
      generatedAt: new Date().toISOString(),
      attendance: { raw: raw.rows, clean: clean.rows, processed: processed.rows },
      storage: { usage: storage.rows[0] ?? null, videos: videos.rows },
      jobs: { recent: jobs.rows, failed: failures.rows },
    };

    const paymentId = process.env.STAGING_REPORT_PAYMENT_ID;
    const instituteId = process.env.STAGING_REPORT_INSTITUTE_ID;
    if (paymentId && instituteId) {
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query("select set_config('app.institute_id', $1, true)", [instituteId]);
        const payment = await client.query(
          'select razorpay_payment_id, count(*)::int as records from payments where razorpay_payment_id = $1 group by razorpay_payment_id',
          [paymentId],
        );
        await client.query('commit');
        report.payment = payment.rows[0] ?? { razorpay_payment_id: paymentId, records: 0 };
      } catch (error) {
        await client.query('rollback').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error('Staging report failed:', error instanceof Error ? error.message : 'unknown error');
  process.exitCode = 1;
});

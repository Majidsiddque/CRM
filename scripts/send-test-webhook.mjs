// Razorpay experiment demo: sends the SAME signed "payment_link.paid"
// confirmation twice and shows that only one payment is recorded.
//
//   RAZORPAY_WEBHOOK_SECRET=... node scripts/send-test-webhook.mjs [baseUrl]
//   RAZORPAY_WEBHOOK_SECRET=... node scripts/send-test-webhook.mjs [baseUrl] <captured-payload.json>
//
// A captured payload file is read as raw bytes and must contain a successful
// payment_link.paid event. Keep real payloads out of Git and delete them after
// the experiment. The secret must match the one the server was started with.
import { createHmac, randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import pg from 'pg';

const base = process.argv[2] ?? 'http://127.0.0.1:3000';
const payloadPath = process.argv[3];
const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
const institute = process.env.INSTITUTE_ID ?? '11111111-1111-1111-1111-111111111111';
if (!secret) {
  console.error('Set RAZORPAY_WEBHOOK_SECRET (same value the server uses).');
  process.exit(1);
}

let raw;
let paymentId;
if (payloadPath) {
  raw = await readFile(payloadPath);
  let captured;
  try { captured = JSON.parse(raw.toString('utf8')); }
  catch { throw new Error('Captured webhook file must contain valid JSON.'); }
  if (captured.event !== 'payment_link.paid') {
    throw new Error('Captured webhook must have event=payment_link.paid.');
  }
  paymentId = captured.payload?.payment?.entity?.id;
  const capturedInstitute = captured.payload?.payment_link?.entity?.notes?.institute_id;
  if (typeof paymentId !== 'string' || typeof capturedInstitute !== 'string') {
    throw new Error('Captured payload must contain payment.entity.id and payment_link.entity.notes.institute_id.');
  }
  if (process.env.INSTITUTE_ID && process.env.INSTITUTE_ID !== capturedInstitute) {
    throw new Error('INSTITUTE_ID does not match the captured webhook payload.');
  }
} else {
  paymentId = 'pay_demo_' + randomUUID().slice(0, 8);
  raw = Buffer.from(JSON.stringify({
    event: 'payment_link.paid',
    payload: {
      payment_link: { entity: { id: 'plink_demo', notes: { institute_id: institute } } },
      payment: { entity: { id: paymentId, amount: 50000, currency: 'INR', status: 'captured' } },
    },
  }));
}
const paymentInstitute = payloadPath
  ? JSON.parse(raw.toString('utf8')).payload.payment_link.entity.notes.institute_id
  : institute;
const headers = {
  'Content-Type': 'application/json',
  'X-Razorpay-Signature': createHmac('sha256', secret).update(raw).digest('hex'),
  'X-Razorpay-Event-Id': 'evt_replay_' + randomUUID().slice(0, 8),
};

for (const attempt of [1, 2]) {
  const res = await fetch(`${base}/api/razorpay/webhook`, { method: 'POST', headers, body: raw });
  console.log(`delivery ${attempt}: HTTP ${res.status}`, await res.json());
}

const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ?? 'postgres://app_user:change_me@127.0.0.1:55432/postgres',
});
const client = await pool.connect();
let n;
try {
  await client.query('begin');
  await client.query("select set_config('app.institute_id', $1, true)", [paymentInstitute]);
  const r = await client.query(
    'select count(*)::int as n from payments where razorpay_payment_id = $1',
    [paymentId],
  );
  n = r.rows[0]?.n ?? 0;
} finally {
  await client.query('rollback').catch(() => undefined);
  client.release();
  await pool.end();
}
console.log(`payments recorded for ${paymentId}: ${n}  ${n === 1 ? 'OK (exactly one)' : 'PROBLEM'}`);
process.exitCode = n === 1 ? 0 : 1;

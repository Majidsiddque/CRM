# Razorpay staging idempotency — 2026-11-30

**Synthetic signed webhook idempotency: PASS. Real Razorpay checkout/delivery over HTTPS: NOT RUN.**

The staging TEST webhook secret was read from Secrets Manager into process memory and never printed. The test used the previously created TEST link `plink_U6SpuLXaJ0wy6q`, a synthetic payment ID `pay_testidemp_c95a00f`, INR 100 paise, and identical raw JSON and HMAC-SHA256 signature for both deliveries. The route's supported event is `payment_link.paid`; the nested payment entity has `status: captured`. First POST returned HTTP 200 `{"status":"recorded","newEvent":true}`; the duplicate returned HTTP 200 `{"status":"duplicate","newEvent":false}`. The invalid-signature control returned HTTP 401 `{"error":"invalid signature"}`.

The first signed attempts returned HTTP 500 because staging initially had zero institute rows (foreign-key violation). A read-only ECS query confirmed `count:0`; the migration role then inserted one fixture, `synthetic_webhook_idempotency_test`, at UUID `11111111-1111-1111-1111-<PLACEHOLDER>`. The one-off DB report then returned one row for the synthetic payment ID (`records: 1`). The fixture and synthetic payment row remain in staging as labeled test data.

The exact payload and response outputs are in `docs/evidence/staging-payments-raw-2026-11-30.txt`; database proof is in `docs/evidence/staging-payment-row-2026-11-30.json` and the full report in `docs/evidence/staging-payment-db-report-2026-11-30.txt`.

This is an application-level test signed with the TEST webhook secret, not a Razorpay-generated delivery. The staging ALB remains HTTP-only; a real Razorpay TEST checkout, configured webhook, and HTTPS delivery remain untested. The handler consumes `payment_link.paid`; a top-level `payment.captured` event is acknowledged as ignored by the current route.

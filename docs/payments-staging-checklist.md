# Razorpay TEST-mode staging checklist

Run only against Razorpay TEST mode and the staging API. Do not use a live key, real card, or real payment. Keep captured webhook payload files outside Git and remove them after the experiment.

1. Confirm the staging deploy has completed and `GET /ready` returns `{"status":"running","database":"available"}`.
2. Confirm the deployed ECS task has the three Razorpay Secrets Manager references. Never print or paste their values.
3. Choose a valid synthetic institute ID and create a small payment link through `POST /api/payment-links` with `amount_paise` at least 100. Verify the returned payment link in Razorpay's TEST dashboard.
4. Complete the payment using the TEST checkout flow. Confirm the signed webhook points to `https://<verified-staging-domain>/api/razorpay/webhook` when HTTPS is available. Until a domain and certificate exist, do not send payment data to the current HTTP-only ALB.
5. Obtain the successful `payment_link.paid` payload from the TEST webhook delivery details. Save only the payload JSON in a temporary file; do not include signatures or secrets in Git.
6. With the matching `RAZORPAY_WEBHOOK_SECRET` provided via a local environment variable, replay the captured payload twice to staging:

   ```powershell
   $env:RAZORPAY_WEBHOOK_SECRET = '<TEST webhook secret>'
   node scripts/send-test-webhook.mjs 'https://<verified-staging-domain>' '.\private-test-payload.json'
   Remove-Item Env:RAZORPAY_WEBHOOK_SECRET
   ```

   The script signs the exact raw payload, uses the same event ID for both deliveries, and checks that exactly one payment row exists. The second delivery should report `duplicate`.
7. Save HTTP statuses, response bodies, timestamp, and an RLS-scoped payment row count in `docs/evidence/`. Do not save credentials or full payment card details.

If the first delivery fails, inspect the webhook secret/key configuration, signature, institute note, database connection, and CloudWatch error before retrying. The script supports a synthetic fallback for local CI; that does not substitute for a real TEST checkout.

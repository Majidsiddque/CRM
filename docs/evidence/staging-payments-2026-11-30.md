# Razorpay TEST staging experiment — 2026-11-30

**Result: PARTLY PROVEN; real checkout/webhook dedupe is blocked by the HTTP-only staging endpoint.**

The task definition references Razorpay credentials in Secrets Manager. The key ID was checked in memory and has the `rzp_test_` prefix; the webhook secret is populated. Values were not printed. Creating a synthetic INR 1.00 payment link through staging returned HTTP 201 with status `created` (link ID `plink_U6SpuLXaJ0wy6q`). Sending a webhook request with an intentionally invalid signature returned HTTP 401 and `{"error":"invalid signature"}`. This confirms bad signatures are rejected.

A successful Razorpay TEST checkout and duplicate valid webhook were not run. Staging is currently served through an HTTP-only ALB, while the repository checklist prohibits sending payment data to that endpoint without verified HTTPS. No real payment is claimed. Keep the synthetic checkout link unused until HTTPS and the Razorpay TEST webhook URL are configured. Next: provide a domain and configure HTTPS, configure the TEST webhook to the HTTPS staging URL, complete the test checkout, then replay the captured signed event twice and verify one payment row.

Evidence: live staging responses and in-memory TEST-key-mode check on 2026-11-30. No key, secret, signature, payment payload, or customer details are recorded.

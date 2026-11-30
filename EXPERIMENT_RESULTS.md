# Experiment results — 30 November 2026

**Payments.** A synthetic payment-link webhook signed with the staging TEST secret returned `recorded` once and `duplicate` on identical replay; the database showed one row. Invalid signatures returned 401. This was not a real Razorpay delivery; HTTPS checkout and webhook remain untested. Next: configure HTTPS and run a TEST checkout/webhook.

**Attendance machines.** Staging simulator runs covered normal punches, duplicate upload, a clock 90 minutes fast, and a 20-punch outage backlog sent twice. Raw uploads were retained, duplicate inserts were zero on resend, clock corrections were applied, and the backlog produced 20 clean punches. Next: use a physical device if one becomes available.

**Video and storage.** The staging bucket currently contains three likely prior test objects totaling 50 MiB, matching the storage limit. No objects were deleted; fresh upload/playback/expiry/quota checks are blocked until the owner confirms which objects are safe to remove. Earlier reported results lack raw output and remain unverified. Next: confirm cleanup, then rerun and save raw responses. The jobs experiment separately measured 5/10/20/40-second retries and replayed a job to terminal failure after five attempts.

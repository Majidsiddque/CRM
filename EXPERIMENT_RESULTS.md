# Experiment results — 30 November 2026

**Payments.** Staging created a $1.00 Razorpay TEST payment link (HTTP 201); an invalid webhook signature was rejected (HTTP 401). A completed checkout and duplicate valid webhook were not run: staging has HTTP only, so sending payment data is blocked pending a domain and HTTPS webhook endpoint. Next: configure HTTPS, finish a TEST checkout, and replay its signed webhook twice.

**Attendance machines.** The simulator sent normal punches, a duplicate upload, four punches from a machine clock 90 minutes fast, and a 20-punch outage backlog twice. Staging accepted the requests; the database report showed the exact raw bytes preserved, duplicate inserts of zero on resend, corrected timestamps near receipt time, and only 20 clean backlog punches. The resend produced 3/3 and 20/20 duplicates, as intended. Next: repeat with the physical device when available.

**Video and storage.** A previous user report states a 1 MiB upload and signed playback succeeded, expired playback returned 403, and the quota rejected the next upload at 50 MiB. The original raw output was unavailable, so this is not independently verified here. Next: rerun against staging and save raw responses. The jobs queue was separately verified; its retry waits were 5/10/20/40 seconds and a replayed unhandled job failed again after five attempts.

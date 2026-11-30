# Staging video and storage — 2026-11-30

**Fresh sequence: BLOCKED pending confirmation to delete old test objects.** The bucket listing found three opaque UUID objects on 30 November: two 1 MiB `video/mp4` objects and one 48 MiB `video/mp4` object. Matching DB rows place them at 19:09:47, 19:18:05, and 19:36:05 local display time. They are likely prior experiment uploads, but the keys do not identify their content. No object was deleted.

The current DB usage is 52,428,800 bytes (50 MiB), already at the application limit. Therefore a fresh ~1 MiB upload/expiry/quota sequence cannot run until you confirm which old objects may be removed and the quota counter/object rows are reconciled. Raw listing and classifications are in `docs/evidence/staging-video-objects-before-cleanup-2026-11-30.json` and `docs/evidence/staging-video-objects-2026-11-30.md`.

The previous upload/expiry/quota numbers remain **unverified** because the earlier raw output was unavailable; they are not represented as this turn's run. After confirmation, remove only the approved objects, verify the counter, then save raw HTTP status/body/byte-count outputs for upload, playback, expiry, and quota refusal.

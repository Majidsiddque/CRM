# Staging video objects before cleanup — 2026-11-30

Bucket: `crm-staging-<AWS_ACCOUNT_ID>-videos`. No objects were deleted.

| Object key | Size | Last modified (AWS S3 output, local display time) | Assessment |
|---|---:|---|---|
| `videos/79404f0f-7e2a-463a-8702-224db79e83ae` | 1,048,576 bytes | 30 Nov 2026 19:09:47 | Likely earlier 1 MiB upload test; DB metadata has `video/mp4` and same object key. Confirm before delete. |
| `videos/9aaae8dc-898d-4973-bd97-69090d307e76` | 50,331,648 bytes | 30 Nov 2026 19:18:05 | Likely quota-filling test object (48 MiB); DB metadata matches. Confirm before delete. |
| `videos/996c2190-ba50-4458-aae8-6e6ddec51969` | 1,048,576 bytes | 30 Nov 2026 19:36:05 | Likely another 1 MiB upload test; DB metadata matches. Confirm before delete. |

All three objects were created on the experiment date and match rows in `video_objects`; the database reports total usage `52,428,800` bytes (50 MiB). Object keys are opaque UUIDs, so the bucket itself does not prove the content or purpose of each file. Their classifications above are based on sizes, timestamps, and experiment context, not inspection of video contents.

Raw S3 listing: `docs/evidence/staging-video-objects-before-cleanup-2026-11-30.json`. Awaiting owner confirmation on which listed keys are safe to delete. Do not delete until confirmed.

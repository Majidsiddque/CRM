# Registrations tracker review — 1 December 2026

Search scope: `REGISTRATIONS_TRACKER.csv` and the four draft follow-ups under `docs/registrations/followups/`.
Command: `rg -n -i 'NEEDS INPUT|REFERENCE NUMBER — REQUIRED|SUBMISSION DATE — REQUIRED|OWNER — REQUIRED|submitted date|reference number' REGISTRATIONS_TRACKER.csv docs/registrations/followups`
Raw output:
REGISTRATIONS_TRACKER.csv:2:"Telecom registration","","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT (draft only; not sent)","2026-12-07","2026-12-07","Tracker/portal source and acknowledgement proof were not present in the repository. 2026-12-07 is a proposed follow-up date, not a verified deadline."
REGISTRATIONS_TRACKER.csv:3:"WhatsApp","","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT (draft only; not sent)","2026-12-07","2026-12-07","Tracker/portal source and acknowledgement proof were not present in the repository. 2026-12-07 is a proposed follow-up date, not a verified deadline."
REGISTRATIONS_TRACKER.csv:4:"Razorpay","","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT (draft only; not sent)","2026-12-07","2026-12-07","Tracker/portal source and acknowledgement proof were not present in the repository. 2026-12-07 is a proposed follow-up date, not a verified deadline."
REGISTRATIONS_TRACKER.csv:5:"Store accounts","","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT","NEEDS INPUT (draft only; not sent)","2026-12-07","2026-12-07","Tracker/portal source and acknowledgement proof were not present in the repository. 2026-12-07 is a proposed follow-up date, not a verified deadline."
docs/registrations/followups\store-accounts.md:4:**Subject:** Status request — [STORE NAME — REQUIRED], [REFERENCE NUMBER — REQUIRED]
docs/registrations/followups\store-accounts.md:8:We submitted our store account registration for [STORE NAME — REQUIRED] on [SUBMISSION DATE — REQUIRED], reference [REFERENCE NUMBER — REQUIRED]. Please confirm receipt and share the current status, any outstanding requirements, and the expected completion date. Please reply by **7 December 2026**.
docs/registrations/followups\store-accounts.md:11:[OWNER — REQUIRED]
docs/registrations/followups\razorpay.md:4:**Subject:** Status request — [REFERENCE NUMBER — REQUIRED]
docs/registrations/followups\razorpay.md:8:We submitted our Razorpay account/verification request on [SUBMISSION DATE — REQUIRED] under reference [REFERENCE NUMBER — REQUIRED]. Please confirm receipt and advise the current status, any remaining verification steps, and the expected completion date. Please reply by **7 December 2026**.
docs/registrations/followups\razorpay.md:11:[OWNER — REQUIRED]
docs/registrations/followups\telecom.md:4:**Subject:** Status request — [REFERENCE NUMBER — REQUIRED]
docs/registrations/followups\telecom.md:8:We submitted our telecom registration on [SUBMISSION DATE — REQUIRED] under reference [REFERENCE NUMBER — REQUIRED]. Please confirm receipt and advise the current status, any outstanding requirements, and the expected completion date. Please reply by **7 December 2026** so we can plan the next steps.
docs/registrations/followups\telecom.md:11:[OWNER — REQUIRED]
docs/registrations/followups\whatsapp.md:4:**Subject:** Status request — [REFERENCE NUMBER — REQUIRED]
docs/registrations/followups\whatsapp.md:6:Hello, we submitted our WhatsApp registration on [SUBMISSION DATE — REQUIRED], reference [REFERENCE NUMBER — REQUIRED]. Could you confirm that it was received and share its current status or any missing requirements? Please reply by **7 December 2026**. Thank you.
docs/registrations/followups\whatsapp.md:8:[OWNER — REQUIRED]

Result: the tracker retains `NEEDS INPUT`; each draft explicitly marks reference number, submission date, and owner as required. No registration details were filled in, and no follow-up was sent.


Repository-wide path-only search command:
rg -l -i "(telecom|whatsapp|razorpay|store account).{0,120}(registration|reference|submission|owner|account)|(registration_or_account|reference_number|submitted_at|acknowledged_at)" . --glob "!**/.git/**" --glob "!**/node_modules/**" --glob "!**/.env*"
Raw path results:
.\CRM_INTEGRATION_AUDIT_REPORT.md
.\db\migrations\002_whatsapp_messaging_tables.sql
.\docs\AUTHENTICATION.md
.\INTEGRATION_FIX_SUMMARY.md
.\docs\payments-staging-checklist.md
.\docs\registration-follow-up-drafts.md
.\docs\evidence\registrations-2026-11-30.md
.\docs\registrations\followups\whatsapp.md
.\docs\registrations\followups\telecom.md
.\docs\registrations\followups\store-accounts.md
.\docs\evidence\registrations-2026-12-01.md
.\docs\registrations\followups\razorpay.md
.\db\migrations\004_user_authentication.sql
.\tests\auth.test.ts
.\scripts\send-whatsapp-test.mjs
.\scripts\bootstrap-staging-db.mjs
.\REGISTRATIONS_TRACKER.csv
.\README.md
.\tests\migrations.test.ts
.\public\ops.html
.\tests\meta-webhook.test.ts
.\tests\meta-webhook-unit.test.ts
.\src\messaging\webhooks\metaWebhook.ts
.\src\messaging\webhooks\payloadParser.ts

The filename search found registration-related implementation and documentation paths, but no registration details were entered into the tracker. The actual tracker rows above remain NEEDS INPUT; no external portal/account source was available in the repository.

# CRM Application

A production-ready multi-tenant CRM system with secure payment processing and comprehensive student management. Built with Express, PostgreSQL row-level security, and a modern web interface.

[![CI](https://github.com/Majidsiddque/CRM/actions/workflows/ci.yml/badge.svg)](https://github.com/Majidsiddque/CRM/actions/workflows/ci.yml)

## Features

- **Full-featured CRM interface** with dashboard, student management, courses, and enquiries
- **Multi-tenant architecture** with PostgreSQL Row-Level Security (RLS)
- **Secure payment processing** via Razorpay with webhook verification
- **Automated tests** for API behavior, payment webhook deduplication, attendance punches, storage limits, queue retries, and tenant isolation
- **Production deployment** on AWS ECS with Terraform
- **CI/CD pipeline** with GitHub Actions
- **Docker support** for local development

## Tech Stack

- **Runtime**: Node.js 22
- **Framework**: Express + TypeScript
- **Database**: PostgreSQL 16 with RLS
- **Payment**: Razorpay
- **Testing**: Vitest
- **Infrastructure**: AWS (ECS, ECR, ALB, RDS)
- **IaC**: Terraform
- **CI/CD**: GitHub Actions

## Quick Start

### Prerequisites

- Node.js 22+
- **Docker Desktop** (on Windows, ensure Docker Desktop is installed and running before executing `npm run dev`)
- Razorpay test account *(optional for local CRM/auth development)*

### Local Development (One-Command Startup)

1. **Clone and install dependencies**:
   ```bash
   git clone https://github.com/Majidsiddque/CRM.git
   cd CRM
   npm install
   ```

2. **Start the complete local stack with one command**:
   ```bash
   npm run dev
   ```
   This automatically:
   - Starts local PostgreSQL 16 (`127.0.0.1:55432`) and RustFS (`127.0.0.1:9000` / `9001`) via Docker Compose and waits for the PostgreSQL healthcheck.
   - Applies baseline schema and all numbered database migrations (`db/migrations/001`–`008`) idempotently.
   - Creates `.env` from `.env.example` (if missing), generates random local-dev-only secrets (`AUTH_DATABASE_URL`, `AUTH_JWT_SECRET`, `OPS_TOKEN`), and provisions a distinct password for `auth_app_user` without manual SQL.
   - Starts the Express server on port `3000`.

   > **Port separation:** Local development PostgreSQL runs on `127.0.0.1:55432` (`postgres`). Port `55433` is reserved exclusively for disposable `crm_test` automated test containers (see [TESTING.md](TESTING.md)).

3. **Open the CRM** in your browser:
   - Clientory website (public): http://localhost:3000 and http://localhost:3000/coaching
   - CRM Application (login): http://localhost:3000/app (also /login)
   - Blank Layout Shell (design tokens only): http://localhost:3000/layout.html
   - **Payment Page: http://localhost:3000/pay** 💳
   - **Security Demo: http://localhost:3000/security-demo.html** ⭐
   - API Demo: http://localhost:3000/demo.html
   - Health Check: http://localhost:3000/health
   - Readiness Check (DB): http://localhost:3000/ready

4. **Reset local dev database** (wipes local Docker volumes):
   ```bash
   npm run dev:reset
   ```

### Testing

Automated tests never use the development database (`55432`); they require an explicit disposable `crm_test` container on `127.0.0.1:55433` (see [TESTING.md](TESTING.md)).

```bash
npm test                # API, payments, machines, storage, jobs, and debug logging
npm run test:all        # Complete test suite (auth, messaging, migrations, ops, isolation)
npm run test:isolation  # RLS security and cross-tenant tests

# Type checking, linting, and build
npm run typecheck
npm run lint
npm run build
```

## Using the CRM

After starting the development server (`npm run dev`), open http://localhost:3000/app in your browser. The root URL http://localhost:3000 is the public Clientory website; its **Login** buttons lead to /app.

### What is in the CRM

After signing in you get a sidebar with these screens (all data is limited to your institute by row-level security):

- **Dashboard**: fees collected (today, this month), outstanding and overdue dues, open leads, follow-ups due, admissions, and charts for collections, admissions and lead sources.
- **Leads**: a board or list of enquiries through the stages New → Contacted → Counselling / demo → Admitted. Each lead has a timeline of calls, WhatsApp messages, visits and notes, a next follow-up date, and can be marked lost, reopened, or admitted as a student with a fee plan.
- **Students**: searchable list with fee balances; each profile shows contact and guardian details, batch, fee plans with instalments, and payments.
- **Courses & batches**: course fees and durations, batches with timing, start date and capacity.
- **Fees**: dues (due now, overdue, all balances) and payments received, with printable receipts. Payments are never deleted; an admin can void one with a reason.
- **Attendance**: a daily register per date and batch. Punches from linked biometric machines mark students present automatically (matched by the attendance PIN on their profile); staff can mark Present, Late, Absent or Leave by hand, which overrides punches. Student profiles show the last 30 days. Admins link machines by serial number; a machine can only be linked to one institute.
- **Tasks**: to-dos with a due date, priority and assignee, optionally linked to a lead or student; "My tasks" also appears on the dashboard.
- **Team**: everyone who can sign in, their role and status. Admins invite people by link (valid once, for 24 hours; the person sets their own password at `/invite`), change roles, and deactivate members, which signs them out at once. Admins cannot change their own access, and an institute always keeps at least one active admin.

Roles: VIEWER can read; STAFF can add and edit leads, students, batches and payments; ADMIN can also manage courses, delete records, void receipts, link machines and manage the team. The screens live in `public/crm/` (plain ES modules, no build step) and the API in `src/crm/`. Migrations 016 and 017 add the tables; team changes go through database functions that check the admin's live session, like the existing invitation functions.

### Website enquiries

The website's "Get a demo call" and "Try for free" forms post to `POST /api/website/enquiries` (validated, honeypot, 5 per IP per 10 minutes) and are saved in the `website_enquiries` table (migration 015). See them in the **Website enquiries** table at `/ops` (needs the ops token) or via `GET /api/ops/enquiries`. Site files: `public/home.html`, `public/coaching.html`, `public/assets/`. If `WEBSITE_LEADS_INSTITUTE_ID` is set to an institute id, each website enquiry also becomes a lead (source "Website", follow-up today) in that institute's CRM.

### 🔒 Security Demo Page

**Visit http://localhost:3000/security-demo.html** for an interactive demonstration of all data separation features:

- Live database statistics (1000+ rows per institute)
- Attack simulation tests (read, update, delete, insert attacks)
- Table isolation verification (students, courses, enquiries, payments)
- Database schema and RLS policy details
- Automated test suite results (see CI for the current count)
- Razorpay integration status
- Cloud deployment health checks

This page demonstrates all the requirements: database schema, row-level security policies, 1000 test rows per institute, limited database user, automated tests covering all attack vectors, CI/CD pipeline with required security tests, Razorpay payment integration with signature verification, and AWS deployment with health checks and budget alerts.

### 💳 Payment Page

**Visit http://localhost:3000/pay** for a checkout-style payment experience:

- **Professional UI**: Navy order summary panel + white payment form
- **Four screens**: Form → Waiting → Success/Failure
- **Smart polling**: Opens Razorpay in new tab, polls status every 3 seconds
- **Cannot be tricked**: Status comes from database only (via signed webhook), never from browser
- **Institute isolation**: Each institute's payments are separated
- **Test mode**: Honest "TEST MODE" banner, uses test cards only
- **Keyboard accessible**: Full focus management and ARIA labels

**How it works:**
1. User fills form (institute, amount, description)
2. Clicks "Pay" → Creates Razorpay payment link
3. Opens Razorpay page in new tab
4. Page polls `/api/payment-links/:id/status` every 3 seconds
5. When webhook confirms payment → Shows success receipt
6. 10-minute timeout if no confirmation

**Test cards:**
- Card: `4111 1111 1111 1111`, any future expiry, any CVV
- UPI: `success@razorpay` (success) or `failure@razorpay` (failure)

**Security:**
- Payment status endpoint respects RLS (Institute A cannot see B's payments)
- Signature verification prevents fake webhooks
- Idempotent webhook handling (duplicate confirmations ignored)
- 4 automated tests verify isolation and polling flow

### Main CRM Features

1. **Dashboard**
   - Real-time statistics: total students, active/pending/inactive counts
   - Total enquiries and fees collected
   - Monthly admissions chart

2. **Students Management**
   - View all students with search, filter, and pagination
   - Add new students with course selection
   - Delete students
   - Filter by status (Active, Pending, Inactive)

3. **Courses**
   - View available courses with icons, descriptions, fees, and enrollment

4. **Enquiries**
   - View and track prospective student enquiries
   - Add new enquiries
   - Move enquiries through pipeline stages (Lead → Follow-up → Admission)

5. **Institute Switcher**
   - Dropdown in header to switch between institutes
   - Each institute sees only its own data (enforced by RLS)
   - Test Institute IDs:
     - Institute A: `11111111-1111-1111-1111-111111111111`
     - Institute B: `22222222-2222-2222-2222-222222222222`

6. **Theme Toggle**
   - Light/dark mode toggle
   - Respects system preference by default
   - Persists choice in localStorage

7. **Keyboard Shortcuts**
   - Press `/` to focus search box

## API Endpoints

### CRM Frontend
```
GET /                   # CRM application
GET /pay                # Payment checkout page
GET /security-demo.html # Security demonstration
GET /demo.html          # API demo page
GET /health             # Health check
```

### Payment Status (Polling)
```
GET /api/payment-links/:id/status?institute=<uuid>
Response: { paid: boolean, payment: { razorpay_payment_id, amount_paise, currency, status, created_at } | null }
```

All CRM routes need a signed-in session (`Authorization: Bearer <access token>`); the institute comes from the session.

### Dashboard
```
GET /api/dashboard
GET /api/institute
```

### Leads (enquiries)
```
GET    /api/enquiries?view=open|won|lost|all&due=today|overdue|upcoming&source=&stage=&q=
GET    /api/enquiries/:id
POST   /api/enquiries
PATCH  /api/enquiries/:id
PATCH  /api/enquiries/:id/advance
POST   /api/enquiries/:id/activities
POST   /api/enquiries/:id/lost
POST   /api/enquiries/:id/reopen
POST   /api/enquiries/:id/convert
DELETE /api/enquiries/:id
```

### Students
```
GET    /api/students?search=&status=&course=&batch_id=&dues=1&page=0&pageSize=25
GET    /api/students/:id
POST   /api/students
PATCH  /api/students/:id
DELETE /api/students/:id
```

### Courses and batches
```
GET    /api/courses           POST /api/courses    PATCH /api/courses/:id    DELETE /api/courses/:id
GET    /api/batches?course_id= POST /api/batches   PATCH /api/batches/:id    DELETE /api/batches/:id
```

### Fees
```
GET    /api/fees/dues?filter=due|overdue|all
POST   /api/fee-plans
DELETE /api/fee-plans/:id
GET    /api/fee-payments?from=&to=&mode=&student_id=
POST   /api/fee-payments
GET    /api/fee-payments/:id
POST   /api/fee-payments/:id/void
```

### Attendance
```
GET    /api/attendance?date=&batch_id=&course=     daily register
PUT    /api/attendance                             { date, marks: [{ student_id, status|null, note }] }
GET    /api/attendance/students/:id?days=30
GET    /api/attendance/devices    POST /api/attendance/devices    DELETE /api/attendance/devices/:id
```

### Tasks
```
GET    /api/tasks?view=open|done|all&who=me|all|unassigned|<user id>&due=today|overdue|upcoming|none&lead_id=&student_id=&q=
POST   /api/tasks    PATCH /api/tasks/:id (fields, or { done: true|false })    DELETE /api/tasks/:id
```

### Team
```
GET    /api/team                       members (+ pending invitations for admins)
PATCH  /api/team/members/:id           { role, is_active }
DELETE /api/team/invitations/:id
POST   /api/auth/invitations           create an invitation link (existing route)
GET    /invite#token=...               page where the invited person sets up their account
```

### Payment Links
```
POST /api/payment-links
Body: {
  "institute_id": "uuid",
  "amount_paise": 50000,
  "description": "Payment description"
}
```

### List Payments
```
GET /api/payments?institute=<institute_id>
```

### Webhook (Razorpay)
```
POST /api/razorpay/webhook
```

## Multi-Tenant Security

The system enforces **strict data isolation** using PostgreSQL Row-Level Security:

- Each institute can only access its own data
- 88 automated tests verify isolation across all attack vectors
- Attempts to read, modify, or delete another institute's data are blocked
- Database user is restricted (non-superuser, cannot bypass RLS)
- RLS policies enforce isolation for all tables: people, students, courses, enquiries, payments

**Test Institute IDs**:
- Institute A: `11111111-1111-1111-1111-111111111111`
- Institute B: `22222222-2222-2222-2222-222222222222`

## Payment Flow

1. Create payment link via POST `/api/payment-links`
2. Customer completes payment on Razorpay
3. Razorpay sends webhook to `/api/razorpay/webhook`
4. Server verifies HMAC-SHA256 signature
5. Payment recorded with idempotency (duplicate webhooks handled)

## Deployment

### AWS Staging

Infrastructure is deployed on AWS using Terraform:

```bash
cd infra/staging
terraform init
terraform plan
terraform apply  # Only after review
```

**Staging Environment**: http://<STAGING_ALB_HOSTNAME>/health

### CI/CD

GitHub Actions automatically:
- Runs linting and type checking
- Executes the complete automated test suite, including data isolation tests
- Builds Docker image
- Deploys to staging (on main branch)

**Required GitHub Repository Variables**:
- `AWS_ROLE_ARN`: IAM role for GitHub Actions deployment
- `AWS_REGION`: `ap-southeast-2` (Sydney; this is the staging region and the application default)
- `MACHINE_DEBUG_LOG`: set to `1` only for short synthetic punch troubleshooting; defaults to disabled

## Project Structure

```
├── public/
│   ├── crm.html         # Main CRM application interface
│   └── demo.html        # API demo page
├── src/
│   ├── app.ts           # Express app with routes
│   ├── index.ts         # Server entry point
│   └── razorpay.ts      # Payment integration
├── db/
│   ├── schema.sql       # Database schema with RLS
│   └── seed.sql         # Test data (2 institutes, students, courses, enquiries)
├── tests/
│   ├── api.test.ts      # Application tests (20)
│   ├── razorpay.test.ts # Payment tests
│   ├── isolation.test.ts # RLS security tests (88)
│   └── crm.test.ts      # CRM API tests (19)
├── infra/staging/       # Terraform AWS infrastructure
├── .github/workflows/   # CI/CD pipeline
└── scripts/             # Utility scripts
```

## Development Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Start dev server with Docker Postgres |
| `npm run dev:reset` | Wipe database and restart |
| `npm test` | Run all tests (127 total) |
| `npm run test:isolation` | Run RLS security tests (88) |
| `npm run lint` | Check code style |
| `npm run typecheck` | TypeScript validation |
| `npm run build` | Compile TypeScript |

## Environment Variables

| Variable | Description | Required |
|----------|-------------|----------|
| `DATABASE_URL` | PostgreSQL connection string | Yes |
| `PORT` | Server port (default: 3000) | No |
| `RAZORPAY_KEY_ID` | Razorpay test API key | Yes |
| `RAZORPAY_KEY_SECRET` | Razorpay test secret | Yes |
| `RAZORPAY_WEBHOOK_SECRET` | Webhook HMAC secret | Yes |
| `WEBSITE_LEADS_INSTITUTE_ID` | Institute that receives website enquiries as CRM leads | No |

## Testing Payments

For local webhook testing with Razorpay:

1. Start server: `npm run dev`
2. Create tunnel: `cloudflared tunnel --url http://localhost:3000`
3. Configure webhook in Razorpay dashboard with tunnel URL
4. Create payment link and complete test payment
5. Verify webhook delivery in server logs

**Test Cards**:
- Mastercard: `5267 3181 8797 5449` (any future expiry, any CVV)
- UPI: `success@razorpay`

## Contributing

1. Create a feature branch
2. Make changes with tests
3. Ensure all tests pass: `npm test && npm run test:isolation`
4. Run lint and typecheck: `npm run lint && npm run typecheck`
5. Submit pull request

## License

MIT

## Support

For issues and questions, please open a GitHub issue.

## Attendance, video storage, and background jobs experiments

The machine intake routes are `GET /iclock/cdata`, `GET /iclock/getrequest`, and `POST /iclock/cdata?SN=<serial>&table=ATTLOG`. No physical terminal is available yet; the simulator is the software stand-in. Put the API's synthetic `ATTENDANCE_DEVICE_TOKEN` in `.env`, start the local CRM, then run `npm run attendance:simulator -- http://127.0.0.1:3000 FAKE-0001 --twice`. Add `--clock-offset-minutes=90 --live=4` for clock drift, or `--backlog=20 --twice` for outage replay. Raw deliveries are retained byte-for-byte; parsed punches are unique by device, PIN, and device timestamp.

For browser uploads, call `POST /api/videos/upload-link` with `{ "contentType": "video/mp4", "sizeBytes": 12345 }`, then POST a multipart form to the returned `uploadUrl` using all returned `formFields` plus the file. The signed policy fixes the file type and byte range; complete the upload with `POST /api/videos/:uploadId/complete` so the service checks object metadata, file signature, quota reservation, and virus scan before making it available. Links expire after 10 minutes. Supported formats are MP4 and WebM, with a 50 MiB per-file maximum. Direct `POST /api/videos` raw-body upload remains available for service clients. Upload, completion, playback-link, and job administration routes require `x-ops-token` matching `OPS_TOKEN`; playback links expire after five minutes.

Object storage uses `S3_ENDPOINT`, `S3_BUCKET`, and `S3_REGION`; on AWS, task roles provide credentials. The shared quota defaults to 500 MiB in the application and is set to 50 MiB in staging. Production upload is fail-closed unless `CLAMAV_HOST` points to a reachable ClamAV daemon (`CLAMAV_PORT` defaults to 3310). The staging environment does not yet have a scanner endpoint configured.

Jobs are enqueued with `POST /api/jobs` using `{ "kind": "...", "payload": {} }`. The application registers `attendance.reprocess_raw_punch` and `storage.reconcile_quota` handlers at startup; add other handlers with `registerJob` when their behavior and external service credentials are defined. Failures retry with 5, 10, 20, 40, and then 80 second backoffs (capped at one hour) until `JOB_MAX_ATTEMPTS`; terminal errors appear at `GET /api/jobs/failed` and can be replayed at `POST /api/jobs/failed/:id/replay`. The ops-only HTML console is at `/ops/jobs/failed`.

Payment events are added to the transactional outbox in the same database transaction as the payment row. The worker relays outbox rows idempotently into the durable jobs queue, so a restart cannot lose the hand-off. Each HTTP response includes `x-trace-id`; structured JSON request/error logs carry the same ID. Configure `ERROR_TRACKING_ENDPOINT` and its Secrets Manager token to forward failures to an HTTPS JSON event collector.

Run `npm test` and `npm run test:isolation` before deployment. The latter includes explicit checks for the global operational tables and ops-token authorization. `scripts/protect-main.sh Majidsiddque/CRM` must be run by a GitHub administrator to make the `build` status a merge requirement; a workflow step by itself does not configure GitHub branch protection.

See `EXPERIMENT_RESULTS.md` for verified local and external status, and `REGISTRATIONS_TRACKER.csv` for account follow-ups.

## Meta WhatsApp Cloud API Experiment

Phase 1 provides a standalone script (`scripts/send-whatsapp-test.mjs`) that sends one template message directly to the official **Meta WhatsApp Business Platform — WhatsApp Cloud API** using Node.js built-in `fetch`. It runs independently of Express, PostgreSQL, Docker, and the frontend.

### Official Meta Documentation

- [WhatsApp Cloud API — Get Started](https://developers.facebook.com/docs/whatsapp/cloud-api/get-started)
- [WhatsApp Cloud API — Messages Reference](https://developers.facebook.com/docs/whatsapp/cloud-api/reference/messages)
- [WhatsApp Cloud API — Webhooks](https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks)
- [System User Access Tokens](https://developers.facebook.com/docs/whatsapp/business-management-api/get-started#system-user-access-tokens)

### Prerequisites in Meta App Dashboard

1. **Create a Meta Business App** with the **WhatsApp** product added.
   - *Note:* New Facebook accounts may see *"Facebook Account Too New To Create A Business."* An eligible Meta account or existing Meta Business Portfolio is required before live credentials can be generated.
2. **Temporary Access Token:** Open **Meta App Dashboard → WhatsApp → API Setup** and copy the **Temporary access token**.
   - Temporary access tokens expire after **24 hours** for security. When a token expires, Meta returns HTTP `401` (error code `190`) and you must generate a new token (or create a permanent System User access token in Meta Business Settings for later phases).
3. **Phone Number ID:** On the same **WhatsApp → API Setup** page, under **From** (test number), copy the numeric **Phone number ID** (this is not the phone number itself).
4. **WhatsApp Business Account ID (WABA ID):** Located immediately next to **Phone number ID** on **WhatsApp → API Setup** (needed in later phases for template management and account configuration).
5. **Add and Verify a Test Recipient:** Under **To** on **WhatsApp → API Setup**, click **Manage phone number list**, add your recipient phone number with country code, and enter the verification code sent to WhatsApp. Meta's test number can only message verified recipients in this list.

### Where the credentials live

No WhatsApp key or token is ever written in the code or committed to git.

- **Master copy:** GitHub repo → **Settings → Environments → production → Environment secrets**: `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, `META_APP_SECRET`.
- **Server copy:** `/opt/crm/.env.production` on the Hostinger VPS (permissions 600). Each deploy copies the GitHub secrets that are set into this file before restarting the app (`deploy/hostinger/set-env.sh`).
- **Your computer (test sender only):** your own git-ignored `.env`, using the names in `.env.example` plus `WHATSAPP_TEST_RECIPIENT`.

### Run the Standalone Test Sender

```bash
npm run whatsapp:test
```

The script reads credentials from environment variables without printing them, validates the configuration, sends **one** `POST` request to Meta, and never retries automatically.

### Interpreting the Provider Response

On success (HTTP `200`), the script prints:

- **Provider:** `Meta WhatsApp Cloud API`
- **HTTP status:** `200`
- **Messaging product:** `whatsapp`
- **Provider message ID (`wamid`):** Meta's unique message identifier (e.g., `wamid.HBg...`)
- **Recipient identifier:** The `wa_id` returned by Meta

**Important — Acceptance vs. Delivery:** A `200 OK` response containing a `wamid` means **Meta accepted the API request for processing**. It does **not** guarantee that WhatsApp delivered the message to the recipient's device (delivery can still fail due to an unregistered number, blocked sender, or policy limits). Actual delivery confirmation (`sent`, `delivered`, `failed`) will be implemented in a later phase using Meta webhooks.

# Hosting the CRM on Hostinger

Use a **Hostinger VPS** (KVM 2 or larger: 2 vCPU, 8 GB RAM). Hostinger's shared, cloud and "Node.js" web hosting plans cannot run this app: it needs PostgreSQL, a long-running background job worker, a ClamAV virus scanner and Docker.

## What runs on the VPS

`docker-compose.prod.yml` starts four containers:

| Container | Job |
|---|---|
| `caddy` | Public HTTPS on ports 80/443; gets and renews the certificate automatically (`deploy/hostinger/Caddyfile`) |
| `app` | The CRM backend and background job worker (built from `Dockerfile`) |
| `db` | PostgreSQL 16; not reachable from the internet |
| `clamav` | Virus scanning for uploads |

Videos are stored in an S3 bucket (AWS S3, or another S3-compatible service with a public HTTPS endpoint), because the app hands browsers signed S3 links.

## First-time setup

### 1. Create the VPS and point the domain at it
1. hPanel → **VPS** → choose the **Ubuntu 24.04 with Docker** template, set a root password and add your SSH public key.
2. At your DNS provider, add an **A record**: `crm.yourdomain.com` → the VPS IP. Wait until `ping crm.yourdomain.com` shows that IP.

### 2. Prepare the server
```bash
ssh root@VPS_IP
apt update && apt upgrade -y
ufw allow OpenSSH && ufw allow 80 && ufw allow 443 && ufw --force enable

# Non-root user that owns and deploys the app
adduser --disabled-password --gecos "" deploy
usermod -aG docker deploy
mkdir -p /home/deploy/.ssh && cp ~/.ssh/authorized_keys /home/deploy/.ssh/
chown -R deploy:deploy /home/deploy/.ssh
mkdir -p /opt/crm && chown deploy:deploy /opt/crm
```

### 3. Get the code (read-only deploy key)
```bash
su - deploy
ssh-keygen -t ed25519 -N "" -f ~/.ssh/github_crm
cat ~/.ssh/github_crm.pub
```
In GitHub: repo → **Settings → Deploy keys → Add deploy key**. Paste the key and leave "Allow write access" **unticked**. Then:
```bash
cat >> ~/.ssh/config <<'EOF'
Host github.com
  IdentityFile ~/.ssh/github_crm
  IdentitiesOnly yes
EOF
git clone git@github.com:Majidsiddque/CRM.git /opt/crm
```

### 4. Fill in the settings
```bash
cd /opt/crm
cp deploy/hostinger/env.production.example .env.production
chmod 600 .env.production
nano .env.production
```
Fill every value. Generate each secret separately with `openssl rand -hex 32`. `.env.production` is git-ignored; never commit it.

### 5. Deploy
```bash
./deploy/hostinger/deploy.sh
```
This builds the image, starts PostgreSQL, applies all migrations, sets the database role passwords from `.env.production`, starts everything and waits until `/ready` passes. Run the same command for every later update.

ClamAV downloads its virus definitions on first start (about 5 minutes). Video uploads are refused until it is ready.

### 6. Create the institute and first admin
```bash
./deploy/hostinger/create-admin.sh "Your Institute Name" admin@yourdomain.com
```
It asks for the password; the password is never shown or saved in shell history.

### 7. Check it
Open `https://crm.yourdomain.com`. `https://crm.yourdomain.com/ready` should show `"database":"available"`.

## WhatsApp credentials

Never put these in the code or in a committed file.

- **Master copy:** GitHub repo → **Settings → Environments → production → Environment secrets**. Add `WHATSAPP_ACCESS_TOKEN` (a permanent System User token, not the 24-hour test token), `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN` (make one with `openssl rand -hex 32`) and `META_APP_SECRET`.
- **Server copy:** `.env.production`. Each automatic deploy copies the secrets that are set into this file with `deploy/hostinger/set-env.sh`, before restarting the app. A secret left empty in GitHub leaves the server's value unchanged.
- **Without automatic deploys:** type the values into `.env.production` with `nano`, then run `./deploy/hostinger/deploy.sh`.

## Connect outside services

| Service | Where | Value |
|---|---|---|
| Razorpay | Dashboard → Settings → Webhooks | URL `https://crm.yourdomain.com/api/razorpay/webhook`, event `payment_link.paid`, secret = `RAZORPAY_WEBHOOK_SECRET` |
| WhatsApp (Meta) | App dashboard → WhatsApp → Configuration | Callback URL `https://crm.yourdomain.com/api/webhooks/whatsapp`, verify token = `WHATSAPP_WEBHOOK_VERIFY_TOKEN` |
| Attendance machine | Device menu → Cloud/ADMS/Push server | Server `crm.yourdomain.com`, port 443 (HTTPS), path `/iclock/cdata`, device token = `ATTENDANCE_DEVICE_TOKEN` (see `docs/machine-setup.md`) |

## Automatic deploys from GitHub (optional)

`.github/workflows/deploy-hostinger.yml` deploys every push to `main` after the build and data separation tests pass. To turn it on:

1. On your own computer, create a key just for GitHub Actions: `ssh-keygen -t ed25519 -N "" -f hostinger_deploy`.
2. On the VPS, append `hostinger_deploy.pub` to `/home/deploy/.ssh/authorized_keys`.
3. In GitHub: repo → **Settings → Secrets and variables → Actions**:
   - Secret `HOSTINGER_SSH_KEY`: contents of the private key file `hostinger_deploy`
   - Secret `HOSTINGER_KNOWN_HOSTS`: output of `ssh-keyscan -t ed25519 VPS_IP`
   - Variable `HOSTINGER_HOST`: the VPS IP or hostname
   - Variable `HOSTINGER_DOMAIN`: `crm.yourdomain.com`
   - Optional variables `HOSTINGER_USER` (default `deploy`) and `HOSTINGER_APP_DIR` (default `/opt/crm`)
4. In GitHub: **Settings → Environments → New environment** named `production`. Optionally add yourself as a required reviewer so each deploy waits for your approval.

The job is skipped until `HOSTINGER_HOST` is set. You can also run it by hand from the **Actions** tab.

## Backups

Turn on weekly **snapshots** in hPanel. Also add a nightly database dump (as `deploy`, run `crontab -e`):
```
0 2 * * * cd /opt/crm && docker compose -f docker-compose.prod.yml --env-file .env.production exec -T db pg_dump -U postgres postgres | gzip > /home/deploy/backups/crm-$(date +\%F).sql.gz && find /home/deploy/backups -name 'crm-*.sql.gz' -mtime +14 -delete
```
Create the folder first with `mkdir -p /home/deploy/backups`. Copy backups off the server regularly; a snapshot on the same provider is not a full backup.

Restore a dump with:
```bash
gunzip -c crm-YYYY-MM-DD.sql.gz | docker compose -f docker-compose.prod.yml --env-file .env.production exec -T db psql -U postgres postgres
```

## Everyday commands

```bash
cd /opt/crm
C="docker compose -f docker-compose.prod.yml --env-file .env.production"
$C ps                    # status of all containers
$C logs -f app           # live app logs (structured JSON with trace_id)
$C restart app           # restart only the app
./deploy/hostinger/deploy.sh   # update after git pull
```

## Before real users and real money

- Razorpay keys are TEST mode. Switch to live keys only after the account is activated.
- Replace any temporary WhatsApp token with a permanent System User token.
- Send only synthetic attendance data until the real machine is confirmed.

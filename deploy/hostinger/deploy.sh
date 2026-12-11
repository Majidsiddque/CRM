#!/usr/bin/env bash
# Builds and (re)deploys the CRM on a single VPS. Safe to run repeatedly:
# first install and every update use the same steps.
#
#   cd /opt/crm && ./deploy/hostinger/deploy.sh
#
# Needs: Docker with the compose plugin, and /opt/crm/.env.production
# (copy deploy/hostinger/env.production.example and fill it in).
set -euo pipefail

cd "$(dirname "$0")/../.."
ENV_FILE=.env.production
COMPOSE=(docker compose -f docker-compose.prod.yml --env-file "$ENV_FILE")

log() { printf '\n==> %s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

[ -f "$ENV_FILE" ] || die "$ENV_FILE not found. Copy deploy/hostinger/env.production.example and fill it in."
if [ "$(stat -c '%a' "$ENV_FILE")" != "600" ]; then
  chmod 600 "$ENV_FILE"
fi

# Read one KEY=value line from the env file without executing it.
env_value() { grep -E "^$1=" "$ENV_FILE" | tail -n1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }

for key in CRM_DOMAIN POSTGRES_PASSWORD DATABASE_URL AUTH_DATABASE_URL AUTH_JWT_SECRET \
           AUTH_LOCKOUT_HMAC_KEY AUTH_ALLOWED_ORIGINS OPS_TOKEN ATTENDANCE_DEVICE_TOKEN; do
  [ -n "$(env_value "$key")" ] || die "$key is empty in $ENV_FILE"
done
if grep -qE 'REPLACE_|yourdomain\.com' "$ENV_FILE"; then
  die "$ENV_FILE still contains example placeholders (REPLACE_... or yourdomain.com)."
fi

PG_PW=$(env_value POSTGRES_PASSWORD)
APP_PW=$(env_value DATABASE_URL | sed -nE 's#^postgres(ql)?://app_user:([^@]+)@.*#\2#p')
AUTH_PW=$(env_value AUTH_DATABASE_URL | sed -nE 's#^postgres(ql)?://auth_app_user:([^@]+)@.*#\2#p')
[ -n "$APP_PW" ] || die "DATABASE_URL must look like postgres://app_user:PASSWORD@db:5432/postgres"
[ -n "$AUTH_PW" ] || die "AUTH_DATABASE_URL must look like postgres://auth_app_user:PASSWORD@db:5432/postgres"
[ "$APP_PW" != "$AUTH_PW" ] || die "app_user and auth_app_user must have different passwords"

log "Building application image ($(git rev-parse --short HEAD 2>/dev/null || echo unknown))"
"${COMPOSE[@]}" build app

log "Starting database"
"${COMPOSE[@]}" up -d --wait db

log "Applying database migrations"
"${COMPOSE[@]}" run --rm --no-deps \
  -e MIGRATION_DATABASE_URL="postgres://postgres:${PG_PW}@db:5432/postgres" \
  app node scripts/run-migrations.mjs

log "Setting database role passwords from $ENV_FILE"
# Passed as psql variables over stdin so passwords never appear in process lists or SQL text.
"${COMPOSE[@]}" exec -T db psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -v app_pw="$APP_PW" -v auth_pw="$AUTH_PW" >/dev/null <<'SQL'
ALTER ROLE app_user PASSWORD :'app_pw';
ALTER ROLE auth_app_user PASSWORD :'auth_pw';
SQL

log "Starting all services"
"${COMPOSE[@]}" up -d --remove-orphans

log "Waiting for the app to become ready"
for i in $(seq 1 30); do
  if "${COMPOSE[@]}" exec -T app curl -fsS http://127.0.0.1:3000/ready >/dev/null 2>&1; then
    echo "App is ready: https://$(env_value CRM_DOMAIN)"
    docker image prune -f >/dev/null
    exit 0
  fi
  sleep 4
done

"${COMPOSE[@]}" logs --tail=80 app
die "App did not become ready within 2 minutes (logs above)."

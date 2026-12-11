#!/usr/bin/env bash
# Creates an institute (if needed) and its first ADMIN user. Prompts for the
# password so it never appears in shell history or process lists.
#
#   cd /opt/crm && ./deploy/hostinger/create-admin.sh "Institute Name" admin@example.com
set -euo pipefail

cd "$(dirname "$0")/../.."
ENV_FILE=.env.production
COMPOSE=(docker compose -f docker-compose.prod.yml --env-file "$ENV_FILE")

[ $# -eq 2 ] || { echo "Usage: $0 \"Institute Name\" admin@example.com" >&2; exit 1; }
INSTITUTE_NAME=$1
ADMIN_EMAIL=$2
PG_PW=$(grep -E '^POSTGRES_PASSWORD=' "$ENV_FILE" | tail -n1 | cut -d= -f2-)

INSTITUTE_ID=$("${COMPOSE[@]}" exec -T db psql -U postgres -d postgres -qtA -v ON_ERROR_STOP=1 \
  -v name="$INSTITUTE_NAME" <<'SQL'
INSERT INTO institutes (name) VALUES (:'name')
ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
RETURNING id;
SQL
)
INSTITUTE_ID=$(echo "$INSTITUTE_ID" | tr -d '[:space:]')
echo "Institute id: $INSTITUTE_ID"

read -r -s -p "Admin password (12-128 characters): " ADMIN_PASSWORD; echo
read -r -s -p "Repeat password: " CONFIRM; echo
[ "$ADMIN_PASSWORD" = "$CONFIRM" ] || { echo "Passwords do not match." >&2; exit 1; }

BOOTSTRAP_ADMIN_PASSWORD="$ADMIN_PASSWORD" "${COMPOSE[@]}" run --rm --no-deps \
  -e MIGRATION_DATABASE_URL="postgres://postgres:${PG_PW}@db:5432/postgres" \
  -e BOOTSTRAP_ADMIN_INSTITUTE_ID="$INSTITUTE_ID" \
  -e BOOTSTRAP_ADMIN_EMAIL="$ADMIN_EMAIL" \
  -e BOOTSTRAP_ADMIN_PASSWORD \
  app node scripts/bootstrap-admin.mjs

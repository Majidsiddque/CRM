#!/usr/bin/env bash
# Writes WhatsApp credentials into .env.production on the VPS.
# Reads KEY=value lines on standard input (never as arguments, so values do not
# appear in process lists or shell history). Only the keys listed below are
# accepted; an empty value leaves the existing line unchanged.
#
# The deploy workflow pipes the GitHub "production" environment secrets in here.
# By hand:   printf 'META_APP_SECRET=%s\n' "$VALUE" | ./deploy/hostinger/set-env.sh
set -euo pipefail
umask 077

cd "$(dirname "$0")/../.."
ENV_FILE=.env.production
ALLOWED='^(WHATSAPP_ACCESS_TOKEN|WHATSAPP_PHONE_NUMBER_ID|WHATSAPP_WEBHOOK_VERIFY_TOKEN|META_APP_SECRET)$'

[ -f "$ENV_FILE" ] || { echo "ERROR: $ENV_FILE not found" >&2; exit 1; }

tmp=$(mktemp "$ENV_FILE.XXXXXX")
trap 'rm -f "$tmp" "$tmp.next"' EXIT
cp "$ENV_FILE" "$tmp"

while IFS= read -r line || [ -n "$line" ]; do
  line=${line%$'\r'}
  [ -z "$line" ] && continue
  key=${line%%=*}
  value=${line#*=}
  [[ "$key" =~ $ALLOWED ]] || { echo "ERROR: $key cannot be set with this script" >&2; exit 1; }
  [ -n "$value" ] || continue
  [[ "$value" =~ ^[A-Za-z0-9._~+/=-]+$ ]] || { echo "ERROR: $key contains unexpected characters" >&2; exit 1; }
  grep -v -E "^${key}=" "$tmp" > "$tmp.next" || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp.next"
  mv "$tmp.next" "$tmp"
  echo "updated $key"
done

chmod 600 "$tmp"
mv "$tmp" "$ENV_FILE"

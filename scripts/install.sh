#!/usr/bin/env sh
# ERP4 on your own server, in one command:
#   git clone https://github.com/Itay-guttman/ERP4 && cd ERP4 && ./scripts/install.sh
# Needs Docker. Asks for your company, your e-mail and (optional) a domain for HTTPS.
# Generates every password and key, starts PostgreSQL + ERP4 (+ Caddy for HTTPS), creates your
# company and prints a one-time link to set your password. Nothing leaves your server.
# Re-run it to update. Answers are checked before anything is saved.
set -eu
cd "$(dirname "$0")/.."
ENV=infra/compose/.env
# The first-run answers live apart from the compose file (Compose does not read them).
SETUP=infra/compose/.setup
COMPOSE="docker compose -f infra/compose/docker-compose.yml --env-file $ENV"

command -v docker >/dev/null 2>&1 || { echo "Docker is required: https://docs.docker.com/engine/install/"; exit 1; }
docker compose version >/dev/null 2>&1 || { echo "Docker Compose v2 is required."; exit 1; }

# Random letters and digits from the kernel (no openssl needed).
secret() { LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom 2>/dev/null | head -c "$1"; }
# A value for the .env file: single-quoted, so nothing in it is ever run as shell code.
quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
# Reads one value back (never sourced): from the answers file, then from .env.
get() {
  for f in "$SETUP" "$ENV"; do
    [ -f "$f" ] || continue
    v=$(sed -n "s/^$1='\(.*\)'\$/\1/p" "$f" | head -n 1)
    if [ -n "$v" ]; then printf '%s' "$v" | sed "s/'\\\\''/'/g"; return 0; fi
  done
  return 0
}

if [ ! -f "$ENV" ]; then
  # A database already exists without its .env: new passwords would not match it.
  if docker volume inspect compose_db-data >/dev/null 2>&1; then
    echo "An ERP4 database already exists here, but $ENV is missing."
    echo "Restore $ENV from your backup (it holds the passwords of that database)."
    exit 1
  fi
  while :; do printf "Company name: "; read -r COMPANY; [ -n "$COMPANY" ] && break; echo "  The company name is required."; done
  while :; do
    printf "Your e-mail (the owner): "; read -r EMAIL
    echo "$EMAIL" | grep -Eq '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' && break
    echo "  That does not look like an e-mail address."
  done
  printf "VAT / company number (optional): "; read -r VAT
  while :; do
    printf "Domain for HTTPS, e.g. erp.company.com (empty: this machine only): "; read -r DOMAIN
    DOMAIN=$(printf '%s' "$DOMAIN" | sed -e 's#^https\{0,1\}://##' -e 's#/.*$##')
    [ -z "$DOMAIN" ] && break
    echo "$DOMAIN" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$' && break
    echo "  Use a domain name only, like erp.company.com."
  done
  if [ -n "$DOMAIN" ]; then PUBLIC="https://$DOMAIN"; PROXY=true; else PUBLIC="http://localhost:3000"; PROXY=; fi
  P1=$(secret 32); P2=$(secret 32); P3=$(secret 32); K=$(secret 48)
  [ ${#P1} -eq 32 ] && [ ${#K} -eq 48 ] || { echo "Could not generate secrets."; exit 1; }
  umask 077
  {
    echo "POSTGRES_PASSWORD=$(quote "$P1")"
    echo "ERP4_RUNTIME_PASSWORD=$(quote "$P2")"
    echo "ERP4_STUDIO_PASSWORD=$(quote "$P3")"
    echo "ERP4_SECRET_KEY=$(quote "$K")"
    echo "ERP4_PUBLIC_URL=$(quote "$PUBLIC")"
    echo "ERP4_DOMAIN=$(quote "$DOMAIN")"
    echo "ERP4_TRUST_PROXY=$(quote "$PROXY")"
    # One product of ERP4 (payables, procure, expenses), or all of ERP4 when empty.
    echo "ERP4_EDITION=$(quote "${ERP4_EDITION:-}")"
  } > "$ENV"
  {
    echo "SETUP_COMPANY=$(quote "$COMPANY")"
    echo "SETUP_EMAIL=$(quote "$EMAIL")"
    echo "SETUP_VAT=$(quote "$VAT")"
  } > "$SETUP"
  echo "Wrote $ENV (keep it safe and back it up: it holds your keys)."
fi

DOMAIN=$(get ERP4_DOMAIN)
if [ -n "$DOMAIN" ]; then $COMPOSE --profile https up -d --build; else $COMPOSE up -d --build; fi

echo "Waiting for ERP4 to start…"
i=0; until $COMPOSE exec -T server wget -qO- http://127.0.0.1:3000/health >/dev/null 2>&1; do
  i=$((i+1)); [ $i -gt 90 ] && { echo "ERP4 did not start; see: $COMPOSE logs server"; exit 1; }; sleep 2
done

# The company and its owner are created once; later runs only update ERP4.
if [ ! -f infra/compose/.installed ]; then
  VAT=$(get SETUP_VAT)
  if [ -n "$VAT" ]; then set -- --vat "$VAT"; else set --; fi
  # Passed by name (docker reads the value from this shell), so it never shows in the process list.
  DATABASE_OWNER_URL="postgres://erp4:$(get POSTGRES_PASSWORD)@db:5432/erp4"
  ERP4_PUBLIC_URL="$(get ERP4_PUBLIC_URL)"
  export DATABASE_OWNER_URL ERP4_PUBLIC_URL
  $COMPOSE exec -T -e DATABASE_OWNER_URL -e ERP4_PUBLIC_URL server \
    node --experimental-strip-types src/db/setup.ts --company "$(get SETUP_COMPANY)" --email "$(get SETUP_EMAIL)" "$@"
  touch infra/compose/.installed
fi

echo ""
echo "ERP4 runs at $(get ERP4_PUBLIC_URL)"
echo "Update later: git pull && ./scripts/install.sh"
echo "Backups: docker compose -f infra/compose/docker-compose.yml exec db pg_dump -U erp4 erp4 > backup.sql"

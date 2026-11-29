# ERP4 on your own server

For companies that keep their data on their own servers. One command, about five minutes.

## What you need

- A Linux server with Docker: 2 CPUs, 4 GB RAM, 20 GB disk to start.
- Optional: a domain name pointing to the server (for HTTPS). Without one, ERP4 runs on the server itself.

## Install

```bash
git clone https://github.com/Itay-guttman/ERP4 && cd ERP4 && ./scripts/install.sh
```

The script asks for the company name, the owner's e-mail, the VAT number and the domain (optional). Then it:

1. Generates every password and key into `infra/compose/.env` (readable only by you).
2. Builds and starts PostgreSQL and ERP4. With a domain, it also starts Caddy, which gets an HTTPS certificate automatically.
3. Creates the company with its books (chart of accounts, AR, AP, inventory, purchasing, sales). The owner is the installation admin.
4. Prints a one-time link (72 hours) where the owner sets their password.

## Every day

- **Update:** `git pull && ./scripts/install.sh` (migrations run on start; data is kept).
- **Backup:** `docker compose -f infra/compose/docker-compose.yml exec db pg_dump -U erp4 erp4 > backup.sql`
- **Logs:** `docker compose -f infra/compose/docker-compose.yml logs -f server`
- **AI:** works without AI. To use AI, each company connects its own provider in Settings → AI (Claude, OpenAI, Gemini, Azure OpenAI or an OpenAI-compatible server such as vLLM on your own network). Keys are sealed with `ERP4_SECRET_KEY`.
- **Login:** passwords out of the box; Google, Microsoft and company SSO in Settings → Login & people.
- **Your own PostgreSQL:** remove the `db` service and set the database URLs in `infra/compose/.env`.

## Add HTTPS or change the domain later

The address lives in `infra/compose/.env` (written once by the install script). To add a domain
to a server that was installed for this machine only, or to move to a new domain:

1. Point the domain's DNS (an A record) at the server, and open ports 80 and 443.
2. Edit three lines in `infra/compose/.env`. Keep the single quotes:

   ```
   ERP4_PUBLIC_URL='https://erp.company.com'
   ERP4_DOMAIN='erp.company.com'
   ERP4_TRUST_PROXY='true'
   ```

3. Run `./scripts/install.sh` again. It sees the domain, starts the HTTPS proxy, and gets a
   certificate automatically. Your data, keys and company are kept, because setup runs once.

After moving to a new domain, update the login providers too (Google, Microsoft, SSO). Their
callback address is `https://<new domain>/v1/auth/oidc/callback`. AI apps connected over MCP need
to connect again at the new address.

Keep `ERP4_BIND` at its default (127.0.0.1) when you use a domain. Behind the HTTPS proxy, ERP4
trusts the proxy's forwarded address; opening port 3000 to the network would let anyone pretend
to come from any address.

Do not change `ERP4_SECRET_KEY`: it seals the stored keys (AI providers, Engini, webhooks).

## Managed hosting on Railway (no server to run)

Railway runs the image and a managed PostgreSQL (backups, HTTPS, a public address). New Railway
services do not read `railway.json` any more, so set these once in the service:

1. **New project → Database → PostgreSQL**, then **Create → Empty Service → Connect Repo** (the ERP4
   repository, branch `main`). Do not import it as a monorepo, which makes one service per package.
2. **Settings → Build → Builder: Dockerfile**, path `/infra/Dockerfile`. **Deploy → Healthcheck Path:
   `/health`**. **Networking → Generate Domain**.
3. **Variables → Raw Editor.** Railway generates the secrets (`secret()`), so nobody types or sees them:

   ```
   ERP4_SECRET_KEY=${{secret(48)}}
   ERP4_RUNTIME_PASSWORD=${{secret(32)}}
   ERP4_STUDIO_PASSWORD=${{secret(32)}}
   DATABASE_OWNER_URL=${{Postgres.DATABASE_URL}}
   DATABASE_URL=postgresql://erp4_runtime:${{ERP4_RUNTIME_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}
   DATABASE_STUDIO_URL=postgresql://erp4_studio:${{ERP4_STUDIO_PASSWORD}}@${{Postgres.PGHOST}}:${{Postgres.PGPORT}}/${{Postgres.PGDATABASE}}
   ERP4_PUBLIC_URL=https://${{RAILWAY_PUBLIC_DOMAIN}}
   ERP4_TRUST_PROXY=true
   ERP4_SETUP_COMPANY=Your Company Ltd
   ERP4_SETUP_EMAIL=owner@yourcompany.com
   ```

4. **Deploy.** The first start runs the migrations and creates the company and its owner. The deploy
   logs print a one-time link (72 hours) where the owner sets a password. Then add Google or Microsoft
   login in Settings → Login & people, so nobody needs a password.

Do not change `ERP4_SECRET_KEY` after the first start: it seals the stored keys.

## What leaves the server

Nothing by default: no telemetry and no phone-home. The license key is checked offline. Outbound calls happen only to what you connect: your AI provider, Engini (if you connect it), and Google/Microsoft for login.

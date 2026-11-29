# ERP4 headless: Claude, ChatGPT, Codex, Cursor

ERP4 runs a Model Context Protocol (MCP) server at `/mcp` (Streamable HTTP). AI clients connect with the address alone. ERP4 asks the person to log in and approve, using OAuth 2.1 as the MCP authorization spec describes. After that, the client works in ERP4 with tools generated from the catalog: every read, and every command the person allows.

## How a connection works

1. The client calls `/mcp` and gets `401` with `WWW-Authenticate: Bearer resource_metadata=…`.
2. It reads `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`, then registers at `/v1/oauth/register`.
3. The person lands on ERP4's approval page (logging in first if needed). They pick the companies and the access:
   - read-only;
   - read and write, with each change waiting for their approval;
   - read and write, direct.
4. The client gets an access token, valid for one hour, and a refresh token valid for 60 days. Refresh tokens rotate, and a replayed one ends the connection.
5. The access token is an ordinary ERP4 agent token. It gets the same rules, audit, approval queue and refusals: no SQL, no bulk export, no roles, tokens, automations or schema changes. Revoking it in Settings → Developers ends the connection.

## Clients

- **Claude** (claude.ai, Desktop): Settings → Connectors → Add custom connector, then paste `https://<your-erp4>/mcp`.
- **ChatGPT:** Settings → Apps → Advanced settings → Developer mode, then Create app with the address and OAuth. Availability depends on the plan [VERIFY with OpenAI's help article].
- **Claude Code:** `claude mcp add --transport http erp4 https://<your-erp4>/mcp`, then `/mcp` to log in.
- **Codex:** `codex mcp add erp4 --url https://<your-erp4>/mcp`, then `codex mcp login erp4`.
- **Cursor:** add `{"mcpServers":{"erp4":{"url":"https://<your-erp4>/mcp"}}}` to `mcp.json`.
- **Without OAuth** (scripts, CI): create a token in Settings → Developers and send `Authorization: Bearer erp4_…`.

## Deployment requirements

- Claude.ai and ChatGPT connect from their servers, so ERP4 must be reachable over public `https://`. Set `ERP4_PUBLIC_URL` to that address. Clients on the same machine, such as Claude Code, Codex and Cursor, can use `http://localhost`.
- Behind a TLS proxy, set `ERP4_TRUST_PROXY`.

## Without MCP

The same catalog is open to code through the REST API, the SDK and the CLI: see [sdk-cli.md](sdk-cli.md).

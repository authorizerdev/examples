# Human approval for agent actions (CIBA)

A background agent wants to pay $40 to Acme Corp for a user. Instead of holding a standing grant, it asks the user to approve **that payment**, then gets a 5-minute token that can make only that payment at only this API.

This uses [OpenID CIBA](https://openid.net/specs/openid-client-initiated-backchannel-authentication-core-1_0.html) (poll mode), available in Authorizer **2.5.0+** as a beta. Guide: [Human Approval for Agent Actions](https://docs.authorizer.dev/enterprise/ciba).

```
agent.mjs ──► POST /oauth/bc-authorize ──► Authorizer ──► email (Mailpit) ──► user
   │            "Pay $40 to Acme Corp"                                    signs in, approves
   │◄── poll /oauth/token ◄──────────── access token (aud = payments API, 5 min)
   └──► payments-api.mjs: verifies JWKS, aud, ciba, act, and that the payment
        matches authorization_details
```

## Run it

Requires Docker and Node 18+.

```bash
cd with-ciba
./gen-keys.sh            # writes .env with an RS256 key pair
docker compose up -d     # Authorizer on :8080, Mailpit on :8025
npm install
```

**1. Sign up as the user** at http://localhost:8080/app (for example `alice@example.com`; skip the MFA prompt). Copy the user's id from the dashboard, or:

```bash
curl -s http://localhost:8080/graphql -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8080' -H 'x-authorizer-admin-secret: admin' \
  -d '{"query":"{ _users { users { id email } } }"}'
```

**2. Register the agent** as a service account allowed to ask for approval:

```bash
curl -s http://localhost:8080/graphql -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8080' -H 'x-authorizer-admin-secret: admin' \
  -d '{"query":"mutation { _create_client(params:{name:\"Payments agent\", allowed_scopes:[\"openid\",\"payments:write\"], backchannel_token_delivery_mode:\"poll\"}) { client { client_id } client_secret } }"}'
```

Or in the dashboard: **Clients → Add Client**, scopes `openid payments:write`, **Human approval (CIBA)** on.

**3. Start the payments API**

```bash
AGENT_CLIENT_ID=<client_id> npm run api
```

**4. Run the agent**

```bash
AGENT_CLIENT_ID=<client_id> AGENT_CLIENT_SECRET=<client_secret> USER_ID=<user id> npm run agent
```

**5. Approve.** Open Mailpit at http://localhost:8025, open *Payments agent is asking for your approval*, click **Review the request**, sign in as the user, and click **Approve**. The agent prints:

```
[agent] approved; token valid for 300 seconds
[agent] the approved payment: 200 {"status":"paid","amount":40,"currency":"USD","creditor":"Acme Corp"}
[agent] a different payment with the same token: 403 {"error":"this payment was not approved"}
[agent] the approved payment again: 409 {"error":"this approval was already used"}
```

Try **Deny** instead: the agent gets `access_denied`. **Deny and block** also stops it asking again for 24 hours.

## What to notice

- The agent never sees the user's password or session; only the user, signed in on Authorizer's page, can approve.
- The token's `aud` is the payments API, its `act.sub` is the agent, and its `authorization_details` is exactly what the user saw. The API refuses any other payment with it, and remembers `ciba.req` so the approval pays once (the token itself stays valid for 5 minutes).
- No refresh token: one approval, one action.
- In your own agent, `@authorizerdev/authorizer-js` 4.2+ (`requireApproval`, `checkApprovedAction`) and `authorizer-py` 0.5+ (`require_approval`, `check_approved_action`) wrap the request, polling and checks shown here with plain `fetch`.

## As an MCP tool, with URL elicitation

`mcp-server.mjs` is an MCP server with one tool, `pay`, that does the same thing for the user signed in to the MCP client. When the client supports [URL-mode elicitation](https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation), the server also shows the approval link right in the client, so the user does not have to go to their inbox.

```
MCP client ──► tools/call pay ──► mcp-server.mjs ──► POST /oauth/bc-authorize (login_hint = the token's sub)
     ▲                                  ▲   Authorizer ──► email, and the user.approval_requested webhook
     │ elicitation/create (mode "url") ─┘◄── webhook: approval link (HMAC-signed)
     │ user opens it, signs in, approves on Authorizer's page
     └── notifications/elicitation/complete, then the tool result: 200 paid
```

- **Same user, both ends.** The CIBA request is for the `sub` of the MCP caller's token, and Authorizer's page only lets that user approve, so the link is useless to anyone else. This is the binding MCP requires between whoever starts a URL elicitation and whoever completes it.
- **Where the link comes from.** CIBA never returns the approval link to the agent. The server receives it on the `user.approval_requested` webhook and checks Authorizer's signature (`X-Authorizer-Signature`, HMAC-SHA256 of the body with Authorizer's `--client-secret`). It matches the link to the waiting tool call by agent, user and binding message, which carries a short reference (CIBA §7.1) that the user sees in the client and on the approval page. It only elicits links to Authorizer's own `/oauth/bc-approve`.
- **Without URL elicitation**, if no webhook arrives within 5 seconds, or if the client dismisses the prompt (`cancel`, as a host with no UI does), the tool keeps polling and the user approves from the email. Only an explicit `decline` stops it.

**Run it.** Do steps 1–3 above. Then register the webhook. Authorizer refuses webhook endpoints on private addresses, so for a local run expose port 4003 with a tunnel, for example `cloudflared tunnel --url http://localhost:4003`:

```bash
curl -s http://localhost:8080/graphql -H 'Content-Type: application/json' \
  -H 'Origin: http://localhost:8080' -H 'x-authorizer-admin-secret: admin' \
  -d '{"query":"mutation { _add_webhook(params:{event_name:\"user.approval_requested\", endpoint:\"https://<your-tunnel>/webhooks/authorizer\", enabled:true}) { message } }"}'

AGENT_CLIENT_ID=<client_id> AGENT_CLIENT_SECRET=<client_secret> AUTHORIZER_WEBHOOK_SECRET=secret npm run mcp-server
```

In another terminal, run the demo MCP client as the user you signed up:

```bash
AGENT_CLIENT_ID=<client_id> AGENT_CLIENT_SECRET=<client_secret> \
  USER_EMAIL=alice@example.com USER_PASSWORD=<password> npm run mcp-client
```

```
[host] the payments server asks you to open a page:
  Approve "Pay 40 USD to Acme Corp (ref 8FFA60)" on your sign-in page. Check it shows ref 8FFA60.
  http://localhost:8080/oauth/bc-approve?id=QzLyFfPtBX-C3Jn8WTELpw
[host] Open it? [y/N] y
[host] the server says the approval page is done
[host] pay -> 200 {"status":"paid","amount":40,"currency":"USD","creditor":"Acme Corp"}
```

Without the webhook, the client shows no link. Approve from the email and the result is the same. `mcp-client.mjs` stands in for an MCP host: a real host gets the user's token through the OAuth flow the server's `401` points to (see [with-mcp](../with-mcp)), and opens the link in the user's browser after they agree.

**With Claude Code.** Claude Code 2.1.333 declares URL-mode elicitation (`"elicitation":{"form":{},"url":{}}`), so the server sends it the link. A headless run (`claude -p`) has no prompt to show, so it answers `cancel` and the tool keeps waiting for the emailed approval:

```bash
MCP_TOOL_TIMEOUT=300000 claude -p "Use the payments MCP server to pay 40 USD to Acme Corp" \
  --mcp-config mcp.json --strict-mcp-config --allowedTools mcp__payments__pay
# mcp.json: {"mcpServers":{"payments":{"type":"http","url":"http://localhost:4003/mcp",
#            "headers":{"Authorization":"Bearer <user token with aud http://localhost:4003/mcp>"}}}}
# -> 200 {"status":"paid",...} once the user approves from the email
```

## Clean up

```bash
docker compose down -v
```

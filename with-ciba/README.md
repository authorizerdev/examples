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

## Clean up

```bash
docker compose down -v
```

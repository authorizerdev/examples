// An MCP server whose `pay` tool needs the user's approval for each payment.
//
// The user is the one signed in to the MCP client: their token (aud = this
// server, RFC 8707) names them, and the CIBA request is for that same user
// (login_hint = sub), so only they can approve it on Authorizer's page. That
// is the binding MCP requires between the user who starts a URL elicitation
// and the user who completes it.
//
// How the approval link reaches the user:
//   - Authorizer emails it (always, when SMTP is set up), and
//   - when the MCP client supports URL-mode elicitation, this server shows it
//     in the client too. CIBA never returns the link to the agent; it arrives
//     on the `user.approval_requested` webhook, signed with Authorizer's
//     client secret, and is matched to the pending tool call by agent, user
//     and binding message (which carries a short reference, CIBA §7.1).
// Either way the tool keeps polling the token endpoint, and pays only once
// the user approved.

import crypto from "node:crypto";
import express from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

const PORT = Number(process.env.PORT || 4003);
const AUTHORIZER_URL = process.env.AUTHORIZER_URL || "http://localhost:8080";
const RESOURCE = process.env.RESOURCE || `http://localhost:${PORT}/mcp`;
const METADATA_URL = `http://localhost:${PORT}/.well-known/oauth-protected-resource`;
const PAYMENTS_API = process.env.PAYMENTS_API || "http://localhost:4002/payments";
const AGENT_CLIENT_ID = process.env.AGENT_CLIENT_ID;
const AGENT_CLIENT_SECRET = process.env.AGENT_CLIENT_SECRET;
// Authorizer signs webhooks with HMAC-SHA256 over the body, keyed with its
// --client-secret, in X-Authorizer-Signature.
const WEBHOOK_SECRET = process.env.AUTHORIZER_WEBHOOK_SECRET;
// How long to wait for the webhook before relying on the email alone.
const LINK_WAIT_MS = 5000;

if (!AGENT_CLIENT_ID || !AGENT_CLIENT_SECRET) {
  console.error("Set AGENT_CLIENT_ID and AGENT_CLIENT_SECRET (see README).");
  process.exit(1);
}

const oidc = await (await fetch(`${AUTHORIZER_URL}/.well-known/openid-configuration`)).json();
const jwks = createRemoteJWKSet(new URL(oidc.jwks_uri));
const approvalPagePrefix = `${oidc.issuer}/oauth/bc-approve?id=`;
const basic = "Basic " + Buffer.from(`${AGENT_CLIENT_ID}:${AGENT_CLIENT_SECRET}`).toString("base64");

const app = express();

// --- Approval links from the user.approval_requested webhook ---------------
// key: `${user id}\n${binding message}` -> resolve(approval_url)
const waitingForLink = new Map();

app.post("/webhooks/authorizer", express.raw({ type: "application/json" }), (req, res) => {
  const expected = WEBHOOK_SECRET && crypto.createHmac("sha256", WEBHOOK_SECRET).update(req.body).digest("hex");
  const got = req.get("X-Authorizer-Signature") || "";
  if (!expected || got.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected))) {
    return res.status(401).end();
  }
  const event = JSON.parse(req.body);
  const ask = event.approval_request;
  res.status(204).end();
  if (event.event_name !== "user.approval_requested" || ask?.agent?.client_id !== AGENT_CLIENT_ID) return;
  // Only ever show the user a link to Authorizer's own approval page.
  if (typeof ask.approval_url !== "string" || !ask.approval_url.startsWith(approvalPagePrefix)) return;
  waitingForLink.get(`${event.user?.id}\n${ask.binding_message}`)?.(ask.approval_url);
});

// --- RFC 9728 metadata and bearer validation (as in with-mcp) --------------
const metadata = { resource: RESOURCE, authorization_servers: [oidc.issuer], bearer_methods_supported: ["header"] };
app.get("/.well-known/oauth-protected-resource", (_req, res) => res.json(metadata));
app.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => res.json(metadata));

async function requireBearer(req, res, next) {
  const auth = req.headers.authorization || "";
  try {
    if (!auth.startsWith("Bearer ")) throw new Error("Missing bearer token");
    ({ payload: req.claims } = await jwtVerify(auth.slice(7), jwks, { issuer: oidc.issuer, audience: RESOURCE }));
    next();
  } catch (err) {
    res
      .set("WWW-Authenticate", `Bearer resource_metadata="${METADATA_URL}", error="invalid_token"`)
      .status(401)
      .json({ error: "invalid_token", error_description: err.message });
  }
}

// --- CIBA -------------------------------------------------------------------
async function post(path, form) {
  const res = await fetch(`${AUTHORIZER_URL}${path}`, {
    method: "POST",
    headers: { Authorization: basic, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  return { status: res.status, body: await res.json().catch(() => ({ error: `HTTP ${res.status}` })) };
}

async function pollForTokens(authReqId, interval, signal) {
  for (;;) {
    await new Promise((r) => setTimeout(r, interval * 1000));
    if (signal.aborted) return { error: "cancelled" };
    const polled = await post("/oauth/token", { grant_type: "urn:openid:params:grant-type:ciba", auth_req_id: authReqId });
    if (polled.status === 200) return { tokens: polled.body };
    if (polled.body.error === "authorization_pending") continue;
    if (polled.body.error === "slow_down") {
      interval += 5;
      continue;
    }
    return { error: polled.body.error };
  }
}

const text = (t) => ({ content: [{ type: "text", text: t }] });

function buildServer(claims) {
  const server = new McpServer({ name: "payments-with-approval", version: "1.0.0" });

  server.registerTool(
    "pay",
    {
      title: "Make a payment",
      description: "Pays a creditor after the signed-in user approves this exact payment.",
      inputSchema: { amount: z.number().positive(), currency: z.string().length(3), creditor: z.string().min(1).max(60) },
    },
    async ({ amount, currency, creditor }, extra) => {
      const payment = { amount, currency, creditor };
      const ref = crypto.randomBytes(3).toString("hex").toUpperCase();
      const bindingMessage = `Pay ${amount} ${currency} to ${creditor} (ref ${ref})`;
      const key = `${claims.sub}\n${bindingMessage}`;
      // Stops polling when the tool call ends early or the client cancels it.
      const stop = new AbortController();
      extra.signal.addEventListener("abort", () => stop.abort());
      const link = new Promise((resolve) => {
        waitingForLink.set(key, resolve);
        setTimeout(() => resolve(null), LINK_WAIT_MS);
      });

      try {
        const started = await post("/oauth/bc-authorize", {
          scope: "openid payments:write",
          login_hint: claims.sub,
          binding_message: bindingMessage,
          resource: PAYMENTS_API,
          authorization_details: JSON.stringify([{ type: "payment_initiation", ...payment }]),
        });
        if (started.status !== 200) return text(`Could not ask for approval: ${started.body.error}`);
        const decided = pollForTokens(started.body.auth_req_id, started.body.interval, stop.signal);

        const elicitationId = crypto.randomUUID();
        const supportsUrl = Boolean(server.server.getClientCapabilities()?.elicitation?.url);
        const approvalUrl = supportsUrl ? await link : null;
        if (approvalUrl) {
          const answer = await server.server.elicitInput(
            {
              mode: "url",
              elicitationId,
              url: approvalUrl,
              message: `Approve "${bindingMessage}" on your sign-in page. Check it shows ref ${ref}.`,
            },
            { signal: extra.signal }
          );
          // "decline" is the user refusing to open it: stop. "cancel" means the
          // prompt was dismissed or could not be shown (a host with no UI, such
          // as a headless run), so keep waiting: the emailed link still works.
          if (answer.action === "decline") {
            return text("You declined to open the approval page, so no payment was made.");
          }
        }

        const result = await decided;
        if (approvalUrl) await server.server.createElicitationCompletionNotifier(elicitationId)();
        if (!result.tokens) return text(`Payment not made: ${result.error}`);

        const paid = await fetch(PAYMENTS_API, {
          method: "POST",
          headers: { Authorization: `Bearer ${result.tokens.access_token}`, "Content-Type": "application/json" },
          body: JSON.stringify(payment),
        });
        return text(`${paid.status} ${await paid.text()}`);
      } finally {
        stop.abort();
        waitingForLink.delete(key);
      }
    }
  );
  return server;
}

// --- Streamable HTTP, one session per client ---------------------------------
// Sessions, not stateless mode: the elicitation is a request from this server
// to the client in the middle of a tool call, and the client's answer arrives
// as a separate POST that must reach the same server instance.
const sessions = new Map(); // id -> { transport, sub }

app.post("/mcp", express.json(), requireBearer, async (req, res) => {
  const id = req.get("mcp-session-id");
  if (id) {
    const s = sessions.get(id);
    if (!s) return res.status(404).json({ error: "unknown session" });
    if (s.sub !== req.claims.sub) return res.status(403).json({ error: "session belongs to another user" });
    return s.transport.handleRequest(req, res, req.body);
  }
  if (!isInitializeRequest(req.body)) return res.status(400).json({ error: "initialize first" });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => crypto.randomUUID(),
    onsessioninitialized: (sid) => sessions.set(sid, { transport, sub: req.claims.sub }),
  });
  transport.onclose = () => transport.sessionId && sessions.delete(transport.sessionId);
  await buildServer(req.claims).connect(transport);
  await transport.handleRequest(req, res, req.body);
});

for (const method of ["get", "delete"]) {
  app[method]("/mcp", requireBearer, (req, res) => {
    const s = sessions.get(req.get("mcp-session-id"));
    if (!s || s.sub !== req.claims.sub) return res.status(404).json({ error: "unknown session" });
    s.transport.handleRequest(req, res);
  });
}

app.listen(PORT, () => {
  console.log(`[mcp-server] listening on http://localhost:${PORT}/mcp`);
  console.log(`[mcp-server] webhook receiver at http://localhost:${PORT}/webhooks/authorizer`);
});

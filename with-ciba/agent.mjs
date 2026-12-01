// A background agent that asks a user to approve a payment before making it.
//
// It never sees the user's password or session. It sends a CIBA request to
// Authorizer naming the user and the payment; the user gets an email, signs in
// on Authorizer's own page and approves; the agent polls the token endpoint
// and receives a 5-minute token that can only make THIS payment at THIS API.
// @authorizerdev/authorizer-js 4.2+ wraps the request and polling as
// requireApproval(); plain fetch is used here to show the protocol.

const AUTHORIZER_URL = process.env.AUTHORIZER_URL || "http://localhost:8080";
const CLIENT_ID = process.env.AGENT_CLIENT_ID;
const CLIENT_SECRET = process.env.AGENT_CLIENT_SECRET;
const USER_ID = process.env.USER_ID; // whose approval we need
const PAYMENTS_API = process.env.PAYMENTS_API || "http://localhost:4002/payments";

if (!CLIENT_ID || !CLIENT_SECRET || !USER_ID) {
  console.error("Set AGENT_CLIENT_ID, AGENT_CLIENT_SECRET and USER_ID (see README).");
  process.exit(1);
}

const payment = { amount: 40, currency: "USD", creditor: "Acme Corp" };
const basic = "Basic " + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");

async function post(path, form) {
  const res = await fetch(`${AUTHORIZER_URL}${path}`, {
    method: "POST",
    headers: { Authorization: basic, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    // e.g. a 404 when the server was started without --enable-ciba
    return { status: res.status, body: { error: `HTTP ${res.status}`, detail: text.slice(0, 200) } };
  }
}

// 1. Ask for approval of exactly this payment.
const started = await post("/oauth/bc-authorize", {
  scope: "openid payments:write",
  login_hint: USER_ID,
  binding_message: `Pay $${payment.amount} to ${payment.creditor}`,
  resource: PAYMENTS_API,
  authorization_details: JSON.stringify([{ type: "payment_initiation", ...payment }]),
});
if (started.status !== 200) {
  console.error("[agent] request refused:", started.body);
  process.exit(1);
}
console.log("[agent] approval requested; open the email at http://localhost:8025");

// 2. Poll until the user decides or the request expires.
let interval = started.body.interval;
let tokens;
for (;;) {
  await new Promise((r) => setTimeout(r, interval * 1000));
  const polled = await post("/oauth/token", {
    grant_type: "urn:openid:params:grant-type:ciba",
    auth_req_id: started.body.auth_req_id,
  });
  if (polled.status === 200) {
    tokens = polled.body;
    break;
  }
  const { error } = polled.body;
  if (error === "authorization_pending") continue;
  if (error === "slow_down") {
    interval += 5;
    continue;
  }
  console.error(`[agent] not approved: ${error}`);
  process.exit(1);
}
console.log("[agent] approved; token valid for", tokens.expires_in, "seconds");

async function pay(body) {
  const res = await fetch(PAYMENTS_API, {
    method: "POST",
    headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return `${res.status} ${await res.text()}`;
}

// 3. Make the approved payment.
console.log("[agent] the approved payment:", await pay(payment));

// 4. The same token cannot make a different payment, or the same one twice.
console.log("[agent] a different payment with the same token:", await pay({ ...payment, amount: 4000 }));
console.log("[agent] the approved payment again:", await pay(payment));

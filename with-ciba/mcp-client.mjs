// A minimal MCP client that supports URL-mode elicitation, standing in for an
// MCP host such as an IDE or chat app. It signs in as the user, calls the
// `pay` tool, and when the server asks it to show the approval link, prints
// the full URL and asks before treating it as opened (MCP requires explicit
// consent and never opening links automatically).
//
// A real host gets the user's token through the OAuth flow the MCP server's
// 401 points to (see with-mcp). For brevity this script signs in with the
// user's password and exchanges that token for one bound to the MCP server
// (RFC 8693 + RFC 8707), authenticating as the agent's client.

import readline from "node:readline/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema, ElicitationCompleteNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

const AUTHORIZER_URL = process.env.AUTHORIZER_URL || "http://localhost:8080";
const MCP_URL = process.env.MCP_URL || "http://localhost:4003/mcp";
const { USER_EMAIL, USER_PASSWORD, AGENT_CLIENT_ID, AGENT_CLIENT_SECRET } = process.env;
if (!USER_EMAIL || !USER_PASSWORD || !AGENT_CLIENT_ID || !AGENT_CLIENT_SECRET) {
  console.error("Set USER_EMAIL, USER_PASSWORD, AGENT_CLIENT_ID and AGENT_CLIENT_SECRET (see README).");
  process.exit(1);
}

async function gql(query, variables, headers = {}) {
  const res = await fetch(`${AUTHORIZER_URL}/graphql`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: AUTHORIZER_URL, ...headers },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json();
  if (body.errors) throw new Error(JSON.stringify(body.errors));
  return { data: body.data, cookies: res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
}

// 1. The user's token, bound to the MCP server.
const login = await gql(`mutation ($p: LoginRequest!) { login(params: $p) { access_token } }`, {
  p: { email: USER_EMAIL, password: USER_PASSWORD },
});
let userToken = login.data.login.access_token;
if (!userToken) {
  // MFA is offered by default; this walkthrough declines it.
  const skipped = await gql(
    `mutation ($p: SkipMfaSetupRequest!) { skip_mfa_setup(params: $p) { access_token } }`,
    { p: { email: USER_EMAIL } },
    { Cookie: login.cookies }
  );
  userToken = skipped.data.skip_mfa_setup.access_token;
}
const basic = "Basic " + Buffer.from(`${AGENT_CLIENT_ID}:${AGENT_CLIENT_SECRET}`).toString("base64");
async function token(form) {
  const res = await fetch(`${AUTHORIZER_URL}/oauth/token`, {
    method: "POST",
    headers: { Authorization: basic, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form),
  });
  const body = await res.json();
  if (!body.access_token) throw new Error(JSON.stringify(body));
  return body.access_token;
}
const exchanged = await token({
  grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
  subject_token: userToken,
  subject_token_type: "urn:ietf:params:oauth:token-type:access_token",
  actor_token: await token({ grant_type: "client_credentials" }),
  actor_token_type: "urn:ietf:params:oauth:token-type:access_token",
  resource: MCP_URL,
});

// 2. Connect, declaring URL-mode elicitation support.
const client = new Client({ name: "demo-host", version: "1.0.0" }, { capabilities: { elicitation: { url: {} } } });
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

client.setRequestHandler(ElicitRequestSchema, async (request) => {
  const { mode, message, url } = request.params;
  if (mode !== "url") return { action: "decline" };
  console.log(`\n[host] the payments server asks you to open a page:\n  ${message}\n  ${url}`);
  const yes = (await rl.question("[host] Open it? [y/N] ")).trim().toLowerCase() === "y";
  if (yes) console.log("[host] open the link above in your browser, sign in and decide");
  return { action: yes ? "accept" : "decline" };
});
client.setNotificationHandler(ElicitationCompleteNotificationSchema, () => {
  console.log("[host] the server says the approval page is done");
});

await client.connect(
  new StreamableHTTPClientTransport(new URL(MCP_URL), {
    requestInit: { headers: { Authorization: `Bearer ${exchanged}` } },
  })
);

// 3. Call the tool. Approval can take minutes, so allow up to 10.
const result = await client.callTool(
  { name: "pay", arguments: { amount: 40, currency: "USD", creditor: "Acme Corp" } },
  undefined,
  { timeout: 600_000 }
);
console.log(`\n[host] pay -> ${result.content[0].text}`);
rl.close();
await client.close();

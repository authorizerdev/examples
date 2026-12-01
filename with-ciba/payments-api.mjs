// A payments API that only moves money a user approved.
//
// It accepts an access token from an Authorizer CIBA approval and checks, in
// order: signature and issuer (JWKS), that the token is for THIS API (aud),
// that it is a human approval (ciba claim), which agent is acting (act.sub),
// and that the payment requested is exactly the one approved
// (authorization_details), and that this approval has not already been used.
// @authorizerdev/authorizer-js 4.2+ ships most of these checks as
// checkApprovedAction(); they are inlined here so you can read them.

import express from "express";
import { createRemoteJWKSet, jwtVerify } from "jose";

const PORT = Number(process.env.PORT || 4002);
const AUTHORIZER_URL = process.env.AUTHORIZER_URL || "http://localhost:8080";
const RESOURCE = process.env.RESOURCE || `http://localhost:${PORT}/payments`;
const AGENT_CLIENT_ID = process.env.AGENT_CLIENT_ID; // the agent you expect
if (!AGENT_CLIENT_ID) {
  console.error("Set AGENT_CLIENT_ID: the API only accepts approvals for that agent.");
  process.exit(1);
}

// An approval token is valid for 5 minutes. Remember which approvals were
// used (until they expire) so one approval pays once. Use a shared store such
// as Redis when you run more than one instance.
const usedApprovals = new Map(); // ciba.req -> exp
function alreadyUsed(req, exp) {
  const now = Math.floor(Date.now() / 1000);
  for (const [k, e] of usedApprovals) if (e < now) usedApprovals.delete(k);
  if (usedApprovals.has(req)) return true;
  usedApprovals.set(req, exp);
  return false;
}

const oidc = await (await fetch(`${AUTHORIZER_URL}/.well-known/openid-configuration`)).json();
const jwks = createRemoteJWKSet(new URL(oidc.jwks_uri));

const app = express();
app.use(express.json());

app.post("/payments", async (req, res) => {
  const auth = req.headers.authorization || "";
  if (!auth.startsWith("Bearer ")) return res.status(401).json({ error: "missing token" });

  let claims;
  try {
    ({ payload: claims } = await jwtVerify(auth.slice(7), jwks, {
      issuer: oidc.issuer,
      audience: RESOURCE, // a token approved for another API is refused
    }));
  } catch (err) {
    return res.status(401).json({ error: err.message });
  }

  if (!claims.ciba?.req) return res.status(403).json({ error: "not a human-approved token" });
  if (claims.act?.sub !== AGENT_CLIENT_ID) return res.status(403).json({ error: "unexpected agent" });

  // The payment must be the one the user saw and approved.
  const { amount, currency, creditor } = req.body;
  const approved = (claims.authorization_details || []).some(
    (d) =>
      d.type === "payment_initiation" &&
      d.amount === amount &&
      d.currency === currency &&
      d.creditor === creditor
  );
  if (!approved) return res.status(403).json({ error: "this payment was not approved" });
  if (alreadyUsed(claims.ciba.req, claims.exp))
    return res.status(409).json({ error: "this approval was already used" });

  console.log(`[payments-api] paying ${amount} ${currency} to ${creditor} for user ${claims.sub}, agent ${claims.act.sub}`);
  res.json({ status: "paid", amount, currency, creditor });
});

app.listen(PORT, () => console.log(`[payments-api] listening on ${RESOURCE}`));

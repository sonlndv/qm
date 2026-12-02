import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { deriveKey, open, readCookie } from "../src/session.ts";

const tenant = "00000000-0000-4000-8000-00000000000a";
const guest = "guest@gmail.test";
const secret = "joined-app-handoff-session-secret";
const claims = new Set<string>();
const core = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url!, "http://core.test");
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/v1/auth/broker/host-tenant")
      return void res.end(JSON.stringify(url.searchParams.get("host") === "alpha-app.apps.test" ? { tenant, app: true } : {}));
    if (url.pathname === "/v1/auth/broker/email-tenants") return void res.end(JSON.stringify({ tenants: [], shared: true }));
    if (url.pathname === "/v1/auth/broker/email-allowed") return void res.end(JSON.stringify({ allowed: true, appOnly: true }));
    if (url.pathname === "/v1/auth/broker/claim") {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      const id = (JSON.parse(raw) as { ids: string[] }).ids[0]!;
      const fresh = !claims.has(id);
      claims.add(id);
      return void res.end(JSON.stringify({ claimed: fresh ? id : null }));
    }
    return void res.end(JSON.stringify({ reachedApp: true }));
  })().catch(() => { res.statusCode = 500; res.end(); });
});
await new Promise<void>((resolve) => core.listen(0, "127.0.0.1", resolve));
const coreUrl = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
Object.assign(process.env, { CORE_API_URL: coreUrl, CORE_ORG_ID: "acme", CORE_SIGNING_SECRET: "joined-test-core-secret", PORTAL_IDENTITY_SECRET: "joined-test-identity-secret-0123456789" });
const { startHarness, hiddenRequestToken, linkFrom, CLIENT_ID, CLIENT_SECRET } = await import("../../auth/test/helpers.ts");
const auth = await startHarness({
  env: { AUTH_ISSUER: "http://portal.test/idp", AUTH_REDIRECT_URI: "http://portal.test/auth/callback" },
  emailAllowed: async (email, appTenant) => email === guest && appTenant === tenant,
});
Object.assign(process.env, {
  NODE_ENV: "test", PUBLIC_WEB_URL: "http://portal.test", PORTAL_APPS_DOMAIN: "apps.test",
  PORTAL_SESSION_SECRET: secret, PORTAL_IDENTITY_SECRET: "joined-test-identity-secret-0123456789",
  CORE_ORG_ID: "acme", CORE_SIGNING_SECRET: "joined-test-core-secret", CORE_API_URL: coreUrl,
  WEB_UI_UPSTREAM: coreUrl, AUTH_BROKER_UPSTREAM: auth.base, PORTAL_LOCAL_AUTH_BYPASS: "0", PORTAL_PLAYGROUND: "0",
  OIDC_ISSUER: "http://portal.test/idp", OIDC_AUTH_ENDPOINT: `${auth.base}/authorize`,
  OIDC_TOKEN_ENDPOINT: `${auth.base}/token`, OIDC_USERINFO_ENDPOINT: `${auth.base}/userinfo`,
  OIDC_JWKS_URI: `${auth.base}/.well-known/jwks.json`, OIDC_CLIENT_ID: CLIENT_ID,
  OIDC_CLIENT_SECRET: CLIENT_SECRET, OIDC_PRINCIPAL_CLAIM: "email", OIDC_ALLOWED_EMAILS: "", OIDC_ALLOWED_EMAIL_DOMAIN: "",
});
const { server } = await import("../src/index.ts");
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = (server.address() as AddressInfo).port;
test.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); await new Promise<void>((resolve) => core.close(() => resolve())); await auth.close(); });

function onHost(host: string, path: string, cookie = "") {
  return new Promise<{ status: number; location: string; cookies: string[]; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host, ...(cookie ? { cookie } : {}) } }, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += String(chunk); });
      res.on("end", () => resolve({ status: res.statusCode!, location: String(res.headers.location ?? ""), cookies: res.headers["set-cookie"] ?? [], body }));
    });
    req.on("error", reject);
    req.end();
  });
}
const pair = (cookies: string[], name: string) => cookies.find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))?.split(";")[0];

test("a non-member uses a captured email link through the actual portal and host-only handoff", async () => {
  const to = "http://alpha-app.apps.test/reports?tab=1";
  const start = await onHost("portal.test", `/auth/host?to=${encodeURIComponent(to)}`);
  const login = await onHost("portal.test", start.location);
  const tmp = pair(login.cookies, "portal_oidc_tmp")!;
  const authorize = await fetch(login.location);
  assert.equal(authorize.status, 200);
  const requestToken = hiddenRequestToken(await authorize.text());
  const sent = await fetch(`${auth.base}/authorize`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ request: requestToken, email: guest }) });
  assert.equal(sent.status, 200);
  await auth.settle();
  const token = new URLSearchParams(new URL(linkFrom(auth.mailer)).hash.slice(1)).get("token")!;
  const verify = await fetch(`${auth.base}/verify`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }), redirect: "manual" });
  assert.equal(verify.status, 302);
  const callback = new URL(verify.headers.get("location")!);
  const signedIn = await onHost("portal.test", callback.pathname + callback.search, tmp);
  assert.equal(signedIn.status, 302, signedIn.body);
  const portalCookie = pair(signedIn.cookies, "portal_session")!;
  assert.equal((await onHost("portal.test", "/", portalCookie)).status, 403);
  const startHandoff = await onHost("portal.test", signedIn.location, portalCookie);
  const handoff = new URL(startHandoff.location);
  assert.equal(handoff.hostname, "alpha-app.apps.test");
  const landed = await onHost(handoff.hostname, handoff.pathname + handoff.search);
  assert.equal(landed.status, 302);
  assert.equal(landed.location, "/reports?tab=1");
  const hostCookie = pair(landed.cookies, "portal_session")!;
  assert.doesNotMatch(landed.cookies.find((c) => c.startsWith("portal_session=") && !c.startsWith("portal_session=;"))!, /domain=/i);
  const session = open(readCookie(hostCookie, "portal_session"), deriveKey(secret, "portal.session.v1"));
  assert.equal(session?.sub, guest);
  assert.equal(session?.appOnly, true);
  const app = await onHost(handoff.hostname, landed.location, hostCookie);
  assert.equal(app.status, 200);
  assert.deepEqual(JSON.parse(app.body), { reachedApp: true });
  assert.equal(session?.t, tenant);
  assert.equal((await onHost(handoff.hostname, handoff.pathname + handoff.search)).status, 400);
});

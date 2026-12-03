import "./support/auto-fake-sprites.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer as createHttpServer, request } from "node:http";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { runInNewContext } from "node:vm";
import { Readable } from "node:stream";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import { orgScope } from "../src/config.ts";
import type { ScopeId } from "../src/types.ts";
import { resolveBranding } from "../src/resolution/branding.ts";
import { createWebShell, type WebReleases } from "../src/web/shell.ts";
import { buildApp, stopAtEnd } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";
import { personalScope } from "../src/types.ts";

function releaseFiles(files: Record<string, string | Buffer>): WebReleases {
  const read = (name: string) => (files[name] === undefined ? undefined : Buffer.from(files[name]));
  return {
    live: async () => "release-a1",
    async document(name) {
      const body = read(name);
      if (!body) throw new Error(`fixture release has no ${name}`);
      return body.toString("utf8");
    },
    async file(path, gzip) {
      const packed = gzip ? read(`${path}.gz`) : undefined;
      if (packed) return { body: Readable.from(packed), gzip: true };
      const plain = read(path);
      return plain ? { body: Readable.from(plain), gzip: false } : null;
    },
  };
}

const asset = `export const filler = ${JSON.stringify("x".repeat(50)).repeat(200)};\n`;
const release = releaseFiles({
  "index.html": readFileSync(new URL("../plugins/web-ui/index.html", import.meta.url), "utf8").replaceAll(
    "%BASE_URL%",
    "/",
  ),
  "shared.html": '<html><body><script id="shared-transcript" type="application/json">\n null\n</script></body></html>',
  "sw.js": buildSync({
    entryPoints: [fileURLToPath(new URL("../plugins/web-ui/src/sw.js", import.meta.url))],
    bundle: true,
    write: false,
  }).outputFiles[0]!.text,
  "assets/app-Aa1.js": asset,
  "assets/app-Aa1.js.gz": gzipSync(Buffer.from(asset)),
});
const env = {
  PORTAL_FAVICON_SVG: "",
  AUTH_BROKER_UPSTREAM: "https://broker.test",
  AUTH_BROKER_PREFIX: "/settings/idp",
  WEB_UI_ANALYTICS: JSON.stringify({ module: "https://cdn.example.com/a.js", connect: ["https://events.example.com"] }),
  SENTRY_BROWSER_DSN: "https://public@errors.example.com/1",
};
const config = testConfig({
  signingSecret: "web-shell-signing-secret-0123456789abcdef",
  publicWebUrl: "https://qm.test",
});
const built = stopAtEnd(buildApp(config));
const shell = createWebShell(
  { ...config, publicPort: 0, deployAppsDomain: "apps.example.com" },
  env,
  () => resolveBranding(built.config, orgScope() as ScopeId),
  release,
);
const core = createServer(built.app, {
  ...built,
  ...browserSessionDeps,
  web: { events: {} as never, me: { suggestedActivities: [] }, shell },
});
const front = createHttpServer((req, res) => void shell.serve(req, res));
await new Promise<void>((resolve) => core.listen(0, "127.0.0.1", resolve));
await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
after(() => Promise.all([core, front].map((s) => new Promise<void>((resolve) => s.close(() => resolve())))));
const coreBase = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;
const frontBase = `http://127.0.0.1:${(front.address() as AddressInfo).port}`;

function raw(path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>(
    (resolve, reject) => {
      request(`${frontBase}${path}`, { headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      })
        .on("error", reject)
        .end();
    },
  );
}

test("the app document carries the org's branding, the security headers and a CSP admitting configured origins", async () => {
  await built.config.setBranding(orgScope() as ScopeId, { accent: "#f0652f", mark: "Y", selfLabel: "Workshop" });
  for (const path of ["/", "/settings/keychain", "/index.html"]) {
    const page = await raw(path);
    assert.equal(page.status, 200, path);
    const html = page.body.toString();
    assert.ok(html.includes('rel="apple-touch-icon" href="/icon-180.png"'));
    assert.match(html, /--brand-accent:#f0652f/);
    assert.ok(html.includes('<meta name="brand-self-label" content="Workshop"'));
    assert.equal(page.headers["x-frame-options"], "SAMEORIGIN");
    assert.equal(page.headers["cache-control"], "no-cache");
    const csp = String(page.headers["content-security-policy"]);
    assert.match(csp, /script-src 'self' 'wasm-unsafe-eval' https:\/\/cdn\.example\.com/);
    assert.match(csp, /connect-src 'self' https:\/\/events\.example\.com https:\/\/errors\.example\.com/);
    assert.match(csp, /frame-ancestors 'self';/);
  }
  const manifest = JSON.parse((await raw("/manifest.webmanifest")).body.toString()) as {
    name: string;
    icons: unknown[];
  };
  assert.equal(manifest.name, "Workshop");
  assert.deepEqual(manifest.icons, [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ]);
});

test("the Apple home screen and manifest use the org icon", async (t) => {
  t.mock.property(env, "PORTAL_FAVICON_SVG", '<svg xmlns="http://www.w3.org/2000/svg"/>');
  t.mock.method(release, "document", async () => '<head><link rel="apple-touch-icon" href="/custom.png" /></head>');
  const manifest = JSON.parse((await raw("/manifest.webmanifest")).body.toString());
  assert.equal(manifest.icons[0].src, "/favicon.svg");
  assert.ok((await raw("/")).body.toString().includes('rel="apple-touch-icon" href="/favicon.svg"'));
});

test("the app document and signed-in API responses name the live web UI release", async () => {
  assert.match((await raw("/")).body.toString(), /<meta name="qm-release" content="release-a1" \/>/);
  const anonymous = await fetch(`${coreBase}/me`);
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get("x-qm-release"), null);
  const signedIn = await fetch(`${coreBase}/api/contexts`, { headers: { cookie: browserSessionCookie("alice") } });
  assert.equal(signedIn.headers.get("x-qm-release"), "release-a1");
});

test("each live release serves distinct worker bytes that browsers revalidate", async (t) => {
  const initial = await raw("/sw.js");
  assert.equal(initial.status, 200);
  assert.equal(initial.headers["cache-control"], "no-cache");
  assert.equal(initial.headers["content-type"], "text/javascript; charset=utf-8");
  t.mock.method(release, "live", async () => "release-b2");
  const updated = await raw("/sw.js");
  assert.equal(updated.status, 200);
  assert.ok(initial.body.includes("release-a1"));
  assert.ok(updated.body.includes("release-b2"));
  assert.notDeepEqual(initial.body, updated.body);
});

test("clicking a reply opens the canonical session URL", async (t) => {
  const openWindow = t.mock.fn();
  const clients = { matchAll: async () => [], openWindow };
  const self = Object.assign(new EventTarget(), { location: new URL(frontBase), clients });
  runInNewContext((await raw("/sw.js")).body.toString(), { self, URL });
  const handled = Promise.withResolvers<void>();
  self.dispatchEvent(
    Object.assign(new Event("notificationclick"), {
      notification: { tag: "a/b?", close() {} },
      waitUntil: handled.resolve,
    }),
  );
  await handled.promise;
  assert.deepEqual(
    openWindow.mock.calls.map(({ arguments: [url] }) => url),
    [frontBase + "/s/a%2Fb%3F"],
  );
});

async function offlineWorker(match: () => Promise<string>, networkError: Error) {
  const listeners = new EventTarget();
  runInNewContext((await raw("/sw.js")).body.toString(), {
    URL,
    self: Object.assign(listeners, { location: new URL(frontBase) }),
    fetch: () => Promise.reject(networkError),
    caches: { match },
    AggregateError,
  });
  return (path: string) => {
    let response: Promise<string> | undefined;
    listeners.dispatchEvent(
      Object.assign(new Event("fetch"), {
        request: { url: frontBase + path, method: "GET", mode: "navigate", headers: new Headers() },
        respondWith(result: Promise<string>) {
          response = result;
        },
      }),
    );
    return response;
  };
}

test("only app pages get the offline shell", async () => {
  const navigate = await offlineWorker(async () => "cached shell", new TypeError("offline"));
  const pages = ["/s/thread", "/%73/thread", "/personas/ada", "/bots/ada/manage", "/app/cal-1", "/settings/users"];
  const other = [
    "/c/thread",
    "/sessions/thread",
    "/projects/channel/C1",
    "/api/app-pins",
    "/d/calendar/",
    "/healthz",
    "/readyz",
    "/me",
    "/auth/login",
    "/share/internal/token",
    "/settings/idp/verify",
    "/%73ettings/idp/verify",
    "/s%2Fthread",
    "/settings/%ZZ",
    "/settings/%00",
    "/settings/%5c",
    "/icon-180.png",
  ];
  for (const path of [...pages, ...other]) {
    const isPage = pages.includes(path);
    assert.equal(await navigate(path), isPage ? "cached shell" : undefined, path);
    assert.equal((await raw(path)).headers["x-qm-release"], isPage ? "release-a1" : undefined, path);
  }
});

test("offline navigation preserves both the network and cache failures", async () => {
  const network = new Error("offline");
  const cache = new Error("cache unavailable");
  const navigate = await offlineWorker(() => Promise.reject(cache), network);
  await assert.rejects(
    navigate("/")!,
    (e) => e instanceof AggregateError && e.errors[0] === network && e.errors[1] === cache,
  );
});

test("app edit and share pages may be framed by their own app's subdomain only", async () => {
  for (const route of ["/app-edit", "/%61pp-share"]) {
    const framed = await raw(route + "?slug=notes");
    assert.equal(framed.status, 200);
    assert.equal(framed.headers["x-frame-options"], undefined);
    assert.ok(framed.headers["content-security-policy"]?.includes("frame-ancestors 'self' notes.apps.example.com;"));
  }
  for (const path of [
    "/app-edit?slug=evil.example.com%20x",
    "/app-edit?slug=notes&view=chats",
    "/app-share/nested?slug=notes",
  ]) {
    const restricted = await raw(path);
    assert.equal(restricted.headers["x-frame-options"], "SAMEORIGIN");
    assert.ok(restricted.headers["content-security-policy"]?.includes("frame-ancestors 'self';"));
  }
});

test("assets stream from their precompressed sibling or the raw file, and paths stay inside the release", async () => {
  const packed = await raw("/assets/app-Aa1.js", { "accept-encoding": "gzip" });
  assert.equal(packed.headers["content-encoding"], "gzip");
  assert.equal(packed.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(gunzipSync(packed.body).toString(), asset);
  const plain = await raw("/assets/app-Aa1.js");
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(plain.body.toString(), asset);
  assert.equal((await raw("/assets/missing.js")).status, 404);
  assert.equal((await raw("/assets/..%5c..%5cpackage.json")).status, 403);
  assert.equal((await raw("/x%ZZ.js")).status, 400);
  assert.equal((await raw("/x%00.js")).status, 404);
  assert.equal((await raw("/api/anything")).status, 404);
});

async function seedShare(token: string, audience: "internal" | "external"): Promise<void> {
  const session = await built.sessions.getOrCreateByThread(`web:alice:${token}`, "dm", personalScope("alice"));
  await built.sessions.addParticipant(session.id, "alice", "Share me");
  await built.sessionShares.putIfAbsent(token, {
    token,
    sessionId: session.id,
    audience,
    createdBy: "alice",
    createdAt: 1,
    messages: [
      { role: "assistant", text: '<script>alert("secret")</script></script><script src="/evil.js"></script>& $&' },
    ],
    files: [],
  });
}

test("share pages render the frozen snapshot from core for their audience only", async () => {
  await seedShare("11111111-1111-4111-8111-111111111111", "internal");
  await seedShare("22222222-2222-4222-8222-222222222222", "external");
  const internal = await fetch(`${coreBase}/share/internal/11111111-1111-4111-8111-111111111111`, {
    headers: { cookie: browserSessionCookie("bob") },
  });
  assert.equal(internal.status, 200, await internal.clone().text());
  const html = await internal.text();
  assert.ok(html.includes("\\u003cscript>"));
  assert.equal(html.includes('<script>alert("secret")</script>'), false);
  assert.equal(html.includes('<script src="/evil.js">'), false);
  const snapshot = html.match(/<script id="shared-transcript" type="application\/json">([\s\S]*?)<\/script>/);
  assert.deepEqual(JSON.parse(snapshot![1]!).messages, [
    { role: "assistant", text: '<script>alert("secret")</script></script><script src="/evil.js"></script>& $&' },
  ]);
  assert.equal(internal.headers.get("cache-control"), "no-store");
  assert.equal(internal.headers.get("referrer-policy"), "no-referrer");
  assert.equal(internal.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.match(internal.headers.get("content-security-policy")!, /default-src 'none'.*connect-src 'none'/);
  assert.equal((await fetch(`${coreBase}/share/internal/11111111-1111-4111-8111-111111111111`)).status, 401);
  const external = await fetch(`${coreBase}/share/external/22222222-2222-4222-8222-222222222222`);
  assert.equal(external.status, 200);
  assert.match(await external.text(), /shared-transcript/);
  const wrongAudience = await fetch(`${coreBase}/share/external/11111111-1111-4111-8111-111111111111`);
  assert.equal(wrongAudience.status, 404);
  assert.match(await wrongAudience.text(), /<script id="shared-transcript" type="application\/json">null<\/script>/);
  assert.equal(
    (await fetch(`${coreBase}/share/external/22222222-2222-4222-8222-222222222222/files/missing`)).status,
    404,
  );
});

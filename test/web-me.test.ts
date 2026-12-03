import "./support/auto-fake-sprites.ts";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes, randomUUID, createECDH } from "node:crypto";
import { DELIVERY_MAX_AGE_MS } from "../src/delivery/delivery-store.ts";
import { createPgPool } from "../src/persistence/pg-pool.ts";
import { createPostgresMap } from "../src/persistence/durable-map.ts";
import { createApnsPush, type ApnsDeviceRecord, type ApnsSender } from "../src/notifications/apns.ts";
import { createPostgresSessionStore } from "../src/sessions/postgres-session-store.ts";
import { REPLY_RECOVERY_INTERVAL_MS, watchReplyNotices } from "../src/notifications/reply-notifications.ts";
import { createMemoryEventBus } from "../src/util/event-bus.ts";
import type { SessionStateEvent } from "../src/runs/session-state-bus.ts";
import { createWebPush, openWebPush } from "../src/notifications/web-push.ts";
import { deriveConnectorKey } from "../src/connectors/connector-client-store.ts";
import { installCronQueue, poolBoss } from "../src/cron/job-queue.ts";
import { grantAppRole } from "../src/persistence/app-role-grants.ts";
import { settle } from "./support/settle.ts";
import { APP_ROLE, ownerUrl, testTenant } from "./support/test-tenant.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createServer } from "../src/api/server.ts";
import type { ServerDeps } from "../src/api/deps.ts";
import { webMeConfig } from "../src/api/routes/web-me.ts";
import { ADMIN_RESOURCES } from "../src/api/routes/admin-resources.ts";
import { orgId, orgScope } from "../src/config.ts";
import { scopeId, type ScopeId, personalScope } from "../src/types.ts";
import { buildApp, stopAtEnd } from "./support/build-app.ts";
import { testConfig } from "./support/test-config.ts";
import { browserImpersonationCookie, browserSessionCookie, browserSessionDeps } from "./support/browser-session.ts";

const config = testConfig({ signingSecret: "web-me-signing-secret-0123456789abcdef" });
const built = stopAtEnd(buildApp(config));
const activities = [{ id: "app", title: "Build a home", prompt: "Build a project tracker.", icon: "app" }];
const webMe = webMeConfig({
  WEB_UI_ANALYTICS: JSON.stringify({
    module: "https://cdn.example.com/analytics.js",
    connect: ["https://events.example.com"],
    options: { key: "public" },
  }),
  SENTRY_BROWSER_DSN: "https://public@sentry.example.com/1",
  SENTRY_RELEASE: "release-1",
  WEB_UI_SUGGESTED_ACTIVITIES: JSON.stringify(activities),
});

async function serve(deps: Partial<ServerDeps> = {}): Promise<string> {
  const server = createServer(built.app, {
    ...built,
    ...browserSessionDeps,
    web: { events: {} as never, me: webMe, shell: { release: async () => undefined } as never },
    suggestedActivities: undefined,
    ...deps,
  } as ServerDeps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const base = await serve();

async function me(cookie: string, at = base): Promise<Record<string, unknown>> {
  const response = await fetch(`${at}/me`, { headers: { cookie } });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as Record<string, unknown>;
}

test("/me describes the signed-in person, the company and the web app's settings, in the relay's shape", async () => {
  await built.app.setDirectoryWorkspace({
    workspaceUrl: "https://acme.slack.com",
    appIconUrl: "https://avatars.slack-edge.com/app_72.png",
  });
  await built.config.setBranding(orgScope() as ScopeId, { orgName: " Acme " });
  const body = await me(browserSessionCookie("bob@example.com", { name: " Bob " }));
  assert.deepEqual(body, {
    user: "bob@example.com",
    personalScope: personalScope("bob@example.com"),
    org: orgId(),
    companyName: "Acme",
    workspace: null,
    analytics: { module: "https://cdn.example.com/analytics.js", options: { key: "public" } },
    browserErrors: { dsn: "https://public@sentry.example.com/1", release: "release-1" },
    mode: "portal",
    slackWorkspaceUrl: "https://acme.slack.com",
    slackAppIconUrl: "https://avatars.slack-edge.com/app_72.png",
    chatSurfaces: [{ kind: "slack", label: "Slack" }],
    individualModelAuth: false,
    modelAuthConnected: false,
    impersonatedBy: null,
    displayName: "Bob",
    suggestedActivities: activities,
    permissions: [],
  });
  assert.equal((await fetch(`${base}/me`)).status, 401);
});

test("an impersonating admin sees the target's /me, marked as impersonated and without analytics or error reporting", async () => {
  const body = await me(
    `${browserSessionCookie("admin-alice", { name: "Admin" })}; ${browserImpersonationCookie("admin-alice", "carol@example.com")}`,
  );
  assert.equal(body.user, "carol@example.com");
  assert.equal(body.impersonatedBy, "admin-alice");
  assert.equal(body.displayName, null);
  assert.equal(body.analytics, undefined);
  assert.equal(body.browserErrors, undefined);
  assert.deepEqual(body.permissions, []);
  assert.deepEqual((await me(browserSessionCookie("admin-alice"))).permissions, ["admin"]);
});

test("an admin impersonating another admin gets no admin pages, since every admin route refuses impersonation", async () => {
  const cookie = `${browserSessionCookie("admin-alice")}; ${browserImpersonationCookie("admin-alice", "admin-bob")}`;
  const body = await me(cookie);
  assert.equal(body.user, "admin-bob");
  assert.deepEqual(body.permissions, []);
  assert.deepEqual((await me(browserSessionCookie("admin-bob"))).permissions, ["admin"]);
  assert.equal((await fetch(`${base}/api/admin/users`, { headers: { cookie } })).status, 403);
});

test("loops and inbox permissions follow the person's inbox_loops flag", async () => {
  const flag = (user: string, on: boolean) =>
    built.featureFlags.setEnabled("inbox_loops", scopeId("personal", user), on, "test");
  assert.deepEqual((await me(browserSessionCookie("alice@example.com"))).permissions, []);
  await flag("alice@example.com", true);
  assert.deepEqual((await me(browserSessionCookie("alice@example.com"))).permissions, ["loops", "inbox"]);
  assert.deepEqual((await me(browserSessionCookie("bob@example.com"))).permissions, []);
  await flag("alice@example.com", false);
});

test("with suggestion generation on, /me leaves the fallback suggestions to the generation request", async () => {
  const generating = await serve({ suggestedActivities: built.suggestedActivities ?? ({} as never) });
  const body = await me(browserSessionCookie("bob@example.com"), generating);
  assert.equal(body.suggestedActivitiesGeneration, true);
  assert.equal(body.suggestedActivities, undefined);
});

test("/me carries the activity seeds set on the organization, and a rejected write names the entry", async () => {
  const cookie = browserSessionCookie("bob@example.com");
  const before = await me(cookie);
  assert.equal("welcome" in before, false);
  assert.deepEqual(before.suggestedActivities, activities);
  const idea = { id: "crm", icon: "📇", title: "Track the harbor pilots", prompt: "Track the harbor pilots" };
  const seeds = {
    activities: [{ ...idea, source: "from your goals" }],
    apps: {
      gmail: [{ id: "g1", icon: "📥", title: "Find replies I owe", prompt: "Find replies I owe", replaces: "crm" }],
    },
  };
  const resource = ADMIN_RESOURCES.find((entry) => entry.id === "activity-seeds")!;
  const write = (body: unknown, scope: string = orgScope()) =>
    resource.apply({ body, deps: { config: built.config } } as never, { id: "admin" }, scope);
  assert.deepEqual(await write({ seeds }), { ok: true });
  const seeded = await me(cookie);
  assert.deepEqual(seeded.welcome, seeds);
  assert.deepEqual(seeded.suggestedActivities, seeds.activities);
  assert.match(
    JSON.stringify(await write({ seeds: { activities: [idea, { id: "bare", title: "No icon", prompt: "No icon" }] } })),
    /seeds\.activities\.1\.icon: /,
  );
  assert.match(
    JSON.stringify(await write({ seeds: { activities: [{ ...idea, replaces: "crm" }] } })),
    /activities\.0: .*replaces/,
  );
  assert.match(JSON.stringify(await write({ seeds }, personalScope("bob@example.com"))), /org-wide/);
  assert.deepEqual((await me(cookie)).welcome, seeds);
  assert.deepEqual(await write({ seeds: null }), { ok: true });
  assert.equal("welcome" in (await me(cookie)), false);
});

test("/me names another person in the directory as the teammate, skipping the asker, bots and guests", async () => {
  const cookie = browserSessionCookie("bob@example.com", { name: "Bob" });
  await built.directory.replace([
    { principalId: "bob@example.com", displayName: "Bob", type: "internal" },
    { principalId: "BOT", displayName: "Abe Bot", type: "internal", isBot: true },
    { principalId: "guest@example.com", displayName: "Ada Guest", type: "guest" },
  ]);
  assert.equal((await me(cookie)).teammate, undefined);
  await built.directory.replace([
    { principalId: "bob@example.com", displayName: "Bob", type: "internal" },
    { principalId: "zoe@example.com", displayName: "Zoe Park", type: "internal" },
    { principalId: "cy@example.com", displayName: " Cy Lin ", type: "internal" },
  ]);
  assert.equal((await me(cookie)).teammate, "Cy Lin");
  await built.directory.replace([]);
});

test("a replacement worker delivers after a crash and retires expired subscriptions", async (t) => {
  const pool = createPgPool(config.databaseUrl!);
  const key = deriveConnectorKey(config.connectorSecretKey!, "web-push");
  const calls: string[] = [];
  let active = 0;
  let peak = 0;
  const errors = t.mock.method(console, "error", () => {});
  const push = await openWebPush(pool, { ...config, publicWebUrl: "https://qm.test" });
  assert.ok(push);
  const worker = createWebPush(pool, key, "https://qm.test", async (url, request) => {
    assert.equal(new Headers(request?.headers).get("content-encoding"), "aes128gcm");
    const ttl = Number(new Headers(request?.headers).get("ttl"));
    assert.ok(ttl > 0 && ttl <= DELIVERY_MAX_AGE_MS / 1000);
    assert.ok(request?.body instanceof Uint8Array && request.body.byteLength <= 4096);
    calls.push(String(url));
    if (calls.length === 1) return new Response(null, { status: 503, headers: { "retry-after": "120" } });
    if (calls.length === 2) throw new TypeError("fetch failed");
    if (calls.length === 3) return new Response(null, { status: 503 });
    if (calls.length === 4) return new Response(null, { status: 201 });
    if (calls.length === 5) return new Response(`  BadJwtToken ${url}  `, { status: 403 });
    if (calls.length === 8) return new Response(null, { status: 429, headers: { "retry-after": "31536000" } });
    peak = Math.max(peak, ++active);
    await delay(100);
    active--;
    return new Response(null, { status: String(url).endsWith("missing") ? 404 : 410 });
  });
  const owner = createPgPool(ownerUrl(config.databaseUrl!).toString());
  const boss = poolBoss(() => owner, { migrate: false, supervise: false, schedule: false });
  try {
    const phones: string[] = [];
    let apnsOffline = false;
    const sender: ApnsSender = {
      async send(notification) {
        if (apnsOffline) throw new Error("APNs offline");
        phones.push(notification.deviceToken);
        return { notification, statusCode: 200, headers: {} };
      },
    };
    const apns = createApnsPush({
      devices: createPostgresMap<ApnsDeviceRecord>(pool, "apns_devices", ["principalId"]),
      key: { keyId: "KEY123", teamId: "TEAM456", privateKey: "unused" },
      senders: { development: sender, production: sender },
    });
    const at = await serve({ webPush: push });
    const both = await serve({ webPush: push, apns });
    const person = "push@example.com";
    const headers = {
      cookie: browserSessionCookie(person),
      origin: "https://qm.test",
      "content-type": "application/json",
    };
    const registerPhone = (token: string, cookie = headers.cookie) =>
      fetch(both + "/api/push/device", {
        method: "PUT",
        headers: { ...headers, cookie },
        body: JSON.stringify({ token, topic: "org.example.qm", environment: "production" }),
      });
    assert.deepEqual((await me(headers.cookie, both)).permissions, []);
    assert.equal((await registerPhone("aaaa")).status, 404);
    assert.deepEqual((await me(headers.cookie, at)).permissions, []);
    await built.featureFlags.setEnabled("web_notifications", scopeId("personal", person), true, "test");
    assert.deepEqual((await me(headers.cookie)).permissions, ["notifications"]);
    assert.deepEqual((await me(headers.cookie, at)).permissions, ["notifications", "web_push"]);
    assert.deepEqual((await me(headers.cookie, both)).permissions, ["notifications", "web_push", "push"]);
    assert.equal((await registerPhone("aaaa", browserSessionCookie("Push@example.com"))).status, 200);
    const [fromRoute, fromOtherCore] = await Promise.all([
      fetch(at + "/api/push/key", { headers }).then((r) => r.json()),
      createWebPush(pool, key, "https://qm.test").publicKey(testTenant),
    ]);
    assert.deepEqual(fromRoute, { publicKey: fromOtherCore });
    const endpoint = "https://push.example.com/device";
    const keys = {
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    };
    const status = async (cookie = headers.cookie, subscriptionKeys = keys) =>
      (
        await fetch(at + "/api/push/subscription/status", {
          method: "POST",
          headers: { ...headers, cookie },
          body: JSON.stringify({ endpoint, keys: subscriptionKeys }),
        })
      ).json();
    const register = await fetch(at + "/api/push/subscription", {
      headers,
      method: "POST",
      body: JSON.stringify({ person: "other", endpoint, keys }),
    });
    assert.equal(register.status, 200, await register.text());
    assert.deepEqual(await status(), { subscribed: true });
    assert.deepEqual(await status(browserSessionCookie("other")), { subscribed: false });
    for (const rotated of [
      { ...keys, auth: randomBytes(16).toString("base64url") },
      { ...keys, p256dh: fromOtherCore },
    ]) {
      assert.deepEqual(await status(headers.cookie, rotated), { subscribed: false });
    }
    const sessions = createPostgresSessionStore(config.databaseUrl!, { now: () => Date.now() - 365 * 86_400_000 });
    const session = await sessions.getOrCreateByThread("web:push:inbox", "dm", personalScope(person), undefined, "web");
    await sessions.addParticipant(session.id, person, "t".repeat(4000));
    await sessions.addParticipant(session.id, "other");
    await sessions.addParticipant(session.id, "desktop");
    const reply = async () =>
      sessions.appendDelivery(
        { sessionId: session.id, turnId: randomUUID() },
        { kind: "AgentMessage", text: "é".repeat(4000) },
      );
    await reply();
    await built.featureFlags.setEnabled("web_notifications", personalScope("other"), true, "test");
    await push.save(testTenant, "other", { endpoint: endpoint + "/other", keys });
    await built.featureFlags.setEnabled("web_notifications", personalScope("desktop"), true, "test");
    assert.equal((await registerPhone("dddd", browserSessionCookie("desktop"))).status, 200);
    const bus = createMemoryEventBus<SessionStateEvent>("test");
    const shown: string[] = [];
    bus.subscribe((event) => void shown.push(...(event.participants ?? [])));
    const liveClaims: Promise<void>[] = [];
    const notices = watchReplyNotices({
      sessions,
      bus: {
        ...bus,
        subscribe: (listener) =>
          bus.subscribe((event, tenant) => {
            const work = listener(event, tenant);
            if (work) liveClaims.push(work);
            return work;
          }),
      },
      notifiable: async () => [person, "desktop"],
      enqueuePush: push.enqueue,
      send: apns.send,
    });
    const recover = () => notices.recover(testTenant, async () => new Set());
    const live = () => {
      bus.emit({
        tenantId: testTenant.id,
        sessionId: session.id,
        threadRef: session.threadRef,
        state: "idle",
        at: Date.now(),
      });
      return Promise.all(liveClaims.splice(0));
    };
    await push.work(built.featureFlags);
    await recover();
    assert.deepEqual(shown, ["desktop"]);
    assert.deepEqual(phones, []);
    await live();
    await live();
    assert.deepEqual(phones.toSorted(), ["aaaa", "dddd"]);
    await installCronQueue(ownerUrl(config.databaseUrl!).toString());
    await grantAppRole(owner.q, APP_ROLE, "pgboss");
    await push.work(built.featureFlags);
    await push.stopWork();
    await sessions.claimReplyNotifications(testTenant, session.id, ["other"], push.enqueue);
    await built.featureFlags.setEnabled("web_notifications", personalScope("other"), false, "test");
    const claim = () => sessions.claimReplyNotifications(testTenant, session.id, [person], push.enqueue);
    await assert.rejects(
      sessions.claimReplyNotifications(testTenant, session.id, [person], async (client, claims) => {
        await push.enqueue(client, claims);
        throw new Error("roll back push jobs");
      }),
      { message: "roll back push jobs" },
    );
    await recover();
    assert.deepEqual(shown, ["desktop", person]);
    assert.deepEqual(await claim(), []);
    assert.deepEqual(phones.toSorted(), ["aaaa", "dddd"]);
    const fired = await sessions.getOrCreateByThread("web:push:fired", "dm", personalScope(person), undefined, "web", {
      fireAndForget: true,
    });
    await sessions.addParticipant(fired.id, person);
    await sessions.appendDelivery(
      { sessionId: fired.id, turnId: randomUUID() },
      { kind: "AgentMessage", text: "done" },
    );
    await sessions.claimReplyNotifications(testTenant, fired.id, [person], push.enqueue);
    await sessions.updateParticipantView(fired.id, person, { archived: true });
    await owner.q("INSERT INTO tenants DEFAULT VALUES");
    const pauseTenant = () =>
      owner.q(`UPDATE tenants SET settings = settings || '{"serving":false}' WHERE id = $1`, [testTenant.id]);
    await pauseTenant();
    await worker.open();
    await worker.work(built.featureFlags);
    const queue = "web-reply-push";
    await boss.start();
    const pending = () => boss.findJobs<{ deadline: number }>(queue, { queued: true });
    await settle(async () => {
      const jobs = await boss.findJobs(queue);
      return (
        jobs.every((job) => job.state === "completed" || job.state === "retry") &&
        jobs.some((job) => job.state === "retry")
      );
    });
    assert.equal((await boss.findJobs(queue, { data: { person: "other" } }))[0]?.state, "completed");
    assert.equal((await boss.findJobs(queue, { data: { sessionId: fired.id } }))[0]?.state, "completed");
    const [paused] = await pending();
    assert.ok(paused && paused.startAfter.getTime() > Date.now());
    assert.equal(paused.state, "retry");
    assert.ok(paused.startAfter.getTime() <= Date.now() + REPLY_RECOVERY_INTERVAL_MS);
    assert.deepEqual(calls, []);
    await owner.q("UPDATE tenants SET settings = settings - 'serving' WHERE id = $1", [testTenant.id]);
    const resumedAt = Date.now();
    await boss.update(queue, undefined, { id: paused.id, startAfter: new Date(resumedAt) });
    await settle(async () => (await pending()).some((job) => job.id !== paused.id));
    const [replacement] = await pending();
    assert.ok(replacement);
    assert.ok(replacement.startAfter.getTime() >= resumedAt + 120_000);
    assert.equal(replacement.data.deadline, paused.data.deadline);
    await worker.stopWork();
    await boss.update(queue, undefined, { id: replacement.id, startAfter: new Date() });
    const crashWorker = `
      import { PgBoss } from "pg-boss";
      const boss = new PgBoss({ connectionString: process.env.DATABASE_URL, migrate: false, schedule: false });
      await boss.start();
      const [job] = await boss.fetch("web-reply-push");
      if (!job) throw new Error("Expected a pending push");
      process.kill(process.pid, "SIGKILL");
    `;
    const crash = spawnSync(process.execPath, ["--input-type=module", "-e", crashWorker], {
      env: { ...process.env, DATABASE_URL: config.databaseUrl },
      encoding: "utf8",
    });
    assert.equal(crash.signal, "SIGKILL", crash.stderr);
    await owner.q("UPDATE pgboss.job SET started_on = now() - expire_seconds * interval '1 second' WHERE id = $1", [
      replacement.id,
    ]);
    await owner.q("UPDATE pgboss.queue SET monitor_on = NULL WHERE name = $1", [queue]);
    await boss.supervise(queue);
    await worker.work(built.featureFlags);
    await settle(async () => {
      for (const job of await pending()) await boss.update(queue, undefined, { id: job.id, startAfter: new Date() });
      return calls.length === 4;
    });
    assert.deepEqual(calls, Array(4).fill(endpoint));
    await worker.stopWork();
    await reply();
    await claim();
    await reply();
    apnsOffline = true;
    await live();
    assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).includes("APNs offline")));
    assert.deepEqual(shown.sort(), ["desktop", "desktop", person, person]);
    await worker.work(built.featureFlags);
    await settle(async () => errors.mock.calls.some((c) => String(c.arguments[0]).includes("BadJwtToken")));
    const error = String(errors.mock.calls.at(-1)?.arguments[0]);
    assert.ok(error.includes("https://push.example.com responded with HTTP 403 BadJwtToken [redacted]"), error);
    assert.ok(!error.includes("/device"));
    const missing = "https://push.example.com/missing";
    await push.save(testTenant, person, { endpoint: missing, keys });
    await reply();
    await claim();
    await settle(
      async () =>
        !(await push.registered(testTenant, person, { endpoint, keys })) &&
        !(await push.registered(testTenant, person, { endpoint: missing, keys })),
    );
    assert.deepEqual(await status(), { subscribed: false });
    assert.equal(peak, 2);
    assert.deepEqual(calls.sort(), [...Array(6).fill(endpoint), missing]);
    await push.save(testTenant, person, { endpoint, keys });
    await reply();
    await claim();
    const expired = () => errors.mock.calls.some((c) => String(c.arguments[0]).includes("push expired undelivered"));
    await settle(async () => expired());
    assert.ok(expired());
    assert.deepEqual(await pending(), []);
    await worker.stopWork();
    await pauseTenant();
    await reply();
    await claim();
    const clock = Date.now.bind(Date);
    t.mock.method(Date, "now", () => clock() + DELIVERY_MAX_AGE_MS);
    await worker.work(built.featureFlags);
    const pausedExpiry = () =>
      errors.mock.calls.some((c) => String(c.arguments[0]).includes(`tenant=${testTenant.id} paused=true`));
    await settle(async () => pausedExpiry());
    assert.ok(pausedExpiry());
    assert.equal(calls.length, 8);
  } finally {
    await Promise.all([push.close(), worker.close(), boss.stop()]);
    await Promise.all([pool.close(), owner.close()]);
  }
});

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import WebSocket, { createWebSocketStream } from "ws";
import { createServer } from "../src/api/server.ts";
import { mintCapabilityToken, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { LINUX_DESKTOP_ENTRYPOINT } from "../src/deploy/linux-desktop.ts";
import { personalScope } from "../src/types.ts";
import { startFrontDoor } from "../src/web/front-door.ts";
import { createWebShell } from "../src/web/shell.ts";
import { freePort } from "./dev/lib/proc.ts";
import { buildApp } from "../test/support/build-app.ts";
import { testConfig } from "../test/support/test-config.ts";
import { browserSessionCookie, browserSessionDeps } from "../test/support/browser-session.ts";

async function openRfb(url, cookie, origin) {
  const ws = new WebSocket(url, "binary", { headers: { cookie, origin } });
  const rfb = createWebSocketStream(ws);
  async function read(n) {
    let data;
    while ((data = rfb.read(n)) === null) await once(rfb, "readable");
    return data;
  }
  const version = await read(12);
  assert.equal(version.toString(), "RFB 003.008\n");
  assert.equal(ws.protocol, "binary");
  rfb.write(version);
  const types = await read((await read(1))[0]);
  assert.ok(types.includes(1));
  rfb.write(Buffer.from([1]));
  assert.equal((await read(4)).readUInt32BE(), 0);
  rfb.write(Buffer.from([1]));
  const init = await read(24);
  assert.ok(init.readUInt16BE() > 0);
  await read(init.readUInt32BE(20));
  return {
    type(text) {
      for (const char of text) {
        for (const down of [1, 0]) {
          const event = Buffer.from([4, down, 0, 0, 0, 0, 0, 0]);
          event.writeUInt32BE(char === "\n" ? 0xff0d : char.codePointAt(0), 4);
          rfb.write(event);
        }
      }
    },
    async close() {
      const closed = once(ws, "close");
      ws.close();
      await closed;
    },
  };
}

async function refusedUpgrade(url, headers) {
  const ws = new WebSocket(url, "binary", { headers });
  try {
    await once(ws, "open");
    assert.fail("unexpected desktop control");
  } catch (error) {
    const match = /Unexpected server response: (\d+)/.exec(error.message);
    if (!match) throw error;
    return Number(match[1]);
  } finally {
    ws.terminate();
  }
}

async function see(label, capture, pattern) {
  const until = Date.now() + 120000;
  let text = "";
  while (Date.now() < until) {
    const image = await capture();
    writeFileSync(join(process.env.QM_DESKTOP_SMOKE_OUTPUT, label), image);
    text = execFileSync("tesseract", ["stdin", "stdout", "--psm", "11"], {
      input: image,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    });
    if (pattern.test(text)) return;
    await sleep(750);
  }
  assert.match(text, pattern, label);
}

test("the chat owner previews, controls and releases one persistent Linux guest without an Apps domain", async (t) => {
  const [port, publicPort] = await Promise.all([freePort(), freePort()]);
  const origin = `http://127.0.0.1:${publicPort}`;
  const signingSecret = randomBytes(32).toString("hex");
  const capabilitySecret = randomBytes(32).toString("hex");
  const owner = "qa-owner",
    alias = "sso:synthetic-desktop-owner",
    other = "qa-unrelated";
  const threadRef = `web:${owner}:desktop`;
  Object.assign(process.env, {
    CORE_SIGNING_SECRET: signingSecret,
    PORTAL_SESSION_SECRET: browserSessionDeps.portalSession.secret,
    PUBLIC_WEB_URL: origin,
    PORTAL_APPS_DOMAIN: "",
    PORTAL_LOCAL_AUTH_BYPASS: "0",
  });
  const config = testConfig({
    port,
    publicPort,
    publicWebUrl: origin,
    signingSecret,
    capabilitySecret,
    deployProvider: "docker",
  });
  const built = buildApp(config);
  const core = createServer(built.app, { ...built, ...browserSessionDeps, portalUrl: origin });
  core.listen(port, "127.0.0.1");
  await once(core, "listening");
  const front = await startFrontDoor(
    config,
    process.env,
    core,
    createWebShell(config, process.env, async () => ({})),
  );
  t.after(() => {
    front.close();
    core.close();
  });
  await built.principalLinks.link({
    principalId: alias,
    canonicalId: owner,
    evidence: "Synthetic QA",
    linkedBy: "test",
  });
  const session = await built.sessions.getOrCreateByThread(threadRef, "dm", personalScope(owner), undefined, "web");
  await built.sessions.addParticipant(session.id, owner);
  const cookie = browserSessionCookie(alias);
  const listing = `/api/sessions/${session.id}/computer/desktop`;
  const get = (path, headers = { cookie }) => fetch(origin + path, { headers });
  assert.deepEqual(await (await get(listing)).json(), { targets: [] });
  const published = await built.app.deploy({
    ownerScopeId: personalScope(owner),
    createdInScope: personalScope(owner),
    createdBy: owner,
    name: "desk",
    entrypoint: LINUX_DESKTOP_ENTRYPOINT,
    files: [{ path: "desktop", data: Buffer.from("desktop") }],
  });
  t.after(async () => {
    await built.app.archiveApp(published.id);
    execFileSync("docker", ["volume", "rm", `agent-deploy-${published.id.slice(0, 12)}-data`]);
  });
  const { targets } = await (await get(listing)).json();
  assert.deepEqual(targets, [
    {
      id: published.id,
      label: "desk",
      previewUrl: `${listing}/${published.id}/preview`,
      controlUrl: `${listing}/${published.id}/control`,
    },
  ]);
  const [{ previewUrl, controlUrl }] = targets;
  const control = new URL(controlUrl, origin);
  control.protocol = "ws:";
  for (const path of [listing, previewUrl]) {
    assert.equal((await get(path, {})).status, 401);
    assert.equal((await get(path, { cookie: browserSessionCookie(other) })).status, 404);
    assert.equal((await get(path, { cookie: browserSessionCookie(owner, { org: "other-org" }) })).status, 401);
    assert.equal((await get(path, { cookie: browserSessionCookie(owner, { appOnly: true }) })).status, 403);
    assert.equal((await get(path, { cookie, origin: "https://other.test" })).status, 403);
  }
  assert.equal(await refusedUpgrade(control, { origin }), 401);
  assert.equal(await refusedUpgrade(control, { cookie: browserSessionCookie(other), origin }), 404);
  assert.equal(await refusedUpgrade(control, { cookie: browserSessionCookie(owner, { appOnly: true }), origin }), 403);
  assert.equal(await refusedUpgrade(control, { cookie, origin: "https://other.test" }), 403);
  assert.equal(
    await refusedUpgrade(control, { cookie: browserSessionCookie(owner, { org: "other-org" }), origin }),
    401,
  );
  assert.equal(await refusedUpgrade(control, { cookie }), 403);
  assert.equal((await get(previewUrl.replace(published.id, randomUUID()))).status, 404);
  const actor = { id: owner, type: "internal" };
  const request = {
    actor,
    conversation: { kind: "dm", threadRef, audience: [actor] },
    origin: { kind: "human" },
    surface: "web",
    text: "Use my Linux desktop.",
  };
  const { run } = await built.runs.enqueue({ sessionId: threadRef, request });
  const active = await built.runs.claimById(run.id, "desktop-smoke", 600000);
  const claims = {
    actorId: alias,
    scopeId: personalScope(owner),
    sessionId: session.id,
    threadRef,
    runId: run.id,
    runLeaseToken: active.leaseToken,
    runAttempt: active.attempts,
    personAuthority: true,
    internalAudience: true,
    surface: "web",
    origin: "conversation",
    aud: CONTROL_PLANE_AUD,
    exp: Date.now() + 600000,
  };
  const post = async (body, extra = {}) =>
    fetch(`http://127.0.0.1:${port}/v1/apps/${published.id}/linux-desktop`, {
      method: "POST",
      headers: {
        "x-agent-capability": await mintCapabilityToken({ ...claims, ...extra }, capabilitySecret),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  for (const extra of [
    { botActor: true },
    { personAuthority: false },
    { ephemeral: true },
    { sessionId: randomUUID() },
    { origin: "cron" },
    { scopeId: "channel:qa" },
    { runLeaseToken: "stale" },
    { runAttempt: active.attempts + 1 },
    { actorId: other, scopeId: personalScope(other) },
  ])
    assert.equal((await post({ action: "screen" }, extra)).status, 403);
  assert.equal((await post({ action: "keys", chords: Array(129).fill(["a"]) })).status, 400);
  await built.sessions.addParticipant(session.id, other);
  assert.equal((await get(listing)).status, 404);
  assert.equal((await get(previewUrl)).status, 404);
  assert.equal(await refusedUpgrade(control, { cookie, origin }), 404);
  assert.equal((await post({ action: "screen" })).status, 403);
  await built.sessions.removeParticipant(session.id, other);
  async function screen() {
    const res = await get(previewUrl);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "image/jpeg");
    assert.equal(res.headers.get("cache-control"), "no-store");
    const frame = Buffer.from(await res.arrayBuffer());
    assert.equal(frame.readUInt16BE(), 0xffd8);
    return frame;
  }
  await see("01-owner-preview.jpg", screen, /Alpine Linux desktop/i);
  assert.equal((await post({ action: "key", keys: ["shift"] })).status, 200);
  const viewer = await openRfb(control, cookie, origin);
  try {
    assert.equal(await refusedUpgrade(control, { cookie, origin }), 409);
    for (const input of [
      { action: "key", keys: ["ret"] },
      { action: "keys", chords: [["a"]] },
      { action: "pointer", x: 0, y: 0, click: true },
    ])
      assert.equal((await post(input)).status, 409);
    viewer.type("mousepad /root/handoff.txt\n");
    await see("02-editor.jpg", screen, /Document\s+Help/i);
  } finally {
    await viewer.close();
  }
  const env = {
    ...process.env,
    AGENT_API_URL: `http://127.0.0.1:${port}`,
    AGENT_API_TOKEN: await mintCapabilityToken(claims, capabilitySecret),
  };
  for (const args of [
    ["type", "shared guest proof"],
    ["key", "ctrl", "s"],
  ])
    await promisify(execFile)("python3", ["skills-seed/linux-desktop/control.py", published.id, ...args], { env });
  await see("03-agent-edit.jpg", screen, /shared guest proof/i);
  await built.app.archiveApp(published.id);
  assert.deepEqual(await (await get(listing)).json(), { targets: [] });
  await built.app.restoreApp(published.id, owner);
  await see("04-restarted.jpg", screen, /Alpine Linux desktop/i);
  const again = await openRfb(control, cookie, origin);
  try {
    again.type("mousepad /root/handoff.txt\n");
    await see("05-persisted.jpg", screen, /shared guest proof/i);
  } finally {
    await again.close();
  }
  assert.ok(await built.runs.complete(run.id, active.leaseToken, { status: "ok" }));
  assert.equal((await post({ action: "key", keys: ["ret"] })).status, 403);
  const wake = await built.runs.enqueue({
    sessionId: threadRef,
    request: { ...request, sessionSenderId: "other-session" },
  });
  const live = await built.runs.claimById(wake.run.id, "desktop-smoke", 60000);
  assert.ok(live);
  assert.equal(
    (await post({ action: "screen" }, { runId: live.id, runAttempt: live.attempts, runLeaseToken: live.leaseToken }))
      .status,
    403,
  );
});

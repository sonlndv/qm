import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { request } from "node:http";
import { createServer as tlsServer } from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { createServer } from "../src/api/server.ts";
import { mintCapabilityToken, CONTROL_PLANE_AUD } from "../src/auth/capability-token.ts";
import { LINUX_DESKTOP_ENTRYPOINT } from "../src/deploy/linux-desktop.ts";
import { personalScope } from "../src/types.ts";
import { buildApp, testCore } from "../test/support/build-app.ts";
import { testConfig } from "../test/support/test-config.ts";
import { browserSessionCookie, browserSessionDeps } from "../test/support/browser-session.ts";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

async function browser(t, host, port) {
  const driver = spawn("chromedriver", ["--port=0"], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => driver.kill());
  let startup = "";
  for await (const chunk of driver.stdout) {
    startup += chunk;
    if (/started successfully on port (\d+)/.test(startup)) break;
  }
  const endpoint = `http://127.0.0.1:${startup.match(/started successfully on port (\d+)/)[1]}`;
  async function webdriver(method, path, data) {
    const r = await fetch(endpoint + path, {
      method,
      headers: { "content-type": "application/json" },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    const { value } = await r.json();
    if (!r.ok) throw Error(value.message);
    return value;
  }
  const session = await webdriver("POST", "/session", {
    capabilities: {
      alwaysMatch: {
        browserName: "chrome",
        acceptInsecureCerts: true,
        "goog:loggingPrefs": { browser: "SEVERE" },
        "goog:chromeOptions": {
          binary: execFileSync("which", ["chromium"], { encoding: "utf8" }).trim(),
          args: [
            "--headless=new",
            "--disable-gpu",
            "--disable-background-networking",
            "--no-first-run",
            "--no-proxy-server",
            "--window-size=1200,900",
            `--host-resolver-rules=MAP ${host} 127.0.0.1:${port}`,
          ],
        },
      },
    },
  });
  const base = `/session/${session.sessionId}`;
  const post = (path, data) => webdriver("POST", base + path, data);
  const key = (value, type) => ({ type, value });
  return {
    close: () => webdriver("DELETE", base),
    errors: () => post("/se/log", { type: "browser" }),
    diagnostics: () =>
      post("/execute/sync", {
        script:
          "return { title: document.title, state: document.documentElement.className, body: document.body.innerText.slice(0, 300) }",
        args: [],
      }),
    async open(owner) {
      const cookie = browserSessionCookie(owner).split("=")[1];
      await post("/goog/cdp/execute", {
        cmd: "Network.setCookie",
        params: { name: "portal_session", value: cookie, url: `https://${host}/`, secure: true, httpOnly: true },
      });
      const page = { url: `https://${host}/vnc.html?__qm_no_shell=1&autoconnect=true&resize=scale&path=websockify` };
      await post("/url", page);
      const deadline = Date.now() + 30000;
      while ((await this.diagnostics()).state.includes("noVNC_loading")) {
        assert.ok(Date.now() < deadline, "noVNC modules did not initialize");
        const errors = await this.errors();
        if (errors.some(({ message }) => message.includes("ERR_NETWORK_CHANGED"))) await post("/url", page);
        else if (errors.length) assert.fail(JSON.stringify(errors));
        else await sleep(250);
      }
    },
    async type(text) {
      await post("/actions", {
        actions: [
          { type: "key", id: "keyboard", actions: [...text].flatMap((c) => [key(c, "keyDown"), key(c, "keyUp")]) },
        ],
      });
    },
    screenshot: async () => Buffer.from(await webdriver("GET", base + "/screenshot"), "base64"),
    canvas: () =>
      post("/execute/sync", {
        script:
          "const c=document.querySelector('#noVNC_container canvas'); if(!c)return false; c.focus(); return !!c.width",
        args: [],
      }),
  };
}

async function see(label, capture, pattern, evidence) {
  const until = Date.now() + 120000;
  let text = "";
  while (Date.now() < until) {
    const image = await capture();
    writeFileSync(join(evidence, label), image);
    text = execFileSync("tesseract", ["stdin", "stdout", "--psm", "11"], {
      input: image,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
    });
    if (pattern.test(text)) return;
    await sleep(1000);
  }
  assert.match(text, pattern, label);
}

function viewerStatus(port, host, cookie) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/websockify",
        headers: {
          host,
          origin: `https://${host}`,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": randomBytes(16).toString("base64"),
          ...(cookie ? { cookie } : {}),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("error", reject).end();
  });
}

test("owner and agent edit one Linux guest across an app restart", async (t) => {
  const evidence = process.env.QM_DESKTOP_SMOKE_OUTPUT;
  console.log(`Synthetic review captures: ${evidence}`);
  const secret = randomBytes(32).toString("hex");
  const owner = "qa-owner",
    alias = "sso:synthetic-desktop-owner",
    threadRef = `web:${owner}:desktop`,
    host = "desk.apps.example.test";
  const built = buildApp(
    testConfig({
      signingSecret: secret,
      capabilitySecret: secret,
      deployProvider: "docker",
      apiBaseUrl: "http://core.example.test",
      deployAppsDomain: "apps.example.test",
    }),
  );
  await built.principalLinks.link({
    principalId: alias,
    canonicalId: owner,
    evidence: "Synthetic QA",
    linkedBy: "test",
  });
  const core = createServer(built.app, {
    ...testCore(built),
    signingSecret: secret,
    capabilitySecret: secret,
    deployAppsDomain: "apps.example.test",
    deployGateSecret: secret,
    deployAppsSessionSecret: browserSessionDeps.portalSession.secret,
    deployAppsLoginUrl: "https://portal.example.test",
  });
  const port = await listen(core);
  t.after(() => core.close());
  const published = await built.app.deploy({
    ownerScopeId: personalScope(owner),
    createdBy: owner,
    name: "desk",
    entrypoint: LINUX_DESKTOP_ENTRYPOINT,
    files: [{ path: "control.py", data: readFileSync("skills-seed/linux-desktop/control.py") }],
  });
  const name = `agent-deploy-${published.id.slice(0, 12)}`;
  t.after(async () => {
    await built.app.archiveApp(published.id);
    execFileSync("docker", ["volume", "rm", `${name}-data`]);
  });
  const actor = { id: owner, type: "internal" };
  const { run } = await built.runs.enqueue({
    sessionId: threadRef,
    request: {
      actor,
      conversation: { kind: "dm", threadRef, audience: [actor] },
      origin: { kind: "human" },
      surface: "web",
      text: "Use my Linux desktop.",
    },
  });
  const active = await built.runs.claimById(run.id, "desktop-smoke", 600000);
  const claims = {
    actorId: alias,
    scopeId: personalScope(owner),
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
        "x-agent-capability": await mintCapabilityToken({ ...claims, ...extra }, secret),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  async function agent(body) {
    const r = await post(body);
    if (!r.ok) throw Error(`agent ${r.status}: ${await r.text()}`);
    return Buffer.from(await r.arrayBuffer());
  }
  assert.equal(await viewerStatus(port, host, null), 401);
  assert.equal(await viewerStatus(port, host, browserSessionCookie("qa-unrelated")), 403);
  assert.equal(await viewerStatus(port, host, browserSessionCookie(owner, { appOnly: true })), 403);
  for (const extra of [
    { botActor: true },
    { personAuthority: false },
    { origin: "cron" },
    { scopeId: "channel:qa" },
    { runLeaseToken: "stale" },
    { actorId: "qa-unrelated", scopeId: personalScope("qa-unrelated") },
  ])
    assert.equal((await post({ action: "screen" }, extra)).status, 403);
  console.log("Anonymous/unrelated viewer upgrades and non-owner-turn agent requests refused.");
  const tlsDir = mkdtempSync(join(tmpdir(), "qm-linux-desktop-tls-"));
  t.after(() => rmSync(tlsDir, { recursive: true, force: true }));
  const key = join(tlsDir, "key"),
    cert = join(tlsDir, "cert");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      `/CN=${host}`,
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const tls = tlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (s) => {
    const up = connect(port, "127.0.0.1");
    up.on("error", () => s.destroy());
    s.on("error", () => up.destroy());
    s.pipe(up).pipe(s);
    s.on("close", () => up.destroy());
  });
  const b = await browser(t, host, await listen(tls));
  try {
    await b.open(alias);
    await see("01-owner.png", b.screenshot, /Alpine Linux desktop/i, evidence);
    assert.ok(await b.canvas());
    await b.type("mousepad /root/handoff.txt\uE007");
    const screen = () => agent({ action: "screen" });
    await see("02-editor.jpg", screen, /Document\s+Help/i, evidence);
    const env = {
      ...process.env,
      AGENT_API_URL: `http://127.0.0.1:${port}`,
      AGENT_API_TOKEN: await mintCapabilityToken(claims, secret),
    };
    for (const input of [
      ["type", "shared guest proof"],
      ["key", "ctrl", "s"],
    ]) {
      const proc = spawn("python3", ["skills-seed/linux-desktop/control.py", published.id, ...input], {
        env,
        stdio: "inherit",
      });
      assert.equal(await new Promise((resolve, reject) => proc.once("error", reject).once("close", resolve)), 0);
    }
    await see("03-human-after-agent-input.png", b.screenshot, /shared guest proof/i, evidence);
    await built.app.archiveApp(published.id);
    await built.app.restoreApp(published.id, owner);
    await b.open(owner);
    await see("04-restarted.png", b.screenshot, /Alpine Linux desktop/i, evidence);
    assert.ok(await b.canvas());
    const [checksum, bytes] = execFileSync("cksum", { input: "shared guest proof", encoding: "utf8" })
      .trim()
      .split(/\s+/);
    await b.type("cksum /root/handoff.txt\uE007");
    await see("05-guest-file-checksum.jpg", screen, new RegExp(`${checksum}\\s+${bytes}\\b`), evidence);
    await b.type("mousepad /root/handoff.txt\uE007");
    await see("06-persisted.jpg", screen, /Document\s+Help/i, evidence);
    console.log(
      "Human opened Mousepad through noVNC. Agent typed and saved. The file reopened after replacing the app container and rebooting Linux.",
    );
  } catch (error) {
    console.error("Synthetic browser state:", await b.diagnostics());
    console.error("Synthetic browser errors:", await b.errors());
    writeFileSync(join(evidence, "diagnostic-guest.jpg"), await agent({ action: "screen" }));
    throw error;
  } finally {
    await b.close();
    tls.close();
  }
});

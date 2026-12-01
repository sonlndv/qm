import test from "node:test";
import assert from "node:assert/strict";
import { createServer as http, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { createServer } from "../src/api/server.ts";
import { verifyCapabilityToken } from "../src/auth/capability-token.ts";
import { buildEgressAuthzServer } from "../src/egress-authz-main.ts";
import { testConfig, TEST_CAPABILITY_SECRET } from "./support/test-config.ts";
import { buildApp } from "./support/build-app.ts";
import { personalScope } from "../src/types.ts";
import { personUserId } from "../src/directory/person-refs.ts";
import { signedHeaders, withSourceAuthNonce } from "../plugins/chassis/src/core-client.ts";
import type { LocalBrowserOwner } from "../plugins/chassis/src/local-browser.ts";
import { createCanonicalResolver } from "../plugins/portal/src/canonical.ts";
import { TEST_TENANT } from "./support/test-tenant-id.ts";
import { openSession, readCookie, seal } from "../plugins/portal/src/session.ts";
import { localBrowserViewer } from "../plugins/portal/src/local-browser.ts";
import { responseOnSocket, type UpgradeTarget } from "../plugins/chassis/src/websocket-relay.ts";

const python = process.env.QM_BROWSER_QA_PYTHON;

test(
  "local Browser Use yields the same tab to its signed-in owner and resumes after a PNG submission",
  { skip: !python, timeout: 110000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "qm-lbu-"));
    const localBrowser = { socketDir: dir, viewerAssets: process.env.QM_NOVNC_DIR ?? "/usr/share/novnc" };
    const listen = async (s: Server) => {
      s.listen(0, "127.0.0.1");
      await once(s, "listening");
      t.after(() => {
        s.closeAllConnections();
        s.close();
      });
      return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
    };
    const key = randomBytes(32);
    const cookie = (sub: string) =>
      seal(
        {
          k: "session",
          sub,
          org: "qa",
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 300,
        },
        key,
      );
    const signingSecret = "local-qa-ingress".repeat(3);
    const canonical = createCanonicalResolver(async (sub) => {
      const path = withSourceAuthNonce(`/v1/principals/${encodeURIComponent(sub)}/canonical`, signingSecret);
      const response = await fetch(base + path, { headers: signedHeaders(signingSecret, "GET", path) });
      assert.equal(response.status, 200);
      const body = (await response.json()) as { canonicalId: string; browserOwner: LocalBrowserOwner };
      return { id: body.canonicalId, browserOwner: body.browserOwner };
    });
    const view = async (req: IncomingMessage, res: ServerResponse, up?: UpgradeTarget) => {
      const s = openSession(readCookie(req.headers.cookie, "portal_session"), key, Date.now(), "qa");
      const person = s && (await canonical(s.sub));
      return localBrowserViewer(
        localBrowser,
        req,
        res,
        new URL(req.url!, portal),
        portal,
        person && "browserOwner" in person ? person.browserOwner : undefined,
        up,
      );
    };
    const viewer = http((req, res) => void view(req, res));
    viewer.on("upgrade", (req, socket, head) => {
      const res = responseOnSocket(req, socket);
      if (res) void view(req, res, { socket, head });
    });
    const portal = await listen(viewer);
    const model = "claude-opus-5";
    let expected = "",
      step = 0,
      loads = 0,
      record = "";
    const modelEndpoint = await listen(
      http(async (req, res) => {
        if (req.method === "GET") return void res.end(JSON.stringify({ data: [{ id: "anthropic/" + model }] }));
        let raw = "";
        for await (const c of req) raw += c;
        const { messages, tools } = JSON.parse(raw);
        const state = (messages.at(-1)?.content ?? [])
          .filter((v: { type: string }) => v.type === "text")
          .map((v: { text: string }) => v.text)
          .join("\n");
        const index = (id: string) =>
          Number(state.match(new RegExp("(?:\\[|\\b)(\\d+)\\]<[^\\n]*id=" + id + "\\b"))?.[1]);
        const first = index("agent"),
          file = index("png"),
          next = index("next");
        let action;
        if (expected && state.includes(expected)) {
          action = [{ done: { text: expected, success: true } }];
        } else if (state.includes("Ready for owner")) {
          action = [{ done: { text: "Hand off", success: true } }];
        } else if (!loads && state.includes("about:blank")) {
          action = [{ navigate: { url: "http://form.example.test/entry", new_tab: false } }];
        } else if (step++ === 0 && first && file && next) {
          action = [
            { input: { index: first, text: "SDK typed" } },
            { upload_file: { index: file, path: "/uploads/practice.png" } },
            { click: { index: next } },
          ];
        } else {
          action = [{ done: { text: "Unexpected synthetic page: " + state.slice(-1800), success: false } }];
        }
        const output = tools?.[0]?.input_schema?.properties?.verdict
          ? { verdict: true }
          : {
              evaluation_previous_goal: "Check the form.",
              memory: "Synthetic QA.",
              next_goal: "Complete this step.",
              action,
            };
        const events = [
          {
            type: "message_start",
            message: {
              id: "qa",
              type: "message",
              role: "assistant",
              model,
              content: [],
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "tool_use", id: "qa-tool", name: "structured_result", input: {} },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "input_json_delta", partial_json: JSON.stringify(output) },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { output_tokens: 1 },
          },
          { type: "message_stop" },
        ];
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
      }),
    );
    let deniedHost = false;
    const authorize = await listen(
      buildEgressAuthzServer({
        capabilitySecret: TEST_CAPABILITY_SECRET,
        tokenless: "deny",
        lookup: async () => ["93.184.216.34"],
        audit: { record: () => {} },
      }),
    );
    const proxy = await listen(
      http(async (req, res) => {
        const url = new URL(req.url!, "http://unrouted.invalid");
        if (!req.headers["proxy-authorization"]) {
          res.writeHead(407);
          return void res.end();
        }
        const result = await fetch(authorize, {
          headers: {
            "x-egress-authority": url.host,
            "proxy-authorization": String(req.headers["proxy-authorization"] ?? ""),
          },
        });
        if (!result.ok) {
          if (url.hostname === "blocked.example.test" && result.status === 403) deniedHost = true;
          res.writeHead(result.status);
          return void res.end();
        }
        assert.equal(url.hostname, "form.example.test");
        if (url.pathname === "/record") {
          for await (const c of req) record += c;
          return void res.end();
        }
        if (url.pathname !== "/entry") {
          res.writeHead(404);
          return void res.end();
        }
        loads++;
        const nonce = randomUUID();
        expected = `Confirmed ${nonce} SDK typed practice.png Human reply`;
        res.writeHead(200, { "content-type": "text/html" });
        res.end(`<!doctype html><title>Practice form</title><main><h1>Step one</h1><input id=agent aria-label="Agent message"><input id=png type=file><button id=next>Next</button></main><script>
    fetch('http://blocked.example.test/check',{mode:'no-cors'});
    next.onclick=async()=>{const f=png.files[0];if(!f||!(new Uint8Array(await f.arrayBuffer())).slice(0,8).every((n,i)=>n===[137,80,78,71,13,10,26,10][i]))return;const label=agent.value+' '+f.name;document.querySelector('main').innerHTML='<h1>Ready for owner</h1><input id=reply style="position:fixed;left:10%;width:80%;top:15%;height:35%"><button id=confirm style="position:fixed;left:10%;width:80%;top:57%;height:30%">Confirm</button>';confirmButton();function confirmButton(){document.querySelector('#confirm').onclick=()=>{const s='Confirmed ${nonce} '+label+' '+reply.value;document.querySelector('main').textContent=s;fetch('/record',{method:'POST',body:s})}}};</script>`);
      }),
    );
    const built = buildApp(
      testConfig({
        apiBaseUrl: "https://core.example.test",
        sandboxBackend: "local",
        localSandbox: { image: process.env.LOCAL_SANDBOX_IMAGE ?? "qm-sandbox-local:latest" },
        publicWebUrl: portal,
        localBrowser,
        signingSecret,
        modelGateway: {
          url: modelEndpoint,
          apiKey: "synthetic",
          apiKeyHeader: "Authorization",
          models: { [model]: "anthropic/" + model },
        },
      }),
      { modelCredentialFetch: async () => new Response("unavailable", { status: 503 }) },
    );
    const base = await listen(createServer(built.app, built));
    const who = personalScope("U1");
    await built.config.setEgress(who, {
      allowedHosts: ["form.example.test"],
      deniedHosts: ["blocked.example.test"],
    });
    const computers = built.sandboxResources.forTurn({ actorId: "U1", scopeId: who, isCurrent: async () => true });
    const computer = await computers.create("U1", who, "local");
    t.after(async () => {
      await computers.setDefault("U1", who, null);
      await computers.retire("U1", computer.id);
    });
    await computers.setDefault("U1", who, computer.id);
    let token = "";
    const provision = built.sandbox.provision.bind(built.sandbox);
    built.sandbox.provision = (scope, opts) => {
      token = opts?.env?.BROWSE_LAB_MODEL_TOKEN ?? token;
      return provision(scope, opts);
    };
    const turn = await built.app.turn({
      surface: "test",
      origin: { kind: "human" },
      actor: { externalId: "U1" },
      conversation: { kind: "dm", threadRef: "dm:U1:browser" },
      text: "!run echo browser",
    });
    const c = await verifyCapabilityToken(token, TEST_CAPABILITY_SECRET);
    assert.ok(c?.egress && c.sessionId, "private human turn gets a scoped local grant");
    const png = join(dir, "practice.png");
    await writeFile(
      png,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6g70AAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const worker = spawn(
      python!,
      [
        "scripts/local-browser/worker.py",
        "--directory",
        dir,
        "--owner",
        personUserId(c.actorId),
        "--tenant",
        TEST_TENANT,
        "--session",
        turn.sessionId!,
        "--file",
        png,
        "--model-url",
        base + "/v1/browser-model/chat/completions",
        "--egress-proxy",
        proxy,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    t.after(async () => {
      const exited = once(worker, "exit");
      worker.kill();
      await exited;
      await rm(dir, { recursive: true, force: true });
    });
    await once(createInterface({ input: worker.stdout }), "line");
    const post = async (task?: string) =>
      fetch(base + "/v1/browser-model/local", {
        method: "POST",
        headers: { "content-type": "application/json", "x-agent-capability": token },
        body: JSON.stringify({ task }),
      });
    const run = async (task?: string) => {
      const r = await post(task);
      const b = (await r.json()) as { viewer: string; answer?: string };
      assert.equal(r.status, 200, JSON.stringify(b));
      return b;
    };
    const { viewer: link } = await run();
    const other = { cookie: "portal_session=" + cookie("unrelated") };
    assert.equal((await fetch(link, { headers: other })).status, 404);
    for (const [headers, origin, status] of [
      [other, portal, 404],
      [{ cookie: "portal_session=" + cookie(c.actorId) }, "https://other.example.test", 403],
    ] as const) {
      const denied = new WebSocket(link.replace("http:", "ws:") + "websockify", { origin, headers });
      const [, response] = await once(denied, "unexpected-response");
      assert.equal(response.statusCode, status);
      response.resume();
    }
    assert.deepEqual(
      (await run("Open http://form.example.test/entry and fill in step one, then stop for the owner.")).answer,
      "Hand off",
    );
    const human = spawn(python!, ["scripts/local-browser/qa-human.py", link], {
      env: { ...process.env, QA_COOKIE: cookie(c.actorId) },
      stdio: ["pipe", "pipe", "inherit"],
    });
    t.after(() => human.kill());
    await Promise.race([
      once(createInterface({ input: human.stdout }), "line"),
      once(human, "exit").then(() => {
        throw Error("viewer did not connect");
      }),
    ]);
    assert.equal((await post("Competing driver")).status, 409);
    human.stdin.end("\n");
    assert.equal((await once(human, "exit"))[0], 0);
    assert.equal(record, expected);
    assert.equal((await run("Read the confirmation already on screen without navigating.")).answer, expected);
    assert.equal(loads, 1);
    assert.equal(deniedHost, true, "the browser used the real egress policy for the unapproved host");
  },
);

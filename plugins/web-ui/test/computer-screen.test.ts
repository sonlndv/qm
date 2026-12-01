import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { browserEnv } from "./browser-env.ts";
import { settle } from "./deep-link-boot-fixture.ts";
import type { ComputerScreen } from "../src/computer-screen.ts";

const target = (id: string) => ({ id, label: id, previewUrl: `/frame/${id}`, controlUrl: `/control/${id}` });
const frame = () => new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
const pending = Promise.withResolvers<Response>();
const requested = Promise.withResolvers<AbortSignal>();
const { vite, close } = await browserEnv({
  fetch: async (input, init) => {
    const path = new URL(String(input), location.href).pathname;
    if (path.includes("/session-b/computer/"))
      return path.endsWith("/browser") ? Response.json({ targets: [] }) : new Response(null, { status: 404 });
    if (path.endsWith("/computer/browser")) return Response.json({ targets: [target("Chromium")] });
    if (path.endsWith("/computer/desktop")) return Response.json({ targets: [target("Notes"), target("Studio")] });
    if (path === "/frame/Chromium") {
      requested.resolve(init!.signal!);
      return pending.promise;
    }
    if (path.startsWith("/frame/")) return frame();
    throw new Error(`Unexpected screen request ${path}`);
  },
});
after(close);
await vite.ssrLoadModule("/src/computer-screen.ts");
function open(id: string) {
  const screen = document.createElement("qm-computer-screen") as ComputerScreen;
  screen.sessionId = id;
  document.body.append(screen);
  return screen;
}

test("switching screens discards an in-flight browser frame and uses the selected desktop for the next message", async (t) => {
  const screen = open("session-a");
  t.after(() => {
    pending.resolve(frame());
    screen.remove();
  });
  const browserRequest = await requested.promise;
  assert.equal(screen.querySelector<HTMLButtonElement>(".computer-control")?.disabled, true);
  screen.querySelectorAll<HTMLButtonElement>(".computer-choice")[1]!.click();
  await settle(() => screen.querySelector("img") !== null);
  assert.equal(browserRequest.aborted, true);
  const select = screen.querySelector("select")!;
  select.value = "Studio";
  select.dispatchEvent(new Event("change"));
  await settle(() => screen.querySelector("h2")?.textContent === "Studio" && screen.querySelector("img") !== null);
  const image = screen.querySelector("img")!.src;
  pending.resolve(frame());
  await setImmediate();
  assert.equal(screen.querySelector("img")?.src, image);
  assert.equal(screen.querySelector("img")?.alt, "Private desktop preview");
  assert.deepEqual(JSON.parse(screen.briefing()!.state), { kind: "desktop", id: "Studio" });
  assert.equal(screen.querySelector<HTMLButtonElement>(".computer-control")?.disabled, false);
  screen.remove();
  assert.equal(screen.briefing(), undefined);
});

test("an unpaired browser and an unavailable desktop do not expose takeover or select a computer for QM", async (t) => {
  const screen = open("session-b");
  t.after(() => screen.remove());
  await settle(() => screen.textContent?.includes("No browser is paired") === true);
  assert.match(screen.textContent!, /No browser is paired/);
  screen.querySelectorAll<HTMLButtonElement>(".computer-choice")[1]!.click();
  await screen.updateComplete;
  assert.match(screen.textContent!, /Unavailable in this chat/);
  assert.equal(screen.querySelector<HTMLButtonElement>(".computer-control")?.disabled, true);
  assert.equal(screen.briefing(), undefined);
});

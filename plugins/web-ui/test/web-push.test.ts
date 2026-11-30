import assert from "node:assert/strict";
import { test } from "node:test";
import { browserEnv } from "./browser-env.ts";

test("Settings offers Turn on again when the server has retired the browser subscription", async (t) => {
  let subscribed = true;
  const { vite, close } = await browserEnv({ fetch: async () => Response.json({ subscribed }) });
  t.after(close);
  const subscription = { endpoint: "https://push.example/device", unsubscribe: async () => true };
  const registration = {
    active: true,
    pushManager: { getSubscription: async () => subscription, subscribe: async () => subscription },
  };
  Object.assign(window, { Notification: { permission: "granted" }, PushManager: {} });
  Object.assign(navigator, { serviceWorker: { getRegistration: async () => registration } });
  Object.assign(globalThis, { Notification: window.Notification });
  t.after(() => Reflect.deleteProperty(globalThis, "Notification"));
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  appState.me = { user: "alice", org: "acme", permissions: ["web_push"] };
  const push = await vite.ssrLoadModule("/src/web-push.ts");
  const { notificationsSettingsRow } = await vite.ssrLoadModule("/src/notifications.ts");
  const { render } = await import("lit");
  const action = async () => {
    await push.syncPushSubscription();
    render(notificationsSettingsRow(), document.body);
    return document.querySelector("button")?.textContent?.trim();
  };
  await push.subscribeToPush();
  assert.equal(await action(), "Turn off");
  subscribed = false;
  assert.equal(await action(), "Turn on");
});

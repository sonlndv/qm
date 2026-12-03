import assert from "node:assert/strict";
import { test } from "node:test";
import { browserEnv } from "./browser-env.ts";

test("A retired subscription offers Turn on in Settings and the banner can retry a failed registration", async (t) => {
  let subscribed = true;
  let failRegistration = false;
  const { vite, close } = await browserEnv({
    fetch: async (input, init) =>
      failRegistration && String(input).endsWith("/subscription")
        ? Response.json({ error: "Unavailable" }, { status: 503 })
        : Response.json({ subscribed: subscribed && JSON.parse(String(init?.body ?? "{}")).keys?.auth === "auth" }),
  });
  t.after(close);
  const subscription = {
    endpoint: "https://push.example/device",
    keys: { auth: "auth", p256dh: "key" },
    unsubscribe: async () => true,
  };
  const registration = {
    active: true,
    pushManager: { getSubscription: async () => subscription, subscribe: async () => subscription },
  };
  Object.assign(window, { Notification: { permission: "granted" }, PushManager: {} });
  Object.assign(navigator, { serviceWorker: { getRegistration: async () => registration } });
  Object.assign(globalThis, { Notification: window.Notification });
  t.after(() => Reflect.deleteProperty(globalThis, "Notification"));
  const { appState } = await vite.ssrLoadModule("/src/shell-state.ts");
  appState.me = { user: "alice", org: "acme", permissions: ["notifications", "web_push"] };
  const push = await vite.ssrLoadModule("/src/web-push.ts");
  const { notificationsSettingsRow, notificationPrompt, onNotificationStateChange } =
    await vite.ssrLoadModule("/src/notifications.ts");
  const { render } = await import("lit");
  const action = async () => {
    await push.syncPushSubscription();
    render(notificationsSettingsRow(), document.body);
    return document.querySelector("button")?.textContent?.trim();
  };
  Object.assign(Notification, { permission: "denied" });
  render(notificationsSettingsRow(), document.body);
  assert.ok(document.body.textContent?.includes("site settings"));
  Object.assign(window, { qmDesktop: {} });
  render(notificationsSettingsRow(), document.body);
  assert.ok(document.body.textContent?.includes("device settings"));
  Reflect.deleteProperty(window, "qmDesktop");
  Object.assign(Notification, { permission: "granted" });
  await push.subscribeToPush();
  assert.equal(await action(), "Turn off");
  subscribed = false;
  assert.equal(await action(), "Turn on");
  const banner = () => render(notificationPrompt(), document.body);
  onNotificationStateChange(banner);
  banner();
  const clickAction = async (label: string) => {
    const button = document.querySelector("button")!;
    assert.equal(button.textContent?.trim(), label);
    button.click();
    await new Promise<void>((resolve) => {
      onNotificationStateChange(resolve);
    });
  };
  failRegistration = true;
  await clickAction("Turn on");
  assert.ok(document.body.textContent?.includes("Couldn't update notifications. Try again."));
  failRegistration = false;
  await clickAction("Turn on");
  assert.equal(document.querySelector(".top-banner"), null);
  render(notificationsSettingsRow(), document.body);
  await clickAction("Turn off");
  assert.equal(document.querySelector(".top-banner"), null);
  assert.equal(await action(), "Turn on");
  t.mock.method(subscription, "unsubscribe", async () => false);
  const posting = Promise.withResolvers<void>();
  const requests = t.mock.method(globalThis, "fetch", async (path: RequestInfo | URL, init?: RequestInit) => {
    if (String(path).endsWith("/subscription")) {
      if (init?.method === "POST") {
        posting.resolve();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      subscribed = init?.method === "POST";
    }
    return Response.json({});
  });
  const registering = push.subscribeToPush();
  await posting.promise;
  await Promise.all([registering, push.stopPushOnSignOut()]);
  assert.equal(subscribed, false);
  const [path, init] = requests.mock.calls.at(-1)!.arguments;
  assert.ok(String(path).endsWith("/api/push/subscription"));
  assert.equal(init?.method, "DELETE");
  assert.deepEqual(JSON.parse(String(init?.body)), { endpoint: subscription.endpoint });
});

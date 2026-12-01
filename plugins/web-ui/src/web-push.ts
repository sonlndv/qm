import { reportHandledError } from "./browser-errors";
import { api } from "./core-bridge";
import { inDesktopApp } from "./desktop-computer";

const subscriptionPath = "/api/push/subscription";
let session: symbol | undefined = Symbol();
let registering: Promise<void> | undefined;
export let subscribed = false;

export const browserPush = (): boolean =>
  !inDesktopApp() && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

async function unsubscribe(subscription: PushSubscription): Promise<void> {
  if (!(await subscription.unsubscribe())) throw new Error("Unable to unsubscribe from web push");
  subscribed = false;
}

function removeSubscription({ endpoint }: PushSubscription) {
  return api(subscriptionPath, { method: "DELETE", body: JSON.stringify({ endpoint }) });
}

export async function stopPushOnSignOut(): Promise<void> {
  if (!browserPush()) return;
  session = undefined;
  try {
    await Promise.allSettled([registering]);
    const subscription = await currentSubscription();
    if (!subscription) return;
    const removals = await Promise.allSettled([removeSubscription(subscription), unsubscribe(subscription)]);
    for (const removal of removals) {
      if (removal.status === "rejected") reportHandledError("sign out of web push", removal.reason);
    }
  } catch (error) {
    reportHandledError("sign out of web push", error);
  }
}

export async function syncPushSubscription(): Promise<void> {
  const currentSession = (session ??= Symbol());
  subscribed = false;
  const subscription = await currentSubscription();
  if (!subscription) return;
  const status = await api<{ subscribed: boolean }>(subscriptionPath + "/status", {
    method: "POST",
    body: JSON.stringify({ endpoint: subscription.endpoint }),
  });
  if (session !== currentSession) return;
  if (status.subscribed) subscribed = true;
  else await unsubscribe(subscription);
}

async function waitForActivation(worker: ServiceWorker): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const check = () => {
      if (worker.state !== "activated" && worker.state !== "redundant") return;
      worker.removeEventListener("statechange", check);
      if (worker.state === "activated") resolve();
      else reject(new Error("Notification service worker became redundant"));
    };
    worker.addEventListener("statechange", check);
    check();
  });
}

export async function subscribeToPush(): Promise<void> {
  const currentSession = session;
  if (!currentSession) return;
  if (Notification.permission !== "granted" && (await Notification.requestPermission()) !== "granted") return;
  if (session !== currentSession) return;
  const { publicKey } = await api<{ publicKey: string }>("/api/push/key");
  const registration = await navigator.serviceWorker.getRegistration();
  if (!registration?.active) {
    const worker = registration?.waiting ?? registration?.installing;
    if (!registration || !worker) throw new Error("Notification service worker is unavailable");
    await waitForActivation(worker);
  }
  if (session !== currentSession) return;
  registering ??= registration.pushManager
    .subscribe({ userVisibleOnly: true, applicationServerKey: publicKey })
    .then((subscription) => api<void>(subscriptionPath, { method: "POST", body: JSON.stringify(subscription) }))
    .finally(() => {
      registering = undefined;
    });
  await registering;
  subscribed = session === currentSession;
}

export async function unsubscribeFromPush(): Promise<void> {
  const subscription = await currentSubscription();
  if (subscription) {
    await removeSubscription(subscription);
    await unsubscribe(subscription);
  }
  subscribed = false;
}

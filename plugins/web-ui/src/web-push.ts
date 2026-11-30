import { reportHandledError } from "./browser-errors";
import { api } from "./core-bridge";
import { inDesktopApp } from "./desktop-computer";
import { appState } from "./shell-state";

const PUSH_OWNER_KEY = "qm.notifications.push-owner";
const subscriptionPath = "/api/push/subscription";
let session = 0;
export let subscribed = false;

export const browserPush = (): boolean =>
  !inDesktopApp() && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const owner = (): string => JSON.stringify([appState.me?.org, appState.me?.user]);

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

async function removeSubscription(subscription: PushSubscription): Promise<void> {
  await api(subscriptionPath, { method: "DELETE", body: JSON.stringify({ endpoint: subscription.endpoint }) });
  if (!(await subscription.unsubscribe())) throw new Error("Unable to unsubscribe from web push");
  subscribed = false;
  localStorage.removeItem(PUSH_OWNER_KEY);
}

export async function stopPushOnSignOut(): Promise<void> {
  if (!browserPush()) return;
  session++;
  try {
    const subscription = await currentSubscription();
    if (!subscription) return;
    subscribed = false;
    localStorage.removeItem(PUSH_OWNER_KEY);
    if (!(await subscription.unsubscribe())) throw new Error("Unable to unsubscribe from web push");
    await api(subscriptionPath, { method: "DELETE", body: JSON.stringify({ endpoint: subscription.endpoint }) });
  } catch (error) {
    reportHandledError("sign out of web push", error);
  }
}

export async function syncPushSubscription(): Promise<void> {
  const subscription = await currentSubscription();
  if (subscription && localStorage.getItem(PUSH_OWNER_KEY) !== owner()) await removeSubscription(subscription);
  else subscribed = Boolean(subscription);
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
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: publicKey,
  });
  if (session !== currentSession) return;
  await api(subscriptionPath, { method: "POST", body: JSON.stringify(subscription) });
  if (session !== currentSession) return;
  localStorage.setItem(PUSH_OWNER_KEY, owner());
  subscribed = true;
}

export async function unsubscribeFromPush(): Promise<void> {
  const subscription = await currentSubscription();
  if (subscription) await removeSubscription(subscription);
  subscribed = false;
}

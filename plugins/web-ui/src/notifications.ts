import { html, nothing, type TemplateResult } from "lit";
import { reportHandledError } from "./browser-errors";
import { api } from "./core-bridge";
import { inDesktopApp } from "./desktop-computer";
import { appState, can } from "./shell-state";
import { brandName } from "./ui";

export interface ReplyNotice {
  sessionId: string;
  title: string;
  body: string;
}

const PROMPT_DISMISSED_KEY = "qm.notifications.prompt-dismissed";
const PUSH_OWNER_KEY = "qm.notifications.push-owner";
const subscriptionPath = "/api/push/subscription";
const listeners = new Set<() => void>();

let openConversation: (sessionId: string) => Promise<boolean>;
let isOpen: (sessionId: string) => boolean = () => false;
let subscribed = false;
let pending: Promise<void> | undefined;
let failed = false;

const browserPush = (): boolean =>
  !inDesktopApp() && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const permission = (): boolean => can(inDesktopApp() ? "notifications" : "web_push");
const offered = (): boolean => permission() && (inDesktopApp() || browserPush());
const canNotify = (): boolean => offered() && !appState.me?.impersonatedBy;
const owner = (): string => JSON.stringify([appState.me?.org, appState.me?.user]);
const on = (): boolean => Notification.permission === "granted" && (inDesktopApp() || subscribed);

function homeScreenHint(): boolean {
  const ios =
    ["iPhone", "iPad", "iPod"].includes(navigator.platform) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return (
    ios &&
    !("PushManager" in window) &&
    !matchMedia("(display-mode: standalone)").matches &&
    !("standalone" in navigator && navigator.standalone)
  );
}

export function onNotificationStateChange(listener: () => void): void {
  listeners.add(listener);
}

function changed(): void {
  for (const listener of listeners) listener();
}

function update(action: () => Promise<void>): void {
  if (pending) return;
  failed = false;
  pending = action()
    .catch((error: unknown) => {
      failed = true;
      reportHandledError("web notifications", error);
    })
    .finally(() => {
      pending = undefined;
      changed();
    });
  changed();
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

async function removeSubscription(subscription: PushSubscription): Promise<void> {
  await subscription.unsubscribe();
  subscribed = false;
  localStorage.removeItem(PUSH_OWNER_KEY);
  await api(subscriptionPath, { method: "DELETE", body: JSON.stringify({ endpoint: subscription.endpoint }) });
}

export async function stopPushOnSignOut(): Promise<void> {
  if (!browserPush()) return;
  await pending;
  try {
    const subscription = await currentSubscription();
    if (subscription) await removeSubscription(subscription);
  } catch (error) {
    reportHandledError("sign out of web push", error);
  }
}

function onWorkerMessage(event: MessageEvent): void {
  const { data } = event;
  if (event.source !== navigator.serviceWorker.controller || typeof data?.sessionId !== "string") return;
  if (data.type !== "qm:open-session") return;
  void openConversation(data.sessionId)
    .then((opened) => event.ports[0]?.postMessage(opened))
    .catch((error: unknown) => reportHandledError("open reply notification", error));
}

export function startNotifications(
  open: (sessionId: string) => Promise<boolean>,
  opened: (sessionId: string) => boolean,
): void {
  openConversation = open;
  isOpen = opened;
  if (!browserPush() || appState.me?.impersonatedBy) return;
  navigator.serviceWorker.addEventListener("message", onWorkerMessage);
  update(async () => {
    const subscription = await currentSubscription();
    if (subscription && localStorage.getItem(PUSH_OWNER_KEY) !== owner()) await removeSubscription(subscription);
    else subscribed = Boolean(subscription);
  });
}

function turnOnNotifications(): void {
  update(async () => {
    if (Notification.permission !== "granted" && (await Notification.requestPermission()) !== "granted") return;
    if (!browserPush()) return;
    const { publicKey } = await api<{ publicKey: string }>("/api/push/key");
    const registration = await navigator.serviceWorker.getRegistration();
    if (!registration) throw new Error("Notification service worker is unavailable");
    const { pushManager } = registration.active ? registration : await navigator.serviceWorker.ready;
    const subscription = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
    await api(subscriptionPath, { method: "POST", body: JSON.stringify(subscription) });
    localStorage.setItem(PUSH_OWNER_KEY, owner());
    subscribed = true;
  });
}

function turnOffNotifications(): void {
  update(async () => {
    const subscription = await currentSubscription();
    if (subscription) await removeSubscription(subscription);
    subscribed = false;
  });
}

function dismissPrompt(): void {
  localStorage.setItem(PROMPT_DISMISSED_KEY, "1");
  changed();
}

const viewing = (sessionId: string): boolean =>
  isOpen(sessionId) && document.visibilityState === "visible" && document.hasFocus();

export async function showReplyNotice(notice: ReplyNotice): Promise<void> {
  if (!canNotify() || Notification.permission !== "granted") return;
  if (!inDesktopApp()) {
    if (viewing(notice.sessionId)) {
      try {
        const registration = await navigator.serviceWorker.getRegistration();
        const notifications = await registration?.getNotifications({ tag: notice.sessionId });
        for (const notification of notifications ?? []) notification.close();
      } catch (error) {
        reportHandledError("dismiss reply notifications", error);
      }
    }
    return;
  }
  if (viewing(notice.sessionId)) return;
  const shown = new Notification(notice.title, { body: notice.body, tag: notice.sessionId });
  shown.onclick = () => {
    shown.close();
    window.focus();
    void openConversation(notice.sessionId);
  };
}

const failureNote = "Couldn't update notifications. Try again.";

export function notificationPrompt(): TemplateResult | typeof nothing {
  if (!canNotify() || (Notification.permission !== "default" && !failed) || localStorage.getItem(PROMPT_DISMISSED_KEY))
    return nothing;
  return html`
    <div class="top-banner notify" role="status">
      <span
        >${failed ? failureNote : html`Get a notification when ${brandName()} replies in a conversation you aren't viewing.`}</span
      >
      <button class="top-banner-action" type="button" ?disabled=${Boolean(pending)} @click=${turnOnNotifications}>
        Turn on
      </button>
      <button class="top-banner-action" type="button" @click=${dismissPrompt}>Not now</button>
    </div>
  `;
}

export function notificationsSettingsRow(): TemplateResult | typeof nothing {
  if (!permission()) return nothing;
  const install = homeScreenHint();
  if (!install && !offered()) return nothing;
  let note: string | TemplateResult = "Get a notification when a reply lands in a conversation you aren't viewing.";
  let action: TemplateResult | typeof nothing = nothing;
  if (install) note = html`Add ${brandName()} to your Home Screen to get notifications.`;
  else {
    const enabled = on();
    if (failed) note = failureNote;
    else if (enabled) note = "On in this app.";
    else if (Notification.permission === "denied") note = "Allow notifications in your device settings.";
    if (canNotify() && Notification.permission !== "denied" && !(enabled && inDesktopApp())) {
      action = html`<button
        class="btn settings-row-action"
        type="button"
        ?disabled=${Boolean(pending)}
        @click=${enabled ? turnOffNotifications : turnOnNotifications}
      >
        ${enabled ? "Turn off" : "Turn on"}
      </button>`;
    }
  }
  return html`
    <div class="settings-row">
      <div class="settings-row-copy">
        <div class="settings-row-title">Notifications</div>
        <div class="settings-row-note">${note}</div>
      </div>
      ${action}
    </div>
  `;
}

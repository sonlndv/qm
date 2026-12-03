import { html, nothing, type TemplateResult } from "lit";
import { reportHandledError } from "./browser-errors";
import { browserPush, subscribed, subscribeToPush, syncPushSubscription, unsubscribeFromPush } from "./web-push";
import { inDesktopApp } from "./desktop-computer";
import { appState, can } from "./shell-state";
import { brandName } from "./ui";

export interface ReplyNotice {
  sessionId: string;
  title: string;
  body: string;
}

const PROMPT_DISMISSED_KEY = "qm.notifications.prompt-dismissed";
const listeners = new Set<() => void>();

let openConversation: (sessionId: string) => Promise<boolean>;
let isOpen: (sessionId: string) => boolean = () => false;
let pending = false;
let failed = false;

const permission = (): boolean => can(inDesktopApp() ? "notifications" : "web_push");
const offered = (): boolean => permission() && (inDesktopApp() || browserPush());
const canNotify = (): boolean => offered() && !appState.me?.impersonatedBy;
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
  pending = true;
  void action()
    .catch((error: unknown) => {
      failed = true;
      reportHandledError("web notifications", error);
    })
    .finally(() => {
      pending = false;
      changed();
    });
  changed();
}

export function startNotifications(
  open: (sessionId: string) => Promise<boolean>,
  opened: (sessionId: string) => boolean,
): void {
  openConversation = open;
  isOpen = opened;
  if (!browserPush() || appState.me?.impersonatedBy) return;
  update(syncPushSubscription);
}

function turnOnNotifications(): void {
  update(
    inDesktopApp()
      ? async () => {
          await Notification.requestPermission();
        }
      : subscribeToPush,
  );
}

function dismissPrompt(): void {
  localStorage.setItem(PROMPT_DISMISSED_KEY, "1");
}

function turnOffNotifications(): void {
  update(() => unsubscribeFromPush().then(dismissPrompt));
}

const viewing = (sessionId: string): boolean =>
  isOpen(sessionId) && document.visibilityState === "visible" && document.hasFocus();

export function showReplyNotice(notice: ReplyNotice): void {
  if (!inDesktopApp() || !canNotify() || Notification.permission !== "granted" || viewing(notice.sessionId)) return;
  const shown = new Notification(notice.title, { body: notice.body, tag: notice.sessionId });
  shown.onclick = () => {
    shown.close();
    window.focus();
    void openConversation(notice.sessionId);
  };
}

const browserNote = "Get a notification when a reply arrives.";
const failureNote = "Couldn't update notifications. Try again.";

export function notificationPrompt(): TemplateResult | typeof nothing {
  if (!canNotify() || Notification.permission === "denied" || on() || localStorage.getItem(PROMPT_DISMISSED_KEY))
    return nothing;
  const note = inDesktopApp()
    ? html`Get a notification when ${brandName()} replies in a conversation you aren't viewing.`
    : browserNote;
  return html`
    <div class="top-banner notify" role="status">
      <span>${failed ? failureNote : note}</span>
      <button class="top-banner-action" type="button" ?disabled=${pending} @click=${turnOnNotifications}>
        Turn on
      </button>
      <button
        class="top-banner-action"
        type="button"
        @click=${() => {
          dismissPrompt();
          changed();
        }}
      >
        Not now
      </button>
    </div>
  `;
}

export function notificationsSettingsRow(): TemplateResult | typeof nothing {
  if (!permission()) return nothing;
  const install = homeScreenHint();
  if (!install && !offered()) return nothing;
  let note: string | TemplateResult = inDesktopApp()
    ? "Get a notification when a reply lands in a conversation you aren't viewing."
    : browserNote;
  let action: TemplateResult | typeof nothing = nothing;
  if (install) note = html`Add ${brandName()} to your Home Screen to get notifications.`;
  else {
    const enabled = on();
    if (failed) note = failureNote;
    else if (enabled) note = "On in this app.";
    else if (Notification.permission === "denied")
      note = inDesktopApp()
        ? "Allow notifications in your device settings."
        : "Allow notifications for this site in your browser's site settings.";
    if (canNotify() && Notification.permission !== "denied" && !(enabled && inDesktopApp())) {
      action = html`<button
        class="btn settings-row-action"
        type="button"
        ?disabled=${pending}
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

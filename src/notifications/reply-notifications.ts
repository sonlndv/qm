import { MAX_NOTIFY_PAYLOAD_BYTES } from "../persistence/postgres-notify-bus.ts";
import type { SessionStateBus, SessionStateEvent } from "../runs/session-state-bus.ts";
import type { SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import { scopeId } from "../types.ts";
import { reportFailure } from "../util/errors.ts";

export interface ReplyNotice {
  sessionId: string;
  title: string;
  body: string;
}

const SESSION_EVENT_ENVELOPE_BYTES = 1_024;
const REPLY_NOTICE_MAX_BYTES = MAX_NOTIFY_PAYLOAD_BYTES - SESSION_EVENT_ENVELOPE_BYTES;
const UNTITLED = "New reply";
const NOTIFYING_STATES = new Set<SessionStateEvent["state"]>(["idle", "awaiting_approval"]);

const noticeBytes = (notice: ReplyNotice): number => Buffer.byteLength(JSON.stringify(notice), "utf8");

export function fitReplyNotice(notice: ReplyNotice, maxBytes = REPLY_NOTICE_MAX_BYTES): ReplyNotice {
  if (noticeBytes(notice) <= maxBytes) return notice;
  const clip = (text: string, room: number) => {
    let result = "";
    for (const char of text) {
      room -= Buffer.byteLength(JSON.stringify(char), "utf8") - 2;
      if (room < 0) break;
      result += char;
    }
    return result + "…";
  };
  const title =
    noticeBytes({ ...notice, body: "…" }) <= maxBytes
      ? notice.title
      : clip(notice.title, maxBytes - noticeBytes({ ...notice, title: "…", body: "…" }));
  return { ...notice, title, body: clip(notice.body, maxBytes - noticeBytes({ ...notice, title, body: "…" })) };
}

export async function webNotificationsOn(
  deps: { featureFlags?: Pick<FeatureFlagStore, "enabled"> },
  person: string,
): Promise<boolean> {
  return (await deps.featureFlags?.enabled("web_notifications", scopeId("personal", person))) === true;
}

export function watchReplyNotices(deps: {
  bus: SessionStateBus;
  sessions: Pick<SessionStore, "claimReplyNotifications">;
  push?: (tenant: Tenant, notices: ReadonlyMap<string, ReplyNotice>) => Promise<void>;
  notifiable: () => Promise<readonly string[] | "everyone">;
}): () => void {
  const notify = async (event: SessionStateEvent, tenant?: Tenant): Promise<void> => {
    if (!NOTIFYING_STATES.has(event.state) || !event.sessionId) return;
    const people = await deps.notifiable();
    if (people !== "everyone" && !people.length) return;
    const sessionId = event.sessionId;
    const claims = await deps.sessions.claimReplyNotifications(sessionId, people);
    if (!claims.length) return;
    const notices = new Map<string, ReplyNotice>();
    for (const claim of claims) {
      const notice = fitReplyNotice({ sessionId, title: claim.title?.trim() || UNTITLED, body: claim.text.trim() });
      notices.set(claim.principalId, notice);
      deps.bus.emit({
        threadRef: event.threadRef,
        sessionId,
        participants: [claim.principalId],
        state: "notify",
        notice,
        at: Date.now(),
      });
    }
    if (!deps.push) return;
    if (!tenant) throw new Error("Reply notices were claimed outside a tenant");
    await deps.push(tenant, notices);
  };
  return deps.bus.subscribe((event, tenant) =>
    notify(event, tenant).catch((error: unknown) =>
      reportFailure("notifications: claim reply notices", error, `session=${event.sessionId ?? event.threadRef}`),
    ),
  );
}

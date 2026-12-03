import type { DurableMap } from "../persistence/durable-map.ts";
import type { LeaderLease } from "../persistence/leader-lease.ts";
import type { RunStore } from "../runs/run-store.ts";
import { workingSessionThreadRefs } from "../sessions/session-syscalls.ts";
import { claimThenBind } from "../tenants/claim.ts";
import { createSweeper } from "../util/sweeper.ts";
import { MAX_NOTIFY_PAYLOAD_BYTES } from "../persistence/postgres-notify-bus.ts";
import type { SessionStateBus, SessionStateEvent } from "../runs/session-state-bus.ts";
import type { EnqueueReplyPush, ReplyRecoveryPage, SessionStore } from "../sessions/session-store.ts";
import type { Tenant } from "../tenants/context.ts";
import type { FeatureFlagRecord, FeatureFlagStore } from "../feature-flags.ts";
import { scopeId } from "../types.ts";
import { reportFailure } from "../util/errors.ts";

export interface ReplyNotice {
  sessionId: string;
  title: string;
  body: string;
}

export interface AddressedReplyNotice {
  principalId: string;
  threadRef: string;
  notice: ReplyNotice;
}

export const REPLY_RECOVERY_INTERVAL_MS = 60_000;
const RECOVERY_BATCH_SIZE = 100;
const SESSION_EVENT_ENVELOPE_BYTES = 1_024;
const REPLY_NOTICE_MAX_BYTES = MAX_NOTIFY_PAYLOAD_BYTES - SESSION_EVENT_ENVELOPE_BYTES;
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

export function replyNotice(
  sessionId: string,
  title: string | null,
  text: string,
  maxBytes: number | null = REPLY_NOTICE_MAX_BYTES,
): ReplyNotice {
  const notice = { sessionId, title: title?.trim() || "New reply", body: text.trim() };
  return maxBytes === null ? notice : fitReplyNotice(notice, maxBytes);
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
  enqueuePush?: EnqueueReplyPush | undefined;
  notifiable: () => Promise<readonly string[] | "everyone">;
  send?: (notices: readonly AddressedReplyNotice[]) => Promise<void>;
}) {
  const notify = async (tenant: Tenant, target: string | (() => Promise<ReadonlySet<string>>)): Promise<void> => {
    const people = await deps.notifiable();
    if (people !== "everyone" && !people.length) return;
    const batch: string | ReplyRecoveryPage =
      typeof target === "string" ? target : { exceptThreadRefs: [...(await target())], limit: RECOVERY_BATCH_SIZE };
    const send = typeof batch === "string" ? deps.send : undefined;
    let push: EnqueueReplyPush | "desktop-only" | undefined = deps.enqueuePush;
    const claim = () => deps.sessions.claimReplyNotifications(tenant, batch, people, push, send !== undefined);
    for (;;) {
      const claims = await claim().catch((error: unknown) => {
        if (typeof push !== "function") throw error;
        reportFailure("notifications: claim reply notices with push", error, `tenant=${tenant.id}`);
        push = "desktop-only";
        return claim();
      });
      let native: AddressedReplyNotice[] | undefined;
      for (const { sessionId, threadRef, principalId, title, text, web, apns } of claims) {
        const notice = replyNotice(sessionId, title, text, null);
        if (web)
          deps.bus.emit({
            threadRef,
            sessionId,
            participants: [principalId],
            state: "notify",
            notice: fitReplyNotice(notice),
            at: Date.now(),
          });
        if (apns) (native ??= []).push({ principalId, threadRef, notice });
      }
      if (native && send)
        await send(native).catch((error: unknown) =>
          reportFailure("notifications: push reply notices", error, `tenant=${tenant.id}`),
        );
      if (typeof batch === "string" || claims.length < batch.limit) return;
      batch.after = claims.at(-1);
    }
  };
  const unsubscribe = deps.bus.subscribe((event, tenant) => {
    if (tenant && NOTIFYING_STATES.has(event.state) && event.sessionId)
      return notify(tenant, event.sessionId).catch((error: unknown) =>
        reportFailure("notifications: claim reply notices", error, `session=${event.sessionId}`),
      );
  });
  return {
    unsubscribe,
    recover: (tenant: Tenant, working: () => Promise<ReadonlySet<string>>) => notify(tenant, working),
  };
}

export function createReplyNoticeSweeper(deps: {
  sessions: Pick<SessionStore, "sameScopeAncestors">;
  runs: Pick<RunStore, "activeSessionIds">;
  leaderLease: LeaderLease;
  featureFlagRows: Pick<DurableMap<FeatureFlagRecord>, "claimTenants">;
  recover: ReturnType<typeof watchReplyNotices>["recover"];
  workPush: () => Promise<unknown> | undefined;
}) {
  return createSweeper(
    async () => {
      await deps.workPush();
      await deps.leaderLease.hold("reply-notices", () =>
        claimThenBind(deps.featureFlagRows.claimTenants, (_, tenant) =>
          deps.recover(tenant, () => workingSessionThreadRefs(deps.sessions, deps.runs, new Set())),
        ),
      );
    },
    REPLY_RECOVERY_INTERVAL_MS,
    { label: "reply-notices", immediate: true },
  );
}

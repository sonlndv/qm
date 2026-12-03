import type { Job } from "pg-boss";
import { DELIVERY_MAX_AGE_MS } from "../delivery/delivery-store.ts";
import type { FeatureFlagStore } from "../feature-flags.ts";
import { foldPrincipalId } from "../directory/person-refs.ts";
import { poolBoss } from "../cron/job-queue.ts";
import type { PgPool } from "../persistence/pg-pool.ts";
import { msOf } from "../sessions/items.ts";
import { NOT_ARCHIVED_FIRE_AND_FORGET } from "../sessions/session-rows.ts";
import type { EnqueueReplyPush } from "../sessions/session-store.ts";
import { inTenant } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { REPLY_RECOVERY_INTERVAL_MS, webNotificationsOn } from "./reply-notifications.ts";
import { reportFailure, reportFailureAs } from "../util/errors.ts";

const QUEUE = "web-reply-push";
const WEB_PUSH_WORKERS = 10;

interface PushJob {
  tenantId: string;
  subscriptionId: string;
  person: string;
  sessionId: string;
  seq: string;
  deadline: number;
}

const pushOptions = (data: Omit<PushJob, "deadline">) => ({
  singletonKey: [data.tenantId, data.subscriptionId, data.sessionId].join(":"),
});

export interface PushMessage extends Record<string, unknown> {
  endpoint: string;
  p256dh: string;
  auth: string;
  title: string | null;
  text: string;
  serving: boolean;
}

export type PushOutcome =
  | { status: "delivered" | "gone" }
  | { status: "retry"; afterMs?: number; error: Error }
  | { status: "failed"; error: Error };

export function createWebPushJobs(
  pool: PgPool,
  send: (tenant: Tenant, sessionId: string, row: PushMessage, signal: AbortSignal, ttl: number) => Promise<PushOutcome>,
) {
  const boss = poolBoss(() => pool, { migrate: false, schedule: false });
  boss.on("error", (error) => reportFailure("web push queue", error));
  const enqueue: EnqueueReplyPush = async (client, claims) => {
    const deadline = Date.now() + DELIVERY_MAX_AGE_MS;
    const { rows } = await client.query<Omit<PushJob, "deadline">>(
      `SELECT s.tenant_id AS "tenantId", s.id AS "subscriptionId", c.person, c."sessionId", c.seq
         FROM jsonb_to_recordset($1) AS c("sessionId" text, seq bigint, person text, folded text)
         JOIN web_push_subscriptions s ON s.tenant_id = qm_bound_tenant() AND s.person = c.folded`,
      [
        JSON.stringify(
          claims.map(({ sessionId, seq, principalId: person }) => ({
            sessionId,
            seq,
            person,
            folded: foldPrincipalId(person),
          })),
        ),
      ],
    );
    if (rows.length) {
      const inserted = await boss.insert(
        QUEUE,
        rows.map((data) => ({ data: { ...data, deadline }, ...pushOptions(data) })),
        {
          returnId: true,
          db: { executeSql: (sql, params) => client.query(sql, params) },
        },
      );
      if (inserted?.length !== rows.length) throw new Error("Web Push queue did not accept every subscription");
    }
  };
  const deliver = async (job: Job<PushJob>, tenant: Tenant, featureFlags: FeatureFlagStore) => {
    const { person, sessionId, seq, subscriptionId } = job.data;
    const db = pool.forTenant(tenant);
    const [row] = (await db.q(
      `SELECT sub.endpoint, sub.p256dh, sub.auth, COALESCE(p.title, s.title) AS title, COALESCE(i.text, '') AS text,
              sub.tenant_id IN (SELECT qm_serving_tenants()) AS serving
         FROM web_push_subscriptions sub
         JOIN participants p ON p.tenant_id = sub.tenant_id AND p.principal_id = $3 AND p.session_id = $4
         JOIN sessions s ON s.tenant_id = p.tenant_id AND s.id = p.session_id
         JOIN items i ON i.tenant_id = s.tenant_id AND i.session_id = s.id AND i.seq = $5
        WHERE sub.tenant_id = $1 AND sub.id = $2 AND sub.person = $6
          AND ${NOT_ARCHIVED_FIRE_AND_FORGET}
          AND p.notified_at = ${msOf("i.created_at")} AND p.notified_at > COALESCE(p.read_at, 0)`,
      [tenant.id, subscriptionId, person, sessionId, seq, foldPrincipalId(person)],
    )) as PushMessage[];
    if (!row || !(await webNotificationsOn({ featureFlags }, person))) return;
    const { deadline } = job.data;
    const remainingMs = deadline - Date.now();
    const expired = (error: Error) =>
      reportFailure(
        "notifications: push expired undelivered",
        error,
        `tenant=${tenant.id} paused=${!row.serving} session=${sessionId} seq=${seq} subscription=${subscriptionId}`,
      );
    if (remainingMs <= 0) return expired(new Error("Notice deadline reached"));
    const outcome: PushOutcome = row.serving
      ? await send(tenant, sessionId, row, job.signal, Math.floor(remainingMs / 1000))
      : { status: "retry", error: new Error(`Tenant ${tenant.id} is not serving`) };
    if (outcome.status === "gone")
      await db.q(
        "DELETE FROM web_push_subscriptions WHERE tenant_id = $1 AND id = $2 AND person = $3 AND p256dh = $4 AND auth = $5",
        [tenant.id, subscriptionId, foldPrincipalId(person), row.p256dh, row.auth],
      );
    if (outcome.status === "failed" || outcome.status === "retry") {
      if (outcome.status === "failed") return reportFailure("notifications: push delivery", outcome.error);
      const retryAt = Date.now() + (outcome.afterMs ?? REPLY_RECOVERY_INTERVAL_MS);
      if (outcome.afterMs !== undefined && retryAt >= deadline) return expired(outcome.error);
      if (row.serving) reportFailure("notifications: push delivery", outcome.error);
      if (outcome.afterMs === undefined && retryAt <= deadline) throw outcome.error;
      await db.transaction(async (client) => {
        const connection = { db: { executeSql: client.query.bind(client) } };
        const completed = await boss.complete(QUEUE, job.id, null, connection);
        if (!("affected" in completed && completed.affected === 1)) return;
        const startAfter = new Date(Math.min(retryAt, deadline));
        const next = await boss.sendAfter(QUEUE, job.data, { ...pushOptions(job.data), ...connection }, startAfter);
        if (next === null)
          throw new Error(`Push job ${job.id} was not rescheduled for ${startAfter.toISOString()}`, {
            cause: outcome.error,
          });
      });
    }
  };
  let opened: Promise<void> | undefined;
  const initialize = async () => {
    await boss.createQueue(QUEUE, { policy: "singleton" });
    await boss.updateQueue(QUEUE, {
      retryLimit: Math.ceil(DELIVERY_MAX_AGE_MS / REPLY_RECOVERY_INTERVAL_MS),
      retryDelay: REPLY_RECOVERY_INTERVAL_MS / 1000,
      retryBackoff: false,
    });
    await boss.start();
  };
  const open = () =>
    (opened ??= initialize().catch(async (error: unknown) => {
      await boss.stop().catch(reportFailureAs("web push: close failed queue", undefined));
      opened = undefined;
      throw error;
    }));
  let starting: Promise<string | undefined> | undefined;
  return {
    enqueue,
    open,
    work(featureFlags: FeatureFlagStore) {
      return (starting ??= open()
        .then(() =>
          boss.work(QUEUE, { localConcurrency: WEB_PUSH_WORKERS }, async ([job]: Job<PushJob>[]) =>
            inTenant(job!.data.tenantId, (tenant) => deliver(job!, tenant, featureFlags)),
          ),
        )
        .catch((error: unknown) => {
          starting = undefined;
          reportFailure("web push: start workers", error);
          return undefined;
        }));
    },
    async stopWork() {
      if (await starting) await boss.offWork(QUEUE);
      starting = undefined;
    },
    async close() {
      await boss.stop();
      opened = undefined;
      starting = undefined;
    },
  };
}

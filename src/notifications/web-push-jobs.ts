import type { Job } from "pg-boss";
import { poolBoss } from "../cron/job-queue.ts";
import { queryPoolSize, type PgPool } from "../persistence/pg-pool.ts";
import { msOf } from "../sessions/items.ts";
import type { EnqueueReplyPush } from "../sessions/session-store.ts";
import { inTenant } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { reportFailure } from "../util/errors.ts";

const QUEUE = "web-reply-push";
const WEB_PUSH_TTL_SECONDS = 28 * 24 * 60 * 60;

interface PushJob {
  tenantId: string;
  subscriptionId: string;
  person: string;
  sessionId: string;
  seq: string;
}

export interface PushMessage extends Record<string, unknown> {
  endpoint: string;
  p256dh: string;
  auth: string;
  title: string | null;
  text: string;
  expiresAt: string;
}

export type PushOutcome =
  | { status: "delivered" | "gone" }
  | { status: "retry-after"; ms: number; error: Error }
  | { status: "failed"; retryable: boolean; error: Error };

export function createWebPushJobs(
  pool: PgPool,
  send: (tenant: Tenant, sessionId: string, row: PushMessage, ttl: number, signal: AbortSignal) => Promise<PushOutcome>,
) {
  const boss = poolBoss(() => pool, { migrate: false, schedule: false });
  boss.on("error", (error) => reportFailure("web push queue", error));
  const singletonKey = (job: PushJob) => [job.tenantId, job.subscriptionId, job.sessionId].join(":");
  const enqueue: EnqueueReplyPush = async (client, claims) => {
    const { rows } = await client.query<PushJob>(
      `SELECT s.tenant_id AS "tenantId", s.id AS "subscriptionId", s.person, c."sessionId", c.seq
         FROM jsonb_to_recordset($1) AS c("sessionId" text, seq bigint, person text)
         JOIN web_push_subscriptions s ON s.tenant_id = qm_bound_tenant() AND s.person = c.person`,
      [JSON.stringify(claims.map(({ sessionId, seq, principalId: person }) => ({ sessionId, seq, person })))],
    );
    if (rows.length)
      await boss.insert(
        QUEUE,
        rows.map((data) => ({ data, singletonKey: singletonKey(data) })),
        {
          db: { executeSql: (sql, params) => client.query(sql, params) },
        },
      );
  };
  const deliver = async (job: Job<PushJob>, tenant: Tenant) => {
    const { person, sessionId, seq, subscriptionId } = job.data;
    const db = pool.forTenant(tenant);
    const [row] = (await db.q(
      `SELECT sub.endpoint, sub.p256dh, sub.auth, COALESCE(p.title, s.title) AS title, COALESCE(i.text, '') AS text,
              ${msOf("i.created_at")} + $6::bigint AS "expiresAt"
         FROM web_push_subscriptions sub
         JOIN participants p ON p.tenant_id = sub.tenant_id AND p.principal_id = sub.person AND p.session_id = $4
         JOIN sessions s ON s.tenant_id = p.tenant_id AND s.id = p.session_id
         JOIN items i ON i.tenant_id = s.tenant_id AND i.session_id = s.id AND i.seq = $5
        WHERE sub.tenant_id = $1 AND sub.id = $2 AND sub.person = $3
          AND p.notified_at = ${msOf("i.created_at")} AND p.notified_at > COALESCE(p.read_at, 0)
          AND sub.tenant_id IN (SELECT qm_serving_tenants())`,
      [tenant.id, subscriptionId, person, sessionId, seq, WEB_PUSH_TTL_SECONDS * 1000],
    )) as PushMessage[];
    if (!row) return;
    const expiresAt = Number(row.expiresAt);
    const ttl = Math.floor((expiresAt - Date.now()) / 1000);
    if (ttl <= 0) return;
    const outcome = await send(tenant, sessionId, row, ttl, job.signal);
    if (outcome.status === "gone")
      await db.q(
        "DELETE FROM web_push_subscriptions WHERE tenant_id = $1 AND id = $2 AND person = $3 AND p256dh = $4 AND auth = $5",
        [tenant.id, subscriptionId, person, row.p256dh, row.auth],
      );
    if (outcome.status === "failed" || outcome.status === "retry-after") {
      reportFailure("notifications: push delivery", outcome.error);
      if (outcome.status === "failed") {
        if (outcome.retryable) throw outcome.error;
      } else {
        const startAfter = Date.now() + outcome.ms;
        if (startAfter < expiresAt)
          await db.transaction(async (client) => {
            const db = { executeSql: (sql: string, params?: unknown[]) => client.query(sql, params) };
            await boss.complete(QUEUE, job.id, undefined, { db });
            await boss.send(QUEUE, job.data, {
              startAfter: new Date(startAfter),
              singletonKey: singletonKey(job.data),
              db,
            });
          });
      }
    }
  };
  return {
    enqueue,
    async open() {
      await boss.createQueue(QUEUE, {
        policy: "singleton",
        retryBackoff: true,
        retentionSeconds: WEB_PUSH_TTL_SECONDS,
      });
      await boss.start();
    },
    async work() {
      await boss.work<PushJob>(QUEUE, { localConcurrency: Math.ceil(queryPoolSize() / 2) }, async ([job]) =>
        inTenant(job!.data.tenantId, (tenant) => deliver(job!, tenant)),
      );
    },
    stopWork: () => boss.offWork(QUEUE),
    close: () => boss.stop(),
  };
}

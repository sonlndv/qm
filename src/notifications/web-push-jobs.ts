import type { Job } from "pg-boss";
import { poolBoss } from "../cron/job-queue.ts";
import { queryPoolSize, type PgPool } from "../persistence/pg-pool.ts";
import { msOf } from "../sessions/items.ts";
import type { EnqueueReplyPush } from "../sessions/session-store.ts";
import { inTenant } from "../tenants/claim.ts";
import type { Tenant } from "../tenants/context.ts";
import { WEB_PUSH_TTL_SECONDS } from "./reply-notifications.ts";
import { reportFailure } from "../util/errors.ts";

const QUEUE = "web-reply-push";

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
  serving: boolean;
}

export type PushOutcome =
  | { status: "delivered" | "gone" }
  | { status: "retry"; afterMs?: number; error: Error }
  | { status: "failed"; error: Error };

export function createWebPushJobs(
  pool: PgPool,
  send: (tenant: Tenant, sessionId: string, row: PushMessage, ttl: number, signal: AbortSignal) => Promise<PushOutcome>,
) {
  const boss = poolBoss(() => pool, { migrate: false, schedule: false });
  boss.on("error", (error) => reportFailure("web push queue", error));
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
        rows.map((data) => ({
          data,
          singletonKey: [data.tenantId, data.subscriptionId, data.sessionId].join(":"),
          retryLimit: WEB_PUSH_TTL_SECONDS,
        })),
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
              ${msOf("i.created_at")} + $6::bigint AS "expiresAt", sub.tenant_id IN (SELECT qm_serving_tenants()) AS serving
         FROM web_push_subscriptions sub
         JOIN participants p ON p.tenant_id = sub.tenant_id AND p.principal_id = sub.person AND p.session_id = $4
         JOIN sessions s ON s.tenant_id = p.tenant_id AND s.id = p.session_id
         JOIN items i ON i.tenant_id = s.tenant_id AND i.session_id = s.id AND i.seq = $5
        WHERE sub.tenant_id = $1 AND sub.id = $2 AND sub.person = $3
          AND p.notified_at = ${msOf("i.created_at")} AND p.notified_at > COALESCE(p.read_at, 0)`,
      [tenant.id, subscriptionId, person, sessionId, seq, WEB_PUSH_TTL_SECONDS * 1000],
    )) as PushMessage[];
    if (!row) return;
    const expiresAt = Number(row.expiresAt);
    const ttl = Math.floor((expiresAt - Date.now()) / 1000);
    if (ttl <= 0) return;
    const outcome: PushOutcome = row.serving
      ? await send(tenant, sessionId, row, ttl, job.signal)
      : { status: "retry", error: new Error(`Tenant ${tenant.id} is not serving`) };
    if (outcome.status === "gone")
      await db.q(
        "DELETE FROM web_push_subscriptions WHERE tenant_id = $1 AND id = $2 AND person = $3 AND p256dh = $4 AND auth = $5",
        [tenant.id, subscriptionId, person, row.p256dh, row.auth],
      );
    if (outcome.status === "failed" || outcome.status === "retry") {
      if (row.serving) reportFailure("notifications: push delivery", outcome.error);
      if (outcome.status === "failed" || Date.now() + (outcome.afterMs ?? 0) >= expiresAt) return;
      await db.q(
        `UPDATE pgboss.job SET retry_limit = retry_count + $5, retry_backoff = $3, retry_delay = $4
          WHERE name = $1 AND id = $2 AND state = 'active'`,
        [QUEUE, job.id, outcome.afterMs === undefined, Math.max(1, Math.ceil((outcome.afterMs ?? 0) / 1000)), ttl],
      );
      throw outcome.error;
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

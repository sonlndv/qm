import { generateVAPIDKeys, generateRequestDetails, type PushSubscription, type VapidKeys } from "web-push";
import { decryptSecret, encryptSecret, type SecretKey } from "../connectors/connector-client-store.ts";
import type { PgPool, PoolClient, TenantDb } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { addressGuardedFetch, isPrivateNetworkIp } from "../util/network.ts";
import { jitteredBackoffMs, retryAfterMs } from "../util/async.ts";
import { claimRows, claimThenBind } from "../tenants/claim.ts";
import { reportFailure, reportFailureAs } from "../util/errors.ts";
import { replyNotice } from "./reply-notifications.ts";

const VAPID_SETTING = "web_push_vapid_keys";
const RFC8291_MAX_PLAINTEXT_BYTES = 3_993;

interface PendingPush {
  id: string;
  endpoint: string;
  person: string;
  p256dh: string;
  auth: string;
  subscribed: boolean;
  session_id: string;
  title: string | null;
  text: string;
  attempts: number;
}

export function createWebPush(
  pool: Pick<PgPool, "forTenant" | "q">,
  key: SecretKey,
  subject: string,
  fetchPush = addressGuardedFetch(isPrivateNetworkIp),
) {
  let keys: Promise<VapidKeys> | undefined;
  const load = async (db: TenantDb): Promise<VapidKeys> => {
    const read = () => db.q("SELECT value FROM qm_settings WHERE key = $1", [VAPID_SETTING]);
    let [row] = await read();
    if (!row) {
      const encrypted = encryptSecret(JSON.stringify(generateVAPIDKeys()), key);
      await db.q("INSERT INTO qm_settings (key, value) VALUES ($1, to_jsonb($2::text)) ON CONFLICT (key) DO NOTHING", [
        VAPID_SETTING,
        encrypted,
      ]);
      [row] = await read();
    }
    return JSON.parse(decryptSecret(String(row!.value), key)) as VapidKeys;
  };
  const vapid = (db: TenantDb) =>
    (keys ??= load(db).catch((error: unknown) => {
      keys = undefined;
      throw error;
    }));
  const deliver = async (
    client: PoolClient,
    tenant: Tenant,
    row: PendingPush,
    vapidDetails: VapidKeys & { subject: string },
  ): Promise<number | undefined> => {
    if (!row.subscribed) return;
    const { endpoint, p256dh, auth } = row;
    const notice = replyNotice(row.session_id, row.title, row.text, RFC8291_MAX_PLAINTEXT_BYTES);
    const request = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, JSON.stringify(notice), {
      vapidDetails,
    });
    const response = await fetchPush(request.endpoint, {
      method: request.method,
      headers: request.headers,
      body: new Uint8Array(request.body),
      redirect: "manual",
    });
    if (response.status === 404 || response.status === 410) {
      await client.query(
        "DELETE FROM web_push_subscriptions WHERE tenant_id = $1 AND endpoint = $2 AND person = $3 AND p256dh = $4 AND auth = $5",
        [tenant.id, endpoint, row.person, p256dh, auth],
      );
    } else if (!response.ok) {
      const url = new URL(endpoint);
      const failure = `Push service ${url.origin} responded with HTTP ${response.status}`;
      let detail = await response.text().catch(reportFailureAs(`${failure}; reading its body failed`, ""));
      for (const secret of [endpoint, url.pathname + url.search, url.pathname, p256dh, auth]) {
        if (secret && secret !== "/") detail = detail.replaceAll(secret, "[redacted]");
      }
      reportFailure("notifications: push delivery", new Error(`${failure} ${detail.trim()}`.trimEnd()));
      if (response.status >= 500 || [408, 425, 429].includes(response.status))
        return retryAfterMs(response.headers) ?? jitteredBackoffMs(row.attempts + 1);
      return;
    }
    await response.body?.cancel().catch(reportFailureAs("notifications: release push response", undefined));
  };
  let draining: Promise<void> | undefined;
  const drain = async () => {
    await claimThenBind(
      () => claimRows(pool, "due_web_push_tenants"),
      async (_, tenant) => {
        const db = pool.forTenant(tenant);
        const [keys, [sweep]] = await Promise.all([vapid(db), db.q("SELECT now()::text AS cutoff")]);
        const vapidDetails = { ...keys, subject };
        const next = () =>
          db.transaction(async (client) => {
            const {
              rows: [row],
            } = await client.query<PendingPush>(
              `SELECT o.id, o.endpoint, o.person, o.attempts, o.session_id, o.title, COALESCE(i.text, '') AS text,
                    s.p256dh, s.auth, s.person = o.person AS subscribed FROM web_push_outbox o
             JOIN web_push_subscriptions s USING (tenant_id, endpoint)
             JOIN items i USING (tenant_id, session_id, seq)
             WHERE o.tenant_id = $1 AND o.due_at <= $2 ORDER BY o.due_at, o.id
             LIMIT 1 FOR UPDATE OF o SKIP LOCKED`,
              [tenant.id, sweep!.cutoff],
            );
            if (!row) return false;
            const retry = await deliver(client, tenant, row, vapidDetails).catch((error: unknown) => {
              reportFailure("notifications: push delivery", error, `job=${row.id}`);
              return jitteredBackoffMs(row.attempts + 1);
            });
            if (retry === undefined)
              await client.query("DELETE FROM web_push_outbox WHERE tenant_id = $1 AND id = $2", [tenant.id, row.id]);
            else
              await client.query(
                "UPDATE web_push_outbox SET attempts = attempts + 1, due_at = clock_timestamp() + $3 * interval '1 millisecond' WHERE tenant_id = $1 AND id = $2",
                [tenant.id, row.id, retry],
              );
            return true;
          });
        while (await next()) continue;
      },
    );
  };
  return {
    async publicKey(tenant: Tenant) {
      return (await vapid(pool.forTenant(tenant))).publicKey;
    },
    async registered(tenant: Tenant, person: string, endpoint: string) {
      const rows = await pool
        .forTenant(tenant)
        .q("SELECT 1 FROM web_push_subscriptions WHERE tenant_id = $1 AND endpoint = $2 AND person = $3", [
          tenant.id,
          endpoint,
          person,
        ]);
      return rows.length > 0;
    },
    async save(tenant: Tenant, person: string, { endpoint, keys }: PushSubscription) {
      await pool.forTenant(tenant).q(
        `INSERT INTO web_push_subscriptions (tenant_id, endpoint, person, p256dh, auth) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, endpoint) DO UPDATE SET person = EXCLUDED.person, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
        [tenant.id, endpoint, person, keys.p256dh, keys.auth],
      );
    },
    async remove(tenant: Tenant, person: string, endpoint: string) {
      await pool
        .forTenant(tenant)
        .q("DELETE FROM web_push_subscriptions WHERE tenant_id = $1 AND person = $2 AND endpoint = $3", [
          tenant.id,
          person,
          endpoint,
        ]);
    },
    drain() {
      return (draining ??= drain().finally(() => {
        draining = undefined;
      }));
    },
  };
}

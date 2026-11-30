import { generateVAPIDKeys, generateRequestDetails, type PushSubscription, type VapidKeys } from "web-push";
import { decryptSecret, encryptSecret, type SecretKey } from "../connectors/connector-client-store.ts";
import type { PgPool, TenantDb } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { addressGuardedFetch, isPrivateNetworkIp } from "../util/network.ts";
import { reportFailureAs } from "../util/errors.ts";
import { fitReplyNotice, type ReplyNotice } from "./reply-notifications.ts";

const VAPID_SETTING = "web_push_vapid_keys";
const RFC8291_MAX_PLAINTEXT_BYTES = 3_993;

type SubscriptionRow = { endpoint: string; person: string; p256dh: string; auth: string };

export function createWebPush(
  pool: Pick<PgPool, "forTenant">,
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
  return {
    async publicKey(tenant: Tenant) {
      return (await vapid(pool.forTenant(tenant))).publicKey;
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
    async send(tenant: Tenant, notices: ReadonlyMap<string, ReplyNotice>) {
      const db = pool.forTenant(tenant);
      const rows = (await db.q(
        "SELECT endpoint, person, p256dh, auth FROM web_push_subscriptions WHERE tenant_id = $1 AND person = ANY($2::text[])",
        [tenant.id, [...notices.keys()]],
      )) as SubscriptionRow[];
      if (!rows.length) return;
      const vapidDetails = { ...(await vapid(db)), subject };
      const expired: SubscriptionRow[] = [];
      const deliver = async (row: SubscriptionRow) => {
        const { endpoint, person, p256dh, auth } = row;
        const payload = JSON.stringify(fitReplyNotice(notices.get(person)!, RFC8291_MAX_PLAINTEXT_BYTES));
        const request = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, payload, { vapidDetails });
        const response = await fetchPush(request.endpoint, {
          method: request.method,
          headers: request.headers,
          body: new Uint8Array(request.body),
          redirect: "manual",
        });
        if (response.status === 404 || response.status === 410) expired.push(row);
        else if (!response.ok) {
          const url = new URL(endpoint);
          const failure = `Push service ${url.origin} responded with HTTP ${response.status}`;
          let detail = await response.text().then(
            (text) => text.trim(),
            (error: unknown) => {
              throw new Error(`${failure}; reading its body failed`, { cause: error });
            },
          );
          for (const secret of [endpoint, url.pathname + url.search, url.pathname, p256dh, auth]) {
            if (secret && secret !== "/") detail = detail.replaceAll(secret, "[redacted]");
          }
          throw new Error(`${failure} ${detail}`.trimEnd());
        }
        await response.body?.cancel();
      };
      await Promise.all(
        rows.map((row) => deliver(row).catch(reportFailureAs("notifications: push delivery", undefined))),
      );
      if (expired.length) {
        await db.q(
          `DELETE FROM web_push_subscriptions WHERE tenant_id = $1 AND (endpoint, person, p256dh, auth)
           IN (SELECT * FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]))`,
          [
            tenant.id,
            expired.map((row) => row.endpoint),
            expired.map((row) => row.person),
            expired.map((row) => row.p256dh),
            expired.map((row) => row.auth),
          ],
        );
      }
    },
  };
}

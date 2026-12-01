import { generateVAPIDKeys, generateRequestDetails, type PushSubscription, type VapidKeys } from "web-push";
import type { Config } from "../config.ts";
import {
  decryptSecret,
  deriveConnectorKey,
  encryptSecret,
  type SecretKey,
} from "../connectors/connector-client-store.ts";
import { foldPrincipalId } from "../directory/person-refs.ts";
import type { PgPool, TenantDb } from "../persistence/pg-pool.ts";
import type { Tenant } from "../tenants/context.ts";
import { addressGuardedFetch, isPrivateNetworkIp } from "../util/network.ts";
import { providerRetryAfterMs } from "../util/async.ts";
import { createWebPushJobs, type PushOutcome } from "./web-push-jobs.ts";
import { asError, reportFailure, reportFailureAs } from "../util/errors.ts";
import { replyNotice } from "./reply-notifications.ts";

const VAPID_SETTING = "web_push_vapid_keys";
const RFC8291_MAX_PLAINTEXT_BYTES = 3_993;

export function createWebPush(
  pool: PgPool,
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
  const jobs = createWebPushJobs(pool, async (tenant, sessionId, row, signal, ttl): Promise<PushOutcome> => {
    const { endpoint, p256dh, auth } = row;
    const notice = replyNotice(sessionId, row.title, row.text, RFC8291_MAX_PLAINTEXT_BYTES);
    const request = generateRequestDetails({ endpoint, keys: { p256dh, auth } }, JSON.stringify(notice), {
      vapidDetails: { ...(await vapid(pool.forTenant(tenant))), subject },
      TTL: ttl,
    });
    let response: Response;
    try {
      response = await fetchPush(request.endpoint, {
        method: request.method,
        headers: request.headers,
        body: new Uint8Array(request.body),
        redirect: "manual",
        signal,
      });
    } catch (error) {
      return { status: "retry", error: asError(error) };
    }
    if (!response.ok && response.status !== 404 && response.status !== 410) {
      const url = new URL(endpoint);
      const failure = `Push service ${url.origin} responded with HTTP ${response.status}`;
      let detail = await response.text().catch(reportFailureAs(`${failure}; reading its body failed`, ""));
      for (const secret of [endpoint, url.pathname + url.search, url.pathname, p256dh, auth]) {
        if (secret && secret !== "/") detail = detail.replaceAll(secret, "[redacted]");
      }
      const error = new Error(`${failure} ${detail.trim()}`.trimEnd());
      const retryable = response.status >= 500 || [408, 425, 429].includes(response.status);
      return retryable
        ? { status: "retry", afterMs: providerRetryAfterMs(response.headers), error }
        : { status: "failed", error };
    }
    await response.body?.cancel().catch(reportFailureAs("notifications: release push response", undefined));
    return { status: response.ok ? "delivered" : "gone" };
  });
  return {
    ...jobs,
    async publicKey(tenant: Tenant) {
      return (await vapid(pool.forTenant(tenant))).publicKey;
    },
    async registered(tenant: Tenant, person: string, { endpoint, keys }: PushSubscription) {
      const rows = await pool.forTenant(tenant).q(
        `SELECT 1 FROM web_push_subscriptions
          WHERE tenant_id = $1 AND endpoint = $2 AND person = $3 AND p256dh = $4 AND auth = $5`,
        [tenant.id, endpoint, foldPrincipalId(person), keys.p256dh, keys.auth],
      );
      return rows.length > 0;
    },
    async save(tenant: Tenant, person: string, { endpoint, keys }: PushSubscription) {
      await pool.forTenant(tenant).q(
        `INSERT INTO web_push_subscriptions (tenant_id, endpoint, person, p256dh, auth) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, endpoint) DO UPDATE SET person = EXCLUDED.person, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth`,
        [tenant.id, endpoint, foldPrincipalId(person), keys.p256dh, keys.auth],
      );
    },
    async remove(tenant: Tenant, person: string, endpoint: string) {
      await pool
        .forTenant(tenant)
        .q("DELETE FROM web_push_subscriptions WHERE tenant_id = $1 AND person = $2 AND endpoint = $3", [
          tenant.id,
          foldPrincipalId(person),
          endpoint,
        ]);
    },
  };
}

export async function openWebPush(pool: PgPool, config: Pick<Config, "publicWebUrl" | "connectorSecretKey">) {
  const url = URL.parse(config.publicWebUrl ?? "");
  if (url?.protocol !== "https:" || url.hostname === "localhost") return;
  const push = createWebPush(pool, deriveConnectorKey(config.connectorSecretKey!, "web-push"), url.href);
  try {
    await push.open();
    return push;
  } catch (error) {
    reportFailure("web push: open queue", error);
    await push.close().catch(reportFailureAs("web push: close failed queue", undefined));
    return undefined;
  }
}

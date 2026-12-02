import { createHmac, timingSafeEqual } from "node:crypto";
import { isTenantId } from "./tenant.ts";

function signature(secret: string, tenant: string, state: string): Buffer {
  return createHmac("sha256", secret).update("qm.app-auth-pin.v1\0").update(tenant).update("\0").update(state).digest();
}

export function sealAppAuthPin(secret: string, tenant: string, state: string): string {
  return `${tenant}.${signature(secret, tenant, state).toString("base64url")}`;
}

export function openAppAuthPin(secret: string, token: string, state: string): string | null {
  const [tenant, encoded, extra] = token.split(".");
  if (!secret || !tenant || !isTenantId(tenant) || !encoded || extra !== undefined) return null;
  const actual = Buffer.from(encoded, "base64url");
  const expected = signature(secret, tenant, state);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? tenant : null;
}

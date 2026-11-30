import { z } from "zod";
import { webNotificationsOn } from "../../notifications/reply-notifications.ts";
import { refuseImpersonated, sendJson } from "../http.ts";
import { tenantOf, type ApiCtx, type Route } from "./route.ts";

const statusPath = "/v1/web/push/subscription/status";
const endpointSchema = z.object({
  endpoint: z.url().refine((value) => {
    const url = URL.parse(value);
    return url?.protocol === "https:" && !url.username && !url.password && !url.hash;
  }),
});
const subscriptionSchema = endpointSchema.extend({
  keys: z.object({ p256dh: z.base64url().length(87), auth: z.base64url().length(22) }),
});

async function subscription(ctx: ApiCtx): Promise<void> {
  const { actor, deps, method, res } = ctx;
  if (!actor) return sendJson(res, 401, { error: "unauthorized" });
  if (actor.imp) return refuseImpersonated(res);
  const store = deps.webPush;
  if (!store) return sendJson(res, 503, { error: "not_available" });
  const tenant = tenantOf(ctx);
  if (ctx.pathname === statusPath || method === "DELETE") {
    const parsed = endpointSchema.safeParse(ctx.body);
    if (!parsed.success) return sendJson(res, 400, { error: "invalid_endpoint" });
    if (ctx.pathname === statusPath)
      return sendJson(res, 200, { subscribed: await store.registered(tenant, actor.p, parsed.data.endpoint) });
    await store.remove(tenant, actor.p, parsed.data.endpoint);
  } else {
    if (!(await webNotificationsOn(deps, actor.p))) return sendJson(res, 403, { error: "forbidden" });
    if (method === "GET") return sendJson(res, 200, { publicKey: await store.publicKey(tenant) });
    const parsed = subscriptionSchema.safeParse(ctx.body);
    if (!parsed.success) return sendJson(res, 400, { error: "invalid_subscription" });
    await store.save(tenant, actor.p, parsed.data);
  }
  return sendJson(res, 200, { ok: true });
}

const access = { browser: true, actor: "person", auth: "source", handle: subscription } as const;
export const webPushRoutes: ReadonlyArray<Route<ApiCtx>> = [
  { ...access, method: "GET", path: "/v1/web/push/key" },
  { ...access, method: "POST", path: statusPath },
  { ...access, method: "POST", path: "/v1/web/push/subscription" },
  { ...access, method: "DELETE", path: "/v1/web/push/subscription" },
];

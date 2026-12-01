import { request } from "node:http";
import { join } from "node:path";
import { localBrowserDir, localBrowserId } from "../../../plugins/chassis/src/local-browser.ts";
import { BROWSER_MODEL_AUD, EGRESS_PROXY_AUD, mintCapabilityToken } from "../../auth/capability-token.ts";
import { personalScope } from "../../types.ts";
import { personUserId } from "../../directory/person-refs.ts";
import { CAPABILITY_HEADER } from "../contract.ts";
import { sendJson } from "../http.ts";
import { usesBrowserSession, type Route } from "./route.ts";
import type { ServerDeps } from "../deps.ts";

async function privateBrowserSession(deps: ServerDeps, sessionId: string, actor: string) {
  const session = await deps.sessions.get(sessionId);
  if (
    session?.type !== "dm" ||
    session.botWork ||
    session.surfaceBinding?.audience === "external" ||
    session.scopeId !== personalScope(actor)
  )
    return null;
  const members = await deps.sessions.participantsOf(session.id);
  const owner = personUserId(actor);
  return members.length && members.every((member) => personUserId(member) === owner) ? session : null;
}

export const localBrowserAccess: Route = {
  method: "GET",
  path: "/v1/local-browser/sessions/:id",
  auth: "source",
  browser: "self",
  actor: "person",
  async handle({ actor, params, req, res, deps, tenant }) {
    res.setHeader("cache-control", "no-store");
    if (!actor || !tenant || !usesBrowserSession(req, { browser: "self" }))
      return sendJson(res, 401, { error: "sign in to open your browser" });
    const session = await privateBrowserSession(deps, params.id!, actor.p);
    if (!session) return sendJson(res, 404, { error: "no private browser session for this account" });
    if ((await deps.config.getSecurityPostureDurable(session.scopeId)) === "strict")
      return sendJson(res, 403, { error: "local browser unavailable in strict posture" });
    sendJson(res, 200, { tenant: tenant.id, userId: personUserId(actor.p), id: localBrowserId(session.id) });
  },
};

export const localBrowserRoute: Route = {
  method: "POST",
  path: "/v1/browser-model/local",
  auth: { aud: BROWSER_MODEL_AUD },
  async handle({ capability: c, req, res, body, deps, secret, tenant }) {
    const root = deps.localBrowser?.socketDir;
    const key = deps.capabilitySecret ?? secret;
    if (!root || !key || !tenant || !deps.publicWebUrl)
      return sendJson(res, 503, { error: "local browser not configured" });
    if (
      !c?.sessionId ||
      !c.browserModel ||
      !c.egress ||
      !c.personAuthority ||
      c.botActor ||
      !c.actAsActor ||
      !c.internalAudience ||
      c.scopeId !== personalScope(c.actorId) ||
      (c.audienceScopeId && c.audienceScopeId !== c.scopeId) ||
      (await deps.config.getSecurityPostureDurable(c.scopeId)) === "strict" ||
      !(await privateBrowserSession(deps, c.sessionId, c.actorId))
    )
      return sendJson(res, 403, { error: "private local browser grant required" });
    const task = (body as { task?: unknown } | null)?.task;
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some((k) => k !== "task") ||
      (task !== undefined && (typeof task !== "string" || !task.trim()))
    )
      return sendJson(res, 400, { error: "expected {} to open, or a task string" });
    const id = localBrowserId(c.sessionId);
    const viewer = new URL(`/local-browser/${encodeURIComponent(c.sessionId)}/`, deps.publicWebUrl).href;
    const egressToken = await mintCapabilityToken(
      { actorId: c.actorId, scopeId: c.scopeId, aud: EGRESS_PROXY_AUD, egress: c.egress, exp: c.exp },
      key,
    );
    const socketPath = join(localBrowserDir(root, tenant.id, personUserId(c.actorId), id), "agent.sock");
    const { promise, resolve } = Promise.withResolvers<void>();
    const upstream = request(
      { socketPath, method: "POST", path: "/run", headers: { "content-type": "application/json" } },
      (response) => {
        let data = "";
        response.setEncoding("utf8");
        response.on("data", (part: string) => {
          data += part;
        });
        response.on("end", () => {
          try {
            sendJson(res, response.statusCode ?? 502, { ...JSON.parse(data), viewer });
          } catch {
            sendJson(res, 502, { error: "invalid local browser response" });
          }
          resolve();
        });
        response.on("error", () => {
          res.destroy();
          resolve();
        });
      },
    );
    res.once("close", () => upstream.destroy());
    upstream.on("error", () => {
      if (!res.destroyed) sendJson(res, 503, { error: "local browser worker unavailable for this session", id });
      resolve();
    });
    upstream.end(
      JSON.stringify({
        task,
        model: c.browserModel,
        token: req.headers[CAPABILITY_HEADER],
        egressToken,
        policy: c.egress,
        expires: c.exp,
      }),
    );
    await promise;
  },
};

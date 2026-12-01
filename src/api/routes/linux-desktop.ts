import { z } from "zod";
import { originOf } from "../../../plugins/chassis/src/http.ts";
import { relayWebSocket } from "../../../plugins/chassis/src/websocket-relay.ts";
import { CONTROL_PLANE_AUD } from "../../auth/capability-token.ts";
import { currentCapabilityRun } from "../../auth/current-capability-run.ts";
import { mintPortalIdentity, PORTAL_IDENTITY_HEADER } from "../../auth/portal-identity.ts";
import { mayDriveDesktop, isSessionTurn } from "../../core/turn-origin.ts";
import { desktopIdentityKey } from "../../deploy/linux-desktop.ts";
import { ownsWebThread, samePerson } from "../../directory/person.ts";
import { personalScope, type Session } from "../../types.ts";
import { sendJson } from "../http.ts";
import { sendLinuxDesktopInput } from "./apps.ts";
import { usesBrowserSession, type ApiCtx, type Route } from "./route.ts";

const desktopPath = "/v1/sessions/:id/computer/desktop";
const browser = { method: "GET", actor: "person", auth: "source", browser: "self" } as const;
const chord = z.array(z.string().min(1)).nonempty();
const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("screen") }),
  z.strictObject({ action: z.literal("key"), keys: chord }),
  z.strictObject({ action: z.literal("keys"), chords: z.array(chord).min(1).max(128) }),
  z.strictObject({
    action: z.literal("pointer"),
    x: z.int().min(0).max(32767),
    y: z.int().min(0).max(32767),
    click: z.boolean().optional(),
  }),
]);

async function privateChat(ctx: ApiCtx, session: Session | null, owner: string): Promise<boolean> {
  if (
    !session ||
    session.type !== "dm" ||
    session.ephemeral ||
    session.surface !== "web" ||
    session.origin !== "conversation" ||
    session.scopeId !== personalScope(owner) ||
    session.parentSessionId ||
    session.botWork ||
    !ownsWebThread(session.threadRef, owner)
  )
    return false;
  const people = await ctx.deps.sessions.participantsOf(session.id);
  return people.length > 0 && people.every((id) => samePerson(id, owner));
}

async function browserDesktop(ctx: ApiCtx, action: "list" | "preview" | "control"): Promise<void> {
  const { actor, deps, app, req, res, params, secret } = ctx;
  res.setHeader("cache-control", "no-store");
  if (!secret || !actor || actor.imp || !usesBrowserSession(req, browser))
    return sendJson(res, 403, { error: "owner_session_required" });
  const origin = req.headers.origin;
  const site = req.headers["sec-fetch-site"];
  if (
    ((origin !== undefined || ctx.upgrade) && origin !== originOf(deps.portalUrl!)) ||
    (site !== undefined && site !== "same-origin" && site !== "none")
  )
    return sendJson(res, 403, { error: "cross_origin_desktop_request" });
  if (!(await privateChat(ctx, await deps.sessions.get(params.id!), actor.p)))
    return sendJson(res, 404, { error: "not_found" });
  const desktops = await app.privateLinuxDesktops(actor.p, params.app);
  if (action === "list") {
    const root = `/api/sessions/${encodeURIComponent(params.id!)}/computer/desktop`;
    return sendJson(res, 200, {
      targets: desktops.map(({ id, displayName, name }) => {
        const target = `${root}/${encodeURIComponent(id)}`;
        return {
          id,
          label: displayName ?? name ?? "Linux desktop",
          previewUrl: `${target}/preview`,
          controlUrl: `${target}/control`,
        };
      }),
    });
  }
  const target = desktops[0];
  if (!target || !params.app || target.id !== params.app) return sendJson(res, 404, { error: "not_found" });
  if (action === "control" && !ctx.upgrade) return sendJson(res, 426, { error: "websocket_required" });
  const reach = await app.reachApp(target.id, actor.p);
  if (reach.status !== "ok") return sendJson(res, 404, { error: "not_found" });
  if (action === "preview") return sendLinuxDesktopInput(ctx, target, reach, { action: "screen" }, actor.exp);
  const { host, port } = reach.endpoint;
  const headers: Record<string, string> = {
    [PORTAL_IDENTITY_HEADER]: await mintPortalIdentity(
      { p: target.createdBy, exp: actor.exp },
      desktopIdentityKey(secret, target.id),
    ),
  };
  for (const name of ["sec-websocket-key", "sec-websocket-version", "sec-websocket-protocol"]) {
    const value = req.headers[name];
    if (typeof value === "string") headers[name] = value;
  }
  relayWebSocket(
    res,
    ctx.upgrade!,
    { tls: false, hostname: host, port, path: "/websockify", headers },
    "linux-desktop",
  );
}

async function agentDesktop(ctx: ApiCtx): Promise<void> {
  const { capability: cap, app, deps, res } = ctx;
  const denied = () => sendJson(res, 403, { error: "private_owner_turn_required" });
  if (
    !ctx.secret ||
    !cap?.threadRef ||
    !cap.sessionId ||
    cap.botActor ||
    !cap.personAuthority ||
    !cap.internalAudience ||
    cap.origin !== "conversation" ||
    cap.surface !== "web" ||
    cap.ephemeral ||
    cap.scopeId !== personalScope(cap.actorId) ||
    (cap.audienceScopeId && cap.audienceScopeId !== cap.scopeId)
  )
    return denied();
  const [run, session] = await Promise.all([currentCapabilityRun(cap, deps.runs), deps.sessions.get(cap.sessionId)]);
  if (
    !run ||
    !mayDriveDesktop(run.request) ||
    isSessionTurn(run.request) ||
    run.request.surface !== "web" ||
    run.request.conversation.kind !== "dm" ||
    run.request.conversation.threadRef !== cap.threadRef ||
    run.request.conversation.audience.some((person) => !samePerson(person.id, cap.actorId)) ||
    session?.threadRef !== cap.threadRef ||
    !(await privateChat(ctx, session, cap.actorId))
  )
    return denied();
  const parsed = input.safeParse(ctx.body);
  if (!parsed.success) return sendJson(res, 400, { error: "invalid_desktop_input" });
  const [target] = await app.privateLinuxDesktops(cap.actorId, ctx.params.id!);
  if (!target || target.id !== ctx.params.id) return denied();
  const reach = await app.reachApp(target.id, cap.actorId);
  if (reach.status !== "ok") return denied();
  const current = await currentCapabilityRun(cap, deps.runs);
  if (!current) return denied();
  return sendLinuxDesktopInput(ctx, target, reach, parsed.data, Math.min(cap.exp || Infinity, current.leaseExpiresAt!));
}

export const desktopControlRoute = {
  ...browser,
  path: `${desktopPath}/:app/control`,
  handle: (ctx: ApiCtx) => browserDesktop(ctx, "control"),
};

export const linuxDesktopRoutes: ReadonlyArray<Route> = [
  { ...browser, path: desktopPath, handle: (ctx) => browserDesktop(ctx, "list") },
  { ...browser, path: `${desktopPath}/:app/preview`, handle: (ctx) => browserDesktop(ctx, "preview") },
  desktopControlRoute,
  { method: "POST", path: "/v1/apps/:id/linux-desktop", auth: { aud: CONTROL_PLANE_AUD }, handle: agentDesktop },
];

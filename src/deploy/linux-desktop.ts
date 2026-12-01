import { createHmac } from "node:crypto";
import { currentVersionOf, inPublisherLibrary, type PublishedApp } from "./deploy-store.ts";

export const LINUX_DESKTOP_ENTRYPOINT = "/usr/bin/python3 -I /opt/qm-linux-desktop/server.py";

export function isLinuxDesktop(app: PublishedApp | null): boolean {
  return currentVersionOf(app)?.entrypoint === LINUX_DESKTOP_ENTRYPOINT;
}

export function privateDesktopHome(
  app: Pick<PublishedApp, "createdInScope" | "ownerScopeId" | "createdBy" | "public">,
): boolean {
  return !app.public && inPublisherLibrary(app) && app.createdInScope === app.ownerScopeId;
}

export function desktopViewerKey(secret: string, appId: string): string {
  return createHmac("sha256", secret).update(`linux-desktop:${appId}`).digest("base64url");
}

export function desktopIdentityKey(secret: string, appId: string): string {
  return createHmac("sha256", desktopViewerKey(secret, appId)).update("linux-desktop").digest("hex");
}

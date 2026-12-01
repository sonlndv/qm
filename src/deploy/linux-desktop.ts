import { createHmac } from "node:crypto";
import { currentVersionOf, inPublisherLibrary, type PublishedApp } from "./deploy-store.ts";

export const LINUX_DESKTOP_ENTRYPOINT = "/usr/bin/python3 -I /opt/qm-linux-desktop/server.py";

export function isLinuxDesktop(app: PublishedApp | null): boolean {
  return currentVersionOf(app)?.entrypoint === LINUX_DESKTOP_ENTRYPOINT;
}

export function privateDesktopHome(app: PublishedApp): boolean {
  return !app.public && inPublisherLibrary(app) && (!app.createdInScope || app.createdInScope === app.ownerScopeId);
}

export function desktopIdentityKey(viewerKey: string): string {
  return createHmac("sha256", viewerKey).update("linux-desktop").digest("hex");
}

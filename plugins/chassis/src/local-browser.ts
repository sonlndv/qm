import { createHash } from "node:crypto";
import { join } from "node:path";

export interface LocalBrowserConfig {
  socketDir: string;
  viewerAssets: string;
}

export interface LocalBrowserOwner {
  userId: string;
  tenant: string;
}

export function localBrowserFromEnv(env: NodeJS.ProcessEnv): LocalBrowserConfig | undefined {
  if (!env.QM_LOCAL_BROWSER_DIR) return undefined;
  return { socketDir: env.QM_LOCAL_BROWSER_DIR, viewerAssets: env.QM_NOVNC_DIR || "/usr/share/novnc" };
}

const digest = (data: string) => createHash("sha256").update(data).digest("hex").slice(0, 32);

export const localBrowserId = (session: string) => digest(session);
export const localBrowserDir = (root: string, tenant: string, owner: string, id: string) =>
  join(root, digest(JSON.stringify([tenant, owner, id])));

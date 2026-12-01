import { readFile, stat } from "node:fs/promises";
import { join, extname } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { json } from "../../chassis/src/http.ts";
import { localBrowserDir, type LocalBrowserConfig, type LocalBrowserOwner } from "../../chassis/src/local-browser.ts";
import { relayWebSocket, type UpgradeTarget } from "../../chassis/src/websocket-relay.ts";

export async function localBrowserViewer(
  config: LocalBrowserConfig | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  origin: string,
  principal: LocalBrowserOwner | undefined,
  upgrade?: UpgradeTarget,
): Promise<void> {
  const parts = /^\/local-browser\/([0-9a-f]{32})\/(.*)$/.exec(url.pathname);
  if (!config || !parts || req.method !== "GET") return json(res, 404, { error: "not_found" });
  if (!principal) return json(res, 401, { error: "sign in to open your browser" });
  if (
    req.headers.host !== new URL(origin).host ||
    (req.headers.origin && req.headers.origin !== origin) ||
    (upgrade && (req.headers.origin !== origin || parts[2] !== "websockify"))
  )
    return json(res, 403, { error: "same-origin browser required" });
  const socketPath = join(
    localBrowserDir(config.socketDir, principal.tenant, principal.userId, parts[1]!),
    "viewer.sock",
  );
  if (!(await stat(socketPath).catch(() => null))?.isSocket())
    return json(res, 404, { error: "no active browser for this account" });
  if (upgrade) {
    const headers: Record<string, string> = {};
    for (const key of ["sec-websocket-version", "sec-websocket-key", "sec-websocket-protocol"]) {
      const value = req.headers[key];
      if (typeof value === "string") headers[key] = value;
    }
    relayWebSocket(
      res,
      upgrade,
      { tls: false, hostname: "localhost", socketPath, path: "/", headers },
      "local-browser",
    );
    return;
  }
  res.setHeader("cache-control", "no-store");
  res.setHeader(
    "content-security-policy",
    `default-src 'none'; script-src 'self' 'sha256-/9PPJp0RDtPobChVxkPiMU+aOqJaic/KxxORSdYVFHE='; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; connect-src 'self' ${origin.replace(/^http/, "ws")}; img-src 'self' data: blob:; font-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'`,
  );
  const asset = parts[2]!;
  if (!asset) {
    res.writeHead(302, { location: `vnc.html?autoconnect=1&resize=scale&path=local-browser/${parts[1]}/websockify` });
    return void res.end();
  }
  if (asset === "defaults.json") return json(res, 200, { resize: "scale", autoconnect: true });
  if (asset === "mandatory.json") {
    const portal = new URL(origin);
    return json(res, 200, {
      host: portal.hostname,
      port: portal.port,
      encrypt: portal.protocol === "https:",
      path: `local-browser/${parts[1]}/websockify`,
    });
  }
  if (asset !== "vnc.html" && !/^(?:core|app|vendor)\/(?:[\w.-]+\/)*[\w.-]+$/.test(asset))
    return json(res, 404, { error: "not_found" });
  if (asset.split("/").some((p) => p === ".." || p === ".")) return json(res, 404, { error: "not_found" });
  const file = await readFile(join(config.viewerAssets, asset)).catch(() => null);
  if (!file) return json(res, 404, { error: "viewer asset unavailable" });
  const types: Record<string, string> = {
    ".html": "text/html",
    ".js": "application/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json",
    ".woff": "font/woff",
  };
  res.writeHead(200, { "content-type": types[extname(asset)] ?? "application/octet-stream" });
  res.end(file);
}

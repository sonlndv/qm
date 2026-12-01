import { readFile } from "node:fs/promises";
import { join, extname } from "node:path";
import { get, type IncomingMessage, type ServerResponse } from "node:http";
import { json, relayStream } from "../../chassis/src/http.ts";
import { localBrowserDir, type LocalBrowserConfig, type LocalBrowserOwner } from "../../chassis/src/local-browser.ts";
import { relayWebSocket, type UpgradeTarget } from "../../chassis/src/websocket-relay.ts";
import { readCookie } from "./session.ts";

export function localBrowserDiscoverySession(pathname: string): string | undefined {
  if (!pathname.endsWith("/computer/browser")) return;
  const parts = pathname.split("/");
  return parts.length === 6 && parts[1] === "api" && parts[2] === "sessions" ? parts[3] : undefined;
}

function workerRead(socketPath: string, path: "/ready" | "/preview", res: ServerResponse) {
  const { promise, resolve, reject } = Promise.withResolvers<IncomingMessage | null>();
  const req = get({ socketPath, path }, resolve);
  req.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(null);
    else reject(error);
  });
  res.once("close", () => req.destroy());
  return promise;
}

export async function localBrowserViewer(
  config: LocalBrowserConfig | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  origin: string,
  core: string,
  discovery: string | undefined,
  upgrade?: UpgradeTarget,
): Promise<void> {
  res.setHeader("cache-control", "no-store");
  const [, provider, routeSession, ...assetParts] = url.pathname.split("/");
  const session = discovery ?? (provider === "local-browser" && routeSession);
  if (!session || req.method !== "GET") return json(res, 404, { error: "not_found" });
  const asset = discovery ? "" : assetParts.join("/");
  if (
    req.headers.host !== new URL(origin).host ||
    (req.headers.origin && req.headers.origin !== origin) ||
    ["cross-site", "same-site"].includes(String(req.headers["sec-fetch-site"])) ||
    (upgrade && (req.headers.origin !== origin || asset !== "websockify"))
  )
    return json(res, 403, { error: "same-origin browser required" });
  if (discovery || !asset || asset === "preview" || asset === "websockify") {
    if (url.search) return json(res, 400, { error: "unexpected browser parameters" });
    const cookie = ["portal_session", "portal_impersonate"]
      .flatMap((name) => {
        const value = readCookie(req.headers.cookie, name);
        return value ? [`${name}=${encodeURIComponent(value)}`] : [];
      })
      .join("; ");
    const access = await fetch(`${core}/v1/local-browser/sessions/${encodeURIComponent(session)}`, {
      headers: { cookie },
      redirect: "error",
    });
    if (!access.ok) {
      await access.body?.cancel();
      return json(res, access.status, { error: "private browser access unavailable" });
    }
    const { tenant, userId, id } = (await access.json()) as LocalBrowserOwner & { id: string };
    const dir = config && localBrowserDir(config.socketDir, tenant, userId, id);
    const base = `/local-browser/${encodeURIComponent(session)}/`;
    if (discovery || asset === "preview") {
      const response = dir ? await workerRead(join(dir, "agent.sock"), discovery ? "/ready" : "/preview", res) : null;
      if (!response || response.statusCode === 404) {
        response?.resume();
        return discovery ? json(res, 200, { targets: [] }) : json(res, 404, { error: "browser unavailable" });
      }
      if (discovery && response.statusCode === 204) {
        response.resume();
        return json(res, 200, {
          targets: [{ id, label: "Browser Use", previewUrl: base + "preview", controlUrl: base + "websockify" }],
        });
      }
      if (!discovery && response.statusCode === 200 && response.headers["content-type"] === "image/jpeg") {
        res.writeHead(200, { "content-type": "image/jpeg" });
        return relayStream(response, res);
      }
      response.resume();
      return json(res, 502, { error: "local browser display unavailable" });
    }
    if (!dir) return json(res, 404, { error: "browser unavailable" });
    if (!asset) {
      res.writeHead(302, { location: "vnc.html" });
      return void res.end();
    }
    if (!upgrade) return json(res, 404, { error: "websocket required" });
    const headers: Record<string, string> = {};
    for (const key of ["sec-websocket-version", "sec-websocket-key", "sec-websocket-protocol"]) {
      const value = req.headers[key];
      if (typeof value === "string") headers[key] = value;
    }
    relayWebSocket(
      res,
      upgrade,
      { tls: false, hostname: "localhost", socketPath: join(dir, "viewer.sock"), path: "/", headers },
      "local-browser",
    );
    return;
  }
  if (!config || upgrade) return json(res, 404, { error: "not_found" });
  res.setHeader(
    "content-security-policy",
    `default-src 'none'; script-src 'self' 'sha256-/9PPJp0RDtPobChVxkPiMU+aOqJaic/KxxORSdYVFHE='; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; connect-src 'self' ${origin.replace("http", "ws")}; img-src 'self' data: blob:; font-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'`,
  );
  if (asset === "defaults.json") return json(res, 200, { resize: "scale", autoconnect: true });
  if (asset === "mandatory.json") {
    const portal = new URL(origin);
    return json(res, 200, {
      host: portal.hostname,
      port: portal.port,
      encrypt: portal.protocol === "https:",
      path: `local-browser/${session}/websockify`,
    });
  }
  if (
    asset !== "vnc.html" &&
    (!["core", "app", "vendor"].includes(assetParts[0] ?? "") ||
      assetParts.length < 2 ||
      assetParts.some((part) => !part || part === ".." || part === "." || part.includes("%") || part.includes("\\")))
  )
    return json(res, 404, { error: "not_found" });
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

export const WEB_VIEWS = [
  "chats",
  "inbox",
  "calendar",
  "contexts",
  "webhooks",
  "crons",
  "loops",
  "files",
  "keychain",
  "apps",
  "memory",
  "skills",
  "personas",
  "settings",
] as const;

export const WEB_VIEW_ALIASES = new Map<string, (typeof WEB_VIEWS)[number]>([
  ["s", "chats"],
  ["c", "chats"],
  ["sessions", "chats"],
  ["projects", "contexts"],
  ["bots", "personas"],
  ["connectors", "keychain"],
]);
const WEB_PAGE_ROOTS = [...WEB_VIEWS, ...WEB_VIEW_ALIASES.keys(), "new", "onboard", "app-edit", "app-share"];

export function sessionPath(sessionId: string) {
  return `/s/${encodeURIComponent(sessionId)}`;
}

export function webPathSegments(pathname: string) {
  const relative = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  return relative.split("/").map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return null;
    }
  });
}

export function classifyWebPath(pathname: string, brokerPaths: readonly string[]) {
  const segments = webPathSegments(pathname);
  if (segments.includes(null)) return 400;
  const decoded = "/" + segments.join("/");
  if (decoded.includes("\\")) return 403;
  if (decoded.includes("\0") || brokerPaths.includes(pathname) || brokerPaths.includes(decoded)) return 404;
  if (pathname === "/" || pathname === "/index.html" || WEB_PAGE_ROOTS.includes(segments[0]!)) return 200;
  return decoded;
}

export function authBrokerMount(env: Readonly<Record<string, string | undefined>>) {
  const trimSlash = (value: string) => (value.endsWith("/") ? value.slice(0, -1) : value);
  const prefix = trimSlash(env.AUTH_BROKER_PREFIX ?? "/idp");
  const upstream = trimSlash(env.AUTH_BROKER_UPSTREAM ?? "");
  const paths = upstream && prefix ? [prefix + "/authorize", prefix + "/verify"] : [];
  return { prefix, upstream, paths };
}

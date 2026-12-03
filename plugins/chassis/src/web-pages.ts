export const WEB_VIEWS = [
  "chats",
  "inbox",
  "calendar",
  "app",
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
  ["bots", "personas"],
  ["connectors", "keychain"],
]);
const EMBED_PAGES = ["app-edit", "app-share"];
const WEB_PAGE_ROOTS = [...WEB_VIEWS, ...WEB_VIEW_ALIASES.keys(), "new", "onboard", ...EMBED_PAGES];

export function sessionPath(sessionId: string) {
  return `/s/${encodeURIComponent(sessionId)}`;
}

export function contextPath(scopeId: string) {
  return `/contexts?scope=${encodeURIComponent(scopeId)}`;
}

export function decodeWebSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function webPathSegments(pathname: string) {
  const relative = pathname.startsWith("/") ? pathname.slice(1) : pathname;
  return relative.split("/").map(decodeWebSegment);
}

export function classifyWebPath({ pathname, searchParams }: URL, brokerPaths: readonly string[]) {
  const segments = webPathSegments(pathname);
  if (segments.includes(null)) return 400;
  const decoded = "/" + segments.join("/");
  if (decoded.includes("\\")) return 403;
  if (decoded.includes("\0") || brokerPaths.includes(pathname) || brokerPaths.includes(decoded)) return 404;
  const root = segments[0]!;
  if (pathname === "/" || pathname === "/index.html" || WEB_PAGE_ROOTS.includes(root)) {
    const view = searchParams.get("view") ?? root;
    const embed = segments.length === 1 && view === root && EMBED_PAGES.includes(root);
    return { page: embed ? "app-embed" : "shell" };
  }
  return decoded;
}

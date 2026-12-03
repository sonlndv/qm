import {
  contextPath,
  decodeWebSegment,
  sessionPath,
  WEB_VIEW_ALIASES,
  webPathSegments,
} from "../../chassis/src/web-pages.ts";
import { messageLinkSeq } from "./message-link.ts";

export const UI_BASE = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(
  /\/$/,
  "",
);

export function deepLinkPath(
  base: string,
  view: string,
  sessionId: string | null,
  contextScope?: string | null,
  itemId?: string | null,
  sub?: string | null,
): string {
  const b = base.replace(/\/$/, "");
  if (view === "contexts" && contextScope) {
    if (itemId) throw new Error("the contexts view is addressed by scope, not by item id");
    return b + contextPath(contextScope);
  }
  if (view !== "chats") {
    const segment = view === "personas" ? "bots" : view;
    const itemPart = itemId ? `/${encodeURIComponent(itemId)}` : "";
    const subPart = itemId && sub ? `/${encodeURIComponent(sub)}` : "";
    return `${b}/${encodeURIComponent(segment)}${itemPart}${subPart}`;
  }
  if (itemId) throw new Error("the chats view is addressed by session, not by item id");
  return sessionId ? b + sessionPath(sessionId) : `${b}/`;
}

export function hashTarget(hash: string): string | null {
  return decodeWebSegment(hash.slice(1)) || null;
}

export function parseDeepLink(
  base: string,
  pathname: string,
  search: string,
): { view: string | null; session: string | null; item: string | null; sub?: string } {
  const params = new URLSearchParams(search);
  const b = base.replace(/\/$/, "");
  const rel = pathname.startsWith(b) ? pathname.slice(b.length) : pathname;
  const [root, resource, sub] = webPathSegments(rel);
  const pathView = root || null;
  const alias = pathView && WEB_VIEW_ALIASES.get(pathView);
  const sessionRoute = alias === "chats";
  const requestedView = params.get("view") ?? alias ?? pathView;
  return {
    view: requestedView === "connectors" ? "keychain" : requestedView,
    session: (sessionRoute && resource) || params.get("session"),
    item: sessionRoute ? null : resource || null,
    ...(root === "bots" && resource && sub === "manage" ? { sub } : {}),
  };
}

export function sessionLink(origin: string, base: string, sessionId: string, seq?: number): string {
  const suffix = seq !== undefined && Number.isSafeInteger(seq) && seq >= 0 ? `?seq=${seq}` : "";
  return `${origin}${deepLinkPath(base, "chats", sessionId)}${suffix}`;
}

function inAppLink(
  href: string,
  origin: string,
  base: string,
): { url: URL; view: string | null; session: string | null } | null {
  let url: URL;
  try {
    url = new URL(href, origin);
  } catch {
    return null;
  }
  const b = base.replace(/\/$/, "");
  if (url.origin !== origin || (b && url.pathname !== b && !url.pathname.startsWith(`${b}/`))) return null;
  return { url, ...parseDeepLink(b, url.pathname, url.search) };
}

export function sessionLinkTarget(
  href: string,
  origin: string,
  base: string,
): { session: string; seq: number | null } | null {
  const link = inAppLink(href, origin, base);
  if (link?.view !== "chats" || !link.session) return null;
  return { session: link.session, seq: messageLinkSeq(link.url.search) };
}

export function fileLinkTarget(href: string, origin: string, base: string): string | null {
  const link = inAppLink(href, origin, base);
  return link?.view === "files" ? link.url.searchParams.get("file") : null;
}

export function isPlainLeftClick(e: MouseEvent): boolean {
  return !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0);
}

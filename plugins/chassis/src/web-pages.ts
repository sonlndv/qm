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
export const WEB_PAGE_ROOTS = [...WEB_VIEWS, ...WEB_VIEW_ALIASES.keys(), "new", "onboard", "app-edit", "app-share"];

export function authBrokerMount(env: Readonly<Record<string, string | undefined>>) {
  const raw = env.AUTH_BROKER_PREFIX ?? "/idp";
  const prefix = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const paths = env.AUTH_BROKER_UPSTREAM && prefix ? [prefix + "/authorize", prefix + "/verify"] : [];
  return { prefix, paths };
}

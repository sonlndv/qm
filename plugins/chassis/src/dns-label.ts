export const DNS_LABEL_MAX = 63;

const LABEL_CHARS = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

export function isDnsLabel(label: string): boolean {
  return label.length <= DNS_LABEL_MAX && LABEL_CHARS.test(label);
}

export function isDnsName(name: string): boolean {
  return name.split(".").every(isDnsLabel);
}

const APP_HANDLE_MIN = 2;
export const APP_HANDLE_MAX = DNS_LABEL_MAX - "-a".length;
export const APP_HANDLE_CHARS = `${APP_HANDLE_MIN}–${APP_HANDLE_MAX} lowercase letters, digits or hyphens, not starting or ending with a hyphen`;

export function isAppHandleShape(handle: string): boolean {
  return handle.length >= APP_HANDLE_MIN && handle.length <= APP_HANDLE_MAX && LABEL_CHARS.test(handle);
}

export function hostOfUrl(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname.toLowerCase() : "";
  } catch {
    return "";
  }
}

export function appsDomainLabel(
  host: string | undefined,
  appsDomain: string | undefined,
  publicWebUrl: string | undefined,
): string | null {
  if (!appsDomain) return null;
  const requestHost = (host ?? "").toLowerCase().split(":")[0]!;
  const apps = appsDomain.toLowerCase();
  if (requestHost === hostOfUrl(publicWebUrl)) return null;
  if (requestHost === apps) return "";
  return requestHost.endsWith(`.${apps}`) ? requestHost.slice(0, -apps.length - 1) : null;
}

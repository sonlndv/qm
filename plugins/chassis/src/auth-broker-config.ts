export function authBrokerMount(env: Readonly<Record<string, string | undefined>>) {
  const trimSlash = (value: string) => (value.endsWith("/") ? value.slice(0, -1) : value);
  const prefix = trimSlash(env.AUTH_BROKER_PREFIX ?? "/idp");
  const upstream = trimSlash(env.AUTH_BROKER_UPSTREAM ?? "");
  const paths = upstream && prefix ? [prefix + "/authorize", prefix + "/verify"] : [];
  return { prefix, upstream, paths };
}

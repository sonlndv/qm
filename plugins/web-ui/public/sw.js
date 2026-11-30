const release = "__QM_RELEASE__";
const cachePrefix = "qm-shell-";
const cacheName = cachePrefix + release;
const startupAssets = ["__QM_ASSETS__"];

async function installShell() {
  const cache = await caches.open(cacheName);
  const shell = await fetch("/", { cache: "no-cache", redirect: "error" });
  if (!shell.ok || shell.headers.get("x-qm-release") !== release) {
    throw new Error(`Unable to cache the shell for release ${release} (HTTP ${shell.status})`);
  }
  await cache.addAll(startupAssets.map((url) => new Request(url, { redirect: "error" })));
  await cache.put("/", shell);
}

self.addEventListener("install", (event) => event.waitUntil(installShell()));

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const stale = (await caches.keys()).filter((key) => key.startsWith(cachePrefix) && key !== cacheName);
      await Promise.all(stale.map((key) => caches.delete(key)));
      await self.clients.claim();
    })(),
  );
});

async function navigate(request) {
  try {
    return await fetch(request);
  } catch (error) {
    const shell = await caches.match("/", { cacheName });
    if (shell) return shell;
    throw error;
  }
}

async function asset(event) {
  const { request } = event;
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.status === 200 && !response.redirected) event.waitUntil(cache.put(request, response.clone()));
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (origin !== self.location.origin || request.method !== "GET" || request.headers.has("range")) return;
  if (["api", "v1", "auth", "d"].includes(pathname.split("/")[1])) return;
  if (pathname.startsWith("/assets/")) event.respondWith(asset(event));
  else if (request.mode === "navigate") event.respondWith(navigate(request));
});

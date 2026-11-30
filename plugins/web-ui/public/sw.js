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

function appOwned({ origin, pathname }) {
  return origin === self.location.origin && !["api", "v1", "auth", "d"].includes(pathname.split("/")[1]);
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (!appOwned(url) || request.method !== "GET" || request.headers.has("range")) return;
  if (url.pathname.startsWith("/assets/")) event.respondWith(asset(event));
  else if (request.mode === "navigate") event.respondWith(navigate(request));
});

function requestOpenSession(client, sessionId) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (opened) => {
      clearTimeout(deadline);
      port1.close();
      resolve(opened);
    };
    const deadline = setTimeout(() => finish(false), 1000);
    port1.onmessage = (event) => finish(event.data === true);
    client.postMessage({ type: "qm:open-session", sessionId }, [port2]);
  });
}

self.addEventListener("push", (event) => {
  const { sessionId, title = "New reply", body } = event.data?.json() ?? {};
  event.waitUntil(self.registration.showNotification(title, { body, tag: sessionId }));
});

async function openReply(sessionId) {
  try {
    const windows = await self.clients.matchAll({ type: "window" });
    const client = windows.find((win) => win.frameType !== "nested" && appOwned(new URL(win.url)));
    if (client && sessionId && (await requestOpenSession(client, sessionId))) {
      await client.focus();
      return;
    }
  } catch (error) {
    console.warn("Unable to open reply in an existing window", error);
  }
  const url = new URL("/", self.location.origin);
  if (sessionId) url.searchParams.set("session", sessionId);
  await self.clients.openWindow(url.href);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openReply(event.notification.tag));
});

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

function isViewing(client, sessionId) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (viewing) => {
      clearTimeout(deadline);
      port1.close();
      resolve(viewing);
    };
    const deadline = setTimeout(() => finish(false), 1000);
    port1.onmessage = (event) => finish(event.data === true);
    client.postMessage({ type: "qm:viewing-session", sessionId }, [port2]);
  });
}

async function appWindows() {
  const windows = await self.clients.matchAll({ type: "window" });
  return windows.filter((client) => {
    const { origin, pathname } = new URL(client.url);
    return (
      origin === self.location.origin &&
      client.frameType !== "nested" &&
      !["auth", "d", "api", "v1"].includes(pathname.split("/")[1])
    );
  });
}

async function notifyReply({ sessionId, title, body }) {
  const windows = await appWindows();
  const focused = windows.filter((client) => client.focused && client.visibilityState === "visible");
  if ((await Promise.all(focused.map((client) => isViewing(client, sessionId)))).includes(true)) return;
  await self.registration.showNotification(title, { body, tag: sessionId });
}

self.addEventListener("push", (event) => {
  if (event.data) event.waitUntil(notifyReply(event.data.json()));
});

async function openReply(sessionId) {
  const [client] = await appWindows();
  if (client) {
    await client.focus();
    client.postMessage({ type: "qm:open-session", sessionId });
    return;
  }
  const url = new URL("/", self.location.origin);
  url.searchParams.set("session", sessionId);
  await self.clients.openWindow(url.href);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openReply(event.notification.tag));
});

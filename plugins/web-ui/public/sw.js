const release = "__QM_RELEASE__";
const cachePrefix = "qm-shell-";
const cacheName = cachePrefix + release;
const classifyWebPath = "__QM_CLASSIFY_PATH__";
const pageRoots = ["__QM_PAGE_ROOTS__"];
const brokerPaths = ["__QM_BROKER_PATHS__"];
const startupAssets = ["__QM_ASSETS__"];

async function installShell() {
  const cache = await caches.open(cacheName);
  const shell = await fetch("/", { cache: "no-cache", redirect: "error" });
  const observed = shell.headers.get("x-qm-release");
  if (!shell.ok || observed !== release) {
    throw new Error(
      `Unable to cache the shell for release ${release} (x-qm-release ${observed ?? "missing"}, HTTP ${shell.status})`,
    );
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
    const shell = await caches.match("/", { cacheName }).catch((cacheError) => {
      throw new AggregateError([error, cacheError], "Navigation and offline shell lookup both failed");
    });
    if (shell) return shell;
    throw error;
  }
}

async function asset(request) {
  return (await caches.match(request, { cacheName })) ?? fetch(request);
}

function appPage({ origin, pathname }) {
  return origin === self.location.origin && classifyWebPath(pathname, pageRoots, brokerPaths) === 200;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== "GET" || request.headers.has("range")) return;
  if (url.pathname.startsWith("/assets/")) event.respondWith(asset(request));
  else if (request.mode === "navigate" && appPage(url)) event.respondWith(navigate(request));
});

self.addEventListener("push", (event) => {
  const { sessionId, title = "New reply", body } = event.data?.json() ?? {};
  event.waitUntil(self.registration.showNotification(title, { body, tag: sessionId }));
});

async function openReply(sessionId) {
  const url = new URL("/", self.location.origin);
  if (sessionId) url.searchParams.set("session", sessionId);
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const client = windows.find((win) => win.frameType !== "nested" && appPage(new URL(win.url)));
  if (client) {
    await client.focus().catch((error) => console.warn("Unable to focus reply window", error));
    try {
      if (await client.navigate(url.href)) return;
    } catch (error) {
      console.warn("Unable to navigate reply window", error);
    }
  }
  await self.clients.openWindow(url.href);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openReply(event.notification.tag));
});

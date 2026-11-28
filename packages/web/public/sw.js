/*
 * Dendrop's service worker: keeps the app on the device so it opens at once, and shows phone and
 * browser notifications from Web Push.
 *
 * A push only ever says what kind of thing happened ({"type":"message"}, "mention", "call" or
 * "event"), never who sent it or what it says, so this file holds the only words a notification
 * can show. Tapping one opens Dendrop, which shows the rest.
 */
const TEXT = {
  message: { title: "Dendrop", body: "You have a new message" },
  mention: { title: "Dendrop", body: "Someone mentioned you" },
  call: { title: "Incoming call", body: "Someone is calling you on Dendrop" },
  event: { title: "Event starting", body: "An event you're going to is starting soon" },
};

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

/*
 * Opening Dendrop: the page (index.html) and the app's code come from this device, so it shows
 * straight away, even on a slow connection or with the server down. A fresh copy of the page is
 * fetched at the same time and used next time, so an updated server shows up on the next start.
 * The code under /assets/ has a hash in each file name, so a saved file never goes stale.
 * Nothing from /api/ (chats, messages, files) is kept here.
 */
const SHELL = "dendrop-shell-v1";
const ASSETS = "dendrop-assets-v1";
/** Old app versions' files are dropped once there are more than this many. */
const MAX_ASSETS = 80;

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  if (req.mode === "navigate") {
    // App routes ("/", "/invite/…") are all index.html; a file someone opens (an icon) is not.
    if (/\.[a-z0-9]+$/i.test(url.pathname) && url.pathname !== "/index.html") return;
    e.respondWith(openApp(e));
  } else if (url.pathname.startsWith("/assets/")) {
    e.respondWith(appFile(req));
  } else if (/^\/[\w.-]+\.(svg|png|webmanifest)$/.test(url.pathname)) {
    // The raccoon and app icons: shown from the device, refreshed in the background.
    e.respondWith(iconFile(e));
  }
});

async function iconFile(e) {
  const cache = await caches.open(SHELL);
  const saved = await cache.match(e.request);
  let kept;
  const fresh = fetch(e.request).then((res) => ((kept = res.ok ? cache.put(e.request, res.clone()) : undefined), res));
  e.waitUntil(fresh.then(() => kept).catch(() => {}));
  return saved || fresh;
}

async function openApp(e) {
  const cache = await caches.open(SHELL);
  const saved = await cache.match("/");
  let kept;
  // Copied before the page gets the response, so both can read it.
  const fresh = fetch(e.request).then((res) => ((kept = keepApp(cache, res.clone())), res));
  e.waitUntil(fresh.then(() => kept).catch(() => {}));
  return saved || fresh;
}

async function keepApp(cache, res) {
  if (!res.ok || !(res.headers.get("content-type") || "").includes("text/html")) return;
  const html = await res.clone().text();
  await cache.put("/", res);
  // Fetch the new version's code now too, so next time it opens without waiting on the network.
  const files = [...new Set(html.match(/\/assets\/[\w.-]+/g) || [])];
  await Promise.all(files.map((f) => appFile(new Request(f)).catch(() => {})));
}

async function appFile(req) {
  const cache = await caches.open(ASSETS);
  const saved = await cache.match(req);
  if (saved) return saved;
  const res = await fetch(req);
  if (res.ok) {
    await cache.put(req, res.clone());
    const keys = await cache.keys();
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(old);
  }
  return res;
}

self.addEventListener("push", (e) => {
  let type = "message";
  try {
    const t = e.data && e.data.json().type;
    if (typeof t === "string" && TEXT[t]) type = t;
  } catch {
    // Not JSON: still a wake-up for a message.
  }
  e.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      // Dendrop is open in front of you and already shows new messages.
      if ((type === "message" || type === "mention") && windows.some((w) => w.visibilityState === "visible" && w.focused)) return;
      const { title, body } = TEXT[type];
      await self.registration.showNotification(title, {
        body,
        // One notification per kind: a burst of messages updates it instead of piling up.
        tag: type,
        renotify: true,
        requireInteraction: type === "call",
        icon: "/icon-192.png",
        badge: "/badge-96.png",
        data: { url: "/" },
      });
    })(),
  );
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (open) return open.focus();
      return self.clients.openWindow("/");
    })(),
  );
});

// The browser replaced the subscription (keys rotated): hand the new one to the server.
self.addEventListener("pushsubscriptionchange", (e) => {
  e.waitUntil(
    (async () => {
      const cfg = await fetch("/api/push/config", { credentials: "same-origin" }).then((r) => r.json());
      const sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: cfg.vapidPublicKey });
      await fetch("/api/push/subscriptions", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...sub.toJSON(), provider: "webpush" }),
      });
    })().catch(() => {}),
  );
});

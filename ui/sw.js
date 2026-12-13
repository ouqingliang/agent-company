// Lightweight PWA Service Worker for installability.
// Strictly bypasses /api/* and SSE streams so live control-plane data is never stale or buffered.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return;
  const accept = req.headers.get("accept") || "";
  if (accept.includes("text/event-stream")) return;

  event.respondWith(fetch(req));
});

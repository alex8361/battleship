// Offline support: cache the game so single-player (vs Computer) works
// with no network after the first online visit. Network-first for pages
// and code so new builds still arrive when online; cache is the fallback.
const CACHE = "battleship-v58";
const CORE = [
  "./", "./index.html", "./app.js?v=58", "./style.css?v=58",
  "./manifest.webmanifest", "./icon.svg",
];
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then(async (c) => {
    await c.addAll(CORE);
    try { await c.add(new Request("https://unpkg.com/peerjs@1.5.4/dist/peerjs.min.js", { mode: "no-cors" })); } catch (err) {}
    return self.skipWaiting();
  }));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((keys) =>
    Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
  ).then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(
    fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
      return res;
    }).catch(async () => {
      const hit = await caches.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      if (e.request.mode === "navigate") return caches.match("./index.html");
      throw new Error("offline and not cached");
    })
  );
});

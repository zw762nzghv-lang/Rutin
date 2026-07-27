/* =============================================================
   Service Worker — tam offline destek
   Uygulama kabuğu (app shell) önbelleğe alınır; internetsizken
   iPad'de ana ekrandan açılınca her şey yerelden servis edilir.

   Sürümü değiştirince (CACHE_VERSION) eski önbellek temizlenir.
   ============================================================= */

const CACHE_VERSION = "rutin-v1";
const CORE_ASSETS = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./manifest.json",
  "./icons/icon.svg",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./icons/apple-touch-icon.png",
];

// Kurulum: çekirdek dosyaları önbelleğe al.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(CORE_ASSETS))
  );
  self.skipWaiting();
});

// Etkinleşme: eski sürüm önbelleklerini sil.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// İstekler: önce önbellek, yoksa ağ (ve ağdan geleni önbelleğe ekle).
// Yalnızca GET ve aynı kaynak istekleri ele alınır.
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req)
        .then((res) => {
          // Başarılı yanıtları çalışma zamanında önbelleğe al.
          if (res && res.status === 200 && res.type === "basic") {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(req, copy));
          }
          return res;
        })
        .catch(() => {
          // Ağ yoksa ve gezinme isteğiyse kabuğu (index.html) döndür.
          if (req.mode === "navigate") return caches.match("./index.html");
          return caches.match(req);
        });
    })
  );
});

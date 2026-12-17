// 몽치바스 서비스워커 - 화면 파일은 항상 최신 우선(네트워크 먼저), 실패 시 저장본 사용 + 푸시 알림
const CACHE = "mcb-v114";
const ASSETS = ["./", "./index.html", "./manifest.json", "./icon-192.png", "./icon-512.png", "./icon-maskable-512.png", "./apple-touch-icon.png", "./favicon.ico", "./badge-96.png"];
self.addEventListener("install", e => { self.skipWaiting(); e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS))); });
self.addEventListener("activate", e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== "mcb-badge").map(k => caches.delete(k)))).then(() => self.clients.claim())
));
self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request, { cache: "no-cache" }).then(res => { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return res; })
      .catch(() => caches.match(e.request))
  );
});

// ===== 푸시 알림 (Firebase Cloud Messaging) =====
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js");
firebase.initializeApp({
  apiKey: "AIzaSyDhFYYDUr_SkDcI9b67f73UJDZ_J3Zt3Lo",
  authDomain: "mongchibas-zip.firebaseapp.com",
  projectId: "mongchibas-zip",
  storageBucket: "mongchibas-zip.firebasestorage.app",
  messagingSenderId: "794707665187",
  appId: "1:794707665187:web:e947c9db146b41b0922c96"
});
// 앱이 닫혀 있을 때 알림이 오면 아이콘 뱃지 숫자를 1씩 올림 (아이폰·PC 등 뱃지 지원 기기)
async function bumpBadge(){
  try {
    const c = await caches.open("mcb-badge"), r = await c.match("n");
    const n = (r ? +(await r.text()) || 0 : 0) + 1;
    await c.put("n", new Response(String(n)));
    if (self.navigator.setAppBadge) await self.navigator.setAppBadge(n);
  } catch(e){}
}
firebase.messaging().onBackgroundMessage(payload => {
  const d = payload.data || {};
  bumpBadge();
  return self.registration.showNotification(d.title || "몽치바스", {
    body: d.body || "",
    icon: "icon-192.png",
    badge: "badge-96.png",
    tag: d.tag || undefined,       // 같은 방 알림은 하나로 묶음
    renotify: !!d.tag,
    data: { url: "./index.html" + (d.room ? "#room=" + d.room : d.page ? "#page=" + d.page : "") }
  });
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  const target = new URL(e.notification.data?.url || "./index.html", self.registration.scope).href;
  e.waitUntil(clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
    for (const c of list) { if ("focus" in c) { c.postMessage({ open: target }); return c.focus(); } }
    return clients.openWindow(target);
  }));
});

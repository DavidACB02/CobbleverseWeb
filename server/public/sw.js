'use strict';
/* Service worker mínimo: permite instalar la web como app y abrirla aunque la red vaya lenta.
   Siempre intenta la red primero (para no servir versiones viejas); la caché es solo de respaldo.
   Nunca guarda la API, el WebSocket ni los sprites. */
const CACHE = 'cobbleweb-v1';
const SHELL = ['/', '/style.css', '/app.js', '/manifest.webmanifest', '/icons/icon-192.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => {
	e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
	const url = new URL(e.request.url);
	if (e.request.method !== 'GET' || url.origin !== location.origin) return;
	if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/ws') || url.pathname.startsWith('/sprites/') || url.pathname === '/config.js') return;
	e.respondWith(fetch(e.request).then(res => {
		if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
		return res;
	}).catch(() => caches.match(e.request).then(r => r || caches.match('/'))));
});

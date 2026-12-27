// Dessert Drop's service worker: keeps the whole game on the device and serves it from there.
//
// It is published as /index.service.worker.js, the address Godot's worker had, so that browsers and
// installed apps with the old version find it as an update. The page's "new version" banner spots
// it waiting and sends 'update'. tools/build_web.mjs fills in the version and the file list.

const VERSION = '__VERSION__';
const FILES = ['__FILES__'];
// Godot's caches had the same prefix, so they are cleared with our own old ones.
const PREFIX = 'Dessert Drop-sw-cache-';
const CACHE = PREFIX + VERSION;

self.addEventListener('install', (event) => {
	event.waitUntil(caches.open(CACHE).then((cache) =>
		// all or nothing, and past the HTTP cache, so files of two versions never mix
		cache.addAll(FILES.map((file) => new Request(file, { cache: 'no-cache' })))));
});

self.addEventListener('activate', (event) => {
	event.waitUntil((async () => {
		for (const key of await caches.keys()) {
			if (key.startsWith(PREFIX) && key !== CACHE) {
				await caches.delete(key);
			}
		}
		// Godot's worker turned this on; we never use the preloaded response
		if ('navigationPreload' in self.registration) {
			await self.registration.navigationPreload.disable();
		}
	})());
});

self.addEventListener('fetch', (event) => {
	const { request } = event;
	const url = new URL(request.url);
	if (request.method !== 'GET' || url.origin !== self.location.origin) {
		return;
	}
	const base = new URL('./', self.location).pathname;
	const name = url.pathname.startsWith(base) ? url.pathname.slice(base.length) || 'index.html' : '';
	if (!FILES.includes(name)) {
		return;
	}
	event.respondWith((async () => {
		const cache = await caches.open(CACHE);
		return await cache.match(name) || fetch(request);
	})());
});

self.addEventListener('message', (event) => {
	if (event.origin !== self.origin) {
		return;
	}
	if (event.data === 'update') {
		// take over, then reload every open tab of the game into this version
		event.waitUntil(self.skipWaiting()
			.then(() => self.clients.claim())
			.then(() => self.clients.matchAll({ type: 'window' }))
			.then((all) => Promise.all(all.map((client) => client.navigate(client.url)))));
	}
});

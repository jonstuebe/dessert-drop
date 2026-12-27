// Plays the built game in headless Chrome and checks it: `npm run build && npm run test:web`.
//
//   node tools/test_web.mjs [--old DIR] [--shots DIR] [--only NAME]
//
// --old DIR    also upgrade a player from the Godot build in DIR (service worker and save);
//              README.md says how to make one
// --shots DIR  save screenshots there
// CHROME names another browser. It always runs with a throwaway profile.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BUILD = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'export/web');
const option = (name) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;
const OLD = option('--old');
const SHOTS = option('--shots');
const ONLY = option('--only');
const CHROME = process.env.CHROME
	|| (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const CHECK_MS = 4 * 60 * 1000; // a check that takes longer has failed
const REPLY_MS = 30 * 1000; // so has one whose browser does not answer
// One browser for every check at once starves the machine, and then they time out.
const AT_ONCE = Math.max(2, Math.min(6, Math.floor(os.availableParallelism() / 2)));
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// ---------- a web server and a browser ----------

const TYPES = { html: 'text/html', js: 'text/javascript', json: 'application/json', wasm: 'application/wasm', svg: 'image/svg+xml', webp: 'image/webp', png: 'image/png' };

async function serve(dir) {
	const site = { dir, up: true };
	const server = http.createServer((req, res) => {
		const name = new URL(req.url, 'http://x').pathname;
		const file = path.join(site.dir, name === '/' ? 'index.html' : name);
		const type = { 'content-type': TYPES[path.extname(file).slice(1)] || 'application/octet-stream', 'cache-control': 'no-cache' };
		if (!site.up) {
			req.socket.destroy();
		} else if (name === '/favicon.ico') {
			res.writeHead(204).end(); // Chrome wants one for og.png, where checks start; the game has its own icons
		} else if (fs.existsSync(file)) {
			res.writeHead(200, type).end(fs.readFileSync(file));
		} else if (fs.existsSync(`${file}.gz`)) {
			// Godot's index.wasm was stored and sent gzipped
			res.writeHead(200, { ...type, 'content-encoding': 'gzip' }).end(fs.readFileSync(`${file}.gz`));
		} else {
			res.writeHead(404).end();
		}
	});
	await new Promise((done) => server.listen(0, '127.0.0.1', done));
	site.url = `http://127.0.0.1:${server.address().port}/`;
	site.close = () => server.close();
	return site;
}

// Browsers still open. An interrupted run must not leave them behind.
const open = new Set();
process.on('exit', () => open.forEach((proc) => proc.kill('SIGKILL')));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));

async function openBrowser() {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dessert-drop-'));
	const proc = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run',
		'--no-default-browser-check', '--hide-scrollbars', '--mute-audio', 'about:blank'], { stdio: 'ignore' });
	open.add(proc);
	const portFile = path.join(profile, 'DevToolsActivePort');
	for (let i = 0; !fs.existsSync(portFile); i++) {
		assert(i < 100, `${CHROME} did not start`);
		await sleep(100);
	}
	await sleep(100);
	const port = fs.readFileSync(portFile, 'utf8').split('\n')[0];
	return {
		port,
		/** Resets the GPU, as a driver crash or a phone short of memory does. */
		crashGpu: async () => {
			const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
			const socket = new WebSocket(webSocketDebuggerUrl);
			await new Promise((done) => { socket.onopen = done; });
			socket.send(JSON.stringify({ id: 1, method: 'Browser.crashGpuProcess' }));
			await sleep(500);
			socket.close();
		},
		close: async () => {
			const gone = new Promise((done) => proc.on('exit', done));
			proc.kill('SIGKILL');
			await gone;
			open.delete(proc);
			fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
		},
	};
}

async function openPage(browser, url) {
	const target = await (await fetch(`http://127.0.0.1:${browser.port}/json/new?about:blank`, { method: 'PUT' })).json();
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((done) => { socket.onopen = done; });
	const waiting = new Map();
	const errors = [];
	let id = 0;
	socket.onmessage = ({ data }) => {
		const m = JSON.parse(data);
		if (m.id) {
			if (!waiting.has(m.id)) return; // too late
			const { done, fail } = waiting.get(m.id);
			waiting.delete(m.id);
			m.error ? fail(new Error(m.error.message)) : done(m.result);
		} else if (m.method === 'Runtime.exceptionThrown') {
			errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
		} else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
			errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
		} else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
			errors.push(`${m.params.entry.text} ${m.params.entry.url || ''}`);
		}
	};
	const send = (method, params = {}) => new Promise((done, fail) => {
		const mine = ++id;
		const timer = setTimeout(() => {
			waiting.delete(mine);
			fail(new Error(`The browser did not answer ${method} ${JSON.stringify(params).slice(0, 200)}`));
		}, REPLY_MS);
		waiting.set(mine, { done: (r) => { clearTimeout(timer); done(r); }, fail: (e) => { clearTimeout(timer); fail(e); } });
		socket.send(JSON.stringify({ id: mine, method, params }));
	});
	for (const domain of ['Page', 'Runtime', 'Log', 'Network']) await send(`${domain}.enable`);
	await send('Emulation.setDeviceMetricsOverride', PHONE);
	await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
	const page = {
		send,
		errors,
		go: (to) => send('Page.navigate', { url: to }),
		eval: async (code) => {
			const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true });
			if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
			return r.result.value;
		},
		until: async (code, ms = 8000) => {
			for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
				if (await page.eval(`!!(${code})`).catch(() => false)) return;
			}
			throw new Error(`Timed out waiting for ${code}`);
		},
		touch: (type, x, y) => send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] }),
		tap: async (x, y) => {
			await page.touch('touchStart', x, y);
			await page.touch('touchEnd', x, y);
			await sleep(60);
		},
		drag: async (x, y0, y1, ms) => {
			await page.touch('touchStart', x, y0);
			for (let i = 1; i <= 10; i++) {
				await page.touch('touchMove', x, y0 + (y1 - y0) * i / 10);
				await sleep(ms / 10);
			}
			await page.touch('touchEnd', x, y1);
			await sleep(60);
		},
		shot: async (name) => {
			if (!SHOTS) return;
			fs.mkdirSync(SHOTS, { recursive: true });
			const { data } = await send('Page.captureScreenshot', { format: 'png' });
			fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
		},
		close: () => socket.close(),
	};
	if (url) await page.go(url);
	return page;
}

// ---------- looking at the game ----------

// In the page: what the current frame draws, read from its commands.
const LOOK = `(() => {
	const { game } = window.dessertDrop;
	const [ops, bytes] = game.read(0);
	const size = [0, 1, 11, 5, 6, 7, 6, 15, 16, 12, 6, 0, 1, 5, 5, 1];
	const texts = [], desserts = [];
	let inJar = false;
	for (let i = 0; i < ops.length; i += 1 + size[ops[i]]) {
		if (ops[i] === 8) texts.push(new TextDecoder().decode(bytes.slice(ops[i + 15], ops[i + 15] + ops[i + 16])));
		if (ops[i] === 2 && ops[i + 1] === 13) inJar = true;
		else if (ops[i] === 2 && ops[i + 1] === 14) inJar = false;
		else if (ops[i] === 2 && inJar && ops[i + 1] < 9) desserts.push({ tier: ops[i + 1], x: ops[i + 2], y: ops[i + 3], w: ops[i + 4], h: ops[i + 5] });
	}
	return { texts, desserts, score: Number(texts[texts.indexOf('Score') + 1]), best: Number(texts[texts.indexOf('Best') + 1]),
		coins: Number(texts[texts.indexOf('Up next') + 1]) };
})()`;
const look = (page) => page.eval(LOOK);
// Runs the game \`s\` seconds ahead of the clock.
const skip = (page, s) => page.eval(`for (let i = 0; i < ${Math.round(s * 60)}; i++) dessertDrop.game.x.game_frame(dessertDrop.game.h, 1 / 60)`);
const saved = (page) => page.eval(`localStorage.getItem('dd-save')`);
const encode = (s) => `[player]\n\nbest=${s.best}\nreached=${s.reached}\ncoins=${s.coins}\nearned_once=${s.earned}\n`;

const SCALE = PHONE.width / 720;
const TOP = Math.floor((PHONE.height / SCALE - 1480) / 2);
/** Window position of a point on the 720 by 1480 stage. */
const at = (x, y) => [x * SCALE, (y + TOP) * SCALE];
const GOT_IT = [195, 801];

async function ready(page, minutes = 1) {
	// not the blank page before it, which has no #status either
	await page.until(`document.getElementById('canvas')`, minutes * 60000);
	await page.until(`!document.getElementById('status') || document.getElementById('status').classList.contains('error')`, minutes * 60000);
	assert.equal(await page.eval(`document.querySelector('#status.error #status-notice')?.textContent ?? ''`), '');
	await page.eval(`document.getElementById('install')?.remove()`);
}

/** A copy of the build that differs from it as `change(dir)` makes it, with a service worker of its own version. */
function variant(version, change) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dessert-drop-build-'));
	fs.cpSync(BUILD, dir, { recursive: true });
	const worker = path.join(dir, 'index.service.worker.js');
	fs.writeFileSync(worker, fs.readFileSync(worker, 'utf8').replace(/VERSION = '\w+'/, `VERSION = '${version}'`));
	change(dir);
	return dir;
}

/** Opens the build with `save` already stored. */
async function playing(browser, site, save) {
	const page = await openPage(browser, `${site.url}og.png`);
	await sleep(200);
	await page.eval(`localStorage.clear(); localStorage.setItem('dd-save', ${JSON.stringify(encode(save))})`);
	await page.go(`${site.url}index.html`);
	await page.until('window.dessertDrop');
	await ready(page);
	return page;
}

async function drop(page, x) {
	await page.tap(...at(x, 700));
	await skip(page, 0.45);
}

// ---------- the checks ----------

const checks = {
	async play(browser, site) {
		const page = await playing(browser, site, { best: 40, reached: 3, coins: 20, earned: true });
		await page.shot('start');
		let now = await look(page);
		assert.deepEqual([now.score, now.best, now.coins, now.desserts.length], [0, 40, 20, 0]);

		// a held finger aims, and letting go drops
		await page.touch('touchStart', ...at(200, 700));
		await page.touch('touchMove', ...at(500, 700));
		assert.equal((await look(page)).desserts.length, 0);
		await page.touch('touchEnd');
		await sleep(150);
		now = await look(page);
		assert.equal(now.desserts.length, 1);
		assert(Math.abs(now.desserts[0].x - 500) < 20, `dropped at ${now.desserts[0].x}`);

		// drop until something merges
		for (let i = 0; i < 30 && (await look(page)).score < 60; i++) await drop(page, 150 + (i * 137) % 420);
		await skip(page, 1);
		now = await look(page);
		assert(now.score >= 60, `score ${now.score}`);
		await page.shot('mid');

		// the sheet: open, a small drag springs back, a long one closes, and the jar waits meanwhile
		await page.tap(...at(230, 1393));
		await sleep(500);
		await page.shot('sheet');
		assert((await look(page)).texts.includes('Got it'));
		await page.drag(195, 420, 460, 600);
		await sleep(400);
		assert((await look(page)).texts.includes('Got it'), 'a small drag must not close the sheet');
		await page.drag(195, 420, 640, 400);
		await sleep(400);
		assert(!(await look(page)).texts.includes('Got it'), 'a long drag must close the sheet');
		await page.tap(...at(652, 1393));
		await sleep(500);
		await page.tap(...GOT_IT);
		await sleep(400);
		assert(!(await look(page)).texts.includes('Got it'), 'Got it must close the sheet');

		// Pop
		let before = await look(page);
		await page.tap(...at(356, 1393));
		assert((await look(page)).texts.includes('Tap a dessert to pop it'));
		await page.shot('target');
		await page.tap(...at(before.desserts[0].x, before.desserts[0].y));
		now = await look(page);
		assert.equal(now.coins, before.coins - 1);
		assert(now.texts.includes('Pop!'));
		await skip(page, 1.5);

		// Upgrade
		// (with the clock stopped, so that no chance merge scores in between)
		await page.eval('window.raf = requestAnimationFrame; window.requestAnimationFrame = (f) => { window.held = f; return 0; }; new Promise((done) => { setTimeout(() => done(0), 100); })');
		before = await look(page);
		const small = before.desserts.reduce((a, b) => (b.tier < a.tier ? b : a));
		const redraw = () => page.eval('dessertDrop.game.x.game_frame(dessertDrop.game.h, 0)');
		await page.tap(...at(564, 1393));
		await redraw();
		assert((await look(page)).texts.includes('Tap a dessert to upgrade it'));
		await page.tap(...at(small.x, small.y));
		await redraw();
		now = await look(page);
		assert.equal(now.coins, before.coins - 3);
		assert.equal(now.score, before.score);
		await page.eval('window.requestAnimationFrame = window.raf; requestAnimationFrame(window.held); 0');
		await skip(page, 2);

		// Sweep
		before = await look(page);
		const lowest = Math.min(...before.desserts.map((d) => d.tier));
		await page.tap(...at(460, 1393));
		await skip(page, 1);
		now = await look(page);
		assert.equal(now.coins, before.coins - 2);
		assert(now.desserts.every((d) => d.tier > lowest), 'Sweep must clear the smallest kind');

		// fill the jar
		for (let i = 0; i < 400 && !(await look(page)).texts.includes('The jar is full!'); i++) await drop(page, 330 + (i % 3) * 30);
		assert((await look(page)).texts.includes('The jar is full!'), 'the game must end');
		await skip(page, 2);
		await sleep(100);
		await page.shot('over');
		now = await look(page);
		assert(now.score > 40);
		assert.equal(now.best, now.score);
		assert(now.texts.some((t) => t.includes('New best score!')));
		assert((await saved(page)).includes(`best=${now.score}`));

		// Share, with a share sheet and with only a clipboard
		await page.eval(`navigator.share = async (d) => { window.shared = d; }`);
		const button = [195 - 100, 567];
		await page.tap(...button);
		await sleep(100);
		const shared = await page.eval('window.shared');
		assert.match(shared.text, /New high score in Dessert Drop: [\d,]+!/);
		assert.equal(shared.url, 'https://dessert-drop.jonstuebe.com/');
		await page.eval(`navigator.share = undefined; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (t) => { window.copied = t; } } })`);
		await page.tap(...button);
		await sleep(100);
		assert.equal(await page.eval('window.copied'), `${shared.text}\n${shared.url}`);
		assert((await look(page)).texts.includes('Copied!'));

		// again
		await page.tap(195 + 100, 567);
		await sleep(150);
		const best = now.best;
		now = await look(page);
		assert.deepEqual([now.score, now.best, now.desserts.length], [0, best, 0]);
		await drop(page, 360);
		assert.equal((await look(page)).desserts.length, 1);
		assert.deepEqual(page.errors, []);
		page.close();
	},

	async 'save import'(browser, site) {
		const page = await openPage(browser, `${site.url}og.png`);
		await sleep(200);
		// a Godot save, as Emscripten's IDBFS lays it out
		await page.eval(`new Promise((done, fail) => {
			localStorage.clear();
			const open = indexedDB.open('/userfs', 21);
			open.onupgradeneeded = () => open.result.createObjectStore('FILE_DATA').createIndex('timestamp', 'timestamp');
			open.onerror = () => fail(open.error);
			open.onsuccess = () => {
				const tx = open.result.transaction('FILE_DATA', 'readwrite');
				const files = tx.objectStore('FILE_DATA');
				files.put({ timestamp: new Date(), mode: 16877 }, '/userfs/godot/app_userdata/Dessert Drop');
				files.put({ timestamp: new Date(), mode: 33206, contents: new Int8Array(new TextEncoder().encode(${JSON.stringify(encode({ best: 1235, reached: 7, coins: 4, earned: true }))})) },
					'/userfs/godot/app_userdata/Dessert Drop/save.cfg');
				tx.oncomplete = () => { open.result.close(); done(); };
			};
		})`);
		await page.go(`${site.url}index.html`);
		await page.until('window.dessertDrop');
		await ready(page);
		const now = await look(page);
		assert.deepEqual([now.best, now.coins], [1235, 4]);
		await skip(page, 2);
		assert(!(await look(page)).texts.includes('A welcome gift: 3 coins'));
		assert.equal(await saved(page), encode({ best: 1235, reached: 7, coins: 4, earned: true }));
		// the old data is still there, and is not taken twice
		const keys = await page.eval(`new Promise((done) => { const open = indexedDB.open('/userfs'); open.onsuccess = () => {
			const all = open.result.transaction('FILE_DATA').objectStore('FILE_DATA').getAllKeys(); all.onsuccess = () => { open.result.close(); done(all.result); }; }; })`);
		assert(keys.some((k) => k.endsWith('/save.cfg')));
		await page.eval(`localStorage.setItem('dd-save', ${JSON.stringify(encode({ best: 1235, reached: 7, coins: 0, earned: true }))})`);
		await page.go(`${site.url}index.html?again`);
		await page.until('window.dessertDrop');
		await ready(page);
		assert.equal((await look(page)).coins, 0);

		// a save damaged beyond reading: the old one beats starting over
		await page.eval(`localStorage.setItem('dd-save', 'junk')`);
		await page.go(`${site.url}index.html?junk`);
		await page.until('window.dessertDrop');
		await ready(page);
		assert.equal(await saved(page), encode({ best: 1235, reached: 7, coins: 4, earned: true }));

		// no room to store it: look again next time
		await page.eval(`localStorage.clear()`);
		const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
			const { setItem } = Storage.prototype;
			Storage.prototype.setItem = function (key, value) {
				if (key === 'dd-save') throw new DOMException('full', 'QuotaExceededError');
				setItem.call(this, key, value);
			};
		})()` });
		await page.go(`${site.url}index.html?full`);
		await page.until('window.dessertDrop');
		await ready(page);
		assert.equal((await look(page)).best, 1235);
		await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
		await page.go(`${site.url}index.html?room`);
		await page.until('window.dessertDrop');
		await ready(page);
		assert.equal((await look(page)).best, 1235);
		assert.match(await saved(page), /best=1235/);
		assert.deepEqual(page.errors, []);
		page.close();
	},

	async 'new player'(browser, site) {
		const page = await openPage(browser, `${site.url}og.png`);
		await sleep(200);
		await page.eval(`localStorage.clear(); new Promise((done) => { indexedDB.deleteDatabase('/userfs').onsuccess = done; })`);
		// the loading bar only ever moves forward
		const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.bar = [];
			new MutationObserver(() => { const p = document.getElementById('status-pct'); p && window.bar.push(parseInt(p.textContent, 10)); })
				.observe(document, { subtree: true, childList: true, characterData: true });` });
		await page.go(`${site.url}index.html`);
		await page.until('window.dessertDrop');
		await ready(page);
		await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
		const bar = (await page.eval('window.bar')).filter((n) => !Number.isNaN(n));
		assert(bar.length > 5 && bar.includes(100), `the bar showed ${bar}`);
		assert.deepEqual(bar, bar.toSorted((x, y) => x - y));
		await skip(page, 1.5);
		assert((await look(page)).texts.includes('A welcome gift: 3 coins'));
		assert.equal((await look(page)).coins, 3);
		assert(!(await page.eval('indexedDB.databases()')).some((d) => d.name === '/userfs'), 'looking for the old save must not create its database');
		assert.deepEqual(page.errors, []);
		page.close();
	},

	async 'crash screen'(browser, site) {
		const page = await playing(browser, site, { best: 1, reached: 3, coins: 1, earned: true });
		// a handle that is no game makes the module trap
		await page.eval('dessertDrop.game.h = 12345n');
		await page.until(`document.querySelector('#status.error')`);
		const said = await page.eval(`document.getElementById('status').innerText`);
		assert.match(said, /The game had to stop/);
		assert.match(said, /trap \d+/);
		await page.shot('crash');
		page.close();
	},

	async 'crash at start'(browser, site) {
		const page = await openPage(browser, `${site.url}og.png`);
		// the first frame traps, inside the module, before start() is done
		const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
			const { instantiate } = WebAssembly;
			WebAssembly.instantiate = async (...args) => {
				const { exports } = (await instantiate.apply(WebAssembly, args)).instance;
				return { instance: { exports: { ...exports, game_frame: () => exports.game_frame(12345n, 0) } } };
			};
		})()` });
		await page.go(`${site.url}index.html`);
		await page.until(`document.querySelector('#status.error')`);
		await sleep(1500); // the preloader takes 0.6 s to go
		assert(await page.eval(`(() => { const s = document.querySelector('#status.error'); return s && !s.classList.contains('done') && getComputedStyle(s).opacity === '1'; })()`),
			'the error must stay up');
		assert.match(await page.eval(`document.getElementById('status').innerText`), /The game had to stop[^]*trap \d+/);
		await page.shot('crash-at-start');
		await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
		await page.eval(`window.before = true; document.getElementById('status-retry').click()`);
		await page.until('!window.before && window.dessertDrop', 20000);
		await ready(page);
		page.close();
	},

	async 'broken release'(browser, site) {
		const broken = variant('broken', (dir) => fs.writeFileSync(path.join(dir, 'host.js'), `throw new Error('broken release');`));
		site.dir = broken;
		const page = await openPage(browser, `${site.url}index.html`);
		await page.until(`document.querySelector('#status.error')`);
		await page.eval('navigator.serviceWorker.ready.then(() => true)');
		await page.go(`${site.url}index.html?2`); // now from the broken copy it kept
		await page.until(`document.querySelector('#status.error') && navigator.serviceWorker.controller`);
		site.dir = BUILD;
		await page.eval(`document.getElementById('status-retry').click()`);
		await page.until('window.dessertDrop', 12000);
		await ready(page);
		fs.rmSync(broken, { recursive: true });
		page.close();
	},

	async 'GPU reset'(browser, site) {
		const page = await playing(browser, site, { best: 40, reached: 3, coins: 20, earned: true });
		await skip(page, 2);
		const screen = async () => (await page.send('Page.captureScreenshot', { format: 'png' })).data;
		const before = await screen();
		await page.eval(`window.restored = 0; document.getElementById('canvas').addEventListener('contextrestored', () => { window.restored++; })`);
		await browser.crashGpu();
		await page.until('window.restored', 20000);
		await sleep(1000);
		const after = await screen();
		await page.shot('gpu-reset');
		// mean difference per colour channel, of 255
		const difference = await page.eval(`(async () => {
			const pixels = async (data) => {
				const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob());
				const c = new OffscreenCanvas(img.width, img.height).getContext('2d', { willReadFrequently: true });
				c.drawImage(img, 0, 0);
				return c.getImageData(0, 0, img.width, img.height).data;
			};
			const [a, b] = [await pixels(${JSON.stringify(before)}), await pixels(${JSON.stringify(after)})];
			return a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;
		})()`);
		assert(difference < 5, `the picture changed by ${difference}`);
		assert(await page.eval(`dessertDrop.painter.vignette.getContext('2d').getImageData(0, 0, 1, 1).data[3] > 0`), 'the red glow must be redrawn too');
		page.close();
	},

	async 'turned while loading'(browser, site) {
		const page = await openPage(browser, `${site.url}og.png`);
		// the first picture to be decoded waits for us
		const { identifier } = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
			const { createImageBitmap } = window;
			const gate = new Promise((open) => { window.openGate = open; });
			window.createImageBitmap = async (...args) => { window.decoding = true; await gate; return createImageBitmap(...args); };
		})()` });
		await page.go(`${site.url}index.html`);
		await page.until('window.decoding');
		await page.eval(`window.turned = 0; addEventListener('resize', () => { window.turned++; })`);
		await page.send('Emulation.setDeviceMetricsOverride', { ...PHONE, width: PHONE.height, height: PHONE.width });
		await page.until('window.turned');
		await page.eval('window.openGate()');
		await ready(page);
		await sleep(200);
		await page.shot('turned-while-loading');
		assert.deepEqual(await page.eval(`(() => {
			const { width, height } = document.getElementById('canvas');
			const { art, scale } = dessertDrop.painter;
			return [width, height, art.scale === scale];
		})()`), [PHONE.height * 2, PHONE.width * 2, true]);
		await page.send('Page.removeScriptToEvaluateOnNewDocument', { identifier });
		assert.deepEqual(page.errors, []);
		page.close();
	},

	async 'light stays put'(browser, site) {
		const page = await playing(browser, site, { best: 40, reached: 8, coins: 99, earned: true });
		// each kind of dessert as the game draws it in the jar: one, upgraded all the way
		await drop(page, 360);
		await skip(page, 2);
		const sizes = {};
		const note = async () => {
			for (const d of (await look(page)).desserts) sizes[d.tier] = [d.w, d.h];
		};
		await note();
		for (let i = 0; i < 8 && !sizes[8]; i++) {
			const [d] = (await look(page)).desserts;
			await page.tap(...at(564, 1393));
			await page.tap(...at(d.x, d.y));
			await skip(page, 2);
			await note();
		}
		for (let i = 0; i < 40 && Object.keys(sizes).length < 9; i++) { // those smaller than the first
			await drop(page, 90 + (i * 137) % 540);
			await note();
		}
		assert.equal(Object.keys(sizes).length, 9, `saw ${Object.keys(sizes)}`);

		const screens = [[375, 667, 2], [390, 844, 3], [402, 874, 3], [1440, 900, 1], [1440, 900, 2]];
		for (const [width, height, deviceScaleFactor] of screens) {
			await page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: width < 1000 });
			await page.until(`innerWidth === ${width} && devicePixelRatio === ${deviceScaleFactor} && dessertDrop.painter.canvas.width === ${width * deviceScaleFactor}
				&& dessertDrop.painter.art.scale === dessertDrop.painter.scale`);
			// How much brighter a dessert's upper left half is than its lower right one, of 255. Averaged with
			// the same dessert half a turn further, so that its own colours cancel out and the light is left.
			const lights = await page.eval(`(() => {
				const { painter } = dessertDrop;
				const view = painter.scale / painter.dpr;
				const c = painter.canvas.getContext('2d');
				return Object.entries(${JSON.stringify(sizes)}).map(([tier, [w, h]]) => {
					const n = 2 * Math.ceil(Math.hypot(w, h) * painter.scale / 2);
					const mid = n / 2 / painter.scale;
					const slope = (rot) => {
						painter.run(new Float32Array([1, view, 6, 0, 0, 2 * mid, 2 * mid, 0x808080, 1, 2, Number(tier), mid, mid, w, h, rot, 1, 1, 0xffffff, 1, 0]), new Uint8Array());
						const px = c.getImageData(0, 0, n, n).data;
						let sum = 0, seen = 0;
						for (let i = 0; i < px.length; i += 4) {
							if (px[i] === 128 && px[i + 1] === 128 && px[i + 2] === 128) continue;
							seen++;
							const side = Math.sign(n - 1 - i / 4 % n - Math.floor(i / 4 / n));
							sum += side * (px[i] + px[i + 1] + px[i + 2]) / 3;
						}
						return 2 * sum / seen;
					};
					return [0, Math.PI / 4, Math.PI / 2, 3 * Math.PI / 4].map((rot) => (slope(rot) + slope(rot + Math.PI)) / 2);
				});
			})()`);
			lights.forEach((turns, tier) => assert(turns.every((v) => v > 5),
				`dessert ${tier} at ${width} px, ${deviceScaleFactor}x: its light turns with it (${turns.map((v) => v.toFixed(1))})`));
		}
		assert.deepEqual(page.errors, []);
		page.close();
	},

	async 'frames and greys'(browser, site) {
		const page = await playing(browser, site, { best: 40, reached: 3, coins: 2, earned: true });
		await drop(page, 360);
		await skip(page, 2);
		await page.tap(...at(356, 1393));
		await sleep(300);
		assert((await look(page)).texts.includes('Tap a dessert to pop it'));
		// the [r, g, b] on screen from one stage point to another on its right
		const row = async (x0, x1, y) => {
			const [[left, top], [right]] = [at(x0, y), at(x1, y)];
			const d = PHONE.deviceScaleFactor;
			return page.eval(`(() => {
				const { data } = document.getElementById('canvas').getContext('2d').getImageData(${Math.round(left * d)}, ${Math.round(top * d)}, ${Math.round((right - left) * d)}, 1);
				return Array.from({ length: data.length / 4 }, (_, i) => [...data.slice(4 * i, 4 * i + 3)]);
			})()`);
		};
		const brass = ([r, g, b]) => r > 170 && g > 120 && r - b > 70;
		for (const [what, x, y] of [['Score', 447, 68], ['Best', 582, 68], ['the message', 120, 308], ['the hint', 128, 842]]) {
			const seen = await row(x - 8, x + 8, y);
			assert(seen.some(brass), `${what} has no brass rim: ${seen.join(' ')}`);
		}
		const pill = await row(279, 283, 1393);
		assert(pill.every(([r, g, b]) => g < 70 && r > b), `the coins have no pill: ${pill.join(' ')}`);
		// the rings of Pop and Sweep, which 2 coins pay for, and of Upgrade, which they do not
		const colourful = async (x) => Math.max(...(await row(x - 46, x - 40, 1393)).map((c) => Math.max(...c) - Math.min(...c)));
		assert(await colourful(356) > 80, 'Pop must be in colour');
		assert(await colourful(460) > 80, 'Sweep must be in colour');
		const ring = await row(521, 525, 1391);
		assert(ring.every((c) => Math.max(...c) - Math.min(...c) < 12), `Upgrade must be grey: ${ring.join(' ')}`);
		assert.deepEqual(page.errors, []);
		page.close();
	},

	async 'large on the card'(browser, site) {
		const page = await playing(browser, site, { best: 40, reached: 3, coins: 2, earned: true });
		// How far each dessert the game-over card shows larger than the jar is from its file at that size,
		// per colour channel, of 255: enlarged from the jar's copy it is blurred.
		const off = await page.eval(`(async () => {
			const { painter } = dessertDrop;
			const { scale } = painter;
			const c = painter.canvas.getContext('2d');
			const larger = painter.art.items.filter((item) => item.frames > 1 && item.most > item.turning);
			return Promise.all(larger.map(async (item) => {
				const file = await createImageBitmap(item.blob);
				const w = Math.round(item.most * scale), h = Math.round(w * item.h / item.w);
				const own = new OffscreenCanvas(w, h).getContext('2d');
				own.fillStyle = '#808080';
				own.fillRect(0, 0, w, h);
				own.imageSmoothingQuality = 'high';
				own.drawImage(file, 0, 0, file.width / item.cols, file.height / Math.ceil(item.frames / item.cols), 0, 0, w, h);
				const a = own.getImageData(0, 0, w, h).data;
				const [gw, gh] = [w / scale, h / scale];
				painter.run(new Float32Array([1, scale / painter.dpr, 6, 0, 0, gw + 9, gh + 9, 0x808080, 1,
					2, painter.art.items.indexOf(item), gw / 2, gh / 2, gw, gh, 0, 1, 1, 0xffffff, 1, 0]), new Uint8Array());
				const b = c.getImageData(0, 0, w, h).data;
				return [item.file, a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / (3 * w * h)];
			}));
		})()`);
		assert(off.length >= 3, `only ${off.length} desserts are larger on the card`);
		for (const [file, v] of off) assert(v < 0.5, `${file} is not drawn from a picture of its size (${v.toFixed(2)})`);
		page.close();
	},

	async 'old bitmaps go'(browser, site) {
		const page = await playing(browser, site, { best: 40, reached: 3, coins: 2, earned: true });
		const r = await page.eval(`(() => {
			const { painter, game } = dessertDrop;
			const [ops, text] = game.read(0).map((a) => a.slice());
			const run = (n) => { for (let i = 0; i < n; i++) painter.run(ops, text); };
			run(3); // the scenery is a picture of its own from the second frame on
			const inUse = [...painter.bitmaps].filter(([, b]) => b.drawn === painter.frames);
			painter.bitmap('used once', 100, 100, () => {});
			run(100);
			const soon = painter.bitmaps.has('used once');
			run(300);
			const left = [...painter.bitmaps.values()];
			return {
				soon, later: painter.bitmaps.has('used once'), inUse: inUse.length,
				rebuilt: inUse.filter(([key, b]) => painter.bitmaps.get(key) !== b).map(([key]) => key),
				miscounted: painter.pixels - left.reduce((n, b) => n + b.width * b.height, 0),
			};
		})()`);
		assert(r.inUse > 5, `a frame uses ${r.inUse} bitmaps`);
		assert.deepEqual(r, { soon: true, later: false, inUse: r.inUse, rebuilt: [], miscounted: 0 });
		page.close();
	},

	async 'two tabs'(browser, site) {
		const a = await playing(browser, site, { best: 40, reached: 3, coins: 20, earned: true });
		const b = await openPage(browser, `${site.url}index.html`);
		await b.until('window.dessertDrop');
		await ready(b);
		// one tab has a great game...
		await a.eval(`localStorage.setItem('dd-save', ${JSON.stringify(encode({ best: 5000, reached: 6, coins: 30, earned: true }))})`);
		await b.until(`dessertDrop.game.read(0) && localStorage.getItem('dd-save').includes('best=5000')`);
		await sleep(300);
		// ...then the other, open since before, spends a coin on Pop
		const spend = async (page) => {
			await page.send('Page.bringToFront');
			await drop(page, 360);
			await skip(page, 2);
			const { desserts } = await look(page);
			await page.tap(...at(356, 1393));
			await page.tap(...at(desserts[0].x, desserts[0].y));
		};
		await spend(b);
		assert.equal(await saved(b), encode({ best: 5000, reached: 6, coins: 29, earned: true }));
		// and the first must not bring the coin back: it starts from the 29 left
		await sleep(300);
		await spend(a);
		assert.equal(await saved(a), encode({ best: 5000, reached: 6, coins: 28, earned: true }));
		const now = await look(a);
		assert.deepEqual([now.best, now.coins], [5000, 28]);
		a.close();
		b.close();
	},

	async mouse(browser, site) {
		const page = await playing(browser, site, { best: 40, reached: 3, coins: 20, earned: true });
		await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
		const [x, y] = at(360, 700);
		const mouse = (type, button, buttons) => page.send('Input.dispatchMouseEvent', { type, x, y, button, buttons, clickCount: 1 });
		await mouse('mousePressed', 'left', 1);
		await mouse('mousePressed', 'right', 3);
		await sleep(100);
		assert.equal((await look(page)).desserts.length, 0);
		await mouse('mouseReleased', 'left', 2);
		await sleep(100);
		assert.equal((await look(page)).desserts.length, 1, 'letting go of the left button drops, whatever the right one does');
		await mouse('mouseReleased', 'right', 0);
		await skip(page, 1);
		assert.equal((await look(page)).desserts.length, 1);

		// a screen of another density, with no resize to say so
		await page.eval(`Object.defineProperty(window, 'devicePixelRatio', { value: 1, configurable: true }); 0`);
		await sleep(200);
		assert.equal(await page.eval(`document.getElementById('canvas').width`), PHONE.width);
		assert.deepEqual(page.errors, []);
		page.close();
	},

	async offline(browser, site) {
		const page = await playing(browser, site, { best: 1, reached: 3, coins: 1, earned: true });
		await page.eval('navigator.serviceWorker.ready.then(() => true)');
		site.up = false;
		for (const start of ['', 'index.html']) {
			await page.go('about:blank');
			await page.go(site.url + start);
			await page.until('window.dessertDrop');
			await ready(page);
			assert.equal((await look(page)).best, 1);
		}
		site.up = true;
		page.close();
	},

	async upgrade(browser) {
		if (!OLD) return 'NOT RUN';
		const site = await serve(OLD);
		const page = await openPage(browser, `${site.url}index.html`);
		await ready(page);
		await page.eval('navigator.serviceWorker.ready.then(() => true)');
		await page.go(`${site.url}index.html?2`); // now under the old worker
		await ready(page);
		await sleep(1000);
		const caches = () => page.eval('caches.keys()');
		const [oldCache] = await caches();
		assert(await page.eval('!!navigator.serviceWorker.controller'));

		// the welcome gift is 3 coins: make it 7 in the save Godot wrote, so that a new player's 3 cannot pass for it
		assert.equal(await page.eval(`new Promise((done, fail) => {
			const open = indexedDB.open('/userfs');
			open.onsuccess = () => {
				const files = open.result.transaction('FILE_DATA', 'readwrite').objectStore('FILE_DATA');
				const key = '/userfs/godot/app_userdata/Dessert Drop/save.cfg';
				files.get(key).onsuccess = ({ target: { result: file } }) => {
					const text = new TextDecoder().decode(file.contents);
					file.contents = new file.contents.constructor(new TextEncoder().encode(text.replace('coins=3', 'coins=7')));
					files.put(file, key).onsuccess = () => { open.result.close(); done(text.includes('coins=3')); };
				};
			};
			open.onerror = () => fail(open.error);
		})`), true);

		// deploy, and come back
		site.dir = BUILD;
		await page.go(`${site.url}index.html`);
		await page.until(`document.getElementById('update')?.classList.contains('open')`, 30000);
		assert.equal(await page.eval('typeof Engine'), 'function', 'the old game must still be the one running');
		await page.shot('upgrade-banner');
		page.errors.length = 0;
		await page.eval(`document.getElementById('update-go').click()`);
		await page.until('window.dessertDrop', 20000);
		await ready(page);
		assert.equal((await look(page)).coins, 7);
		assert.match(await saved(page), /coins=7/);
		const now = await caches();
		assert.equal(now.length, 1);
		assert.notEqual(now[0], oldCache);
		await page.shot('upgraded');

		// and again, from this worker to the next, which is still installing when the game is up
		const next = variant('next', (dir) => fs.appendFileSync(path.join(dir, 'index.service.worker.js'),
			`self.addEventListener('install', (e) => e.waitUntil(new Promise((done) => setTimeout(done, 3000))));`));
		site.dir = next;
		// Safari looks for the update as the page loads, Chrome a little later: make it look at once
		await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'navigator.serviceWorker.getRegistration().then((reg) => reg.update())' });
		await page.go(`${site.url}index.html`);
		await page.until(`document.getElementById('update')?.classList.contains('open')`, 20000);
		await page.eval(`window.before = true; document.getElementById('update-go').click()`);
		await page.until('!window.before && window.dessertDrop', 20000);
		assert.deepEqual(await caches(), ['Dessert Drop-sw-cache-next']);
		fs.rmSync(next, { recursive: true });
		assert.deepEqual(page.errors, []);
		page.close();
		site.close();
		return undefined;
	},
};

// Each check has its own server and browser, so they can run side by side.
async function run(name, check) {
	const site = await serve(BUILD);
	const start = Date.now();
	const took = () => `${((Date.now() - start) / 1000).toFixed(1)} s`;
	let browser;
	let timer;
	try {
		browser = await openBrowser();
		const late = new Promise((_, fail) => {
			timer = setTimeout(() => fail(new Error(`Not done after ${CHECK_MS / 1000} s`)), CHECK_MS);
		});
		if (await Promise.race([check(browser, site), late])) {
			return { name, what: 'not run' };
		}
		console.log(`ok  ${name}  ${took()}`);
		return { name, what: 'ok' };
	} catch (err) {
		console.log(`FAILED  ${name}  ${took()}`);
		return { name, what: 'failed', err };
	} finally {
		clearTimeout(timer);
		site.close();
		await browser?.close();
	}
}

const queue = Object.entries(checks).filter(([name]) => !ONLY || name === ONLY);
const results = [];
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
	while (queue.length) results.push(await run(...queue.shift()));
}));
const count = (what) => results.filter((r) => r.what === what).length;
for (const { name, err } of results.filter((r) => r.what === 'failed')) {
	console.log(`\n---------- FAILED: ${name} ----------\n${err.stack}`);
}
console.log(`\n${count('ok')} ok, ${count('failed')} failed, ${count('not run')} not run`);
if (count('failed')) {
	console.log(`FAILED: ${results.filter((r) => r.what === 'failed').map((r) => r.name).join(', ')}`);
}
if (count('not run')) {
	console.log(`
************************************************************************
  NOT TESTED: the upgrade from the Godot version.
  Players still have it installed. Before a release, run this again with
  --old DIR, where DIR is an export of it (see "Test" in README.md).
************************************************************************`);
}
process.exit(count('failed') || !results.length ? 1 : 0);

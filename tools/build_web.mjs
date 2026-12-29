// Builds the game into export/web, ready for `wrangler deploy`: `npm run build`.
//
// Works on macOS and on a clean Linux without root, such as Cloudflare Workers Builds. Anything
// missing is downloaded into .cache/, at a pinned version and checked against its SHA-256:
//   - the Blood toolchain, unless `blood` on PATH is that version (or BLOOD names one)
//   - Clang and wasm-ld from wasi-sdk, unless BLOOD_WASM_LD names a linker already

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = path.join(ROOT, 'export/web');
const CACHE = path.join(ROOT, '.cache');
const PLATFORM = `${process.platform}-${process.arch}`;

const BLOOD_VERSION = '0.0.25'; // also in mise.toml and blood/workspace.blood
const BLOOD_URL = `https://github.com/anomalyco/blood/releases/download/v${BLOOD_VERSION}/blood-${BLOOD_VERSION}-`;
const WASI_URL = 'https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-35/wasi-sdk-35.0-';
const DOWNLOADS = {
	blood: {
		'linux-x64': [`${BLOOD_URL}linux-x86_64.tar.gz`, '0c5e90877eda2a174500dbe02f37b35b0c5e771a7e60919b3eb42cb517fd7e84'],
		'linux-arm64': [`${BLOOD_URL}linux-arm64.tar.gz`, '68a0dd09f4386ee8a39c4120857e015fc94afa1830ca98341bb7a0fb294b2249'],
		'darwin-arm64': [`${BLOOD_URL}macos-arm64.tar.gz`, 'd480f13c805a11a829297fd5dcc9cb0cef71fbcbbacae87725dd3edaabdbe566'],
	},
	'wasi-sdk': {
		'linux-x64': [`${WASI_URL}x86_64-linux.tar.gz`, '92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72'],
		'linux-arm64': [`${WASI_URL}arm64-linux.tar.gz`, '9f80f1cf1a9fcbcd205a9ac1f0a73b3e979b1f21a91838969429a4fd6401c76d'],
		'darwin-arm64': [`${WASI_URL}arm64-macos.tar.gz`, '257b6c4cf1fa06006418c59e7c53a5ccf7d7020a8f18698ddef5550c17db3109'],
	},
};

// Downloads and unpacks one of DOWNLOADS, once. Returns the folder `file` is in.
async function fetched(name, file) {
	const [url, sha256] = DOWNLOADS[name][PLATFORM] ?? fail(`There is no ${name} download for ${PLATFORM}.`);
	const dir = path.join(CACHE, `${name}-${sha256.slice(0, 12)}`);
	if (!fs.existsSync(dir)) {
		console.log(`==> Downloading ${url}`);
		let data;
		for (let attempt = 1; !data; attempt++) {
			try {
				const r = await fetch(url);
				if (!r.ok) throw new Error(`HTTP ${r.status}`);
				data = Buffer.from(await r.arrayBuffer());
			} catch (err) {
				if (attempt === 4) fail(`Could not download ${url}: ${err.message}`);
				await new Promise((done) => setTimeout(done, attempt * 2000));
			}
		}
		const actual = createHash('sha256').update(data).digest('hex');
		if (actual !== sha256) fail(`${url} has the wrong checksum:\n  expected ${sha256}\n  got      ${actual}`);
		// unpack beside it and rename, so an interrupted build leaves nothing half done
		const partial = `${dir}.partial`;
		fs.rmSync(partial, { recursive: true, force: true });
		fs.mkdirSync(partial, { recursive: true });
		fs.writeFileSync(path.join(partial, 'archive.tar.gz'), data);
		execFileSync('tar', ['-xzf', 'archive.tar.gz'], { cwd: partial });
		fs.rmSync(path.join(partial, 'archive.tar.gz'));
		fs.renameSync(partial, dir);
	}
	for (const inside of ['.', ...fs.readdirSync(dir)]) {
		if (fs.existsSync(path.join(dir, inside, file))) return path.join(dir, inside);
	}
	return fail(`${file} is not in ${url}`);
}

function fail(message) {
	console.error(message);
	process.exit(1);
}

function isPinned(blood) {
	try {
		return execFileSync(blood, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).includes(BLOOD_VERSION);
	} catch {
		return false;
	}
}

async function compile(output) {
	let blood = process.env.BLOOD || 'blood';
	if (!isPinned(blood)) blood = path.join(await fetched('blood', 'blood'), 'blood');
	const env = { ...process.env };
	if (!env.BLOOD_WASM_LD) {
		const bin = path.join(await fetched('wasi-sdk', 'bin/wasm-ld'), 'bin');
		env.BLOOD_WASM_LD = path.join(bin, 'wasm-ld');
		env.BLOOD_CC = path.join(bin, 'clang');
	}
	console.log(`==> Compiling with ${blood}`);
	execFileSync(blood, ['build', 'game', '--target', 'wasm32-unknown-unknown', '--emit', 'cdylib', '-o', output],
		{ cwd: path.join(ROOT, 'blood'), env, stdio: 'inherit' });
}

// The pictures and sounds the game asks for, as paths under assets/ (see `game_assets`).
// Stops the build if the game's art table and the manifest disagree about a picture's size.
async function assetNames(wasm) {
	const { instance } = await WebAssembly.instantiate(fs.readFileSync(wasm), {});
	const x = instance.exports;
	x.__wasm_call_ctors();
	const n = x.game_assets(0, 0);
	const p = x.blood_alloc(n, 16) >>> 0;
	x.game_assets(p, n);
	const looks = JSON.parse(fs.readFileSync(path.join(ROOT, 'assets/art/manifest.json'), 'utf8')).art;
	return Buffer.from(x.memory.buffer, p, n).toString().trim().split('\n').map((line) => {
		const [file, w, h] = line.split(' ');
		if (!file.startsWith('art/')) return `${file}.wav`;
		const look = looks[file.slice(4)];
		if (look && (look.w !== Number(w) || look.h !== Number(h))) {
			fail(`blood/game/art.blood says ${file} is ${w} by ${h}, assets/art/manifest.json ${look.w} by ${look.h}`);
		}
		return look ? `art/${look.file}` : `${file}.svg`;
	});
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const copy = (from, to) => {
	fs.mkdirSync(path.dirname(path.join(OUT, to)), { recursive: true });
	fs.copyFileSync(path.join(ROOT, from), path.join(OUT, to));
};

await compile(path.join(OUT, 'game.wasm'));
fs.chmodSync(path.join(OUT, 'game.wasm'), 0o644);
for (const file of ['index.html', 'host.js']) copy(`web/${file}`, file);
for (const file of fs.readdirSync(path.join(ROOT, 'web/public'))) {
	if (!file.startsWith('.')) copy(`web/public/${file}`, file);
}
for (const size of [144, 180, 512]) copy(`assets/app_icon/icon_${size}.png`, `index.${size}x${size}.png`);
copy('assets/app_icon/icon_180.png', 'index.apple-touch-icon.png');
for (const font of ['Fredoka.ttf', 'LilitaOne.ttf']) copy(`assets/fonts/${font}`, `fonts/${font}`);
copy('assets/art/manifest.json', 'art/manifest.json');
for (const file of await assetNames(path.join(OUT, 'game.wasm'))) copy(`assets/${file}`, file);

const donut = JSON.parse(fs.readFileSync(path.join(OUT, 'art/manifest.json'), 'utf8')).art.d5_donut;
if (donut.cols !== 4 || donut.frames !== 8) fail('.donut in web/index.html expects 4 by 2 pictures in d5_donut.webp');

// The service worker keeps everything but the link-preview picture, under a version made from the
// files themselves: the same game gives the same worker, and any change is an update.
const files = fs.readdirSync(OUT, { recursive: true })
	.map((file) => file.split(path.sep).join('/'))
	.filter((file) => file !== 'og.png' && fs.statSync(path.join(OUT, file)).isFile())
	.sort();
const hash = createHash('sha256');
let worker = fs.readFileSync(path.join(ROOT, 'web/service-worker.js'), 'utf8');
hash.update(worker);
for (const file of files) hash.update(file).update(fs.readFileSync(path.join(OUT, file)));
worker = worker.replace('__VERSION__', hash.digest('hex').slice(0, 16)).replace("['__FILES__']", JSON.stringify(files));
fs.writeFileSync(path.join(OUT, 'index.service.worker.js'), worker);

const total = files.reduce((sum, file) => sum + fs.statSync(path.join(OUT, file)).size, 0);
console.log(`==> export/web is ready: ${files.length} files to download, ${(total / 1024).toFixed(0)} KB`);

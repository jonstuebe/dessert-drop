// The browser side of Dessert Drop. All behaviour lives in game.wasm (blood/game); this file runs its
// draw commands on a canvas, plays its sounds, forwards input and keeps its save.
//
// Each frame the game leaves two lists in wasm memory, both an opcode followed by its arguments as
// f32s, with text beside them as UTF-8: draw commands (blood/game/canvas.blood) and events
// (blood/game/events.blood). The opcodes and argument orders here must match those files.

const SAVE_KEY = 'dd-save';
const IMPORTED_KEY = 'dd-godot-save-imported';
const VOICES = 12;
const FONTS = ['500', '600', '650', '700', 'title'];
const FIRST_GLYPH = 32;
const GLYPHS = 96; // characters 32 to 126, then the star
const decoder = new TextDecoder();
const encoder = new TextEncoder();

// ---------- storage ----------

function stored(key) {
	try {
		return window.localStorage.getItem(key);
	} catch (e) {
		return null; // blocked storage: play without a save
	}
}

function store(key, value) {
	try {
		if (value === null) {
			window.localStorage.removeItem(key);
		} else {
			window.localStorage.setItem(key, value);
		}
	} catch (e) {
		// blocked or full: nothing more to do
	}
}

// Reads the save the Godot version kept in IndexedDB, leaving it where it is. Resolves to its text,
// or '' if there is none; rejects if we could not find out, so the next visit tries again.
function readGodotSave() {
	return new Promise((resolve, reject) => {
		if (!window.indexedDB) {
			reject(new Error('no IndexedDB'));
			return;
		}
		const open = window.indexedDB.open('/userfs');
		let fresh = false;
		open.onupgradeneeded = () => {
			// it did not exist: back out, so as not to leave an empty database behind
			fresh = true;
			open.transaction.abort();
		};
		open.onerror = (e) => {
			if (fresh) {
				e.preventDefault();
				resolve('');
			} else {
				reject(open.error);
			}
		};
		open.onblocked = () => reject(new Error('IndexedDB is blocked'));
		open.onsuccess = () => {
			const db = open.result;
			if (!db.objectStoreNames.contains('FILE_DATA')) {
				db.close();
				resolve('');
				return;
			}
			let text = '';
			const tx = db.transaction('FILE_DATA', 'readonly');
			tx.objectStore('FILE_DATA').openCursor().onsuccess = (e) => {
				const cursor = e.target.result;
				if (!cursor) {
					return;
				}
				if (String(cursor.key).endsWith('/save.cfg') && cursor.value && cursor.value.contents) {
					text = decoder.decode(cursor.value.contents);
				}
				cursor.continue();
			};
			tx.oncomplete = () => {
				db.close();
				resolve(text);
			};
			tx.onerror = tx.onabort = () => {
				db.close();
				reject(tx.error);
			};
		};
	});
}

// ---------- drawing ----------

// The pictures. The downloaded files stay in memory as they came; decoded, they are only kept as
// copies at the size this screen shows them, because full size they would fill an older phone.
//
// A picture is one file, or a sheet of `frames` cells: the same dessert, upright, lit as if it had
// been turned by k / frames of a circle, so that its shine stays put while it tumbles.
class Art {
	// `list` has { name, w, h, most, turning } per picture, as the game's Art has them;
	// `looks` has an entry of assets/art/manifest.json for each that is not a plain SVG.
	constructor(list, looks) {
		this.items = list.map(({ name, ...item }) => ({ file: name + '.svg', frames: 1, cols: 1, ...looks[name], ...item, copy: null }));
		this.scale = 0;
		this.wanted = 0;
		this.making = null;
	}

	load(step) {
		return Promise.all(this.items.map(async (item) => {
			item.blob = await fetched('art/' + item.file).then((r) => r.blob());
			step();
		}));
	}

	// Makes copies for `scale` device pixels per game pixel. Until they are done the old ones serve.
	// Calls overlap when a window is being resized: only the last scale asked for counts.
	async fit(scale, again) {
		if (scale === this.wanted && !again) {
			return this.making;
		}
		this.wanted = scale;
		const making = (async () => {
			const copies = [];
			for (const item of this.items) {
				copies.push(await copyOf(item, scale));
				if (this.making !== making) {
					return false; // overtaken
				}
			}
			this.items.forEach((item, i) => {
				item.copy = copies[i];
			});
			this.scale = scale;
			return true;
		})();
		this.making = making;
		return making;
	}
}

async function decoded(blob) {
	if (blob.type !== 'image/svg+xml' && window.createImageBitmap) {
		return createImageBitmap(blob);
	}
	const url = URL.createObjectURL(blob);
	const img = new Image();
	img.src = url;
	try {
		await img.decode();
	} finally {
		URL.revokeObjectURL(url);
	}
	return img;
}

// A canvas of `item`'s frames in a row of columns, each cell `w` by `h` device pixels. A sheet's are
// as large as the game turns them; if it shows the picture larger than that, but only upright, frame 0
// is there at that size too, as `upright`.
async function copyOf(item, scale) {
	const image = await decoded(item.blob);
	const { frames, cols } = item;
	const rows = Math.ceil(frames / cols);
	const vector = image instanceof Image;
	const sw = vector ? 0 : image.width / cols;
	const sh = vector ? 0 : image.height / rows;
	const cell = (wide) => {
		// never larger than the file, which would only cost memory
		const w = Math.max(1, Math.round(vector ? wide : Math.min(wide, sw)));
		return [w, Math.max(1, Math.round(w * item.h / item.w))];
	};
	const [w, h] = cell((frames > 1 ? item.turning : item.most) * scale);
	const b = document.createElement('canvas');
	b.width = w * cols;
	b.height = h * rows;
	const c = b.getContext('2d');
	c.imageSmoothingQuality = 'high';
	if (vector) {
		c.drawImage(image, 0, 0, w, h);
	} else {
		for (let k = 0; k < frames; k++) {
			const x = k % cols, y = Math.floor(k / cols);
			shrink(c, image, x * sw, y * sh, sw, sh, x * w, y * h, w, h);
		}
	}
	const copy = { canvas: b, w, h, upright: null };
	if (frames > 1 && item.most > item.turning) {
		const [uw, uh] = cell(item.most * scale);
		const u = document.createElement('canvas');
		u.width = uw;
		u.height = uh;
		const uc = u.getContext('2d');
		uc.imageSmoothingQuality = 'high';
		shrink(uc, image, 0, 0, sw, sh, 0, 0, uw, uh);
		copy.upright = { canvas: u, w: uw, h: uh };
	}
	image.close && image.close();
	return copy;
}

const spare = [];

// drawImage from a rectangle to a smaller one, halving on the way: browsers sample too few pixels
// when they shrink a picture a lot in one go, which makes fine lines sparkle.
function shrink(c, from, sx, sy, sw, sh, dx, dy, dw, dh) {
	let n = 0;
	while (sw > 2 * dw && sh > 2 * dh) {
		const w = Math.ceil(sw / 2), h = Math.ceil(sh / 2);
		const b = spare[n] || (spare[n] = document.createElement('canvas'));
		n = 1 - n;
		b.width = w;
		b.height = h;
		const half = b.getContext('2d');
		half.imageSmoothingQuality = 'high';
		half.drawImage(from, sx, sy, sw, sh, 0, 0, w, h);
		from = b;
		sx = sy = 0;
		sw = w;
		sh = h;
	}
	c.drawImage(from, sx, sy, sw, sh, dx, dy, dw, dh);
}

const KEEP_FRAMES = 300; // 5 s at 60 frames a second, less on a faster screen

// Runs draw commands. Pictures, panels and lines of text are kept as bitmaps at device resolution,
// so a frame is mostly image copies.
class Painter {
	constructor(canvas, art) {
		this.canvas = canvas;
		this.ctx = canvas.getContext('2d', { alpha: false });
		this.art = art;
		this.scale = 1; // device pixels per game pixel
		this.bitmaps = new Map(); // the one drawn longest ago first
		this.frames = 0;
		this.pixels = 0;
		this.scenery = null;
		this.sceneryOps = null;
		this.vignette = makeVignette();
		// The browser can reset the GPU under us, which wipes every canvas, the stored ones too.
		canvas.addEventListener('contextrestored', () => {
			this.forget();
			this.vignette = makeVignette();
			this.refit(true);
		});
	}

	resize(w, h, dpr) {
		this.dpr = dpr;
		this.canvas.width = Math.max(1, Math.round(w * dpr));
		this.canvas.height = Math.max(1, Math.round(h * dpr));
		this.canvas.style.width = w + 'px';
		this.canvas.style.height = h + 'px';
		this.forget();
	}

	// Copies the pictures before the first frame, whose view scale is `scale`.
	prepare(scale) {
		this.scale = scale * this.dpr;
		return this.refit(false);
	}

	// Has the pictures copied for the current scale, and drops what was made from the old copies.
	async refit(again) {
		if (await this.art.fit(this.scale, again)) {
			this.forget();
		}
	}

	forget() {
		this.bitmaps.clear();
		this.pixels = 0;
		this.scenery = null;
	}

	// Keeps what is on the canvas so far, which is the scenery.
	keepScenery() {
		this.scenery = document.createElement('canvas');
		this.scenery.width = this.canvas.width;
		this.scenery.height = this.canvas.height;
		this.scenery.getContext('2d', { alpha: false }).drawImage(this.canvas, 0, 0);
	}

	// The bitmap stored under `key`, made by `draw` if needed. The oldest go when there are too many.
	bitmap(key, w, h, draw) {
		let b = this.bitmaps.get(key);
		if (b) {
			b.drawn = this.frames;
			this.bitmaps.delete(key);
			this.bitmaps.set(key, b);
			return b;
		}
		b = document.createElement('canvas');
		b.width = Math.max(1, Math.ceil(w));
		b.height = Math.max(1, Math.ceil(h));
		draw(b.getContext('2d'));
		b.drawn = this.frames;
		this.bitmaps.set(key, b);
		this.pixels += b.width * b.height;
		const budget = 12 * this.canvas.width * this.canvas.height + 4e6;
		for (const [k, old] of this.bitmaps) {
			if (this.pixels <= budget || k === key) {
				break;
			}
			this.drop(k, old);
		}
		return b;
	}

	drop(key, b) {
		this.bitmaps.delete(key);
		this.pixels -= b.width * b.height;
		b.width = b.height = 0; // gives the memory back now, not when the browser gets round to it
	}

	// Drops the bitmaps no frame has used for a while: old scores and messages, mostly.
	tidy() {
		this.frames++;
		for (const [k, b] of this.bitmaps) {
			if (this.frames - b.drawn <= KEEP_FRAMES) {
				break;
			}
			this.drop(k, b);
		}
	}

	// Frame 0 of a picture at one size, in a tint, without its own colours if `grey`.
	picture(id, w, h, rgb, grey) {
		const { copy: kept, frames } = this.art.items[id];
		const copy = kept.upright || kept;
		// never larger than the copy: that would add bytes and no detail
		const larger = w * this.scale > copy.w;
		const pw = larger ? copy.w : Math.max(1, Math.round(w * this.scale));
		const ph = larger ? copy.h : Math.max(1, Math.round(h * this.scale));
		if (rgb === 0xffffff && !grey && (frames === 1 || kept.upright) && copy.w === pw && copy.h === ph) {
			return copy.canvas;
		}
		return this.bitmap('p' + id + ' ' + pw + ' ' + ph + ' ' + rgb + (grey ? ' g' : ''), pw, ph, (c) => {
			c.imageSmoothingQuality = 'high';
			shrink(c, copy.canvas, 0, 0, copy.w, copy.h, 0, 0, pw, ph);
			if (rgb !== 0xffffff || grey) {
				if (grey) {
					c.globalCompositeOperation = 'saturation';
					c.fillStyle = '#808080';
					c.fillRect(0, 0, pw, ph);
				}
				// multiply by the tint, then put the picture's own transparency back
				c.globalCompositeOperation = 'multiply';
				c.fillStyle = css(rgb, 1);
				c.fillRect(0, 0, pw, ph);
				c.globalCompositeOperation = 'destination-in';
				shrink(c, copy.canvas, 0, 0, copy.w, copy.h, 0, 0, pw, ph);
			}
		});
	}

	// Draws a lit sheet on the unit square, fading between the two frames nearest to its turn.
	lit({ copy, frames, cols }, rot, alpha) {
		const c = this.ctx;
		const at = ((rot / (2 * Math.PI)) % 1 + 1) % 1 * frames;
		const first = Math.floor(at);
		const part = at - first;
		const cell = (k, a) => {
			k %= frames;
			c.globalAlpha = a;
			c.drawImage(copy.canvas, k % cols * copy.w, Math.floor(k / cols) * copy.h, copy.w, copy.h, -0.5, -0.5, 1, 1);
		};
		if (part < 0.97) {
			cell(first, alpha);
		}
		if (part > 0.03) {
			cell(first + 1, part < 0.97 ? alpha * part : alpha);
		}
	}

	// Draws a picture `w` by `h` keeping its corners' shape and stretching only between them.
	plate(id, x, y, w, h) {
		const k = this.scale;
		const { copy, w: aw, h: ah, slice: [l, t, r, b] } = this.art.items[id];
		const whole = this.bitmap('n' + [id, w, h].join(' '), w * k, h * k, (c) => {
			const bw = Math.ceil(w * k);
			const bh = Math.ceil(h * k);
			const u = copy.w / aw;
			const v = copy.h / ah;
			const sx = [0, l * u, copy.w - r * u, copy.w];
			const sy = [0, t * v, copy.h - b * v, copy.h];
			const dx = [0, Math.round(l * k), Math.round(bw - r * k), bw];
			const dy = [0, Math.round(t * k), Math.round(bh - b * k), bh];
			for (let j = 0; j < 3; j++) {
				for (let i = 0; i < 3; i++) {
					c.drawImage(copy.canvas, sx[i], sy[j], sx[i + 1] - sx[i], sy[j + 1] - sy[j],
						dx[i], dy[j], dx[i + 1] - dx[i], dy[j + 1] - dy[j]);
				}
			}
		});
		this.stamp(whole, x, y, 0, 0);
	}

	// Repeats a picture sideways across the whole canvas, one copy starting at the game point (x, y).
	strip(id, x, y, w, h) {
		const c = this.ctx;
		const m = this.m;
		const { copy, blend } = this.art.items[id];
		// whole pixels, so there are no seams
		const pw = Math.max(1, Math.round(w * this.scale));
		const ph = Math.round((y + h) * m[3] + m[5]) - Math.round(y * m[3] + m[5]);
		const top = Math.round(y * m[3] + m[5]);
		let left = Math.round(x * m[0] + m[4]) % pw;
		if (left > 0) {
			left -= pw;
		}
		c.setTransform(1, 0, 0, 1, 0, 0);
		c.globalAlpha = this.alpha;
		c.globalCompositeOperation = blend || 'source-over';
		for (; left < this.canvas.width; left += pw) {
			c.drawImage(copy.canvas, 0, 0, copy.w, copy.h, left, top, pw, ph);
		}
		c.globalCompositeOperation = 'source-over';
	}

	// Draws `b` with its (ox, oy) device pixel at the game point (x, y), on whole pixels unless turned.
	stamp(b, x, y, ox, oy) {
		const c = this.ctx;
		const m = this.m;
		const k = this.scale;
		const dx = m[0] * x + m[2] * y + m[4];
		const dy = m[1] * x + m[3] * y + m[5];
		c.globalAlpha = this.alpha;
		if (m[1] === 0 && m[0] === k && m[3] === k) {
			c.setTransform(1, 0, 0, 1, 0, 0);
			c.drawImage(b, Math.round(dx) - ox, Math.round(dy) - oy);
		} else {
			c.setTransform(m[0] / k, m[1] / k, m[2] / k, m[3] / k, dx, dy);
			c.drawImage(b, -ox, -oy);
		}
	}

	run(ops, text) {
		this.tidy();
		const c = this.ctx;
		const stack = [];
		this.m = [1, 0, 0, 1, 0, 0];
		this.alpha = 1;
		c.setTransform(1, 0, 0, 1, 0, 0);
		c.globalAlpha = 1;
		c.globalCompositeOperation = 'source-over';
		c.imageSmoothingQuality = 'high';
		const shapes = () => {
			c.setTransform(...this.m);
			c.globalAlpha = this.alpha;
		};
		let i = 0;
		let sceneryEnd = -1;
		while (i < ops.length) {
			if (i === sceneryEnd) {
				this.keepScenery();
			}
			switch (ops[i++]) {
			case 1: { // view scale
				const k = ops[i++] * this.dpr;
				if (k !== this.scale) {
					this.scale = k;
					this.forget();
					this.refit(false);
				}
				this.m = [k, 0, 0, k, 0, 0];
				break;
			}
			case 2: { // sprite
				const id = ops[i], x = ops[i + 1], y = ops[i + 2], w = ops[i + 3], h = ops[i + 4], rot = ops[i + 5];
				const sx = ops[i + 6], sy = ops[i + 7], rgb = ops[i + 8], a = ops[i + 9], how = ops[i + 10];
				i += 11;
				const item = this.art.items[id];
				const m = this.m;
				const cos = Math.cos(rot), sin = Math.sin(rot);
				const ux = w * sx, uy = h * sy;
				// maps the unit square centred on the origin to where the picture goes
				c.setTransform(
					(m[0] * cos + m[2] * sin) * ux, (m[1] * cos + m[3] * sin) * ux,
					(m[2] * cos - m[0] * sin) * uy, (m[3] * cos - m[1] * sin) * uy,
					m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]);
				c.globalAlpha = this.alpha * a;
				const blend = how === 1 ? 'lighter' : item.blend;
				if (blend) {
					c.globalCompositeOperation = blend;
				}
				if (item.frames > 1 && rgb === 0xffffff && how !== 2 && Math.abs(w - item.turning) < 0.5) {
					this.lit(item, rot, this.alpha * a);
				} else {
					c.drawImage(this.picture(id, w, h, rgb, how === 2), -0.5, -0.5, 1, 1);
				}
				if (blend) {
					c.globalCompositeOperation = 'source-over';
				}
				break;
			}
			case 3: // circle
				shapes();
				c.fillStyle = css(ops[i + 3], ops[i + 4]);
				c.beginPath();
				c.arc(ops[i], ops[i + 1], ops[i + 2], 0, 2 * Math.PI);
				c.fill();
				i += 5;
				break;
			case 4: // ring
				shapes();
				c.strokeStyle = css(ops[i + 4], ops[i + 5]);
				c.lineWidth = ops[i + 3];
				c.beginPath();
				c.arc(ops[i], ops[i + 1], ops[i + 2], 0, 2 * Math.PI);
				c.stroke();
				i += 6;
				break;
			case 5: // line
				shapes();
				c.strokeStyle = css(ops[i + 5], ops[i + 6]);
				c.lineWidth = ops[i + 4];
				c.beginPath();
				c.moveTo(ops[i], ops[i + 1]);
				c.lineTo(ops[i + 2], ops[i + 3]);
				c.stroke();
				i += 7;
				break;
			case 6: // rectangle
				shapes();
				c.fillStyle = css(ops[i + 4], ops[i + 5]);
				c.fillRect(ops[i], ops[i + 1], ops[i + 2], ops[i + 3]);
				i += 6;
				break;
			case 7: // card
				this.card(ops.subarray(i, i + 15));
				i += 15;
				break;
			case 8: // text
				this.text(ops.subarray(i, i + 14), slice(text, ops[i + 14], ops[i + 15]));
				i += 16;
				break;
			case 9: // text with a gradient
				this.gradientText(ops.subarray(i, i + 10), slice(text, ops[i + 10], ops[i + 11]));
				i += 12;
				break;
			case 10: { // push: move, turn, scale, fade
				const x = ops[i], y = ops[i + 1], rot = ops[i + 2], sx = ops[i + 3], sy = ops[i + 4], a = ops[i + 5];
				i += 6;
				const m = this.m;
				stack.push([m, this.alpha]);
				const cos = Math.cos(rot), sin = Math.sin(rot);
				this.m = [
					(m[0] * cos + m[2] * sin) * sx, (m[1] * cos + m[3] * sin) * sx,
					(m[2] * cos - m[0] * sin) * sy, (m[3] * cos - m[1] * sin) * sy,
					m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5],
				];
				this.alpha *= a;
				break;
			}
			case 11: // pop
				[this.m, this.alpha] = stack.pop();
				break;
			case 12: // vignette over the whole window
				c.setTransform(1, 0, 0, 1, 0, 0);
				c.globalAlpha = ops[i++];
				c.drawImage(this.vignette, 0, 0, this.canvas.width, this.canvas.height);
				break;
			case 13: // picture repeated sideways
				this.strip(ops[i], ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 4]);
				i += 5;
				break;
			case 14: // picture with a rim that does not stretch
				this.plate(ops[i], ops[i + 1], ops[i + 2], ops[i + 3], ops[i + 4]);
				i += 5;
				break;
			case 15: { // scenery: the next `n` numbers' worth of commands
				const n = ops[i++];
				const same = this.sceneryOps && n === this.sceneryOps.length && this.sceneryOps.every((v, j) => v === ops[i + j]);
				if (!same) {
					this.sceneryOps = ops.slice(i, i + n);
					this.scenery = null;
				} else if (this.scenery) {
					c.setTransform(1, 0, 0, 1, 0, 0);
					c.globalAlpha = 1;
					c.drawImage(this.scenery, 0, 0);
					i += n;
				} else {
					sceneryEnd = i + n; // the second time: worth keeping
				}
				break;
			}
			default:
				throw new Error('Unknown draw command ' + ops[i - 1] + ' at ' + (i - 1));
			}
		}
	}

	card(a) {
		const [x, y, w, h, radius, radiusBottom, side, top, bottom, bg, bgA, edge, edgeA, shadow, metal] = a;
		const k = this.scale;
		const pad = shadow > 0 ? 30 : 2;
		const b = this.bitmap('c' + [w, h, ...a.subarray(4)].join(' '), (w + 2 * pad) * k, (h + 2 * pad) * k, (c) => {
			c.setTransform(k, 0, 0, k, pad * k, pad * k);
			const r = Math.min(radius, h / 2, w / 2);
			const rb = Math.min(radiusBottom, h / 2, w / 2);
			if (shadow > 0) {
				// the sun is up on the left, so it falls down and to the right; fades out over 18 px
				const steps = 18;
				c.fillStyle = 'rgba(28, 34, 22, ' + 1.6 * shadow / steps + ')';
				for (let s = 0; s < steps; s++) {
					const g = s - 3;
					box(c, 5 - g, 9 - g, w + 2 * g, h + 2 * g, Math.max(r + g, 0), rb && Math.max(rb + g, 0));
					c.fill();
				}
			}
			const inner = () => box(c, side, top, w - 2 * side, h - top - bottom,
				Math.max(r - Math.min(side, top), 0), Math.max(rb - Math.min(side, bottom), 0));
			if (side || top || bottom) {
				c.fillStyle = metal ? brass(c, h) : css(edge, edgeA);
				box(c, 0, 0, w, h, r, rb);
				if (bgA < 1) {
					// see-through: leave the middle to the background colour
					c.save();
					c.globalCompositeOperation = 'destination-out';
					c.fillStyle = '#000';
					c.fill();
					c.restore();
					c.fill();
					inner();
					c.save();
					c.globalCompositeOperation = 'destination-out';
					c.fillStyle = '#000';
					c.fill();
					c.restore();
				} else {
					c.fill();
				}
				if (metal) {
					// a lit upper edge, and the face sunk a little into the rim
					c.save();
					box(c, 0.8, 0.8, w - 1.6, h - 1.6, Math.max(r - 0.8, 0), Math.max(rb - 0.8, 0));
					const shine = c.createLinearGradient(0, 0, 0, h);
					shine.addColorStop(0, 'rgba(255, 244, 204, 0.95)');
					shine.addColorStop(0.35, 'rgba(255, 244, 204, 0.1)');
					shine.addColorStop(1, 'rgba(90, 52, 8, 0.5)');
					c.strokeStyle = shine;
					c.lineWidth = 1.6;
					c.stroke();
					inner();
					c.strokeStyle = 'rgba(96, 58, 12, 0.65)';
					c.lineWidth = 2.4;
					c.stroke();
					c.restore();
				}
			}
			inner();
			c.fillStyle = css(bg, bgA);
			c.fill();
		});
		this.stamp(b, x, y, pad * k, pad * k);
	}

	text(a, s) {
		const [font, size, x, y, align, rgb, alpha, outline, outlineRgb, outlineA, shadowY, shadowRgb, shadowA, shadowOutline] = a;
		this.words(s, font, size, x, y, align, a.subarray(5).join(' '), Math.max(outline, shadowOutline), (c) => {
			// Godot's outline grows a glyph by a quarter of its size setting on every side
			if (shadowA > 0) {
				c.fillStyle = c.strokeStyle = css(shadowRgb, shadowA);
				if (shadowOutline > 0) {
					c.lineWidth = shadowOutline / 2;
					c.strokeText(s, 1, shadowY);
				}
				c.fillText(s, 1, shadowY);
			}
			if (outline > 0) {
				c.strokeStyle = css(outlineRgb, outlineA);
				c.lineWidth = outline / 2;
				c.strokeText(s, 0, 0);
			}
			c.fillStyle = css(rgb, alpha);
			c.fillText(s, 0, 0);
		});
	}

	gradientText(a, s) {
		const [font, size, x, y, topRgb, topA, bottomRgb, bottomA, y0, y1] = a;
		this.words(s, font, size, x, y, 0, 'g' + a.subarray(4, 8).join(' '), 0, (c) => {
			const g = c.createLinearGradient(0, y0 - y, 0, y1 - y);
			for (let n = 0; n <= 8; n++) {
				const t = n / 8;
				g.addColorStop(t, css(mix(topRgb, bottomRgb, t * t * (3 - 2 * t)), topA + (bottomA - topA) * t));
			}
			c.fillStyle = g;
			c.fillText(s, 0, 0);
		});
	}

	words(s, font, size, x, y, align, style, outline, draw) {
		const k = this.scale;
		const face = fontOf(font, size);
		const key = 't' + font + ' ' + size + ' ' + style + ' ' + s;
		let b = this.bitmaps.get(key);
		if (!b) {
			this.ctx.font = face;
			const width = this.ctx.measureText(s).width;
			const pad = 4 + outline / 4 + size * 0.1;
			b = this.bitmap(key, (width + 2 * pad) * k, (size * 1.4 + 2 * pad) * k, (c) => {
				c.setTransform(k, 0, 0, k, Math.round(pad * k), Math.round((pad + size) * k));
				c.font = face;
				c.lineJoin = 'round';
				draw(c);
			});
			b.originX = Math.round(pad * k);
			b.originY = Math.round((pad + size) * k);
			b.textWidth = width;
		} else {
			b = this.bitmap(key);
		}
		this.stamp(b, x - b.textWidth * align / 2, y, b.originX, b.originY);
	}
}

function css(rgb, a) {
	return 'rgba(' + (rgb >> 16 & 255) + ',' + (rgb >> 8 & 255) + ',' + (rgb & 255) + ',' + a + ')';
}

// Polished brass from the top of a card `h` tall to its bottom.
function brass(c, h) {
	const g = c.createLinearGradient(0, 0, h * 0.25, h);
	g.addColorStop(0, '#E6C684');
	g.addColorStop(0.3, '#D0A75E');
	g.addColorStop(0.55, '#DFB66C');
	g.addColorStop(0.8, '#A98440');
	g.addColorStop(1, '#CBA358');
	return g;
}

function mix(a, b, t) {
	const at = (s) => Math.round((a >> s & 255) + ((b >> s & 255) - (a >> s & 255)) * t) << s;
	return at(16) | at(8) | at(0);
}

function slice(bytes, from, len) {
	return decoder.decode(bytes.subarray(from, from + len));
}

function fontOf(index, size) {
	return FONTS[index] === 'title' ? size + 'px "DD Title"' : FONTS[index] + ' ' + size + 'px "DD Round", sans-serif';
}

// A rounded rectangle with radius r at the top and rb at the bottom.
function box(c, x, y, w, h, r, rb) {
	r = Math.min(r, w / 2, h / 2);
	rb = Math.min(rb, w / 2, h / 2);
	c.beginPath();
	c.moveTo(x + r, y);
	c.arcTo(x + w, y, x + w, y + r, r);
	c.arcTo(x + w, y + h, x + w - rb, y + h, rb);
	c.arcTo(x, y + h, x, y + h - rb, rb);
	c.arcTo(x, y, x + r, y, r);
	c.closePath();
}

// The red glow around the edges while the jar is about to overflow.
function makeVignette() {
	const b = document.createElement('canvas');
	b.width = b.height = 128;
	const c = b.getContext('2d');
	const px = c.createImageData(128, 128);
	for (let y = 0; y < 128; y++) {
		for (let x = 0; x < 128; x++) {
			const d = Math.hypot((x + 0.5) / 128 - 0.5, ((y + 0.5) / 128 - 0.5) * 0.8);
			const t = Math.min(Math.max((d - 0.32) / (0.75 - 0.32), 0), 1);
			px.data.set([242, 38, 77, Math.round(255 * 0.55 * t * t * (3 - 2 * t))], (y * 128 + x) * 4);
		}
	}
	c.putImageData(px, 0, 0);
	return b;
}

// ---------- sound ----------

class Speaker {
	constructor(files) {
		this.files = files; // ArrayBuffers in the game's order
		this.buffers = [];
		this.voices = [];
		this.ctx = null;
	}

	// Browsers only let sound start from a tap, and iOS stops it again after a call or a lock.
	wake() {
		if (!this.ctx) {
			const Context = window.AudioContext || window.webkitAudioContext;
			if (!Context) {
				return;
			}
			this.ctx = new Context();
			// a safety net for big moments: never clip the output
			const limiter = this.ctx.createDynamicsCompressor();
			limiter.threshold.value = -1;
			limiter.knee.value = 0;
			limiter.ratio.value = 20;
			limiter.attack.value = 0.001;
			limiter.release.value = 0.1;
			limiter.connect(this.ctx.destination);
			this.out = limiter;
			this.files.forEach((file, i) => {
				this.ctx.decodeAudioData(file, (buffer) => {
					this.buffers[i] = buffer;
				}, () => {});
			});
			this.files = [];
		}
		if (this.ctx.state !== 'running') {
			this.ctx.resume().catch(() => {});
		}
	}

	play(id, pitch, db) {
		const buffer = this.buffers[id];
		if (!buffer || this.ctx.state !== 'running') {
			return;
		}
		if (this.voices.length >= VOICES) {
			this.voices.shift().stop();
		}
		const source = this.ctx.createBufferSource();
		const gain = this.ctx.createGain();
		source.buffer = buffer;
		source.playbackRate.value = pitch;
		gain.gain.value = Math.pow(10, db / 20);
		source.connect(gain).connect(this.out);
		source.onended = () => {
			this.voices = this.voices.filter((v) => v !== source);
			gain.disconnect();
		};
		this.voices.push(source);
		source.start();
	}
}

// ---------- the wasm module ----------

class Game {
	constructor(exports, seed, save) {
		this.x = exports;
		this.x.__wasm_call_ctors();
		this.ops = this.room(4, 16384);
		this.text = this.room(1, 8192);
		this.h = this.withBytes(encoder.encode(save), (p, n) => this.x.game_new(seed, p, n));
	}

	// A buffer in wasm memory for `len` items of `size` bytes.
	room(size, len) {
		return { p: this.x.blood_alloc(size * len, 16) >>> 0, size, len };
	}

	withBytes(bytes, f) {
		const n = bytes.byteLength;
		const p = this.x.blood_alloc(Math.max(n, 1), 16) >>> 0;
		new Uint8Array(this.x.memory.buffer, p, n).set(new Uint8Array(bytes.buffer, bytes.byteOffset, n));
		const out = f(p, n / (bytes.BYTES_PER_ELEMENT || 1));
		this.x.blood_free(p, Math.max(n, 1), 16);
		return out;
	}

	// The draw commands (0) or the events (1), as views that last until the next call into wasm.
	read(which) {
		const n = this.x.game_ops_len(this.h, which);
		const t = this.x.game_text_len(this.h, which);
		this.ops = this.grown(this.ops, n);
		this.text = this.grown(this.text, t);
		this.x.game_read(this.h, which, this.ops.p, this.ops.len, this.text.p, this.text.len);
		const memory = this.x.memory.buffer;
		return [new Float32Array(memory, this.ops.p, n), new Uint8Array(memory, this.text.p, t)];
	}

	grown(room, len) {
		if (len <= room.len) {
			return room;
		}
		this.x.blood_free(room.p, room.size * room.len, 16);
		return this.room(room.size, len * 2);
	}
}

function assetList(x) {
	const n = x.game_assets(0, 0);
	const p = x.blood_alloc(n, 16) >>> 0;
	x.game_assets(p, n);
	const lines = slice(new Uint8Array(x.memory.buffer, p, n), 0, n).trim().split('\n');
	x.blood_free(p, n, 16);
	return {
		art: lines.filter((l) => l.startsWith('art/')).map((l) => {
			const [path, w, h, most, turning] = l.split(' ');
			return { name: path.slice(4), w: Number(w), h: Number(h), most: Number(most), turning: Number(turning) };
		}),
		sfx: lines.filter((l) => l.startsWith('sfx/')),
	};
}

// What stopped the game, as the module itself recorded it.
function trapError(x, err) {
	try {
		const p = x.__blood_last_trap_ptr() >>> 0;
		const v = new DataView(x.memory.buffer, p, 16);
		const kind = v.getUint32(0, true);
		if (!kind) {
			return err;
		}
		// where it happened, when the module knows
		const len = v.getUint32(12, true);
		const at = len ? ' at line ' + v.getUint32(4, true) + ' of ' + slice(new Uint8Array(x.memory.buffer, v.getUint32(8, true), len), 0, 200) : '';
		return new Error('The game stopped unexpectedly (trap ' + kind + at + ').');
	} catch (e) {
		return err;
	}
}

// ---------- start ----------

async function fetched(url) {
	const r = await fetch(url);
	if (!r.ok) {
		throw new Error('Could not download ' + url + ' (' + r.status + ').');
	}
	return r;
}

function glyphWidths(ctx) {
	const widths = new Float32Array(FONTS.length * GLYPHS);
	for (let f = 0; f < FONTS.length; f++) {
		ctx.font = fontOf(f, 100);
		for (let g = 0; g < GLYPHS; g++) {
			widths[f * GLYPHS + g] = ctx.measureText(g === GLYPHS - 1 ? '★' : String.fromCharCode(FIRST_GLYPH + g)).width / 100;
		}
	}
	return widths;
}

// Loads everything and starts playing on `canvas`. `progress(part)` goes from 0 to 1;
// `failed(error)` is called if the game stops, now or later on.
export async function start(canvas, progress, failed) {
	// The game names its art and sounds, so only the first few files are known up front: they take
	// the first part of the bar, whatever their number.
	const FIRST = 4;
	const FIRST_PART = 0.3;
	let done = 0;
	let rest = 0;
	const step = (value) => {
		done += 1;
		progress(rest ? FIRST_PART + (1 - FIRST_PART) * (done - FIRST) / rest : FIRST_PART * done / FIRST);
		return value;
	};
	const font = async (name, url, weight) => {
		const face = new FontFace(name, 'url(' + url + ')', { weight });
		document.fonts.add(await face.load());
		step();
	};
	const [module, looks] = await Promise.all([
		fetched('game.wasm').then((r) => r.arrayBuffer()).then((b) => WebAssembly.instantiate(b, {})).then(step),
		fetched('art/manifest.json').then((r) => r.json()).then(step),
		font('DD Round', 'fonts/Fredoka.ttf', '300 700'),
		font('DD Title', 'fonts/LilitaOne.ttf', '400'),
	]);
	const x = module.instance.exports;
	const list = assetList(x);
	rest = list.art.length + list.sfx.length + 1;
	const art = new Art(list.art, looks.art);
	const [, sounds] = await Promise.all([
		art.load(step),
		Promise.all(list.sfx.map((f) => fetched(f + '.wav').then((r) => r.arrayBuffer()).then(step))),
	]);

	let stopped = false;
	const guard = (f) => {
		if (stopped) {
			return;
		}
		try {
			f();
		} catch (err) {
			stopped = true;
			failed(trapError(x, err));
		}
	};

	let kept = stored(SAVE_KEY); // the save as this tab last read or wrote it
	const game = new Game(x, crypto.getRandomValues(new Uint32Array(1))[0], kept || '');
	const painter = new Painter(canvas, art);
	const speaker = new Speaker(sounds);
	game.withBytes(glyphWidths(painter.ctx), (p, n) => x.game_metrics(game.h, p, n));

	// ---- events ----
	let share = null;

	async function shareNow() {
		if (!share) {
			return;
		}
		const { text, url } = share;
		share = null;
		if (navigator.share) {
			navigator.share({ text, url }).catch(() => {}); // closed without sharing
			return;
		}
		try {
			await navigator.clipboard.writeText(text + '\n' + url);
			guard(() => x.game_copied(game.h));
		} catch (e) {
			// the browser will not let us copy: leave the button as it is
		}
	}

	function events() {
		const [ops, text] = game.read(1);
		let again = false;
		let i = 0;
		while (i < ops.length) {
			switch (ops[i++]) {
			case 1:
				speaker.play(ops[i], ops[i + 1], ops[i + 2]);
				i += 3;
				break;
			case 2:
				kept = slice(text, ops[i], ops[i + 1]);
				store(SAVE_KEY, kept);
				i += 2;
				break;
			case 3:
				share = { text: slice(text, ops[i], ops[i + 1]), url: slice(text, ops[i + 2], ops[i + 3]) };
				i += 4;
				// Share sheets only open from a finished tap, which is the click that follows.
				setTimeout(shareNow, 400);
				break;
			case 4:
				window.dessertDropUpdate && window.dessertDropUpdate.setRunActive(ops[i] === 1);
				i += 1;
				break;
			case 5:
				again = true;
				break;
			default:
				throw new Error('Unknown event ' + ops[i - 1]);
			}
		}
		// a waiting update reloads the page instead: the same fresh start, in the new version
		if (again && !(window.dessertDropUpdate && window.dessertDropUpdate.applyIfReady())) {
			x.game_restart(game.h);
		}
	}

	// ---- another tab's progress ----
	const sync = () => guard(() => {
		const text = stored(SAVE_KEY);
		if (text && text !== kept) {
			kept = text;
			game.withBytes(encoder.encode(text), (p, n) => x.game_sync(game.h, p, n));
			events();
		}
	});

	// ---- the old save ----
	// a save that cannot be read is as good as none: the old one is better than starting over
	if (!game.withBytes(encoder.encode(kept || ''), (p, n) => x.game_can_read(p, n))) {
		store(IMPORTED_KEY, null);
	}
	if (!stored(IMPORTED_KEY)) {
		const importing = readGodotSave().then((text) => guard(() => {
			if (text) {
				game.withBytes(encoder.encode(text), (p, n) => x.game_import(game.h, p, n));
			}
			events();
			if (kept && stored(SAVE_KEY) === kept) {
				store(IMPORTED_KEY, '1'); // only once our own copy is safe
			}
		}), () => {}); // could not look: try again next time
		// usually instant; if it is slow, play on and take the save when it comes
		await Promise.race([importing, new Promise((r) => setTimeout(r, 2000))]);
	}

	// ---- size ----
	let width = 0;
	let height = 0;
	let ratio = 0;
	function fit() {
		width = window.innerWidth;
		height = window.innerHeight;
		ratio = window.devicePixelRatio || 1;
		painter.resize(width, height, Math.min(ratio, 3));
		x.game_resize(game.h, width, height);
	}
	const resized = () => window.innerWidth !== width || window.innerHeight !== height || (window.devicePixelRatio || 1) !== ratio;
	// the first copies are made behind the preloader, again if the window changes meanwhile
	while (!stopped && resized()) {
		let scale = 0;
		guard(() => {
			fit();
			x.game_frame(game.h, 0);
			scale = game.read(0)[0][1];
		});
		if (!stopped) {
			await painter.prepare(scale);
		}
	}
	if (!stopped) {
		step();
	}

	// ---- frames ----
	let last = performance.now();
	function draw() {
		const [ops, text] = game.read(0);
		painter.run(ops, text);
	}
	function frame(now) {
		if (stopped) {
			return;
		}
		requestAnimationFrame(frame);
		if (document.hidden) {
			last = now;
			return;
		}
		guard(() => {
			if ((window.devicePixelRatio || 1) !== ratio) {
				fit(); // moved to another screen, which need not send a resize
			}
			x.game_frame(game.h, Math.max(now - last, 0) / 1000);
			last = now;
			events();
			draw();
		});
	}
	window.addEventListener('resize', () => guard(() => {
		fit();
		x.game_frame(game.h, 0);
		draw();
	}));
	document.addEventListener('visibilitychange', () => {
		last = performance.now();
		if (document.hidden) {
			pointer = null;
			guard(() => x.game_pointer(game.h, 3, 0, 0, last / 1000, 0));
		} else {
			sync(); // a frozen page misses storage events
		}
	});
	window.addEventListener('storage', (e) => {
		if (e.key === SAVE_KEY) {
			sync();
		}
	});

	// ---- input ----
	// One pointer at a time: the first finger down plays, others are ignored.
	let pointer = null;
	const send = (kind, e) => guard(() => {
		const box = canvas.getBoundingClientRect();
		x.game_pointer(game.h, kind, e.clientX - box.left, e.clientY - box.top, e.timeStamp / 1000, e.pointerType === 'mouse' ? 1 : 0);
		events();
	});
	const press = (e) => {
		speaker.wake();
		pointer = e.pointerId;
		try {
			canvas.setPointerCapture(e.pointerId);
		} catch (err) {
			// the pointer is already gone
		}
		send(0, e);
	};
	const release = (e) => {
		speaker.wake();
		pointer = null;
		send(2, e);
	};
	const held = (e) => e.pointerType !== 'mouse' || (e.buttons & 1) !== 0;
	canvas.addEventListener('pointerdown', (e) => {
		if (pointer === null && held(e)) {
			press(e);
		}
	});
	canvas.addEventListener('pointermove', (e) => {
		if (e.pointerId === pointer && !held(e)) {
			release(e); // with another mouse button still down, letting go of the left one is a move
		} else if (pointer === null && e.pointerType === 'mouse' && e.button === 0 && held(e)) {
			press(e); // and so is pressing it
		} else if (e.pointerId === pointer || (pointer === null && e.pointerType === 'mouse')) {
			send(1, e);
		}
	});
	canvas.addEventListener('pointerup', (e) => {
		if (e.pointerId === pointer) {
			release(e);
		}
	});
	canvas.addEventListener('pointercancel', (e) => {
		if (e.pointerId === pointer) {
			pointer = null;
			send(3, e);
		}
	});
	canvas.addEventListener('click', () => {
		speaker.wake();
		shareNow();
	});
	canvas.addEventListener('contextmenu', (e) => e.preventDefault());
	window.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') {
			guard(() => {
				x.game_escape(game.h);
				events();
			});
		}
	});

	guard(() => {
		x.game_frame(game.h, 0);
		events();
		draw();
	});
	if (!stopped) {
		canvas.tabIndex = 0;
		canvas.focus({ preventScroll: true });
		requestAnimationFrame(frame);
	}
	// for tools/test_web.mjs
	window.dessertDrop = { game, painter, speaker };
}

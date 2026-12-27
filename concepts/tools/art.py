# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "scipy", "pillow"]
# ///
"""Render the patisserie game art with Bloodshot and write assets/art/*.webp and manifest.json.

usage: uv run concepts/tools/art.py <bloodshot checkout> <work dir> [--draft] [--pack-only] [name ...]

Build the scenes first with tools/build.sh. Stills stay in the work dir, so --pack-only can repack
them without rendering. Needs cwebp.
"""
import json, os, subprocess, sys
from concurrent.futures import ProcessPoolExecutor
from multiprocessing import set_start_method
from pathlib import Path
import numpy as np
from PIL import Image
from scipy import ndimage

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "assets/art"
FRONT = 0.75  # how strongly the front of the jar shows over the desserts
RADIUS = [24.985, 43.0373, 56.8797, 65.9804, 78.5167, 95.7904, 119.738, 153.2646, 200.7767]
# half the box of each dessert in stage pixels, as in art.blood
HALF_W = [34, 41, 57, 69, 66, 96, 122, 165, 168]
HALF_H = [15, 42, 58, 50, 92, 96, 122, 135, 220]
DESSERTS = ["d0_sprinkle", "d1_chip", "d2_cookie", "d3_macaron", "d4_cupcake", "d5_donut", "d6_pie", "d7_cake", "d8_wedding"]
# light angles, output pixels per stage pixel, webp quality
SHEETS = [(8, 2.6, 88), (8, 2.1, 86), (8, 1.8, 84), (8, 1.8, 84), (8, 1.8, 84), (8, 1.75, 82), (6, 1.75, 80), (6, 1.7, 80), (6, 1.7, 80)]
COLS = {8: 4, 6: 3}
# name: asset, box in stage pixels, output pixels per stage pixel, quality
PIECES = {
    "logo": (13, (6, 8, 288, 176), 2, 88), "score_card": (14, (440, 20, 132, 96), 2, 88),
    "plate": (15, (24, 1332, 120, 120), 3.6, 84), "coin": (16, (176, 1368, 48, 48), 3, 88),
    "coin_pill": (17, (165, 1360, 128, 64), 2, 88), "help": (18, (626, 1366, 52, 52), 2, 88),
    "perk_pop": (19, (308, 1344, 104, 104), 2.5, 86), "perk_sweep": (20, (412, 1344, 104, 104), 2.5, 86),
    "perk_upgrade": (21, (516, 1344, 104, 104), 2.5, 86), "icing": (22, None, 1.8, 84),
}
BITS = ["fx_shard", "fx_crumb", "fx_drop", "fx_petal", "fx_sprinkle"]

args = [a for a in sys.argv[1:] if not a.startswith("--")]
draft = "--draft" in sys.argv
pack_only = "--pack-only" in sys.argv
studio, work, only = Path(args[0]).resolve(), Path(args[1]).resolve(), args[2:]


def stills(asset, turns, count, w, h, over=2, spp=0):
    """Shots 0..count-1 of an asset as float arrays, `over` times larger than (w, h) pixels."""
    d = work / f"a{asset}"
    size = (2 * round(w * over / 2), 2 * round(h * over / 2))
    if not pack_only:
        d.mkdir(parents=True, exist_ok=True)
        env = dict(os.environ, BLOODSHOT_SPP=str(16 if draft else spp or 128))
        lib = studio / ".toolchain/oidn-local/oidn/lib/libOpenImageDenoise.dylib"
        if lib.exists():
            env.update(BLOODSHOT_OIDN_LIB=str(lib), BLOODSHOT_DENOISE="oidn")
        subprocess.run([str(studio / "target/concepts"), "--size", f"{size[0]}x{size[1]}", "--scale", "1", "--stills", str(d),
                        "--at", ",".join(f"f{i}" for i in range(count)), "--set", f"asset={asset}", "--set", f"turns={turns}"],
                       cwd=studio, env=env, check=True, stdout=subprocess.DEVNULL)
    return [np.asarray(Image.open(d / f"f{i}.png").convert("RGB"), np.float32) / 255 for i in range(count)]


def shrink(a, w, h):
    """Area-average to (w, h)."""
    chans = [a] if a.ndim == 2 else [a[..., i] for i in range(a.shape[2])]
    out = [np.asarray(Image.fromarray(c.astype(np.float32), "F").resize((w, h), Image.Resampling.BOX)) for c in chans]
    return out[0] if a.ndim == 2 else np.stack(out, -1)


def cut(colour, cover, w, h):
    """Straight-alpha picture: colour spreads out from the solid part, so edges carry no background."""
    solid = cover > 0.97
    _, (iy, ix) = ndimage.distance_transform_edt(~solid, return_indices=True)
    return np.dstack([shrink(colour[iy, ix], w, h), shrink(cover, w, h)])


written = {}


def save(name, px, quality, **entry):
    OUT.mkdir(parents=True, exist_ok=True)
    tmp = work / f"{name}.png"
    mode = "RGB" if px.shape[2] == 3 else "RGBA"
    Image.fromarray((np.clip(px, 0, 1) * 255 + 0.5).astype(np.uint8), mode).save(tmp, compress_level=1)
    out = OUT / f"{name}.webp"
    subprocess.run(["cwebp", "-quiet", "-q", str(quality), "-alpha_q", "90", "-m", "6", "-sharp_yuv", str(tmp), "-o", str(out)], check=True)
    entry = {"file": f"{name}.webp", **entry, "px": [px.shape[1], px.shape[0]], "bytes": out.stat().st_size}
    written[name] = entry
    print(name, entry["px"], entry["bytes"], flush=True)


def logical(t):
    return 2 * HALF_W[t] + 14, 2 * HALF_H[t] + 14


def dessert(t):
    turns, scale, quality = SHEETS[t]
    lw, lh = logical(t)
    w, h = round(lw * scale), round(lh * scale)
    *lit, cover = stills(t + 1, turns, turns + 1, w, h)
    cells = [cut(c, cover.mean(-1), w, h) for c in lit]
    cols = COLS[turns]
    rows = turns // cols
    sheet = np.zeros((rows * h, cols * w, 4), np.float32)
    for i, c in enumerate(cells):
        sheet[i // cols * h:(i // cols + 1) * h, i % cols * w:(i % cols + 1) * w] = c
    k = RADIUS[t] / 30
    save(DESSERTS[t], sheet, quality, w=round(lw / k, 3), h=round(lh / k, 3), frames=turns, cols=cols, cell=[w, h])


def loop(a, w, fade):
    """Fold the overlap past `w` back over the start, so the strip repeats without a seam."""
    t = np.linspace(0, 1, fade)[None, :, None]
    t = t * t * (3 - 2 * t)
    out = a[:, :w].copy()
    out[:, :fade] = a[:, w:w + fade] * (1 - t) + out[:, :fade] * t
    return out


def room():
    s = 1.6
    (a,) = stills(10, 1, 1, 780 * s, 1780 * s, 1.5)
    a = shrink(a, round(780 * s), round(1780 * s))
    a = loop(a, round(720 * s), round(56 * s))
    row = lambda y: round((y + 160) * s)
    # the wall runs a little behind the worktop, whose top edge fades in over it
    save("bg_wall", a[:row(1240)], 90, x=0, y=-160, w=720, h=1400, repeat="x")
    c = a[row(1200):]
    # calm the sun on the green front: white labels sit on it
    front = np.arange(c.shape[0]) > round(143 * s)
    mid = np.median(c[front], (0, 1))
    c[front] = mid + (c[front] - mid) * 0.35
    alpha = np.clip((np.arange(c.shape[0]) / s - 2) / 10, 0, 1)[:, None, None]
    save("counter", np.dstack([c, np.broadcast_to(alpha, c.shape[:2] + (1,))]), 90, x=0, y=1200, w=720, h=420, repeat="x",
         below="#%02x%02x%02x" % tuple((np.median(c[-4:], (0, 1)) * 255).astype(int)))


def overlay(lit, bare, cover):
    """Solid where `cover` is, and elsewhere just the shadow it throws, as see-through black."""
    ratio = np.clip((lit / np.maximum(bare, 0.02)).mean(-1), 0, 1)
    shade = ndimage.gaussian_filter(1 - ratio, 2)
    shade = np.where(shade < 0.02, 0, shade)
    a = cover + (1 - cover) * shade
    solid = cover > 0.97
    _, (iy, ix) = ndimage.distance_transform_edt(~solid, return_indices=True)
    near = lit[iy, ix]
    rgb = near * (cover / np.maximum(a, 1e-4))[..., None]
    return np.dstack([rgb, a])


def down(px, w, h):
    """Shrink a straight-alpha picture through premultiplied colour."""
    a = shrink(px[..., 3], w, h)
    rgb = shrink(px[..., :3] * px[..., 3:], w, h) / np.maximum(a, 1 / 255)[..., None]
    return np.dstack([np.where(a[..., None] > 0, rgb, 0), a])


def shelf():
    s = 1.8
    lit, bare, cover = stills(11, 1, 3, 780 * s, 300 * s)
    px = down(overlay(lit, bare, cover.mean(-1)), round(780 * s), round(300 * s))
    pre = np.dstack([px[..., :3] * px[..., 3:], px[..., 3]])
    pre = loop(pre, round(720 * s), round(56 * s))
    px = np.dstack([pre[..., :3] / np.maximum(pre[..., 3:], 1 / 255), pre[..., 3]])
    save("shelf", px, 82, x=0, y=200, w=720, h=300, repeat="x", stand=226)


def jar():
    s = 1.6
    w, h = 680, 950
    lit, bare, cover, black, white, plain = stills(12, 1, 6, w * s, h * s)
    cover = cover.mean(-1)
    pw, ph = round(w * s), round(h * s)
    # behind the desserts: the real render, refraction and all, over the wall it was rendered against
    ratio = np.clip((lit / np.maximum(bare, 0.02)).mean(-1), 0, 1)
    shade = ndimage.gaussian_filter(1 - ratio, 3)
    shade = np.where(shade < 0.02, 0, shade) * (1 - cover)
    a = cover + (1 - cover) * shade
    px = np.dstack([lit * (cover / np.maximum(a, 1e-4))[..., None], a])
    save("jar_back", down(px, pw, ph), 80, x=20, y=390, w=w, h=h)
    # in front: what the glass adds over black, and how much it hides of white
    pane = np.clip(1 - (white - black) / np.maximum(plain, 0.05), 0, 1).mean(-1) * cover
    a = np.clip(np.maximum(pane, black.max(-1)), 0, 1)
    a = np.where(cover > 0.5, np.clip((a - 0.05) / 0.95, 0, 1), 0)
    # inside the outline the streaks fade out at their ends instead of stopping dead
    inner = ndimage.gaussian_filter(ndimage.binary_erosion(cover > 0.5, iterations=round(34 * s)).astype(np.float32), 12)
    a = a * (1 - inner) + ndimage.gaussian_filter(a, (40, 5)) * inner
    black = black * (1 - inner[..., None]) + ndimage.gaussian_filter(black, (40, 5, 0)) * inner[..., None]
    px = np.dstack([np.clip(black / np.maximum(a, 0.05)[..., None], 0, 1), a * FRONT])
    save("jar_front", down(px, pw, ph), 80, x=20, y=390, w=w, h=h)


def thrown(px, s):
    """Add 24 stage pixels at the right and bottom, and a soft shadow down there."""
    big = np.pad(px, ((0, 24 * s), (0, 24 * s), (0, 0)))
    shade = ndimage.gaussian_filter(np.roll(big[..., 3], (12 * s, 11 * s), (0, 1)), 3.5 * s) * 0.42
    a = big[..., 3] + (1 - big[..., 3]) * shade
    ink = np.array([0.07, 0.16, 0.12], np.float32)
    rgb = big[..., :3] * big[..., 3:] + ink * ((1 - big[..., 3]) * shade)[..., None]
    return np.dstack([rgb / np.maximum(a, 1 / 255)[..., None], a])


def piece(name):
    asset, frame, s, quality = PIECES[name]
    w, h = frame[2:] if frame else (540, 150)
    pw, ph = round(w * s), round(h * s)
    lit, cover = stills(asset, 1, 2, pw, ph, 3)
    where = {"x": frame[0], "y": frame[1]} if frame else {}
    extra = {"slice": [34, 34, 34, 34]} if name == "score_card" else {"slice": [32, 28, 32, 28]} if name == "coin_pill" else {}
    px = cut(lit, cover.mean(-1), pw, ph)
    if name == "logo":  # it never moves, so it brings its shadow on the wall along
        px, w, h = thrown(px, s), w + 24, h + 24
    save(name, px, quality, w=w, h=h, **where, **extra)


def bit(i):
    lit, cover = stills(23 + i, 1, 2, 84, 96, 4)
    save(BITS[i], cut(lit, cover.mean(-1), 84, 96), 90, w=28, h=32, tint=True)


jobs = {n: (lambda t=t: dessert(t)) for t, n in enumerate(DESSERTS)}
jobs.update({"room": room, "shelf": shelf, "jar": jar})
jobs.update({n: (lambda n=n: piece(n)) for n in PIECES})
jobs.update({n: (lambda i=i: bit(i)) for i, n in enumerate(BITS)})


def run(name):
    written.clear()
    jobs[name]()
    return dict(written)


names = only or list(jobs)
if pack_only:
    set_start_method("fork")
    # packing is all CPU work, so each picture gets its own process; the manifest is merged at the end
    with ProcessPoolExecutor() as pool:
        done = list(pool.map(run, names))
else:
    # the GPU renders one picture at a time
    done = [run(n) for n in names]
path = OUT / "manifest.json"
book = json.loads(path.read_text()) if path.exists() else {"art": {}}
for entries in done:
    book["art"].update(entries)
book["art"] = dict(sorted(book["art"].items()))
path.write_text(json.dumps(book, indent=1) + "\n")
print("total", sum(e["bytes"] for e in book["art"].values()), "bytes,",
      round(sum(e["px"][0] * e["px"][1] * 4 for e in book["art"].values()) / 1e6, 1), "MB decoded")

# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow"]
# ///
"""Check the exported art the way the game draws it, from assets/art and its manifest alone.

usage: uv run concepts/tools/compose.py screen OUT.png [width] [height]   one game screen
       uv run concepts/tools/compose.py turns  OUT.png [name ...]         desserts through a full turn
"""
import json, math, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parents[2]
ART = ROOT / "assets/art"
BOOK = json.loads((ART / "manifest.json").read_text())["art"]
RADIUS = [24.985, 43.0373, 56.8797, 65.9804, 78.5167, 95.7904, 119.738, 153.2646, 200.7767]
SIZE = [(65.0, 27.5), (86.0, 86.0), (113.8, 113.8), (138.6, 99.0), (129.5, 153.0), (191.6, 191.6), (239.5, 239.5), (322.0, 230.0), (321.0, 401.6)]
NAMES = ["d0_sprinkle", "d1_chip", "d2_cookie", "d3_macaron", "d4_cupcake", "d5_donut", "d6_pie", "d7_cake", "d8_wedding"]
PILE = [(1, 585.5, 1222.7, .047), (0, 470, 1249.5, 0), (8, 249.3, 1056.5, 0), (6, 517, 1036.5, .021), (0, 96.5, 1061.1, -1.571),
        (2, 581.4, 870.7, 1.284), (5, 177.4, 755.7, .148), (1, 401.8, 938.3, 1.204), (7, 442.6, 742.3, -.437), (0, 282.5, 685, 2.119),
        (4, 164, 601.5, -1.32), (3, 337.1, 597.8, 2.504), (1, 609.6, 628.3, .684), (0, 431.3, 595.5, 2.721), (3, 537.9, 555.9, .347)]
_seen = {}


def picture(name):
    if name not in _seen:
        im = Image.open(ART / BOOK[name]["file"]).convert("RGBA")
        a = np.asarray(im, np.float32) / 255
        _seen[name] = np.dstack([a[..., :3] * a[..., 3:], a[..., 3]])
    return _seen[name]


def cells(name):
    e, a = BOOK[name], picture(name)
    if "cell" not in e:
        return [a]
    w, h = e["cell"]
    return [a[i // e["cols"] * h:(i // e["cols"] + 1) * h, i % e["cols"] * w:(i % e["cols"] + 1) * w] for i in range(e["frames"])]


def warp(a, matrix, size):
    """Premultiplied bilinear warp; `matrix` maps output pixels to input pixels."""
    k = max(math.hypot(matrix[0], matrix[3]), 1)
    if k > 1.5:  # minify first, as mipmaps would
        n = int(k)
        h, w = a.shape[0] // n * n, a.shape[1] // n * n
        a = a[:h, :w].reshape(h // n, n, w // n, n, 4).mean((1, 3))
        matrix = [m / n for m in matrix]
    out = [np.asarray(Image.fromarray(a[..., c], "F").transform(size, Image.Transform.AFFINE, matrix, Image.Resampling.BILINEAR)) for c in range(4)]
    return np.stack(out, -1)


class Screen:
    def __init__(self, w, h, scale, ox=0.0, oy=0.0):
        self.px = np.zeros((round(h), round(w), 3), np.float32)
        self.k, self.ox, self.oy = scale, ox, oy

    def over(self, a, alpha=1.0):
        self.px = self.px * (1 - a[..., 3:] * alpha) + a[..., :3] * alpha

    def sprite(self, a, x, y, w, h, turn=0.0, alpha=1.0, only=None):
        """Centre (x, y) and size in stage pixels."""
        X, Y = x * self.k + self.ox, y * self.k + self.oy
        c, s = math.cos(turn), math.sin(turn)
        fx, fy = a.shape[1] / (w * self.k), a.shape[0] / (h * self.k)
        r = math.hypot(w, h) * self.k / 2 + 2
        x0, y0 = max(int(X - r), 0), max(int(Y - r), 0)
        x1, y1 = min(int(X + r) + 1, self.px.shape[1]), min(int(Y + r) + 1, self.px.shape[0])
        if x1 <= x0 or y1 <= y0:
            return
        dx, dy = x0 - X, y0 - Y
        m = [c * fx, s * fx, (c * dx + s * dy) * fx + a.shape[1] / 2, -s * fy, c * fy, (-s * dx + c * dy) * fy + a.shape[0] / 2]
        t = warp(a, m, (x1 - x0, y1 - y0))
        if only is not None:  # a flat colour in this shape
            t = np.dstack([np.broadcast_to(np.array(only, np.float32), t.shape[:2] + (3,)) * t[..., 3:], t[..., 3]])
        view = self.px[y0:y1, x0:x1]
        view[:] = view * (1 - t[..., 3:] * alpha) + t[..., :3] * alpha

    def dessert(self, t, x, y, turn=0.0, scale=1.0):
        e, f = BOOK[NAMES[t]], cells(NAMES[t])
        k = RADIUS[t] / 30 * scale
        at = (turn / math.tau % 1) * len(f)
        i, mix = int(at) % len(f), at % 1
        self.sprite(f[i], x, y, e["w"] * k, e["h"] * k, turn)
        if mix > 0.004:
            self.sprite(f[(i + 1) % len(f)], x, y, e["w"] * k, e["h"] * k, turn, mix)

    def shadow(self, t, x, y, turn, scale=1.0, dx=9, dy=12, blur=11, alpha=0.3):
        s = Screen(self.px.shape[1], self.px.shape[0], self.k, self.ox, self.oy)
        e = BOOK[NAMES[t]]
        k = RADIUS[t] / 30 * scale
        s.sprite(cells(NAMES[t])[0], x + dx, y + dy, e["w"] * k, e["h"] * k, turn, 1, (1, 1, 1))
        a = Image.fromarray(s.px[..., 0], "F")
        small = a.resize((a.width // 4, a.height // 4), Image.Resampling.BOX)
        g = Image.fromarray((np.asarray(small) * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(blur * self.k / 4)).resize(a.size, Image.Resampling.BILINEAR)
        m = np.asarray(g, np.float32)[..., None] / 255 * alpha
        self.px = self.px * (1 - m) + np.array([.05, .10, .07], np.float32) * m

    def placed(self, name):
        e = BOOK[name]
        xs = [e["x"]]
        if e.get("repeat"):
            left, right = -self.ox / self.k, (self.px.shape[1] - self.ox) / self.k
            xs = [e["x"] + e["w"] * i for i in range(math.floor(left / e["w"]), math.ceil(right / e["w"]))]
        for x in xs:
            self.sprite(picture(name), x + e["w"] / 2, e["y"] + e["h"] / 2, e["w"], e["h"])

    def image(self):
        return Image.fromarray((np.clip(self.px, 0, 1) * 255 + .5).astype(np.uint8))


def font(size, title=False):
    f = ImageFont.truetype(str(ROOT / "assets/fonts" / ("LilitaOne.ttf" if title else "Fredoka.ttf")), round(size))
    if not title:
        f.set_variation_by_axes([600, 100] if len(f.get_variation_axes()) == 2 else [600])
    return f


def screen(out, w=1080, h=2220):
    k = min(w / 720, h / 1480)
    s = Screen(w, h, k, (w - 720 * k) / 2, (h - 1480 * k) / 2)
    s.placed("bg_wall")
    s.placed("counter")
    s.placed("shelf")
    s.placed("jar_back")
    for t, x, y, r in PILE:
        s.shadow(t, x, y, r)
    for t, x, y, r in PILE:
        s.dessert(t, x, y, r)
    s.placed("jar_front")
    s.shadow(2, 250, 343, 0, alpha=.2, dx=20, dy=30)
    s.dessert(2, 250, 343)
    grow = [.268 * g for g in (1.75, 1.45, 1.3, 1.2, 1.16, 1.06, 1, 1, 1)]
    gap = (652 - sum(SIZE[i][0] * grow[i] for i in range(9))) / 8
    x = 34
    for t in range(9):
        a, b = SIZE[t][0] * grow[t], SIZE[t][1] * grow[t]
        s.shadow(t, x + a / 2, 226 - b / 2, 0, grow[t], 3, 3, 3)
        s.dessert(t, x + a / 2, 226 - b / 2, 0, grow[t])
        x += a + gap
    for n in ("logo", "plate", "coin_pill", "coin", "help", "perk_pop", "perk_sweep", "perk_upgrade", "score_card"):
        s.placed(n)
    e = BOOK["score_card"]
    s.sprite(picture("score_card"), 642, 68, e["w"], e["h"])
    s.dessert(3, 84, 1392, 0, .5)
    im = s.image()
    d = ImageDraw.Draw(im, "RGBA")
    P = lambda x, y: (x * k + s.ox, y * k + s.oy)
    for i in range(17):
        a = P(95 + 32 * i, 479)
        d.line([a, (a[0] + 18 * k, a[1])], fill=(236, 60, 110, 220), width=round(6 * k))
    word = lambda x, y, t, z, c: d.text(P(x, y), t, font=font(z * k), fill=c, anchor="mm")
    for x, a, b in ((506, "Score", "2480"), (642, "Best", "3160")):
        word(x, 49, a, 20, (138, 84, 62)); word(x, 78, b, 40, (82, 36, 26))
    word(254, 1392, "12", 32, (255, 246, 226)); word(652, 1392, "?", 28, (255, 246, 226)); word(84, 1458, "Up next", 22, (255, 246, 226))
    for i in range(3):
        word(388 + 104 * i, 1420, str(i + 1), 21, (60, 28, 16))
    im.save(out)


def turns(out, names):
    names = names or NAMES
    steps = 16
    side = 200
    im = Screen(side * steps, side * len(names), 1)
    im.px[:] = (.66, .77, .64)
    for r, n in enumerate(names):
        t = NAMES.index(n)
        reach = math.hypot(*SIZE[t])
        for i in range(steps):
            im.dessert(t, side * (i + .5), side * (r + .5), math.tau * i / steps, (side - 8) / max(reach, 1))
    im.image().save(out)


if __name__ == "__main__":
    if sys.argv[1] == "screen":
        screen(sys.argv[2], *map(int, sys.argv[3:5]))
    else:
        turns(sys.argv[2], sys.argv[3:])

#!/usr/bin/env python3
"""Bakes the desserts' collision shapes into blood/physics/shapes.blood.

    python3 tools/gen_physics_shapes.py            # rewrite the table
    python3 tools/gen_physics_shapes.py --check    # exit 1 if the table is stale
    python3 tools/gen_physics_shapes.py --json F   # also write the shapes as JSON

Run it whenever a dessert in assets/art/d*.webp or a row of TIERS changes. The first frame of
each sheet (they all share one outline) is scaled to the size the game shows it (x2 supersampling), its largest opaque region is
traced, and the outline becomes a circle or a few convex hulls, body-local, in game pixels:

- a "circle" tier whose outline stays within CIRCLE_TOL of round gets one circle of the art's
  mean radius, so it still rolls;
- anything else first has its shallow hollows bridged: wherever a ball the size of the chocolate
  chip would sink less than FILL px. Without that, a strawberry leaf or an icing swirl holds a
  rolling dessert like a kerb. A cake's tiers, its board and a cupcake's waist are deeper and stay;
- that outline is cut into horizontal bands, each replaced by its convex hull. A band grows
  downwards while the art's edge stays within BAND_DEV px of the hull, so a layered dessert
  gets one hull per layer instead of one that bridges the notches between them.

The tracing steps are those of Godot's BitMap.opaque_to_polygons and the bands those of the Godot
version. Bridging hollows is not: Godot's desserts did catch on each other's decorations. The
moments of inertia still come from the bands before bridging, so desserts turn as they did.

Needs only the Python standard library and Google Chrome or Chromium (set CHROME=... if it is
not found).
"""
import argparse
import base64
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
ART = os.path.join(ROOT, "assets", "art")
OUT = os.path.join(ROOT, "blood", "physics", "shapes.blood")
CHROME_CANDIDATES = [
    os.environ.get("CHROME", ""),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    shutil.which("google-chrome") or "",
    shutil.which("chromium") or "",
]

SCALE = 1.76          # prototype pixels -> game pixels
BASE_R = 26.0         # tier 0's radius in prototype pixels
ART_R = 30.0          # radius the art is drawn at, in the manifest's units
SS = 2.0              # supersampling of the drawn textures
ALPHA = 0.5           # more opaque than this counts as the dessert, not its shadow
CIRCLE_TOL = 1.08     # max/min reach of the outline
BAND_DEV = 0.75       # px the art's edge may sit inside a band's hull
BAND_STEP = 2         # rows added per growth step (1 row = 1 px)
MAX_BANDS = 24
FILL = 9.0            # bridge a hollow that would let a ball sink less than this, in px
FAINT = 0.2           # px: a corner that shapes a hull by less than this only costs time
BALL_R = 40.0         # that ball: the smallest dessert that rolls, the chocolate chip
GROWTH = [1.10, 1.13, 1.16, 1.19, 1.22, 1.25, 1.28, 1.31]
BOUNCE_SCALE = 0.55
# (art file, body width and height in radii, or None for round art, options). "scale" resizes
# only that tier; the tiers above it still grow from the unscaled chain.
TIERS = [
    ("d0_sprinkle", (2.6, 1.1), {"scale": 0.546, "bounce": 0.45}),
    ("d1_chip", None, {"scale": 0.855, "bounce": 0.38}),
    ("d2_cookie", None, {}),
    ("d3_macaron", (2.1, 1.5), {}),
    ("d4_cupcake", (1.65, 1.95), {}),
    ("d5_donut", None, {"friction": 0.05}),
    ("d6_pie", None, {}),
    ("d7_cake", (2.1, 1.5), {}),
    ("d8_wedding", (1.6, 2.0), {}),
]


# ---------- rasterising ----------
def rasterise(jobs):
    """[(sheet path, its columns and rows, width, height)] -> [bytes of alpha of the first frame,
    row by row], drawn by headless Chrome."""
    chrome = next((c for c in CHROME_CANDIDATES if c and os.path.exists(c)), None)
    if not chrome:
        sys.exit("Google Chrome or Chromium not found (set CHROME=/path/to/chrome)")
    data = []
    for path, cols, rows, w, h in jobs:
        with open(path, "rb") as f:
            src = "data:image/webp;base64," + base64.b64encode(f.read()).decode()
        data.append({"src": src, "cols": cols, "rows": rows, "w": w, "h": h})
    html = """<!doctype html><body><script>
const jobs = %s;
(async () => {
  for (const j of jobs) {
    const img = new Image();
    // not decode(): Chrome's virtual clock does not wait for that
    await new Promise((ok, no) => { img.onload = ok; img.onerror = no; img.src = j.src; });
    const c = document.createElement("canvas");
    c.width = j.w; c.height = j.h;
    const g = c.getContext("2d", {willReadFrequently: true});
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, img.width / j.cols, img.height / j.rows, 0, 0, j.w, j.h);
    const px = g.getImageData(0, 0, j.w, j.h).data;
    let s = "";
    for (let i = 3; i < px.length; i += 4) s += String.fromCharCode(px[i]);
    const p = document.createElement("pre");
    p.textContent = btoa(s);
    document.body.appendChild(p);
  }
  document.body.id = "done";
})();
</script></body>""" % json.dumps(data)
    with tempfile.TemporaryDirectory() as tmp:
        page = os.path.join(tmp, "page.html")
        with open(page, "w") as f:
            f.write(html)
        run = subprocess.run(
            [chrome, "--headless=new", "--disable-gpu", "--no-first-run", "--force-color-profile=srgb",
             "--user-data-dir=" + os.path.join(tmp, "profile"), "--virtual-time-budget=20000",
             "--dump-dom", "file://" + page],
            capture_output=True, text=True, timeout=120)
    if 'id="done"' not in run.stdout:
        sys.exit("Chrome did not render the art:\n" + run.stderr[-2000:])
    out = [base64.b64decode(m) for m in re.findall(r"<pre>([^<]*)</pre>", run.stdout)]
    for (_, _, _, w, h), a in zip(jobs, out, strict=True):
        assert len(a) == w * h
    return out


# ---------- tracing ----------
def trace(solid, w, h, start):
    """Outline(s) of the region whose topmost-leftmost pixel is `start` (marching squares)."""
    def at(x, y):
        return 0 <= x < w and 0 <= y < h and solid[y * w + x]
    x, y = start
    px = py = 0
    points = []
    crossings = {}
    loops = []
    while True:
        sv = at(x - 1, y - 1) * 1 + at(x, y - 1) * 2 + at(x - 1, y) * 4 + at(x, y) * 8
        if sv in (1, 5, 13):
            sx, sy = 0, -1
        elif sv in (8, 10, 11):
            sx, sy = 0, 1
        elif sv in (4, 12, 14):
            sx, sy = -1, 0
        elif sv in (2, 3, 7):
            sx, sy = 1, 0
        elif sv == 9:
            sx, sy = (0, 1) if px == 1 else (0, -1)
        else:
            sx, sy = (1, 0) if py == -1 else (-1, 0)
        if sv in (6, 9):   # two corners meet: split the loop here
            if (x, y) in crossings:
                k = crossings.pop((x, y))
                loops.append(points[k + 1:])
                points = points[:k + 1]
                crossings = {c: i for c, i in crossings.items() if i <= k}
            else:
                crossings[(x, y)] = len(points) - 1
        x += sx
        y += sy
        if (sx, sy) == (px, py):
            points[-1] = (x, y)
        else:
            points.append((x, y))
        px, py = sx, sy
        if (x, y) == start:
            return loops + [points]


def flood(solid, seen, w, h, start):
    stack = [start]
    seen[start[1] * w + start[0]] = 1
    while stack:
        cx, cy = stack.pop()
        for y in range(max(0, cy - 1), min(h, cy + 2)):
            for x in range(max(0, cx - 1), min(w, cx + 2)):
                k = y * w + x
                if solid[k] and not seen[k]:
                    seen[k] = 1
                    stack.append((x, y))


def line_distance(p, a, b):
    if a[0] == b[0]:
        return abs(p[0] - b[0])
    if a[1] == b[1]:
        return abs(p[1] - b[1])
    slope = (b[1] - a[1]) / (b[0] - a[0])
    return abs(slope * p[0] - p[1] + a[1] - slope * a[0]) / math.sqrt(slope * slope + 1.0)


def simplify(pts, eps):
    """Ramer-Douglas-Peucker as Godot's BitMap does it (the split point is not shared)."""
    if len(pts) < 3:
        return pts
    best, index = 0.0, -1
    for i in range(1, len(pts) - 1):
        d = line_distance(pts[i], pts[0], pts[-1])
        if d > best:
            best, index = d, i
    if best <= eps:
        return [pts[0], pts[-1]]
    return simplify(pts[:index], eps) + simplify(pts[index:], eps)


def area(poly):
    return sum(a[0] * b[1] - a[1] * b[0] for a, b in zip(poly, poly[1:] + poly[:1])) / 2.0


def outline(alpha, w, h):
    """Largest opaque region, in game pixels, centred on the body."""
    solid = [1 if a / 255.0 > ALPHA else 0 for a in alpha]
    seen = bytearray(w * h)
    best, best_area = [], 0.0
    for y in range(h):
        for x in range(w):
            if solid[y * w + x] and not seen[y * w + x]:
                flood(solid, seen, w, h, (x, y))
                for loop in trace(solid, w, h, (x, y)):
                    if len(loop) < 3:
                        continue
                    poly = loop if len(loop) < 9 else simplify(loop, 1.0)
                    if len(poly) >= 3 and abs(area(poly)) > best_area:
                        best, best_area = poly, abs(area(poly))
    if not best:
        sys.exit("no opaque region found")
    return [((x - w / 2.0) / SS, (y - h / 2.0) / SS) for x, y in best]


# ---------- shapes ----------
def reach(pts, dx, dy):
    return max(x * dx + y * dy for x, y in pts)


def convex_hull(pts):
    """Monotone chain; keeps Godot's starting point and direction."""
    pts = sorted(pts)

    def half(seq):
        out = []
        for p in seq:
            while len(out) >= 2 and ((out[-1][0] - out[-2][0]) * (p[1] - out[-2][1])
                                     - (out[-1][1] - out[-2][1]) * (p[0] - out[-2][0])) <= 0:
                out.pop()
            out.append(p)
        return out
    return half(pts)[:-1] + half(reversed(pts))[:-1]


def segment_distance(p, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    l2 = dx * dx + dy * dy
    t = 0.0 if l2 < 1e-20 else max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2))
    return math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy)


def deviation(rows, hull):
    """How far the art's edge sits inside the hull, worst row."""
    edges = list(zip(hull, hull[1:] + hull[:1]))
    return max(min(segment_distance(p, a, b) for a, b in edges) for row in rows for p in row)


def sink(points, a, b):
    """How far a ball of BALL_R that lay on the chord a-b would drop into the hollow under it."""
    half = math.dist(a, b) / 2.0
    dip = BALL_R - math.sqrt(BALL_R * BALL_R - half * half) if half < BALL_R else math.inf
    return min(dip, max((segment_distance(p, a, b) for p in points), default=0.0))


def fill_hollows(side, out):
    """Bridges the shallow hollows in one side of the art, a list of (x, y) from top to bottom.

    `out` is -1 for the left side and 1 for the right. Strawberry leaves, icing swirls and the
    like leave notches a dessert would catch on; a cake's tiers or its board are too deep to fill.
    """
    filled = [x for x, _ in side]
    for i, a in enumerate(side):
        steepest = -math.inf   # a chord may only be drawn to a point that nothing before it hides
        for j in range(i + 1, len(side)):
            b = side[j]
            slope = (b[0] - a[0]) * out / (b[1] - a[1])
            if slope < steepest:
                continue
            steepest = slope
            if j > i + 1 and sink(side[i + 1:j], a, b) <= FILL:
                for k in range(i + 1, j):
                    x = a[0] + (side[k][1] - a[1]) * slope * out
                    filled[k] = max(filled[k] * out, x * out) * out
    return filled


def without_faint_corners(hull):
    """The hull without the corners that shape it by less than FAINT px, which only cost time."""
    out = list(hull)
    i = 0
    while i < len(out) and len(out) > 3:
        fewer = out[:i] + out[i + 1:]
        edges = list(zip(fewer, fewer[1:] + fewer[:1]))
        if all(min(segment_distance(p, a, b) for a, b in edges) < FAINT for p in hull):
            out = fewer
        else:
            i += 1
    return out


def edges_by_row(poly):
    rows = []   # points of each pixel row: the art's left and right edge
    y = min(p[1] for p in poly) + 0.5
    bottom = max(p[1] for p in poly)
    edges = list(zip(poly, poly[1:] + poly[:1]))
    while y < bottom:
        xs = [a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1])
              for a, b in edges if a[1] != b[1] and min(a[1], b[1]) <= y <= max(a[1], b[1])]
        if xs and min(xs) < max(xs):
            rows.append([(min(xs), y), (max(xs), y)])
        y += 1.0
    # the very top and bottom of the art fall between rows; keep them in the end bands
    top_y, bottom_y = rows[0][0][1], rows[-1][0][1]
    rows[0] += [p for p in poly if p[1] < top_y]
    rows[-1] += [p for p in poly if p[1] > bottom_y]
    return rows


def smooth(rows):
    left = fill_hollows([row[0] for row in rows], -1)
    right = fill_hollows([row[1] for row in rows], 1)
    return [[(x0, row[0][1]), (x1, row[1][1])] + row[2:] for row, x0, x1 in zip(rows, left, right)]


def bands(rows):
    def hull_of(i0, i1):
        return convex_hull([p for row in rows[i0:i1 + 1] for p in row])
    out = []
    last = len(rows) - 1
    i0 = 0
    while i0 < last:
        i1 = min(i0 + BAND_STEP, last)
        hull = hull_of(i0, i1)
        while i1 < last and len(out) < MAX_BANDS - 1:
            i2 = min(i1 + BAND_STEP, last)
            grown = hull_of(i0, i2)
            if deviation(rows[i0:i2 + 1], grown) > BAND_DEV:
                break
            hull, i1 = grown, i2
        if len(out) == MAX_BANDS - 1:
            i1 = last
            hull = hull_of(i0, i1)
        out.append(hull)
        i0 = i1   # neighbouring bands share a row, so no slit between them
    return out


def inertia(hulls):
    """Moment of inertia per unit mass, worked out Godot's way: mass is shared between hulls by the
    area of their bounds (grown a little), and each counts as if centred on the body."""
    areas = total = 0.0
    for hull in hulls:
        w, h = (max(p[k] for p in hull) - min(p[k] for p in hull) for k in (0, 1))
        a = (w + (w + h) * 0.05) * (h + (w + h) * 0.05)
        areas += a
        total += a * (w * w + h * h) / 12.0
    return total / areas


def build():
    r = BASE_R
    tiers, jobs = [], []
    with open(os.path.join(ART, "manifest.json"), encoding="utf-8") as f:
        looks = json.load(f)["art"]
    for i, (name, box, opt) in enumerate(TIERS):
        if i:
            r *= GROWTH[i - 1]
        radius = r * SCALE * opt.get("scale", 1.0)
        bw, bh = box or (2.0, 2.0)
        look = looks[name]
        cols = look.get("cols", 1)
        rows = math.ceil(look.get("frames", 1) / cols)
        k = radius / ART_R * SS
        w, h = (max(1, math.floor(float(v) * k + 0.5)) for v in (look["w"], look["h"]))
        jobs.append((os.path.join(ART, look["file"]), cols, rows, w, h))
        tiers.append({"name": name, "r": radius, "w": bw * radius, "h": bh * radius, "round": box is None,
                      "friction": opt.get("friction", 0.35), "bounce": opt.get("bounce", 0.25) * BOUNCE_SCALE})
    for t, (_, _, _, w, h), alpha in zip(tiers, jobs, rasterise(jobs)):
        poly = outline(alpha, w, h)
        reaches = [reach(poly, math.cos(k * math.tau / 72), math.sin(k * math.tau / 72)) for k in range(72)]
        t["circle"], t["hulls"], t["drawn"] = 0.0, [], []
        if t["round"] and max(reaches) / min(reaches) <= CIRCLE_TOL:
            t["circle"] = sum(reaches) / len(reaches)
            t["inertia"] = t["circle"] ** 2 / 2.0
        else:
            rows = edges_by_row(poly)
            t["drawn"] = bands(rows)   # before bridging: what Godot collided with
            t["inertia"] = inertia(t["drawn"])   # so desserts turn as they always did
            t["hulls"] = [without_faint_corners(h) for h in bands(smooth(rows))]
    return tiers


def num(x):
    s = "%.4f" % x
    s = s.rstrip("0")
    s = s + "0" if s.endswith(".") else s
    return "0.0" if s == "-0.0" else s


def emit(tiers):
    lines = [
        "// Generated by tools/gen_physics_shapes.py from assets/art/d*.webp. Do not edit.",
        "namespace physics",
        "",
        "/// One dessert tier: drawn size, surface, and where its shape lives in the tables below.",
        "@derive(Copy)",
        "priv struct TierShape {",
        "    radius: f32",
        "    width: f32",
        "    height: f32",
        "    friction: f32",
        "    bounce: f32",
        "    /// Radius of its one circle, or 0 when it is built from hulls.",
        "    circle: f32",
        "    /// Moment of inertia per unit mass.",
        "    inertia: f32",
        "    first_hull: u64",
        "    hulls: u64",
        "}",
        "",
        "priv const TIERS: [TierShape; %d] = [" % len(tiers),
    ]
    first = 0
    for t in tiers:
        lines.append("    // " + t["name"])
        lines.append("    TierShape { radius: %s, width: %s, height: %s, friction: %s, bounce: %s, circle: %s, inertia: %s, first_hull: %d, hulls: %d }," % (
            num(t["r"]), num(t["w"]), num(t["h"]), num(t["friction"]), num(t["bounce"]), num(t["circle"]), num(t["inertia"]), first, len(t["hulls"])))
        first += len(t["hulls"])
    lines += ["]", "", "/// First point of each hull in POINTS, plus the end of the last one.",
              "priv const HULL_STARTS: [u64; %d] = [" % (first + 1)]
    starts, points = [0], []
    for t in tiers:
        for hull in t["hulls"]:
            points += hull
            starts.append(len(points))
    lines.append("    " + ", ".join(map(str, starts)) + ",")
    lines += ["]", "", "/// Hull corners as x, y pairs around each hull, outward normal on the (dy, -dx) side.",
              "priv const POINTS: [f32; %d] = [" % (2 * len(points))]
    at = 0
    for t in tiers:
        for k, hull in enumerate(t["hulls"]):
            lines.append("    // %s, hull %d" % (t["name"], k))
            for i in range(0, len(hull), 6):
                lines.append("    " + " ".join("%s, %s," % (num(x), num(y)) for x, y in hull[i:i + 6]))
            at += len(hull)
    lines += ["]", ""]
    return "\n".join(lines)


def main():
    ap = argparse.ArgumentParser(description="Bake the desserts' collision shapes into Blood.")
    ap.add_argument("--check", action="store_true", help="exit 1 if the committed table is stale")
    ap.add_argument("--json", metavar="FILE", help="also write the shapes as JSON")
    args = ap.parse_args()
    tiers = build()
    if args.json:
        with open(args.json, "w") as f:
            json.dump(tiers, f)
    text = emit(tiers)
    for t in tiers:
        what = "circle r=%.2f" % t["circle"] if t["circle"] else "%d hulls, %d points" % (
            len(t["hulls"]), sum(map(len, t["hulls"])))
        print("%-12s %s" % (t["name"], what))
    if args.check:
        with open(OUT) as f:
            if f.read() != text:
                sys.exit("blood/physics/shapes.blood is stale: run python3 tools/gen_physics_shapes.py")
        return
    with open(OUT, "w") as f:
        f.write(text)
    print("wrote", os.path.relpath(OUT, ROOT))


if __name__ == "__main__":
    main()

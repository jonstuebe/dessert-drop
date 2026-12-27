# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "scipy", "pillow"]
# ///
"""Compare the new desserts' outlines with the shapes the game collides with.

usage: uv run concepts/tools/outline.py <dir of the old SVGs as PNGs> OUT.png
Prints, in stage pixels, how far the new outline strays outside and inside the old one.
"""
import json, sys
from pathlib import Path
import numpy as np
from PIL import Image
from scipy import ndimage

ART = Path(__file__).resolve().parents[2] / "assets/art"
BOOK = json.loads((ART / "manifest.json").read_text())["art"]
RADIUS = [24.985, 43.0373, 56.8797, 65.9804, 78.5167, 95.7904, 119.738, 153.2646, 200.7767]
BOX = [(98, 53), (80, 80), (80, 80), (83, 65), (69.5, 78.5), (80, 80), (80, 80), (83, 65), (68, 80)]
views = []
for t, name in enumerate(sorted(n for n in BOOK if n[0] == "d" and n[1].isdigit())):
    k, e = RADIUS[t] / 30, BOOK[name]
    n = 2 * round(max(BOX[t]) * k / 2) + 40  # one pixel per stage pixel
    def laid(im, w, h):
        w, h = round(w), round(h)
        c = Image.new("L", (n, n))
        c.paste(im.getchannel("A").resize((w, h), Image.Resampling.BOX), ((n - w) // 2, (n - h) // 2))
        return np.asarray(c) > 127
    old = laid(Image.open(Path(sys.argv[1]) / f"{name}.png").convert("RGBA"), BOX[t][0] * k, BOX[t][1] * k)
    new = laid(Image.open(ART / e["file"]).convert("RGBA").crop((0, 0, *e["cell"])), e["w"] * k, e["h"] * k)
    fill = ndimage.binary_fill_holes
    old, new = fill(old), fill(new)
    out = ndimage.distance_transform_edt(~old)[new]
    ins = ndimage.distance_transform_edt(~new)[old]
    y, x = np.nonzero(old); Y, X = np.nonzero(new)
    print(f"{name:12} outside max {out.max():5.1f}  inside max {ins.max():5.1f}  overlap {(old & new).sum() / (old | new).sum():.3f}"
          f"  left {X.min() - x.min():+d} right {X.max() - x.max():+d} top {Y.min() - y.min():+d} bottom {Y.max() - y.max():+d}")
    v = np.full((n, n, 3), 255, np.uint8)
    v[old & new], v[old & ~new], v[new & ~old] = (210, 210, 210), (220, 40, 40), (40, 90, 230)
    views.append(Image.fromarray(v).resize((420, 420), Image.Resampling.NEAREST))
sheet = Image.new("RGB", (420 * 5, 840), "white")
for i, v in enumerate(views):
    sheet.paste(v, (i % 5 * 420, i // 5 * 420))
sheet.save(sys.argv[2])

#!/usr/bin/env python3
"""Compares tools/gen_physics_shapes.py with the shapes Godot derives from the same art.

    godot --headless --path . --script res://tools/compare_physics/dump_shapes.gd > shapes.txt
    python3 tools/compare_physics/shapes.py shapes.txt

For every tier: how far the baked shape's reach differs from Godot's (worst of 360 directions),
first with the generator tracing Godot's own bitmap (does the algorithm match?), then with the
bitmap Chrome draws (what ships). Exits 1 if a circle differs by more than 0.1 px or a hull by
more than 1 px.

Hulls are not expected to match exactly: Godot's Geometry2D.intersect_polyline_with_polygon
loses some of the outline's edge rows, which trims its hulls (by up to 1.2 px, on the cake's
underside). The generator clips exactly, so its hulls lie closer to the drawn art.
"""
import base64
import json
import math
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import gen_physics_shapes as gen  # noqa: E402


def reach(t, a):
    if t["circle"]:
        return t["circle"]
    return max(x * math.cos(a) + y * math.sin(a) for h in t["hulls"] for x, y in h)


def worst(a, b):
    return max(abs(reach(a, math.radians(d)) - reach(b, math.radians(d))) for d in range(360))


def main():
    with open(sys.argv[1]) as f:
        godot = json.loads(next(line for line in f if line.startswith("JSON:"))[5:])
    baked = gen.build()
    real = gen.rasterise
    gen.rasterise = lambda jobs: [base64.b64decode(g["alpha"]) for g in godot]
    traced = gen.build()
    gen.rasterise = real
    bad = False
    print("%-12s %14s %14s   hulls: godot, same bitmap, baked" % ("tier", "same bitmap", "baked"))
    for g, t, b in zip(godot, traced, baked, strict=True):
        d1, d2 = worst(g, t), worst(g, b)
        bad = bad or max(d1, d2) > (0.1 if g["circle"] else 1.0)
        print("%-12s %11.3f px %11.3f px   %d, %d, %d" % (t["name"], d1, d2, len(g["hulls"]), len(t["hulls"]), len(b["hulls"])))
    sys.exit(1 if bad else 0)


if __name__ == "__main__":
    main()

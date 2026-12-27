# physics

The 2D rigid-body physics for Dessert Drop, in pure Blood (no FFI). It is a port of the parts of
Godot 4.7's 2D solver the game used, so desserts fall, stack and roll much as they did in Godot.
Two things differ on purpose: their outlines are smoother, and overlaps are pushed apart more gently
(both below).

```blood
let w = physics.World.new(1750.0)
let wall_h: f32 = 1064.0 + 80.0
w.add_box(42.0, 732.0, 80.0, wall_h, 0.25, 0.05)            // left wall: centre, size, friction, bounce
w.add_box(678.0, 732.0, 80.0, wall_h, 0.25, 0.05)           // right wall
w.add_box(360.0, 1304.0, 756.0, 80.0, 0.25, 0.05)           // floor, top at y = 1264

let id = w.add_body(physics.BodyDef { vy: 240.0, va: 1.0, ..physics.dessert(3, 360.0, 340.0) })
w.step(1.0 / 120.0)
for i in 0..w.contact_count() {
    let c = w.contact(i)
    if c.b is .Some(other) { /* body a touched body `other` */ }
}
if w.body(id) is .Some(b) { /* b.x, b.y, b.angle, b.vx, b.vy, b.va, b.tier, b.asleep */ }
```

See `world.blood` for every function: `remove_body`, `body_count`/`body_at`, `set_position`,
`set_angle`, `set_velocity`, `set_angular_velocity`, `wake`, `wake_all`, `freeze_all`, and
`tier_radius`/`tier_width`/`tier_height`.

`BodyDef.linear_damp` and `angular_damp` are the body's own values (0.15 and 1.2 in the game). The
world adds Godot's default 0.1 and 1.0 to them, as Godot does.

## Contacts

`contact(i)` lists touches that began in the last step, once per pair (Godot told both bodies).
All static boxes count as one wall, so rolling from the floor onto a side wall is not a new touch.

Each contact has the velocities before the impact (`a_vx`, `b_vx`, ...) and after it
(`a_vx_after`, `b_vx_after`, ...). **To match the Godot game's sound, squash and dust, use the
`_after` ones**: Godot ran `body_entered` once the step was solved, so the thresholds in
the game (260 and 420 px/s) were tuned to those. A dropped cookie lands at 1615 px/s before
and 303 after.

## Behaviour to know about

- Friction between two surfaces is the smaller one; bounce is the sum, clamped to 0..1. Both are
  from Godot 4.7's `godot_body_pair_2d.cpp`.
- Touching bodies sleep and wake as a group. Removing or moving a body wakes what touched it.
- A body's centre can never cross a static box, at any speed. Godot has no such guard.
- An overlap pushes a body at most 24 px in one step (`MAX_PUSH`). Godot has no such limit, and a
  merge in a tight pile could throw desserts hundreds of pixels, sometimes out of the jar. Velocities
  are untouched.
- Results are repeatable, and native and wasm agree bit for bit. Godot's own piles differ between
  runs, so a pile can only be compared with Godot's on average.
- `step` does not allocate once the world has held as many bodies and contacts as it will need.

## Collision shapes

`shapes.blood` is generated from `assets/art/d*.webp`. After changing the art or a tier:

```sh
python3 tools/gen_physics_shapes.py          # rewrite the table (needs Chrome, not Godot)
python3 tools/gen_physics_shapes.py --check  # is it up to date?
```

The tier list (sizes, friction, bounce) is `TIERS` in that script.

The outlines are smoothed, which Godot's were not. A strawberry leaf or an icing swirl used to hold a
round dessert on a tilted cake like a kerb. The script bridges every hollow that a ball the size of the
chocolate chip would sink less than 9 px into (`FILL`). Deeper ones are the dessert's real form and stay:
the wedding cake's tiers, the cake's board, the cupcake's waist. The price is a gap in the drawing where a
dessert lies across a bridged hollow, at worst:

| | under a sprinkle's end | under a chip | under a cookie | under a pie |
|---|---|---|---|---|
| chip | 3.0 px | 2.8 | 2.3 | 1.4 |
| macaron | 1.8 | 0.7 | 0.5 | 0.2 |
| cupcake | 10.4 | 7.2 | 5.3 | 3.0 |
| cake | 8.0 | 6.3 | 5.1 | 4.0 |
| wedding cake | 10.9 | 7.4 | 5.4 | 2.5 |

A round dessert still comes to rest on a level face, on a wedding cake's ledge when that is tilted past
50 degrees, and between a cupcake's frosting and its cherry stem when that is tilted past 55. Damping and
sleep do not hold it: a cookie rolls off a slope of a quarter of a degree.

The chip is not round: it is kiss-shaped, and can sit on one of its flat sides on any slope up to
about 16 degrees, and on steeper parts of an outline that dip a little.

## Checking it

```sh
cd blood && blood test && blood check && blood lint
tools/compare_physics/build.sh /tmp/sim.wasm
node tools/compare_physics/compare.mjs /tmp/sim.wasm --bench   # wasm = native, and step times
node tools/compare_physics/compare.mjs /tmp/sim.wasm --project DIR   # against Godot as well
```

The last one needs `godot` 4.7 and, in DIR, an imported checkout from before the Godot game was
removed.
`blood lint` advises against `Copy` on four structs over 64 bytes (`Contact`,
`Joint`, `Pair`, `Rigid`); they are copied on purpose.

Measured on 2026-12-27 (Apple silicon, node):

| | Godot | here |
|---|---|---|
| resting height, 9 single drops | | within 0.5 px |
| first impact, 14 single drops | | the same step |
| mean top of 12 piles of 25 | y 696 | y 694 |
| mean of each pile's deepest overlap | 0.77 px | 0.30 px |
| bodies asleep at the end of a pile | 25 of 25 | 25 of 25 |
| 99th percentile step, 40 bodies in wasm | | under 0.2 ms |

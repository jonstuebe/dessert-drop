# physics

The 2D rigid-body physics for Dessert Drop, in pure Blood (no FFI). It is a port of the parts of
Godot 4.7's 2D solver the game used, so desserts fall, stack and roll the way they did in Godot.

Status: the API below is stable; the step itself lands in the next commits.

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

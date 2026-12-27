extends Node
## Plays compare.mjs's drop lists with the game's own Dessert bodies and writes every step's
## state as JSON. Run by compare.mjs; merges are switched off so both engines keep all bodies.

var _scenarios: Array = []
var _out: Array = []
var _run: Dictionary = {}
var _bodies: Array[Dessert] = []
var _added := 0
var _step := 0
var _world: Node2D

func _ready() -> void:
	var args := OS.get_cmdline_user_args()
	_scenarios = JSON.parse_string(FileAccess.get_file_as_string(args[0]))
	_begin()

func _begin() -> void:
	_run = _scenarios[_out.size()]
	_bodies.clear()
	_added = 0
	_step = 0
	_out.append({"name": _run["name"], "states": [], "events": []})
	_world = Node2D.new()
	add_child(_world)
	var walls := StaticBody2D.new()
	var wm := PhysicsMaterial.new()
	wm.friction = 0.25
	wm.bounce = 0.05
	walls.physics_material_override = wm
	for b: Array in [[42.0, 732.0, 80.0, 1144.0], [678.0, 732.0, 80.0, 1144.0], [360.0, 1304.0, 756.0, 80.0]]:
		var cs := CollisionShape2D.new()
		var r := RectangleShape2D.new()
		r.size = Vector2(b[2], b[3])
		cs.shape = r
		cs.position = Vector2(b[0], b[1])
		walls.add_child(cs)
	_world.add_child(walls)

func _physics_process(_delta: float) -> void:
	# what the engine did in the step before this one
	if _step > 0:
		var row := []
		for d in _bodies:
			row.append([d.position.x, d.position.y, d.rotation, d.linear_velocity.x, d.linear_velocity.y,
				d.angular_velocity, 1.0 if d.sleeping else 0.0])
		_out[-1]["states"].append(row)
	if _step == int(_run["steps"]):
		_world.queue_free()
		if _out.size() == _scenarios.size():
			var f := FileAccess.open(OS.get_cmdline_user_args()[1], FileAccess.WRITE)
			f.store_string(JSON.stringify(_out))
			f.close()
			get_tree().quit()
			set_physics_process(false)
			return
		_begin()
		return
	while _added < _run["spawns"].size() and int(_run["spawns"][_added][0]) <= _step:
		var s: Array = _run["spawns"][_added]
		var d := Dessert.new()
		d.setup(int(s[1]))
		d.merging = true
		d.position = Vector2(s[2], s[3])
		d.rotation = s[4]
		d.linear_velocity = Vector2(s[5], s[6])
		d.angular_velocity = s[7]
		var me := _added
		d.body_entered.connect(func(other: Node) -> void: _entered(me, other))
		_world.add_child(d)
		_bodies.append(d)
		_added += 1
	_step += 1

## The speed Dessert._on_body_entered works with.
func _entered(me: int, other: Node) -> void:
	var o := other as Dessert
	var speed := (_bodies[me].linear_velocity - (o.linear_velocity if o else Vector2.ZERO)).length()
	_out[-1]["events"].append([_step - 1, me, _bodies.find(o) if o else -1, speed])

extends SceneTree
## Prints each tier's collision shapes and the alpha silhouette Godot traced, for shapes.py.
##   godot --headless --path . --script res://tools/compare_physics/dump_shapes.gd

func _initialize() -> void:
	var out := []
	for t in Tiers.count():
		var hulls := []
		var circle := 0.0
		for s in Tiers.shapes(t):
			if s is CircleShape2D:
				circle = s.radius
			else:
				var pts := []
				for p: Vector2 in s.points:
					pts.append([p.x, p.y])
				hulls.append(pts)
		var img := Art.dessert(t, Tiers.radius(t)).get_image()
		img.clear_mipmaps()
		var alpha := PackedByteArray()
		for y in img.get_height():
			for x in img.get_width():
				alpha.append(img.get_pixel(x, y).a8)
		out.append({"circle": circle, "hulls": hulls, "w": img.get_width(), "h": img.get_height(),
			"alpha": Marshalls.raw_to_base64(alpha)})
	print("JSON:" + JSON.stringify(out, "", true, true))
	quit()

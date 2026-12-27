# Graphic concepts

Five looks for the same mid-game moment, written in Blood. Looks 1 to 4 are scenes for
[Bloodshot](https://github.com/anomalyco/bloodshot)'s path tracer. Look 5 is drawn flat by `src/riso.blood`.

You need a Bloodshot source checkout that has been set up. The scripts copy `src/` into it and build there.

```sh
tools/shoot.sh <bloodshot> 1 <out dir> 1080x2220 256   # 1 patisserie, 2 clay, 3 paper, 4 midnight
tools/build.sh <bloodshot> && <bloodshot>/target/concepts press 5-riso.png
```

The 3D stills were denoised with OIDN, which is a separate install. Without it they come out grainy.

- `src/kit.blood` and `src/stage.blood`: layout, pile and shared pieces.
- `src/desserts.blood`: the 3D desserts. `src/flats.blood`: the cut-out shapes for paper and riso.
- `src/glyphs.blood`: letter outlines made from the game's fonts by `tools/gen_glyphs.py`.
- `tools/sheet.html`: the contact sheet.

## The game's art

The patisserie look was chosen; `patisserie.jpg` is the approved picture. `src/art.blood` draws every
picture the game needs in that look, and `tools/art.py` turns them into `assets/art/*.webp` and
`assets/art/manifest.json`. You also need [uv](https://docs.astral.sh/uv/) and `cwebp`.

```sh
git clone https://github.com/anomalyco/bloodshot && cd bloodshot
git checkout 6b5a676769831cd8b230d7186de4006cc06c3e53
./scripts/bloodshot setup --no-oidn
# the denoiser, kept inside the checkout, where art.py looks for it
BLOODSHOT_OIDN_PREFIX="$PWD/.toolchain/oidn-local" ./scripts/install-oidn.sh
cd -

concepts/tools/build.sh <bloodshot>
uv run concepts/tools/art.py <bloodshot> <work dir>                    # everything; --draft is quick and rough
uv run concepts/tools/art.py <bloodshot> <work dir> d4_cupcake jar     # only these
uv run concepts/tools/art.py <bloodshot> <work dir> --pack-only        # same stills, new sizes or quality
```

Check the result, which reads only `assets/art`:

```sh
uv run concepts/tools/compose.py screen screen.png [width height]      # a game screen, any shape
uv run concepts/tools/compose.py turns turns.png [name ...]            # desserts through a full turn
uv run concepts/tools/outline.py <old SVGs as PNGs> outline.png        # outlines against the shapes that collide
```

**Light on turning desserts.** Each dessert is a sheet of 6 or 8 upright pictures. The outline is the same
in all of them; only the light moves, as if the dessert had been turned by k / frames of a circle. The game
rotates the picture by the dessert's angle and fades between the two nearest frames, so the shine stays at
the upper left while the dessert tumbles.

**The jar** is two pictures. `jar_back` is the glass as rendered in front of the wall, refraction included,
and goes behind the desserts. `jar_front` holds only what the glass adds or hides, and goes over them.

**Wall, counter and shelf** repeat every 720 px without a seam, sunlight included. Below the counter
picture, fill with the manifest's `below` colour.

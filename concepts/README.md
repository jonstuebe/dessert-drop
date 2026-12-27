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

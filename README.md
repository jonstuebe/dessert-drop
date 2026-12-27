# Dessert Drop

Drop desserts into the jar; two of a kind bake into the next one. Played at
[dessert-drop.jonstuebe.com](https://dessert-drop.jonstuebe.com/).

The game is written in [Blood](https://github.com/anomalyco/blood) and compiled to WebAssembly.

## Structure

| | |
|---|---|
| `blood/game/` | All behaviour: rules, scoring, coins, perks, effects, layout, hit testing, the save. Each frame it writes a list of draw commands. Start at `game.blood`; `lib.blood` is what the browser can call. |
| `blood/physics/` | The rigid-body solver ([its README](blood/physics/README.md)). |
| `web/host.js` | Runs the draw commands on a canvas, plays sounds, passes input on and stores the save. No rules here. |
| `web/index.html` | The page: preloader, error screen, install sheet, update banner. |
| `web/service-worker.js` | Offline play and updates. |
| `assets/` | Art (SVG), sounds, fonts, app icons. The game names its art in one table, `blood/game/art.blood`. |
| `src/worker.js` | The Cloudflare Worker, which only serves `/`. |

The canvas and event commands are listed in `blood/game/canvas.blood` and `blood/game/events.blood`.
Their numbers must match `web/host.js`.

## Build and run

```sh
npm install
npm run build      # writes export/web
npm run preview    # serves it with wrangler
```

The build needs only Node. It downloads what is missing (Blood 0.0.21, and Clang with wasm-ld from
wasi-sdk) into `.cache/`, at pinned versions with checked SHA-256 sums. To use your own, set `BLOOD`,
or `BLOOD_WASM_LD` and `BLOOD_CC`.

## Test

```sh
npm test                          # type-check and unit tests; needs `blood` 0.0.21 on PATH
npm run build && npm run test:web # plays the built game in headless Chrome
```

`npm run test:web -- --shots DIR` keeps screenshots.

Before a release, also test the upgrade from the Godot version, which players still have installed.
It needs an export of that version, from its last commit; this tree can no longer make one. With
Godot 4.7.2 and its web export templates installed:

```sh
git worktree add ../dessert-drop-godot ef6a895
(cd ../dessert-drop-godot && npm run build)
npm run test:web -- --old ../dessert-drop-godot/export/web
git worktree remove --force ../dessert-drop-godot
```

## Assets

Each needs Python 3; all but the first two also need Google Chrome.

```sh
python3 tools/gen_art.py             # assets/art
python3 tools/make_sfx.py            # assets/sfx
python3 tools/gen_physics_shapes.py  # collision shapes: run it after changing a dessert
python3 tools/gen_app_icon.py        # assets/app_icon
python3 tools/gen_og.py              # link-preview options in export/og; the chosen one is web/public/og.png
```

## Saves

The save is the text in `localStorage["dd-save"]`. For players of the older version,
`readGodotSave` in `web/host.js` also takes over the Godot game's save from IndexedDB, once. Tabs
follow each other's saves: the newest coins, the highest best score and dessert.

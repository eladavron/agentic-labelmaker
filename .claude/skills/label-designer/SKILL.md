---
name: label-designer
description: Set up, design, preview and print labels (regular die-cut labels, cable flags, tapes) on thermal label printers (Marklife P15/P12, Brother QL/P-touch, Dymo LabelWriter/LabelManager). Use when the user asks to design, make, create, preview or print a label, sticker, tag or cable label; to set up / install / get started / connect a printer; or to add or calibrate a label size, roll or color.
---

# Label designer

You set up the environment, design labels as SVG, render them onto the exact physical label, show the user a realistic preview, and print **only after explicit approval**. All commands run from the repo root as `node src/cli.mjs <command>`.

Files you'll touch:
- `labelmaker.config.json`: the user's printer, calibration and the **rolls they own** (personal, not committed).
- `templates/<id>.json`: shared label geometry (one file per label stock). `printers/<id>.json`: shared printer profiles. `colors.json`: stock color palette.
- `designs/<name>.svg`: designs. `out/<name>/`: generated previews and print jobs.

## 0. Setup: environment and first run

Do this when the user asks to set up / get started, **and automatically before anything else** when `node_modules/` or `labelmaker.config.json` is missing (for example, their first request is a label). Finish setup, then continue with their original request. Talk the user through it briefly. Ask questions with your agent's structured question/choice tool if it has one; otherwise ask in chat and wait for the reply.

### 0a. Environment
1. `node --version`: need 20+. If Node is missing or too old, tell the user and offer to install it (Windows: `winget install OpenJS.NodeJS.LTS`; macOS: `brew install node`; Linux: their package manager or nodejs.org). Only run an installer after they agree. A new terminal may be needed afterwards.
2. `npm install`: installs everything, including Bluetooth, USB and serial support and the bundled fonts. (`usb` and `serialport` are optional dependencies, so a failed native build only matters for those connection types.)
3. `node src/cli.mjs doctor`: checks everything and prints numbered **next steps**. Re-run it after each step below; setup is done when it exits 0 with no ✖ and no ⚠.

### 0b. Printer (creates `labelmaker.config.json`)
Ask which printer they have, with options: Marklife P15/P12/P7 (Bluetooth) · Other Marklife · Brother QL/P-touch · Dymo LabelWriter · Dymo LabelManager · Not sure.
- **Bluetooth (Marklife):** ask them to switch the printer on and **disconnect it from its phone app**, then run `node src/cli.mjs init --scan`. With exactly one match it writes the config automatically. With several, ask which one and run the `init --printer … --name …` line it printed. With none, check the printer is on, in range and not connected elsewhere, then retry.
- **USB / network / serial:** find the model with `node src/cli.mjs printers --all --family <brother-ql|labelwriter|labelmanager|marklife>`, ask how it's connected, then for example:
  - `init --printer brother-ql:QL_820NWBc --connection tcp --host <ip>`
  - `init --printer labelwriter:LW_450 --connection usb`
  - `init --printer marklife:P12 --connection serial --path COM5`
- Re-running `init` on an existing config needs `--force` (rolls are kept).
- Tell the user if the model's status is `untested` or `expected`: it should work, but nobody has confirmed it on hardware with this repo yet.
- Confirm with `node src/cli.mjs status` (printer on).

### 0c. Rolls
1. Ask which label rolls they own: sizes and stock colors.
2. Run `node src/cli.mjs templates --all` and offer the templates that match their printer (each template lists `printers`), plus "Something else".
3. Add each roll with `node src/cli.mjs roll add <template> -c <color1,color2>`.
4. For stock that isn't in the catalog, create a template (§6). For colors that aren't in `colors.json`, add them under `colors` in `labelmaker.config.json` first.

### 0d. Calibration (uses one or two labels per roll; ask before printing)
For each roll `doctor` flags:
1. Ask the user to load the roll.
2. Run `node src/cli.mjs calibrate -t <template>` and look at the preview.
3. Run `node src/cli.mjs print out/calibrate-<template> --sync` (sync because the roll was just loaded).
4. Ask whether the border sits ~0.5 mm inside the label edge on all sides. If it's shifted, record offsets and reprint (§5).
5. When it's good, run `node src/cli.mjs calibrate -t <template> --ok`.

### 0e. Done
Run `doctor` (should exit 0), summarize the setup in two or three lines, and continue with the user's original request, if there was one.

## 1. Pick the template and color

```sh
node src/cli.mjs templates          # the user's rolls and colors
node src/cli.mjs templates --all    # whole catalog
```

- If the request names a roll/size (e.g. "cable label", "40x12") **and** a color the user owns, use them.
- Otherwise **ask the user** which roll and color, listing their rolls as options plus "Add a new label size/color".
- Ask which roll is loaded before printing if it isn't obvious from the conversation.

## 2. Create the design

```sh
node src/cli.mjs new <name> -t <template> -c <color> [--text "STARTER"] [--faces front,back]
```

This writes `designs/<name>.svg` sized to **one face** of the label (1 user unit = 1 mm) with `data-template` / `data-color`. The comment inside lists the design size and safe area. Edit it.

Design rules (thermal printers are 1-bit; most are 8 dots/mm, Brother QL/LabelWriter ~12):
- **Black ink only**: `#000` on white. Darker than 50% grey prints solid black, lighter prints nothing. Use white shapes on black for knockout text.
- **Stay inside the safe area.** `preview` warns when ink crosses it or falls outside what the printer can physically print — fix every warning.
- **Minimum sizes:** strokes ≥ 0.25 mm, text height ≥ ~2 mm, bold for small text. On 12 mm tape, 1 line of big text or 2 lines of medium text works best.
- **Fonts — use the bundled ones** (identical on every OS; `node src/cli.mjs fonts`): `Inter` (default sans, weights 400/700/900), `Roboto Condensed` (long text), `JetBrains Mono` (IDs, codes, port numbers), `DejaVu Sans` / `DejaVu Sans Condensed` / `DejaVu Sans Mono` (symbols: ⚡ ✓ ⚠ ★ → ⌀).
- Center text with `text-anchor="middle" dominant-baseline="central"`; force long text to fit with `textLength="<mm>" lengthAdjust="spacingAndGlyphs"`.
- **Multi-face labels (cable flags):** by default the design prints identically on every face. For different faces, the user/you choose names: `data-faces="front,back"` on `<svg>` and wrap face-specific content in `<g data-face="front">`; untagged content prints on all faces. Never draw on tails/blank segments — they aren't printed.
- **Labels that read across the tape** (`orientation: across`, e.g. Brother 62×29) are designed upright at their reading size; the tool rotates them.
- Icons: inline SVG paths, or reference a local file the user provides: put it in `designs/assets/` and use `<image href="assets/logo.svg" x=".." y=".." width=".." height=".."/>` (SVG/PNG/JPEG/WebP/GIF; paths are relative to the design). Remote URLs are never fetched, so ask the user to save files locally. Photos and gradients: preview with `--dither`.
- Batches (e.g. a set of cable labels): one SVG per label (`designs/<set>-01.svg`, ...).

## 3. Preview — always, before printing

```sh
node src/cli.mjs preview designs/<name>.svg [-c <color>] [--dither]
```

Writes `out/<name>/preview.png` (real label shape and stock color with exactly the dots that will print; red dashed = safe area, blue dashed = folds/segment joins, red hatching = areas the printer can't print, grey text = unprinted parts), `print.png` (exact 1-bit raster) and `job.json`.

1. **View `preview.png` yourself** and fix warnings, clipping, cramped or illegible text. Re-run preview after each edit.
2. Show it to the user: run preview with `--open`. It detects where you're running and opens the PNG in that editor (VS Code, Cursor, Windsurf, Zed, JetBrains, also when the agent itself is hosted by the editor). Otherwise it uses the system image viewer, and it prints which it did. If it reports "not opened" (SSH or headless), tell the user where the file is. Always give the path as a link too.
3. Ask for approval or changes; iterate.

## 4. Print — only after explicit approval

```sh
node src/cli.mjs print out/<name> [out/<name2> ...] [-n <copies>] [--sync]
```

- Never print without the user's explicit go-ahead for *this* preview. If the design changed, re-preview and re-approve.
- Confirm the loaded roll matches the job's template and color.
- **If the user just loaded or swapped a roll, add `--sync`** (feeds one blank label so the gap sensor registers; otherwise the first label after a reload prints shifted). The CLI warns when the template differs from the last print — treat that as "roll was swapped".
- Print the `out/<name>` job folder, never a design or `preview.png`. Several jobs print in one session.
- `--dry-run` writes the exact bytes to `out/<name>/print.bin` without a printer; `-v` logs printer traffic.

## 5. Calibration

`node src/cli.mjs calibrate -t <template>`, then `print out/calibrate-<template>` (add `--sync` right after loading a roll). The border should sit ~0.5 mm inside the label edge on every side. Ask the user how it looks, using options such as "good", "extra white at the leading end / other end clipped", "clipped at the leading end", "top or bottom clipped".
- **Shifted along the tape:** set `feedOffsetMm`; negative = print earlier. Extra white at the end that left the printer first means go more negative.
- **Shifted across the tape:** set `crossOffsetMm`; + moves the print toward the bottom of the design.
- **First roll on a new printer**, or every roll off by the same amount: offset the printer with `calibrate --printer --feed <mm> [--cross <mm>]`.
- **One roll off relative to the others:** offset just that roll with `calibrate -t <template> --feed <mm>`. Roll offsets add to the printer's.
- Values are absolute. Use steps of 0.125–0.25 mm (8 dots = 1 mm at 203 dpi). Offsets apply at print time, so just re-run `print`.
- **When it looks right:** `calibrate -t <template> --ok`. `doctor` reports any roll that isn't confirmed.
- **Too light or dark:** set the roll `density`, the printer `density`, or use `print -d <n>`.

## 6. Adding label stock or colors

- **New template** → create `templates/<id>.json` (schema `schemas/template.schema.json`; copy a similar file). Ask the user to measure: length along the tape and height across it (the label itself, not the backing), corner radius, the parts in **feed order** (which end leaves the printer first) with `role` face/tail/blank, die-cut vs continuous, whether text runs along or across the tape. Then `roll add` and calibrate.
- For @thermal-label printers the driver media is matched by size/color; if the preview or dry-run says it's ambiguous, set `"driverMedia": { "<family>": <id> }` (list ids with `printers --media --family <family>`).
- **New color** → add to `colors` in `labelmaker.config.json` (or `colors.json` to share it), then `roll add <template> -c ...`.

## Troubleshooting

- Printer not found: on, in range, *not connected to its phone app*; `node src/cli.mjs scan`.
- "No unique … media": set `driverMedia` (§6). "dry run not possible": an upstream driver limitation — report it; don't work around it by editing node_modules.
- Paper stops in the wrong place on die-cut stock: set the template's `"advance": "feed"` and `gapMm`.

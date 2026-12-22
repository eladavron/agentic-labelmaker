# Agentic labelmaker

Ask your coding agent (Claude Code, GitHub Copilot, Codex, or any agent that reads `AGENTS.md`) to design a label. It writes an SVG, renders it onto the exact shape of your label stock, shows you a realistic preview, and — once you approve — prints it.

```
"Make yellow cable labels for NAS-01 through NAS-04"
"A 40x12 pantry label: RICE, with a small grain icon, bought Dec 2026"
```

Supports regular die-cut labels, **cable flag labels** (several printed faces plus unprinted tails/wraps), continuous tape, and labels that read along or across the tape.

## Supported printers

| Printer | How | Status |
| --- | --- | --- |
| Marklife **P15** (P15S, P7, LP15 …) | built-in Bluetooth LE driver | ✅ verified on hardware (fw 1.0.18) |
| Marklife P12 | built-in Bluetooth LE driver | expected (same protocol) |
| 28 Marklife / Deli / AbleMark models | [`@thermal-label/marklife-node`](https://www.npmjs.com/package/@thermal-label/marklife-node) over Bluetooth LE, serial or USB | P15 verified via this path too |
| Brother QL and P-touch (24 models) | [`@thermal-label/brother-ql-node`](https://www.npmjs.com/package/@thermal-label/brother-ql-node), USB / network / serial | dry-run tested here; see upstream status |
| Dymo LabelWriter (22 models) | [`@thermal-label/labelwriter-node`](https://www.npmjs.com/package/@thermal-label/labelwriter-node), USB / serial | dry-run tested here |
| Dymo LabelManager (8 models) | [`@thermal-label/labelmanager-node`](https://www.npmjs.com/package/@thermal-label/labelmanager-node), USB | dry-run tested here |

`node src/cli.mjs printers --all` lists every device with resolution, head width, transports and upstream verification status. Got one of the untested ones working (or not)? Please open an issue/PR — see [CONTRIBUTING.md](CONTRIBUTING.md).

## Works with any coding agent

Everything runs through a plain Node CLI (`node src/cli.mjs`), so nothing depends on a particular IDE. Agents find the workflow through two standard files:
- [AGENTS.md](AGENTS.md): always-on project rules.
- [.claude/skills/label-designer/SKILL.md](.claude/skills/label-designer/SKILL.md): the full procedure, in the open [Agent Skills](https://agentskills.io) format.

| Agent | How it picks up the workflow |
| --- | --- |
| **Claude Code** | `CLAUDE.md` imports `AGENTS.md`; the skill is discovered from `.claude/skills/` (also `/label-designer`) |
| **GitHub Copilot** (VS Code, Visual Studio, JetBrains, Copilot CLI, Copilot app) | reads `AGENTS.md`; discovers the skill in `.claude/skills/` |
| **OpenAI Codex** and other agents that read `AGENTS.md` | `AGENTS.md` points them at the skill file |
| Anything else | tell it: *"follow AGENTS.md"* |

The skill asks questions with your agent's own question tool when it has one. Previews open wherever you are (`preview --open`): the CLI detects the editor it's running in (VS Code, Insiders, Cursor, Windsurf, VSCodium, Zed, JetBrains), including agents hosted by an editor, and opens the PNG there. Otherwise it uses the system image viewer, and over SSH or headless it prints the path.

## Setup

Requirements: **Node.js 20+**, a printer, and (for the agentic workflow) a coding agent. Bluetooth printers need a Bluetooth LE adapter.

### Option A: let the agent set everything up (recommended)

```sh
git clone <this repo>
cd agentic-labelmaker
```

Open the folder in your agent: for example run `claude` there, or open it in VS Code and switch Copilot Chat to agent mode. Then say **"Set me up"**. You can also just ask for your first label: when the agent sees there's no setup yet, it runs setup first and then makes the label. Following the [label-designer skill](.claude/skills/label-designer/SKILL.md), the agent:

1. **Prepares the environment.**
   - Checks Node.js; if it's missing, it offers to install it (asking first).
   - Runs `npm install`, which also installs Bluetooth, USB and serial support and the bundled fonts.
   - Runs `node src/cli.mjs doctor`, which reports what's missing and the next step.
2. **Creates your config on the first run.** It asks which printer you have.
   - Bluetooth: it asks you to switch the printer on and disconnect its phone app, then finds it with a scan.
   - USB or network: it asks how the printer is connected.
   - It then writes `labelmaker.config.json` and checks the connection with `status`.
3. **Records your label rolls.** It asks which rolls and colors you own and matches them to templates. If one isn't in the catalog, it measures it with you and adds a new template.
4. **Calibrates each roll.** It prints a calibration label, asks how it looks, records the offsets, and marks the roll as calibrated. This uses one or two labels per roll, and it asks before printing.
5. **Checks the result.** It runs `doctor` until everything is green, then carries on with what you originally asked for.

### Option B: by hand

```sh
git clone <this repo>
cd agentic-labelmaker
npm run setup                 # npm install + doctor (doctor prints the next steps)

# Printer -> creates labelmaker.config.json
node src/cli.mjs init --scan                                   # Bluetooth: printer on, phone app disconnected
node src/cli.mjs printers --all                                # anything else: find your model, then e.g.
node src/cli.mjs init --printer brother-ql:QL_820NWBc --connection tcp --host 192.168.1.50
node src/cli.mjs init --printer labelwriter:LW_450 --connection usb
node src/cli.mjs status                                        # check the connection

# Rolls you own
node src/cli.mjs templates --all
node src/cli.mjs roll add gap-40x12 -c white,yellow
node src/cli.mjs roll add cable-37x2-t35 -c white

# Calibrate each roll (see Calibration), then confirm
node src/cli.mjs doctor
```

`npm run doctor` can be run at any time to check the setup.

## Working with the agent

Ask your agent for a label. It follows [AGENTS.md](AGENTS.md) and the [label-designer skill](.claude/skills/label-designer/SKILL.md):

1. **Roll and color**: taken from your request; otherwise the agent asks which of your rolls to use (or offers to add a new one).
2. **Design**: `designs/<name>.svg`, sized in mm to one label face.
3. **Preview**: `out/<name>/preview.png` shows the real die-cut shape and stock color, fold lines, the safe area, areas your printer can't reach (hatched), and exactly the dots that will print. The agent checks it, then opens it for you.
4. **Print**: only after you approve. Make sure the matching roll is loaded.

## How the repo is organised

```
printers/*.json            shared printer profiles (built-in drivers, verified settings)
templates/*.json           shared label stock geometry — one file per label type
colors.json                shared stock color palette (preview only; ink is black)
schemas/*.schema.json      JSON schemas — editors with JSON Schema support (VS Code, JetBrains, …) validate and document every field
labelmaker.config.json     YOUR printer, calibration and the rolls you own (git-ignored)
designs/*.svg              YOUR label designs; logos you provide go in designs/assets/ (git-ignored)
examples/*.svg             sample designs to copy from
out/<name>/                generated: preview.png, print.png (exact raster), job.json, print.bin (dry run) — safe to delete
src/                       cli.mjs, config, render, drivers/, transports/
```

Shared files describe *things* (a printer model, a label stock), so people can contribute them; your config holds everything specific to *your* printer and shelf. Pulling updates never conflicts with your settings.

### Your config: `labelmaker.config.json`

```jsonc
{
  "$schema": "./schemas/config.schema.json",
  "printer": {
    "profile": "marklife-p15",          // a file in printers/ ...
    // "family": "brother-ql", "deviceKey": "QL_820NWBc",   // ... or any @thermal-label device
    "name": "P15_E15B_BLE",             // Bluetooth name (shorthand for connection {type: ble, name})
    // "connection": { "type": "tcp", "host": "192.168.1.50" },   // usb | tcp | serial | ble
    "feedOffsetMm": -0.5, "crossOffsetMm": 0   // calibration for every roll
  },
  "rolls": [                            // what you own; the agent offers these
    { "template": "gap-40x12", "colors": ["white", "pink", "yellow"] },
    { "template": "cable-37x2-t35", "colors": ["white", "yellow"], "feedOffsetMm": -0.25 }
  ],
  "colors": { "neon-green": { "hex": "#9dff5c" } }   // optional extra stock colors
}
```

`labelmaker.config.example.json` is a starting point; `LABELMAKER_CONFIG=<path>` points the CLI at another config.

## Templates: label sizes and shapes

Each file in `templates/` describes one label stock. Everything is in mm; `heightMm` is **across** the tape and `segments` run **along** it, in feed order (the first segment leaves the printer first).

```jsonc
{
  "$schema": "../schemas/template.schema.json",
  "id": "cable-37x2-t35",                 // must match the file name
  "name": "Cable flag: 2 x 37 mm faces + 35 mm tail, 12.5 mm high (109 mm total)",
  "kind": "cable",                         // regular | cable (descriptive)
  "status": "verified",                    // verified = printed + calibrated by someone
  "stock": "die-cut",                      // die-cut (gap sensing) | continuous (tape)
  "orientation": "along",                  // along = text runs along the tape; across = wide labels
  "heightMm": 12.5,
  "cornerRadiusMm": 1.5,
  "safeMarginMm": 1.5,
  "segments": [
    { "role": "face", "lengthMm": 37, "repeat": 2 },        // printed with the design
    { "role": "tail", "lengthMm": 35, "heightMm": 7 }       // never printed; narrower in the preview
  ]
}
```

More options (all documented in [the schema](schemas/template.schema.json)):

| Field | Use |
| --- | --- |
| `role: "blank"` | unprinted part between faces, e.g. the wrap section of a tape flag |
| `rotate: 180` on a face | flags that fold along the tape, so the second face must be upside down |
| `repeat: n` | repeat a segment (wrap-around labels: same text n times) |
| `stock: "continuous"` + `gapMm` | tape: the printer feeds `gapMm` of blank tape after the label |
| `orientation: "across"` | wide labels read across the tape (e.g. Brother 62×29); you design them upright |
| `outline` | SVG path (mm) for unusual die-cut shapes in the preview |
| `driverMedia` | `{ "brother-ql": 404 }`: exact media id for @thermal-label drivers when size matching is ambiguous |

**Different designs per face:** templates only describe geometry. A design chooses per-face content with `data-faces="front,back"` on its `<svg>` and `<g data-face="front">…</g>` groups (`new --faces front,back` scaffolds this). Untagged content prints on every face.

### Adding a label size

1. Measure one label (the label itself, not the backing): length along the tape, height across it, corner radius, and for flags the length of each part and which end leaves the printer first.
2. Copy a similar file in `templates/`, give it a new `id` and file name, and edit it. Editors with JSON Schema support autocomplete and validate it.
3. `node src/cli.mjs roll add <id> -c <colors>`, then [calibrate](#calibration).

### Adding a color

Add it under `colors` in your config (or in `colors.json` to share it). `hex` only affects the preview; thermal ink is always black. `"pattern": "checker"` is for transparent stock, `"holo"` for holographic.

### What about the gaps between labels?

You usually **don't need to measure them**. Die-cut templates use `"advance": "gap"`: after printing, the printer's gap sensor feeds to the start of the next label. On the P15 this was verified on 40×12 and cable rolls (the 35 mm cable tail is skipped correctly). If some stock confuses the sensor, set `"advance": "feed"` and `gapMm`; measure the **pitch** over several labels (start of label 1 to start of label 6, ÷ 5) and `gapMm = pitch − label length`.

## Calibration

The print usually starts slightly after the label edge, because of the distance between the sensor and the print head. That depends on the printer, so calibrate once per printer and per roll type. The agent does this during setup; by hand:

1. Run `node src/cli.mjs calibrate -t <template>`, then `node src/cli.mjs print out/calibrate-<template>` (add `--sync` if you just loaded the roll).
2. The printed border should sit ~0.5 mm inside the label edge on every side.
3. If it's shifted, record offsets. Values are absolute, in mm:
   - `calibrate --printer --feed -0.5` shifts every roll along the tape. Negative prints earlier; use it when there's too much white at the end that left the printer first and the other end is clipped.
   - `calibrate -t <template> --feed -0.25` adds a correction for one roll only.
   - `--cross <mm>` handles top/bottom clipping; + moves the print toward the bottom of the design.
   - 8 dots = 1 mm on 203 dpi printers, so use steps of 0.125–0.25 mm.
4. Re-run `print`. Offsets apply at print time, so there's no need to re-preview.
5. Once it looks right, run `calibrate -t <template> --ok`. `doctor` lists any roll that isn't confirmed yet.

The values end up in `labelmaker.config.json` as `printer.feedOffsetMm`/`crossOffsetMm` and per-roll `feedOffsetMm`/`crossOffsetMm`; you can also edit them there directly.

Reference values for a Marklife P15: printer `feedOffsetMm: -0.5`, cable roll an extra `-0.25`.

**After loading or swapping a roll** the printer hasn't seen a label edge yet, so the first label prints shifted. Run `node src/cli.mjs sync` (feeds one blank label) or `print --sync`. The CLI warns when a job uses a different template than the last print.

**Print head width:** many tapes are wider than the printable area (the P15's head is 12 mm/96 dots, so 14–15 mm labels lose ~1 mm per side). Previews hatch the unprintable zones and warn if ink falls there.

Too light or dark? Set `density` on the roll or printer, or `print -d <n>`.

## CLI reference

`node src/cli.mjs <command>` (or `npm run lm -- <command>`):

| Command | What it does |
| --- | --- |
| `doctor [--no-bluetooth]` | Check the environment and your setup; prints the next steps (exit code 1 if something's missing). |
| `init [--scan] [--printer <profile \| family:deviceKey>] [--name] [--connection --host --port --path] [-f]` | Create/update your config. |
| `printers [--all] [--family f] [--media]` | Printer profiles; every @thermal-label device; a driver's media list. |
| `templates [--all] [--json]` | Your rolls (or the whole catalog). |
| `roll add <template> -c <colors> [-d n]` / `roll remove <template>` | Manage owned rolls. |
| `fonts` | Bundled fonts (render identically on every OS). |
| `new <name> -t <template> [-c color] [--text T] [--faces a,b]` | Scaffold `designs/<name>.svg`. |
| `preview <design.svg> [-t] [-c] [--dither] [--no-guides] [--open [auto\|editor\|system]]` | Render `out/<name>/preview.png`, `print.png`, `job.json`; warns about the safe area and printable area. `--open` shows the preview in the editor you're running in, else the system viewer. |
| `print <out/name...> [-n copies] [-d density] [--sync] [--dry-run] [-v]` | Print previewed jobs; `--dry-run` writes the exact bytes to `print.bin`. |
| `sync` | Feed one blank label so the next print starts at a label edge. |
| `calibrate -t <template>` · `calibrate [-t <template> \| --printer] --feed <mm> [--cross <mm>]` · `calibrate -t <template> --ok` | Generate + preview a calibration label · record offsets · confirm a roll is calibrated. |
| `status` / `scan [--all]` | Printer info / nearby Bluetooth printers. |

## How it works

1. **Render** (`src/render.mjs`): the face SVG is rasterized with [resvg](https://github.com/yisibl/resvg-js) at the printer's resolution, thresholded (or dithered) to 1-bit, rotated for `across` labels and 180° faces, and placed on every face segment. The result is a *strip*: dots along the tape from the leading edge × dots across. Calibration offsets shift the strip at print time.
2. **Drivers** (`src/drivers/`): `marklife-l11-ble` is the built-in P15 driver; `thermal-label` adapts any `@thermal-label` printer class, resolves its media (by `driverMedia`, size, device compatibility and stock color) and crops to the media's exact printable area where required. A recording transport powers `--dry-run` for every driver.
3. **Transports** (`src/transports/ble.mjs`): Bluetooth LE via [@stoprocent/noble](https://github.com/stoprocent/noble), implementing the `@thermal-label` `Transport` contract plus the Marklife credit-based flow control. USB, TCP and serial come from `@thermal-label/transport`.

Bundled fonts: Inter, Roboto Condensed, JetBrains Mono (SIL OFL, via `@expo-google-fonts`) and DejaVu (Bitstream Vera license).

## Troubleshooting

- **Printer not found**: printer off or asleep, out of range, or still connected to its phone app. Run `node src/cli.mjs scan`.
- **Bluetooth not ready**: enable Bluetooth in the OS.
- **"No unique … media"**: set `driverMedia` in the template (`printers --media --family <f>` lists ids).
- **"dry run not possible"**: an upstream driver limitation for that model (e.g. Brother PT-E550W needs compression for its cutter, which the driver doesn't expose yet).
- **Print stops mid-label / times out**: retry with `-v`; check the battery (`status`).

## Credits

L11 protocol notes from [tomLadder/thermoprint](https://github.com/tomLadder/thermoprint) (MIT). Printer drivers, device and media registries from the [thermal-label](https://github.com/thermal-label) project (MIT).

## License

[MIT](LICENSE). Bundled fonts keep their own licenses (SIL OFL for Inter, Roboto Condensed and JetBrains Mono; Bitstream Vera for DejaVu). Brand logos you place in `designs/assets/` belong to their owners and are not part of this repository.

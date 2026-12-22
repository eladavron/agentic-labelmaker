# Contributing

Most contributions are a single JSON file. No printer is required to check them: run `npm test`, and the CLI has offline `preview` and `print --dry-run`.

## Add a label template

1. Copy the closest file in [templates/](templates/) to `templates/<id>.json` (lowercase id, matching the file name).
2. Fill in the geometry from a measured label (see README "Adding a label size"). Keep it to geometry: colors you own and calibration belong in your personal `labelmaker.config.json`, not in the template.
3. Set `"status": "untested"` unless you printed and calibrated it, and list the printers it fits in `printers`.
4. Check it:
   ```sh
   node src/cli.mjs roll add <id> -c white
   node src/cli.mjs calibrate -t <id>              # look at out/calibrate-<id>/preview.png
   node src/cli.mjs print out/calibrate-<id> --dry-run
   npm test                                        # validates every template
   ```
5. In the PR, mention the printer and the calibration offsets you needed.

## Add or verify a printer

**Anything with a `@thermal-label` driver** already works without code: `init --printer <family>:<deviceKey>`. Please report results. If it prints correctly, add a profile in [printers/](printers/) with `"driver": "thermal-label"`, `family`, `deviceKey`, `"status": "verified"` and `verifiedFirmware`, so others get a tested default. If it doesn't, open an issue upstream at [thermal-label](https://github.com/thermal-label) and link it here.

**A new protocol** needs a driver in [src/drivers/](src/drivers/). It exports `create(printer)` and returns:

```js
{
  describe: "human readable",
  printArea(job) { return { acrossDots, alongDots, crop } },   // optional
  async dryRun(strip, job) { return Uint8Array },              // exact bytes, no hardware
  async connect({ log, onProgress }) {
    return { name, print(strip, job), sync(), info(), close() };
  },
}
```

- `strip` = `{ width, height, bits }`: `width` dots along the tape starting at the leading edge, `height` dots across, `1` = ink, calibration already applied.
- `job` = `{ t: template, g: geometry, color, density }`.
- Register it in [src/drivers/index.mjs](src/drivers/index.mjs), add it to the `driver` enum in [schemas/printer.schema.json](schemas/printer.schema.json), and add a profile in `printers/`.
- Reuse [src/transports/ble.mjs](src/transports/ble.mjs) for Bluetooth LE.
- Add a golden-bytes test (`dryRun` on a synthetic strip, compare a SHA-256) to [test/labelmaker.test.mjs](test/labelmaker.test.mjs), so later refactors can't silently change what's sent.

Verify on hardware with `calibrate` + `print -v`. The preview's orientation conventions are tested in `npm test`; the printed calibration label confirms the rest.

## Code changes

- `npm test` must pass. It covers raster orientation and packing, face layout, offsets, cropping, media matching, the P15 golden byte stream, and parity between the built-in and `@thermal-label` P15 drivers.
- Keep printer- and stock-specific behavior in JSON (profiles/templates) rather than in code.

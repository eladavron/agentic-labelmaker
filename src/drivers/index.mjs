/**
 * Driver interface — every driver module exports `create(printer)` returning:
 *
 *   {
 *     describe: string,
 *     dryRun(strip, job) -> Promise<Uint8Array>            // exact bytes, no hardware
 *     connect({ log, onProgress }) -> Promise<Session>
 *   }
 *   Session: { name, print(strip, job), sync(), info() -> [[label, value]], close() }
 *
 * `strip` is the label in strip orientation (width = dots along the tape from the leading edge,
 * height = dots across, bits 1 = ink), with calibration offsets already applied.
 * `job` = { t: template, g: geometry, density }.
 */
export async function getDriver(printer) {
  switch (printer.driver) {
    case "marklife-l11-ble":
      return (await import("./marklife-l11-ble.mjs")).create(printer);
    case "thermal-label":
      return (await import("./thermal-label.mjs")).create(printer);
    default:
      throw new Error(`Unknown driver "${printer.driver}" for printer ${printer.id}`);
  }
}

/** A blank strip `lengthDots` long, used to make printers register to the next label edge. */
export function blankStrip(acrossDots, lengthDots = 8) {
  return { width: lengthDots, height: acrossDots, bits: new Uint8Array(lengthDots * acrossDots) };
}

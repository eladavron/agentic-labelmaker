// Built-in Bluetooth LE driver for the Marklife L11 family (P15, P12, P7, ...). Verified on a P15.
import { BleTransport } from "../transports/ble.mjs";
import { cmd, rasterize, bitmapCommand, feed, concat, parseResponse } from "../l11.mjs";
import { blankStrip } from "./index.mjs";

const FATAL = ["out_of_paper", "cover_open", "overheating"];

export function create(printer) {
  const dpmm = printer.dotsPerMm;
  const ble = { service: "ff00", tx: "ff02", rx: "ff01", cx: "ff03", packetSize: 95, packetDelayMs: 30, namePrefixes: [], ...printer.ble };

  const encode = (strip, job) => {
    const density = job.density ?? printer.density;
    const darkness = printer.densityRange?.command === "density" ? cmd.density(density) : cmd.thickness(density);
    const advance = job.t.advance === "feed" ? feed((job.g.totalMm - job.g.printLengthMm + (job.t.gapMm ?? 0)) * dpmm) : cmd.positionToGap();
    return {
      preamble: concat([darkness, cmd.wakeup(), cmd.enable()]),
      body: concat([bitmapCommand(rasterize(strip)), advance, cmd.stop()]),
    };
  };

  return {
    describe: "built-in Marklife L11 Bluetooth LE driver",
    printArea: () => ({ acrossDots: printer.headDots ?? null, alongDots: null, crop: false }),
    async dryRun(strip, job) {
      const { preamble, body } = encode(strip, job);
      return concat([preamble, body]);
    },
    async connect({ log = () => {}, onProgress } = {}) {
      const transport = await BleTransport.open({ name: printer.connection?.name, ...ble, log });

      const runJob = async ({ preamble, body }) => {
        await transport.write(preamble);
        await transport.waitForCredits(3, 1000);
        const done = transport.waitForFrame((d) => {
          const r = parseResponse(d);
          if (r?.type === "status" && FATAL.includes(r.value)) throw new Error(`Printer reported: ${r.value}`);
          return r?.type === "success";
        }, 30000);
        let sent = 0;
        transport.onProgress = (n) => onProgress?.((sent += n), body.length);
        try {
          await transport.write(body);
        } finally {
          transport.onProgress = undefined;
        }
        await done;
      };

      const query = async (command) => {
        const frame = transport.waitForFrame((_, src) => src === "rx", 3000);
        await transport.write(command);
        return frame;
      };
      const text = (d) => Buffer.from(d).toString("latin1").replace(/[^\x20-\x7e]/g, "").trim();

      return {
        name: transport.name,
        print: (strip, job) => runJob(encode(strip, job)),
        sync: () => runJob(encode(blankStrip(printer.headDots ?? 96), { t: { advance: "gap" }, g: {}, density: 1 })),
        async info() {
          const out = [["Connected", transport.name]];
          for (const [label, c, fmt] of [
            ["Model", cmd.getModel(), text],
            ["Firmware", cmd.getFirmware(), text],
            ["Battery", cmd.getBattery(), (d) => (d.length >= 2 ? `${d[1]}%` : text(d))],
          ]) {
            try {
              out.push([label, fmt(await query(c))]);
            } catch {
              out.push([label, "(no response)"]);
            }
          }
          return out;
        },
        close: () => transport.close(),
      };
    },
  };
}

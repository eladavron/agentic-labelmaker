// Generic driver for any @thermal-label/* printer family (Marklife, Brother QL/PT, Dymo LabelWriter, Dymo LabelManager).
import { loadFamily, registryDevice } from "../config.mjs";
import { BleTransport } from "../transports/ble.mjs";
import { stripToRgba } from "../render.mjs";
import { blankStrip } from "./index.mjs";

const TRANSPORT_TYPE = { ble: "bluetooth-gatt", usb: "usb", tcp: "tcp", serial: "serial" };
const MARKLIFE_ACK = (d) => d[0] === 0xaa || d[0] === 0x4f || d[0] === 0x4b;

/** Records writes instead of sending them — lets any driver produce its exact byte stream offline. */
class RecordingTransport {
  connected = true;
  chunks = [];
  async write(d) {
    this.chunks.push(Uint8Array.from(d));
  }
  async read() {
    throw new Error("dry run: the printer can't be read");
  }
  async close() {
    this.connected = false;
  }
  bytes() {
    return Uint8Array.from(this.chunks.flatMap((c) => [...c]));
  }
}

export function listMedia(core) {
  return Object.values(core.MEDIA ?? {}).filter((m) => m && typeof m === "object" && "widthMm" in m);
}

/**
 * Pick the driver's media descriptor for a template: explicit `driverMedia`, else match by size, limited to
 * media this device accepts and preferring a name matching the stock color ("Black on Yellow").
 * Returns { media, note }.
 */
export function resolveMedia(core, family, t, g, { device, color } = {}) {
  const all = listMedia(core);
  const want = t.driverMedia?.[family];
  if (want !== undefined) {
    const m = all.find((x) => String(x.id) === String(want) || x.name === want || x.skus?.includes(String(want)));
    if (!m) throw new Error(`templates/${t.id}.json: driverMedia "${want}" not found in the ${family} media registry`);
    return { media: m };
  }
  const continuous = t.stock === "continuous";
  const near = (a, b) => a !== undefined && b !== undefined && Math.abs(a - b) < 0.6;
  const compat = device?.engines?.[0]?.mediaCompatibility;
  let matches = all.filter((m) => near(m.widthMm, t.heightMm) && (continuous ? m.heightMm === undefined : near(m.heightMm, g.totalMm)));
  if (compat?.length) matches = matches.filter((m) => !m.targetModels?.length || m.targetModels.some((x) => compat.includes(x)));
  if (color && matches.length > 1) {
    const byColor = matches.filter((m) => new RegExp(`\\bon ${color}\\b`, "i").test(m.name));
    if (byColor.length) matches = byColor;
  }
  if (matches.length === 1) return { media: matches[0] };
  const mono = matches.filter((m) => !m.palette);
  if (mono.length > 1 && mono.every((m) => m.type === mono[0].type)) {
    return { media: mono[0], note: `picked ${family} media "${mono[0].name}" (${mono.length} same-size options; set "driverMedia" in templates/${t.id}.json to choose)` };
  }
  if (family === "marklife") {
    // The L11 encoder only needs the stock type, so a synthesized descriptor is exact.
    return { media: { id: t.id, name: t.name, widthMm: t.heightMm, heightMm: continuous ? undefined : g.totalMm, type: continuous ? "continuous" : "die-cut" } };
  }
  const list = matches.slice(0, 6).map((m) => `${m.id} (${m.name})`).join(", ");
  const hint = matches.length ? `Candidates: ${list}${matches.length > 6 ? `, … ${matches.length - 6} more` : ""}.` : `Run "node src/cli.mjs printers --media --family ${family}" to list media.`;
  throw new Error(`No unique ${family} media for template ${t.id} (${t.heightMm} mm${continuous ? " continuous" : ` x ${g.totalMm} mm`}). ${hint} Set "driverMedia": { "${family}": <id> } in templates/${t.id}.json.`);
}

export async function create(printer) {
  const fam = await loadFamily(printer.family);
  const device = await registryDevice(printer.family, printer.deviceKey);
  const rotate = fam.core.ROTATE_DIRECTION ?? 90;
  const conn = printer.connection ?? { type: "usb" };
  const transportType = TRANSPORT_TYPE[conn.type] ?? conn.type;

  const printOptions = (job) => {
    const d = Math.min(3, Math.max(1, job.density ?? printer.density ?? 2));
    return printer.family === "marklife" ? { rotate, densityLevel: d } : { rotate, density: ["light", "normal", "dark"][d - 1] };
  };
  const PrinterClass = async () => (await fam.node())[fam.printerClass];
  const noted = new Set();
  const mediaFor = (job) => {
    const { media, note } = resolveMedia(fam.core, printer.family, job.t, job.g, { device, color: job.color });
    if (note && !noted.has(note)) {
      noted.add(note);
      console.warn(`⚠ ${note}`);
    }
    return media;
  };

  return {
    describe: `@thermal-label ${printer.family} driver (${device.name}, ${device.support?.status ?? "unknown"} upstream)`,

    /**
     * Printable dots for this job's media. Media that declare exact sizes (Brother, Dymo D1) must be
     * cropped to them (`crop: true`); otherwise only the head width applies and the driver handles it.
     */
    printArea(job) {
      const headDots = device.engines?.[0]?.headDots ?? null;
      let media;
      try {
        media = resolveMedia(fam.core, printer.family, job.t, job.g, { device, color: job.color }).media;
      } catch {
        return { acrossDots: headDots, alongDots: null, crop: false };
      }
      const geo = media.geometry && Object.values(media.geometry).find((x) => x.leftMarginPins + x.printableDots + x.rightMarginPins === headDots);
      const acrossDots = media.printableDots ?? geo?.printableDots ?? null;
      const alongDots = job.t.stock !== "continuous" ? (media.dieCutMaskedAreaDots ?? null) : null;
      return { acrossDots: acrossDots ?? headDots, alongDots, crop: !!(acrossDots || alongDots) };
    },

    async dryRun(strip, job) {
      const rec = new RecordingTransport();
      const Cls = await PrinterClass();
      const adapter = new Cls(device, rec, transportType);
      try {
        await adapter.print(stripToRgba(strip), mediaFor(job), printOptions(job));
      } catch (e) {
        if (!rec.chunks.length) throw new Error(`dry run not possible for ${printer.family}: ${e.message}`);
      }
      return rec.bytes();
    },

    async connect({ log = () => {}, onProgress } = {}) {
      let adapter;
      let ble;
      if (conn.type === "ble") {
        const gatt = device.transports?.["bluetooth-gatt"];
        if (!gatt && !printer.ble) throw new Error(`${device.name} has no Bluetooth LE entry in the ${printer.family} registry; use usb/serial/tcp.`);
        const cfg = {
          namePrefixes: gatt?.namePrefix ? [gatt.namePrefix] : [],
          service: gatt?.serviceUuid,
          tx: gatt?.txCharacteristicUuid,
          rx: gatt?.rxCharacteristicUuid,
          // Marklife's ff00 service carries credit-based flow control on ff03.
          cx: printer.family === "marklife" && gatt?.serviceUuid?.startsWith("0000ff00") ? "ff03" : undefined,
          packetSize: gatt?.mtu ?? 95,
          packetDelayMs: 0,
          ...printer.ble,
        };
        ble = await BleTransport.open({ name: conn.name, ...cfg, log });
        adapter = new (await PrinterClass())(device, ble, "bluetooth-gatt");
      } else {
        const { discovery } = await fam.node();
        const usb = device.transports?.usb;
        adapter = await discovery.openPrinter({
          deviceKey: printer.deviceKey,
          ...(conn.type === "usb" && usb ? { vid: parseInt(usb.vid, 16), pid: parseInt(usb.pid, 16) } : {}),
          ...(conn.type === "tcp" ? { host: conn.host, port: conn.port } : {}),
          ...(conn.type === "serial" ? { serialPath: conn.path, baudRate: conn.baudRate } : {}),
        });
      }

      const print = async (strip, job) => {
        const ack = ble && printer.family === "marklife" ? ble.waitForFrame((d, src) => src === "rx" && MARKLIFE_ACK(d), 30000) : null;
        if (ble) {
          let sent = 0;
          const total = Math.ceil(strip.height / 8) * strip.width;
          ble.onProgress = (n) => onProgress?.(Math.min(total, (sent += n)), total);
        }
        try {
          await adapter.print(stripToRgba(strip), mediaFor(job), printOptions(job));
        } finally {
          if (ble) ble.onProgress = undefined;
        }
        await ack;
      };

      return {
        name: ble?.name ?? adapter.model,
        print,
        async sync() {
          if (printer.sync !== "blank-print" && printer.family !== "marklife") {
            throw new Error(`${device.name} registers labels by itself; sync isn't needed.`);
          }
          await print(blankStrip(printer.headDots ?? 96), { t: { id: "sync", name: "sync", heightMm: 12, stock: "die-cut" }, g: { totalMm: 1 }, density: 1 });
        },
        async info() {
          const s = await adapter.getStatus();
          const rows = [
            ["Connected", `${adapter.model} via ${conn.type}`],
            ["Ready", String(s.ready)],
            ["Media loaded", String(s.mediaLoaded)],
          ];
          if (s.detectedMedia) rows.push(["Detected media", s.detectedMedia.name]);
          if (s.battery?.fraction !== undefined) rows.push(["Battery", `${Math.round(s.battery.fraction * 100)}%`]);
          for (const d of s.details ?? []) rows.push([d.label, d.value]);
          for (const e of s.errors ?? []) rows.push(["Error", e.message]);
          return rows;
        },
        close: () => adapter.close(),
      };
    },
  };
}

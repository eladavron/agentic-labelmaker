// Marklife L11 binary protocol (P15/P12/P11/P7).
// Byte sequences from tomLadder/thermoprint's reverse-engineering notes (MIT):
// https://github.com/tomLadder/thermoprint/blob/main/REVERSE_ENGINEERING.md

const bytes = (...b) => Uint8Array.from(b);

export const cmd = {
  wakeup: () => new Uint8Array(15),
  enable: () => bytes(0x10, 0xff, 0xf1, 0x02),
  stop: () => bytes(0x10, 0xff, 0xf1, 0x45),
  // thermoprint's P15 profile uses the "thickness" command for darkness (1..3).
  thickness: (v) => bytes(0x10, 0xff, 0x10, 0x00, v & 0xff),
  density: (v) => bytes(0x1f, 0x70, 0x02, v & 0xff),
  positionToGap: () => bytes(0x1d, 0x0c),
  feedDots: (n) => bytes(0x1b, 0x4a, n & 0xff),
  getBattery: () => bytes(0x10, 0xff, 0x50, 0xf1),
  getModel: () => bytes(0x10, 0xff, 0x20, 0xf0),
  getFirmware: () => bytes(0x10, 0xff, 0x20, 0xf1),
  getStatus: () => bytes(0x10, 0xff, 0x40),
  learnGap: () => bytes(0x10, 0xff, 0x03),
};

/** Feed an arbitrary number of dots (each ESC J command is limited to 255). */
export function feed(dots) {
  const parts = [];
  for (let left = Math.max(0, Math.round(dots)); left > 0; left -= 255) parts.push(cmd.feedDots(Math.min(255, left)));
  return concat(parts);
}

/**
 * Convert a design-oriented strip (width = along the tape, height = across it, 1 = ink)
 * into the printer's raster: rotated 90° clockwise so each printed row is one
 * cross-tape line, packed 1bpp MSB-first.
 */
export function rasterize(strip) {
  const { width: L, height: H, bits } = strip;
  const bytesPerRow = Math.ceil(H / 8);
  const data = new Uint8Array(bytesPerRow * L);
  for (let row = 0; row < L; row++) {
    for (let col = 0; col < H; col++) {
      if (bits[(H - 1 - col) * L + row]) data[row * bytesPerRow + (col >> 3)] |= 0x80 >> (col & 7);
    }
  }
  return { bytesPerRow, rows: L, data };
}

/** GS v 0 raster bitmap command. */
export function bitmapCommand({ bytesPerRow, rows, data }) {
  const header = bytes(0x1d, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, rows & 0xff, rows >> 8);
  return concat([header, data]);
}

export function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const STATUS = { 0x01: "out_of_paper", 0x02: "cover_open", 0x03: "overheating", 0x04: "low_battery", 0x05: "cover_closed" };

export function parseResponse(d) {
  if (!d.length) return null;
  if (d[0] === 0xaa || d[0] === 0x4f || d[0] === 0x4b) return { type: "success" };
  if (d.length < 2) return null;
  if (d[0] === 0x01) return { type: "credit", value: d[1] };
  if (d[0] === 0x02 && d.length >= 3) return { type: "mtu", value: (d[2] << 8) | d[1] };
  if (d[0] === 0xff) return { type: "status", value: STATUS[d[1]] ?? `unknown_0x${d[1].toString(16)}` };
  return null;
}

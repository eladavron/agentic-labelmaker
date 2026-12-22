import noble from "@stoprocent/noble";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (d) => Buffer.from(d).toString("hex").replace(/(..)/g, "$1 ").trim();

// noble uses 4-hex short UUIDs for Bluetooth-base UUIDs and 32-hex (no dashes) otherwise.
const BT_BASE = "00001000800000805f9b34fb";
export function normalizeUuid(uuid) {
  const u = uuid.replace(/-/g, "").toLowerCase();
  if (u.length === 32 && u.startsWith("0000") && u.slice(8) === BT_BASE) return u.slice(4, 8);
  if (u.length === 8 && u.startsWith("0000")) return u.slice(4);
  return u;
}

async function poweredOn() {
  if (noble.state === "poweredOn") return;
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Bluetooth not ready (state: ${noble.state}). Is Bluetooth enabled?`)), 5000);
    noble.on("stateChange", (s) => {
      if (s === "poweredOn") {
        clearTimeout(t);
        resolve();
      }
    });
  });
}

/** Scan for advertising BLE devices. `match(name)` filters; `stopOn(name)` ends the scan early. */
export async function scan({ match = () => true, timeoutMs = 6000, stopOn } = {}) {
  await poweredOn();
  const found = new Map();
  return new Promise(async (resolve) => {
    const finish = async () => {
      clearTimeout(timer);
      noble.removeListener("discover", onDiscover);
      await noble.stopScanningAsync().catch(() => {});
      resolve([...found.values()]);
    };
    const onDiscover = (p) => {
      const name = p.advertisement?.localName ?? "";
      if (!name || !match(name) || found.has(p.id)) return;
      found.set(p.id, { id: p.id, name, rssi: p.rssi, peripheral: p });
      if (stopOn?.(name)) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    noble.on("discover", onDiscover);
    await noble.startScanningAsync([], true);
  });
}

/**
 * Bluetooth LE GATT transport (implements the @thermal-label Transport contract).
 *
 * - write(): chunks to `packetSize`, paces packets `packetDelayMs` apart, and honours the
 *   Marklife-style credit flow control on the optional `cx` characteristic ([0x01, n] grants n packets,
 *   [0x02, lo, hi] announces the MTU).
 * - read(): BLE has no "read N bytes", so RX notifications are buffered and served from the buffer.
 * - onFrame(): raw notification frames, for drivers that need per-frame semantics (acks, status).
 */
export class BleTransport {
  credits = Infinity;
  lastCreditAt = Date.now();
  rxBuffer = [];
  readers = [];
  listeners = new Set();
  #connected = false;

  static async open({ name, namePrefixes = [], service, tx, rx, cx, packetSize = 95, packetDelayMs = 30, timeoutMs = 8000, log = () => {} }) {
    const match = name ? (n) => n === name : (n) => namePrefixes.some((p) => n.startsWith(p));
    const devices = await scan({ match, timeoutMs, stopOn: match });
    const dev = devices[0];
    if (!dev) {
      const what = name ? `"${name}"` : `matching ${namePrefixes.map((p) => `${p}*`).join(", ")}`;
      throw new Error(`Printer ${what} not found over Bluetooth LE. Is it on, in range, and disconnected from its phone app?`);
    }
    const t = new BleTransport();
    Object.assign(t, { name: dev.name, peripheral: dev.peripheral, packetSize, packetDelayMs, log });
    await t.#connect({ service, tx, rx, cx });
    return t;
  }

  async #connect({ service, tx, rx, cx }) {
    await this.peripheral.connectAsync();
    this.#connected = true;
    this.peripheral.once("disconnect", () => {
      this.#connected = false;
      for (const r of this.readers.splice(0)) r.reject(new Error("Bluetooth connection closed"));
    });
    const ids = [tx, rx, cx].filter(Boolean).map(normalizeUuid);
    const { characteristics } = await this.peripheral.discoverSomeServicesAndCharacteristicsAsync([normalizeUuid(service)], ids);
    const find = (u) => u && characteristics.find((c) => normalizeUuid(c.uuid) === normalizeUuid(u));
    this.tx = find(tx);
    this.rx = find(rx);
    this.cx = find(cx);
    if (!this.tx || !this.rx) throw new Error(`BLE characteristics not found on ${this.name} (service ${service})`);

    this.rx.on("data", (d) => this.#onFrame("rx", new Uint8Array(d)));
    await this.rx.subscribeAsync();
    if (this.cx) {
      this.credits = 0;
      this.cx.on("data", (d) => this.#onFrame("cx", new Uint8Array(d)));
      await this.cx.subscribeAsync();
      await this.#until(() => this.credits > 0, 3000);
    }
    this.log(`connected to ${this.name} (packet ${this.packetSize} B, credits ${this.cx ? this.credits : "n/a"})`);
  }

  #onFrame(source, d) {
    this.log(`${source.toUpperCase()} ${hex(d)}`);
    if (source === "cx" && d.length >= 2 && d[0] === 0x01) {
      this.credits += d[1];
      this.lastCreditAt = Date.now();
      return;
    }
    if (source === "cx" && d.length >= 3 && d[0] === 0x02) {
      const mtu = (d[2] << 8) | d[1];
      if (mtu > 3) this.packetSize = Math.min(this.packetSize, mtu - 3);
      return;
    }
    if (source === "rx") {
      this.rxBuffer.push(...d);
      this.#serveReaders();
    }
    for (const l of this.listeners) l(d, source);
  }

  #serveReaders() {
    while (this.readers.length && this.rxBuffer.length >= this.readers[0].length) {
      const r = this.readers.shift();
      r.resolve(Uint8Array.from(this.rxBuffer.splice(0, r.length)));
    }
  }

  async #until(cond, timeoutMs) {
    const end = Date.now() + timeoutMs;
    while (!cond() && Date.now() < end) await sleep(20);
  }

  get connected() {
    return this.#connected;
  }

  /** Subscribe to raw notification frames; returns an unsubscribe function. */
  onFrame(cb) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** Resolve with the first frame (after this call) that satisfies `predicate`. */
  waitForFrame(predicate, timeoutMs) {
    return new Promise((resolve, reject) => {
      const off = this.onFrame((d, src) => {
        let hit;
        try {
          hit = predicate(d, src);
        } catch (e) {
          clearTimeout(t);
          off();
          return reject(e);
        }
        if (hit) {
          clearTimeout(t);
          off();
          resolve(d);
        }
      });
      const t = setTimeout(() => {
        off();
        reject(new Error(`Timed out after ${timeoutMs} ms waiting for the printer`));
      }, timeoutMs);
    });
  }

  async write(data) {
    let off = 0;
    this.lastCreditAt = Date.now();
    while (off < data.length) {
      if (this.credits <= 0 && Date.now() - this.lastCreditAt >= 1000) {
        this.log("credit starvation, forcing 1 credit");
        this.credits = 1;
        this.lastCreditAt = Date.now();
      }
      if (this.credits > 0) {
        const chunk = data.subarray(off, off + this.packetSize);
        await this.tx.writeAsync(Buffer.from(chunk), true);
        this.credits--;
        off += chunk.length;
        this.onProgress?.(chunk.length);
      }
      if (off < data.length) await sleep(this.packetDelayMs);
    }
  }

  /** Wait until the printer has granted at least `n` credits (or the timeout passes). */
  waitForCredits(n, timeoutMs = 1000) {
    return this.cx ? this.#until(() => this.credits >= n, timeoutMs) : Promise.resolve();
  }

  read(length, timeout = 3000) {
    return new Promise((resolve, reject) => {
      const r = { length, resolve: (v) => (clearTimeout(t), resolve(v)), reject: (e) => (clearTimeout(t), reject(e)) };
      const t = setTimeout(() => {
        this.readers.splice(this.readers.indexOf(r), 1);
        reject(new Error(`Timed out reading ${length} byte(s) from the printer`));
      }, timeout);
      this.readers.push(r);
      this.#serveReaders();
    });
  }

  async close() {
    if (this.#connected) await this.peripheral.disconnectAsync().catch(() => {});
    this.#connected = false;
  }
}

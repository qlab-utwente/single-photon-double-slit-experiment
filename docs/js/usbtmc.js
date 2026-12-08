// Minimal USBTMC (USB488) client over WebUSB, for the Thorlabs SPCM20A.
//
// Learned from the real instrument:
// - A query the SPCM does not know gets no reply, so the bulk-in read never
//   completes. A USBTMC clear is not always enough to recover; a USB reset is.
// - DATA? pops one point from a FIFO: "counts;status;index". index 0 means no new point.

export const THORLABS_VID = 0x1313;
const MSG_OUT = 1;
const REQ_IN = 2;
const HEADER = 12;

export class TimeoutError extends Error {}

/**
 * The browser could not open or claim the SPCM. On Windows this nearly always means
 * the device is not bound to WinUSB (no driver, or NI-VISA's driver), or another
 * program or tab is using it.
 */
export class DriverError extends Error {}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new TimeoutError(`${what}: geen antwoord binnen ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export class UsbTmc {
  constructor(device) {
    this.device = device;
    this.tag = 1;
    this.busy = Promise.resolve();
  }

  static async request() {
    const device = await navigator.usb.requestDevice({ filters: [{ vendorId: THORLABS_VID }] });
    return UsbTmc.open(device);
  }

  static async fromGranted() {
    const devices = await navigator.usb.getDevices();
    const device = devices.find((d) => d.vendorId === THORLABS_VID);
    return device ? UsbTmc.open(device) : null;
  }

  static async open(device) {
    const tmc = new UsbTmc(device);
    await tmc.#claim();
    return tmc;
  }

  async #claim() {
    const d = this.device;
    try {
      if (!d.opened) await d.open();
      if (d.configuration === null) await d.selectConfiguration(1);
    } catch (e) {
      throw new DriverError(`openen van de SPCM mislukt (${e.message})`, { cause: e });
    }
    const iface = d.configuration.interfaces.find((i) =>
      i.alternates.some((a) => a.interfaceClass === 0xfe && a.interfaceSubclass === 0x03),
    );
    if (!iface) throw new Error('Dit apparaat heeft geen USBTMC-interface.');
    this.ifaceNum = iface.interfaceNumber;
    const alt = iface.alternates[0];
    const bulk = alt.endpoints.filter((e) => e.type === 'bulk');
    this.epOut = bulk.find((e) => e.direction === 'out').endpointNumber;
    this.epIn = bulk.find((e) => e.direction === 'in').endpointNumber;
    try {
      await d.claimInterface(this.ifaceNum);
    } catch (e) {
      throw new DriverError(`de SPCM is bezet of heeft een andere driver (${e.message})`, { cause: e });
    }
    await this.#clear().catch(() => {});
  }

  async #clear() {
    const setup = { requestType: 'class', recipient: 'interface', index: this.ifaceNum, value: 0 };
    await this.device.controlTransferIn({ ...setup, request: 5 }, 1); // INITIATE_CLEAR
    for (let i = 0; i < 50; i++) {
      const r = await this.device.controlTransferIn({ ...setup, request: 6 }, 2); // CHECK_CLEAR_STATUS
      if (r.data.getUint8(0) !== 2) break; // 2 = still pending
      await new Promise((res) => setTimeout(res, 20));
    }
    await this.device.clearHalt('out', this.epOut).catch(() => {});
    await this.device.clearHalt('in', this.epIn).catch(() => {});
  }

  /** Recover from a hung transfer: a USB reset, then claim the interface again. */
  async recover() {
    try { await this.device.reset(); } catch { /* device may already be gone */ }
    await this.#claim();
  }

  #header(msgId, size, attr) {
    const t = this.tag;
    this.tag = (this.tag % 255) + 1;
    const h = new DataView(new ArrayBuffer(HEADER));
    h.setUint8(0, msgId);
    h.setUint8(1, t);
    h.setUint8(2, ~t & 0xff);
    h.setUint32(4, size, true);
    h.setUint8(8, attr);
    return new Uint8Array(h.buffer);
  }

  async #write(cmd) {
    const body = new TextEncoder().encode(cmd + '\n');
    const len = HEADER + body.length;
    const pkt = new Uint8Array(Math.ceil(len / 4) * 4);
    pkt.set(this.#header(MSG_OUT, body.length, 1 /* EOM */));
    pkt.set(body, HEADER);
    await withTimeout(this.device.transferOut(this.epOut, pkt), 2000, cmd);
  }

  async #read(what, timeoutMs) {
    let out = '';
    for (;;) {
      await withTimeout(this.device.transferOut(this.epOut, this.#header(REQ_IN, 4096, 0)), 2000, what);
      const r = await withTimeout(this.device.transferIn(this.epIn, 4096 + HEADER), timeoutMs, what);
      const v = r.data;
      const n = v.getUint32(4, true);
      out += new TextDecoder().decode(new Uint8Array(v.buffer, v.byteOffset + HEADER, Math.min(n, v.byteLength - HEADER)));
      if (v.getUint8(8) & 1) return out.trim();
    }
  }

  // Serialize all traffic: USBTMC allows only one transaction at a time.
  #exclusive(fn) {
    const run = this.busy.then(fn, fn);
    this.busy = run.catch(() => {});
    return run;
  }

  write(cmd) {
    return this.#exclusive(() => this.#write(cmd));
  }

  query(cmd, timeoutMs = 3000) {
    return this.#exclusive(async () => {
      await this.#write(cmd);
      return this.#read(cmd, timeoutMs);
    });
  }

  /** Send a setting and check the error queue, so a refused command shows up at once. */
  async set(cmd) {
    await this.write(cmd);
    const err = await this.query('SYST:ERR?');
    if (!/^\+?0,/.test(err)) throw new Error(`SPCM weigert "${cmd}": ${err}`);
  }

  async close() {
    try { await this.device.releaseInterface(this.ifaceNum); } catch {}
    try { await this.device.close(); } catch {}
  }
}

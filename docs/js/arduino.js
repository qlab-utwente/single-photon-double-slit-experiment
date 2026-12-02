// WebSerial link to the stepper/laser Arduino (sketch SPMC_stepper_control v2.1).
// Commands, one character each: l m r (left/middle/right), h (home), g (scan),
// s (stop), H/L (laser on/off, only when idle), x (who are you → 'X'),
// W<ms>\r (wait time per bin, echoed back as a line).
// Opening the port resets the Uno, and the sketch then homes the detector.

const VIDS = [0x2341, 0x2a03, 0x1a86, 0x0403, 0x10c4]; // Arduino, Arduino.org, CH340, FTDI, CP210x

export class Arduino {
  constructor(port) {
    this.port = port;
    this.rx = '';
    this.waiters = [];
    this.onText = null;
  }

  static async request() {
    const port = await navigator.serial.requestPort({ filters: VIDS.map((usbVendorId) => ({ usbVendorId })) });
    return Arduino.open(port);
  }

  static async fromGranted() {
    const ports = await navigator.serial.getPorts();
    const port = ports.find((p) => VIDS.includes(p.getInfo().usbVendorId));
    return port ? Arduino.open(port) : null;
  }

  static async open(port) {
    const a = new Arduino(port);
    await port.open({ baudRate: 9600 });
    a.writer = port.writable.getWriter();
    a.#readLoop();
    return a;
  }

  get label() {
    const { usbVendorId, usbProductId } = this.port.getInfo();
    const hex = (n) => (n ?? 0).toString(16).padStart(4, '0');
    return `USB ${hex(usbVendorId)}:${hex(usbProductId)}`;
  }

  async #readLoop() {
    const decoder = new TextDecoder();
    while (this.port.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          const text = decoder.decode(value);
          this.rx += text;
          this.onText?.(text);
          this.waiters = this.waiters.filter((w) => !w.check());
        }
      } catch {
        break; // port lost
      } finally {
        this.reader.releaseLock();
      }
    }
  }

  send(text) {
    return this.writer.write(new TextEncoder().encode(text));
  }

  /** Wait until the received text matches re (searching from now on). */
  waitFor(re, timeoutMs) {
    const start = this.rx.length;
    return new Promise((resolve, reject) => {
      const w = {
        check: () => {
          const m = this.rx.slice(start).match(re);
          if (m) { clearTimeout(w.timer); resolve(m); return true; }
          return false;
        },
      };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error('Arduino antwoordt niet'));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  async ping(timeoutMs = 1500) {
    const p = this.waitFor(/X/, timeoutMs);
    await this.send('x');
    await p;
  }

  async setWait(ms) {
    const p = this.waitFor(/(\d+)\r?\n/, 2500);
    await this.send(`W${ms}\r`);
    const m = await p;
    return Number(m[1]);
  }

  async close() {
    try { await this.reader?.cancel(); } catch {}
    try { this.writer.releaseLock(); } catch {}
    try { await this.port.close(); } catch {}
  }
}

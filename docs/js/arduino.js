// Link to the stepper/laser Arduino. Firmware: arduino/SPMC_stepper_control_v2.2
// (v2.1 also works, without position reports and calibration).
//
// v2.1 commands, one character each: l m r (left/middle/right), h (home), g (scan),
// s (stop), H/L (laser on/off, only when idle), x (who are you -> 'X'),
// W<ms>\r (wait time per bin, echoed back as a line).
// v2.2 adds: i (info line "I<ver>;<offset>;<maxLeft>;<maxRight>;<bins>;<homed>"),
// p (position reports "P<pos>;<state>;<laser>"), o (read centre "O<offset>"),
// O<steps>\r (store centre in EEPROM, answered with "O<offset>").
// Opening the serial port resets the Uno, and the sketch then homes the detector.

export const VIDS = [0x2341, 0x2a03, 0x1a86, 0x0403, 0x10c4]; // Arduino, Arduino.org, CH340, FTDI, CP210x

export const MOTION = { IDLE: 0, MOVING: 1, HOMING: 2, SCANNING: 3 };

/** Web Serial transport: write(text) and an onData(text) callback. */
class SerialTransport {
  constructor(port) {
    this.port = port;
    this.onData = null;
  }
  async open() {
    await this.port.open({ baudRate: 9600 });
    this.writer = this.port.writable.getWriter();
    this.loop = this.#readLoop();
  }
  async #readLoop() {
    const decoder = new TextDecoder();
    while (this.port.readable && !this.closing) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          this.onData?.(decoder.decode(value));
        }
      } catch {
        break; // port lost
      } finally {
        this.reader.releaseLock();
      }
    }
  }
  write(text) {
    return this.writer.write(new TextEncoder().encode(text));
  }
  get label() {
    const { usbVendorId, usbProductId } = this.port.getInfo();
    const hex = (n) => (n ?? 0).toString(16).padStart(4, '0');
    return `USB ${hex(usbVendorId)}:${hex(usbProductId)}`;
  }
  async close() {
    this.closing = true; // stop the read loop from taking a new reader
    try { await this.reader?.cancel(); } catch {}
    await this.loop;
    try { this.writer.releaseLock(); } catch {}
    try { await this.port.close(); } catch {}
  }
}

export class Arduino {
  constructor(transport) {
    this.transport = transport;
    this.rx = '';
    this.line = '';
    this.waiters = [];
    this.info = null; // {version, offset, maxLeft, maxRight, bins, homed} on v2.2
    this.onPosition = null; // ({pos, motion, laser}) => void
    this.onInfo = null;
    transport.onData = (text) => this.#receive(text);
  }

  get port() { return this.transport.port; }
  get label() { return this.transport.label; }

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
    const t = new SerialTransport(port);
    const a = new Arduino(t);
    await t.open();
    return a;
  }

  /** For the demo: any object with write(text), onData, label and close(). */
  static async withTransport(t) {
    const a = new Arduino(t);
    await t.open?.();
    return a;
  }

  #receive(text) {
    this.rx += text;
    if (this.rx.length > 4096) this.rx = this.rx.slice(-2048);
    // 'X' replies come without a newline, so take them out before splitting lines.
    for (const ch of text) {
      if (ch === '\n') {
        this.#parseLine(this.line.replace(/X/g, '').trim());
        this.line = '';
      } else {
        this.line += ch;
      }
    }
    this.waiters = this.waiters.filter((w) => !w.check());
  }

  #parseLine(line) {
    let m;
    if ((m = line.match(/^P(-?\d+);(\d)(?:;(\d))?$/))) {
      this.onPosition?.({ pos: Number(m[1]), motion: Number(m[2]), laser: m[3] === '1' });
    } else if ((m = line.match(/^I([\d.]+);(-?\d+);(\d+);(\d+);(\d+);(\d)$/))) {
      this.info = {
        version: m[1], offset: Number(m[2]), maxLeft: Number(m[3]), maxRight: Number(m[4]),
        bins: Number(m[5]), homed: m[6] === '1',
      };
      this.onInfo?.(this.info);
    } else if ((m = line.match(/^O(-?\d+)$/)) && this.info) {
      this.info = { ...this.info, offset: Number(m[1]) };
      this.onInfo?.(this.info);
    }
  }

  send(text) {
    return this.transport.write(text);
  }

  /** Wait until text received from now on matches re. */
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

  /**
   * Ask for the v2.2 info line. Right after the port opens the Uno is still in its
   * bootloader and drops what it gets, so retry for a few seconds. null = older firmware.
   */
  async probe(totalMs = 5000) {
    const until = Date.now() + totalMs;
    while (Date.now() < until) {
      try {
        const p = this.waitFor(/(?:^|\n|X)I[\d.]+;[^\n]*\n/, 500);
        await this.send('i');
        await p;
        await this.send('p'); // start position reports
        return this.info;
      } catch { /* not yet */ }
    }
    return null;
  }

  async setWait(ms) {
    // The echo is the number on its own line ('X' replies can precede it). Match the
    // exact value: a wait that starts mid-way through a "P…;0;1" line would otherwise
    // see its tail "1\r\n" as an echo.
    const p = this.waitFor(new RegExp(`(?:^|\\n|X)${ms}\\r?\\n`), 2500);
    await this.send(`W${ms}\r`);
    await p.catch(() => { throw new Error(`Arduino bevestigt de wachttijd van ${ms} ms niet`); });
    return ms;
  }

  /** Store a new centre (v2.2). The sketch accepts it only when idle, so stop first. */
  async setOffset(steps) {
    await this.send('s');
    const p = this.waitFor(/(?:^|\n|X)O(-?\d+)\r?\n/, 3000);
    await this.send(`O${Math.round(steps)}\r`);
    const m = await p;
    return Number(m[1]);
  }

  async close() {
    await this.transport.close?.();
  }
}

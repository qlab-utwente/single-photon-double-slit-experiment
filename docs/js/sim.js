// Simulated hardware for ?demo. SimFirmware emulates the Arduino sketch v2.2
// (?demo=v21 emulates v2.1: no i/p/o/O) as a text transport for the real Arduino
// class; SimSpcm answers like the SPCM. The pattern's true centre is deliberately
// 0.85 mm off the stored centre, so the calibration has something to find.

import { DriverError } from './usbtmc.js';

const TRUE_CENTER = 5085; // steps from the limit switch
const STEP_M = 10e-6; // 10 µm per step
const SPEEDUP = 4; // demo moves faster than the real rail
const EEPROM_KEY = 'dubbelspleet-sim-eeprom';

function poisson(lambda) {
  if (lambda > 30) return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * gauss()));
  let k = 0, p = 1;
  const L = Math.exp(-lambda);
  do { k++; p *= Math.random(); } while (p > L);
  return k - 1;
}
function gauss() {
  return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
}

// Fraunhofer double slit: slit width 0.1 mm, spacing 0.4 mm, 635 nm, L = 1060 mm.
function intensity(step) {
  const x = (step - TRUE_CENTER) * STEP_M;
  const L = 1.06, lam = 635e-9, a = 0.1e-3, d = 0.4e-3;
  const s = x / L;
  const beta = (Math.PI * a * s) / lam;
  const env = beta === 0 ? 1 : (Math.sin(beta) / beta) ** 2;
  return env * Math.cos((Math.PI * d * s) / lam) ** 2;
}

// Shared between the two simulated devices, as the trigger cable is in reality.
const bus = { fifo: [], status: 0, npoi: 300 };

// ?demo=nowinusb: the first connect fails as on Windows without WinUSB.
let failNextOpen = new URLSearchParams(location.search).get('demo') === 'nowinusb';

export class SimSpcm {
  static async request() {
    if (failNextOpen) {
      failNextOpen = false;
      throw new DriverError('openen van de SPCM mislukt (Access denied.)');
    }
    return new SimSpcm();
  }
  static async fromGranted() { return null; }
  async query(cmd) {
    await new Promise((r) => setTimeout(r, 3));
    if (cmd === '*IDN?') return 'Thorlabs,SPCM20A/M,SIMULATIE,1.0.0';
    if (cmd === 'SYST:ERR?') return '+0,"No error"';
    if (cmd === 'DATA?') return bus.fifo.length ? bus.fifo.shift() : `0;${bus.status};0`;
    return '0';
  }
  async write(cmd) {
    const m = cmd.match(/ARR:NPOI (\d+)/);
    if (m) bus.npoi = Number(m[1]);
    if (cmd === 'MEAS:STAR') { bus.fifo = []; bus.status = 5; }
    if (cmd.startsWith('MEAS') && cmd.includes('STOP')) bus.status = 0;
  }
  async set(cmd) { await this.write(cmd); }
  async recover() {}
  async close() {}
}

export class SimFirmware {
  constructor({ version = '2.2' } = {}) {
    this.v22 = version === '2.2';
    this.onData = null;
    this.label = 'simulatie';
    this.offset = Number(localStorage.getItem(EEPROM_KEY)) || 5000;
    this.maxLeft = 750; this.maxRight = 750; this.bins = 300;
    this.wait = 100;
    this.pos = this.offset; // unknown until homed, like the real sketch
    this.actual = this.offset - 750; // where the carriage really is, 0 = limit switch
    this.homed = false;
    this.state = 0;
    this.laser = false;
    this.laserPower = false;
    this.mode = 0; // 0 idle, 1-3 at l/m/r with laser on
    this.reportOn = false;
    this.queue = [];
    this.pendingNumber = null;
    this.stopScan = false;
  }

  async open() {
    // Opening the port resets the Uno: bootloader, then the sketch homes.
    this.booting = true;
    setTimeout(() => { this.booting = false; this.#run(this.#home()); }, 600);
  }

  write(text) {
    if (this.booting) return Promise.resolve(); // the bootloader swallows it
    for (const ch of text) this.#char(ch);
    return Promise.resolve();
  }

  #emit(text) { setTimeout(() => this.onData?.(text), 2); }

  #report(force = false) {
    if (!this.reportOn) return;
    const now = Date.now();
    const changed = this.state !== this.rState || this.laser !== this.rLaser;
    if (force || changed || (this.pos !== this.rPos && now - (this.rTime ?? 0) >= 100)) {
      this.#emit(`P${this.pos};${this.state};${this.laser ? 1 : 0}\r\n`);
      this.rState = this.state; this.rLaser = this.laser; this.rPos = this.pos; this.rTime = now;
    }
  }

  #query(ch) {
    if (ch === 'x') { this.#emit('X'); return true; }
    if (!this.v22) return false;
    if (ch === 'i') {
      this.#emit(`I2.2;${this.offset};${this.maxLeft};${this.maxRight};${this.bins};${this.homed ? 1 : 0}\r\n`);
      return true;
    }
    if (ch === 'p') { this.reportOn = true; this.#report(true); return true; }
    if (ch === 'o') { this.#emit(`O${this.offset}\r\n`); return true; }
    return false;
  }

  #char(ch) {
    if (this.pendingNumber) {
      if (/\d/.test(ch)) { this.pendingNumber.digits += ch; return; }
      const { cmd, digits } = this.pendingNumber;
      this.pendingNumber = null;
      this.#numberCommand(cmd, Number(digits || 0));
      if (ch === '\r' || ch === '\n') return;
    }
    if (this.#query(ch)) return;
    if (this.busy === 'homing') return; // the sketch drops everything else while homing
    if (this.busy === 'scanning') { if (ch === 's') this.stopScan = true; return; }
    if (this.busy) { this.queue.push(ch); return; } // waits in the serial buffer
    this.#command(ch);
  }

  #numberCommand(cmd, n) {
    if (cmd === 'W') { this.wait = n || 100; this.#emit(`${n}\r\n`); }
    if (cmd === 'O' && this.v22) {
      if (this.mode === 0 && n >= 1000 && n <= 9000) {
        this.offset = n;
        localStorage.setItem(EEPROM_KEY, String(n));
      }
      this.#emit(`O${this.offset}\r\n`);
    }
  }

  #command(ch) {
    const left = this.offset - this.maxLeft, right = this.offset + this.maxRight;
    if (ch === 'W' || (ch === 'O' && this.v22)) { this.pendingNumber = { cmd: ch, digits: '' }; return; }
    if (ch === 'l' || ch === 'm' || ch === 'r') {
      this.mode = { l: 1, m: 2, r: 3 }[ch];
      this.#run(this.#goto({ l: left, m: this.offset, r: right }[ch], true).then(() => { this.laser = true; this.#idle(); }));
    }
    if (ch === 'h') this.#run(this.#home());
    if (ch === 'g') this.#run(this.#scan());
    if (ch === 's') { this.mode = 0; this.laser = this.laserPower; this.#idle(); }
    if (ch === 'H' && this.mode === 0) { this.laserPower = true; this.laser = true; this.#report(); }
    if (ch === 'L' && this.mode === 0) { this.laserPower = false; this.laser = false; this.#report(); }
  }

  async #run(task) {
    await task;
    this.busy = null;
    const q = this.queue; this.queue = [];
    for (const ch of q) this.#char(ch);
  }

  #idle() { this.state = 0; this.#report(); }

  #tick(ms) { return new Promise((r) => setTimeout(r, ms)); }

  async #goto(target, laserOn) {
    this.busy = 'moving';
    this.state = 1; this.laser = laserOn; this.#report();
    const speed = 700 * SPEEDUP; // steps/s
    while (this.pos !== target) {
      await this.#tick(20);
      const step = Math.min(Math.abs(target - this.pos), Math.round(speed * 0.02));
      const dir = Math.sign(target - this.pos);
      this.pos += dir * step; this.actual += dir * step;
      this.#report();
    }
    this.#report(true);
  }

  async #home() {
    this.busy = 'homing';
    this.state = 2; this.laser = false; this.mode = 0; this.#report();
    const speed = 290 * SPEEDUP;
    while (this.actual > 0) {
      await this.#tick(20);
      const step = Math.min(this.actual, Math.round(speed * 0.02));
      this.actual -= step; this.pos -= step;
      this.#report();
    }
    this.pos = 0; this.actual = 0; this.homed = true;
    this.#report(true);
    await this.#goto(this.offset - this.maxLeft, false);
    this.laser = this.laserPower;
    this.#idle();
  }

  async #scan() {
    const left = this.offset - this.maxLeft, right = this.offset + this.maxRight;
    const stepSize = (right - left) / this.bins;
    this.mode = 0;
    await this.#goto(left, false);
    this.busy = 'scanning';
    this.stopScan = false;
    this.state = 3; this.laser = true; this.#report();
    let bin = 0;
    for (let next = left; next < right; next += stepSize) {
      await this.#tick(17); // 5 steps at 300 steps/s
      this.actual += next - this.pos;
      this.pos = next;
      this.#report(true);
      await this.#tick(10 + this.wait);
      bin++;
      if (bin <= bus.npoi) {
        const lambda = 0.0025 * this.wait + 1.2 * this.wait * intensity(this.actual);
        bus.status = 3;
        bus.fifo.push(`${poisson(lambda)};3;${bin}`);
      }
      if (this.stopScan) break;
    }
    bus.status = 0;
    this.laser = false;
    await this.#goto(left, false);
    this.laser = this.laserPower;
    this.#idle();
  }

  close() { this.onData = null; }
}

/**
 * A fake serial port with an Optiboot bootloader behind it, for testing the
 * firmware upload in the demo. Same interface as a Web Serial SerialPort.
 */
export class SimOptibootPort {
  constructor() {
    this.flash = new Uint8Array(32768).fill(0xff);
    this.readable = null;
    this.writable = null;
    this.inBoot = false;
    this.addr = 0;
    this.rx = [];
  }
  getInfo() { return { usbVendorId: 0x2341, usbProductId: 0x0043 }; }
  async open({ baudRate }) {
    this.baud = baudRate;
    this.readable = new ReadableStream({ start: (c) => { this.out = c; } });
    this.writable = new WritableStream({ write: (chunk) => this.#input(chunk) });
  }
  async setSignals({ dataTerminalReady }) {
    if (dataTerminalReady) { this.inBoot = true; this.rx = []; this.lastCmd = Date.now(); }
  }
  async close() { try { this.out.close(); } catch {} this.readable = null; this.writable = null; }
  #reply(bytes) { setTimeout(() => this.out.enqueue(Uint8Array.from(bytes)), 1); }
  #input(chunk) {
    // Optiboot runs the sketch after ~1 s without a command (its watchdog).
    if (this.inBoot && Date.now() - this.lastCmd > 1000) this.inBoot = false;
    if (!this.inBoot || this.baud !== 115200) return; // the sketch ignores this garbage
    this.rx.push(...chunk);
    for (;;) {
      const end = this.rx.indexOf(0x20, this.#minLen());
      if (end < 0) return;
      const cmd = this.rx.splice(0, end + 1);
      this.#handle(cmd);
    }
  }
  #minLen() {
    const c = this.rx[0];
    if (c === 0x64) return 4 + ((this.rx[1] << 8) | this.rx[2]); // page data may contain 0x20
    if (c === 0x55) return 3;
    if (c === 0x74) return 4;
    return 1;
  }
  #handle(cmd) {
    const OK = [0x14, 0x10];
    this.lastCmd = Date.now(); // each command restarts the bootloader's watchdog
    switch (cmd[0]) {
      case 0x30: case 0x50: return this.#reply(OK);
      case 0x51: this.#reply(OK); this.inBoot = false; return;
      case 0x75: return this.#reply([0x14, 0x1e, 0x95, 0x0f, 0x10]);
      case 0x55: this.addr = (cmd[1] | (cmd[2] << 8)) * 2; return this.#reply(OK);
      case 0x64: {
        const n = (cmd[1] << 8) | cmd[2];
        this.flash.set(cmd.slice(4, 4 + n), this.addr);
        return this.#reply(OK);
      }
      case 0x74: {
        const n = (cmd[1] << 8) | cmd[2];
        return this.#reply([0x14, ...this.flash.slice(this.addr, this.addr + n), 0x10]);
      }
      default: return this.#reply([0x15]); // NOSYNC
    }
  }
}

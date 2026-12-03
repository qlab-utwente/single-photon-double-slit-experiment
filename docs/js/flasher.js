// Upload firmware to an Arduino Uno from the browser: Intel HEX + the STK500v1
// protocol that the Optiboot bootloader speaks (the same one avrdude uses with
// "-c arduino"). Works on any object with the Web Serial SerialPort interface.
// The bootloader does not touch the EEPROM, so the stored centre survives.

const STK = {
  OK: 0x10, INSYNC: 0x14, EOP: 0x20,
  GET_SYNC: 0x30, GET_PARAMETER: 0x41, ENTER_PROGMODE: 0x50, LEAVE_PROGMODE: 0x51,
  LOAD_ADDRESS: 0x55, PROG_PAGE: 0x64, READ_PAGE: 0x74, READ_SIGN: 0x75,
};
const PAGE = 128; // ATmega328P flash page, bytes
const APP_MAX = 32256; // 32 KiB minus the 512-byte Optiboot section
const SIGNATURE_328P = [0x1e, 0x95, 0x0f];

/** Parse Intel HEX text into one contiguous image starting at address 0. */
export function parseHex(text) {
  const bytes = new Map();
  let upper = 0, sawEnd = false;
  for (const [n, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    if (line[0] !== ':' || line.length < 11 || line.length % 2 === 0) throw new Error(`HEX-regel ${n + 1} is ongeldig.`);
    const rec = Uint8Array.from(line.slice(1).match(/../g), (h) => parseInt(h, 16));
    if (rec.some(Number.isNaN)) throw new Error(`HEX-regel ${n + 1} is ongeldig.`);
    const len = rec[0];
    if (rec.length !== len + 5) throw new Error(`HEX-regel ${n + 1} heeft de verkeerde lengte.`);
    if (rec.reduce((a, b) => (a + b) & 0xff, 0) !== 0) throw new Error(`HEX-regel ${n + 1}: controlegetal klopt niet.`);
    const addr = (rec[1] << 8) | rec[2], type = rec[3], data = rec.subarray(4, 4 + len);
    if (type === 0) data.forEach((b, i) => bytes.set(upper + addr + i, b));
    else if (type === 1) { sawEnd = true; break; }
    else if (type === 2) upper = ((data[0] << 8) | data[1]) * 16;
    else if (type === 4) upper = ((data[0] << 8) | data[1]) * 65536;
    // types 3 and 5 (start address) do not matter for an AVR
  }
  if (!sawEnd) throw new Error('Het HEX-bestand is onvolledig (geen eindregel).');
  if (!bytes.size) throw new Error('Het HEX-bestand bevat geen data.');
  const size = Math.max(...bytes.keys()) + 1;
  if (size > APP_MAX) {
    throw new Error(`Dit programma is ${size} bytes; er is ${APP_MAX} bytes ruimte. Is dit een HEX-bestand mét bootloader? Gebruik het bestand zonder bootloader.`);
  }
  const image = new Uint8Array(Math.ceil(size / PAGE) * PAGE).fill(0xff);
  for (const [a, b] of bytes) image[a] = b;
  return image;
}

class ByteReader {
  constructor(readable) {
    this.reader = readable.getReader();
    this.buf = [];
    this.waiter = null;
    this.done = this.#pump();
  }
  async #pump() {
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.buf.push(...value);
        this.waiter?.();
      }
    } catch { /* cancelled */ }
  }
  drain() { this.buf = []; }
  async read(n, timeoutMs) {
    const until = Date.now() + timeoutMs;
    while (this.buf.length < n) {
      const left = until - Date.now();
      if (left <= 0) throw new Error('timeout');
      await new Promise((r) => { this.waiter = r; setTimeout(r, left); });
      this.waiter = null;
    }
    return this.buf.splice(0, n);
  }
  async close() {
    try { await this.reader.cancel(); } catch {}
    this.reader.releaseLock();
  }
}

export class Flasher {
  /** @param port a SerialPort (closed); @param log (text) => void; @param progress (fraction, label) => void */
  constructor(port, { log = () => {}, progress = () => {} } = {}) {
    this.port = port;
    this.log = log;
    this.progress = progress;
  }

  async #send(bytes) {
    await this.writer.write(Uint8Array.from(bytes));
  }

  /** Send a command and expect INSYNC, nReply bytes of data, OK. */
  async #cmd(bytes, nReply = 0, timeoutMs = 500) {
    await this.#send([...bytes, STK.EOP]);
    const r = await this.in.read(nReply + 2, timeoutMs);
    if (r[0] !== STK.INSYNC || r[r.length - 1] !== STK.OK) {
      throw new Error(`onverwacht antwoord van de bootloader: ${r.map((b) => b.toString(16).padStart(2, '0')).join(' ')}`);
    }
    return r.slice(1, -1);
  }

  async #open(baudRate) {
    await this.port.open({ baudRate });
    this.writer = this.port.writable.getWriter();
    this.in = new ByteReader(this.port.readable);
  }

  async #close() {
    try { await this.in?.close(); } catch {}
    try { this.writer?.releaseLock(); } catch {}
    try { await this.port.close(); } catch {}
    this.in = null; this.writer = null;
  }

  /** Reset the Uno into its bootloader (pulse DTR) and get in sync. */
  async #sync() {
    // Same timing as avrdude: hold reset 250 ms, release, wait 50 ms. Do not send
    // syncs faster than the bootloader answers: Optiboot quits to the sketch as soon
    // as it sees a malformed command (tested on the real Uno).
    await this.port.setSignals({ dataTerminalReady: false, requestToSend: false });
    await new Promise((r) => setTimeout(r, 250));
    await this.port.setSignals({ dataTerminalReady: true, requestToSend: true });
    await new Promise((r) => setTimeout(r, 50));
    this.in.drain();
    for (let i = 0; i < 6; i++) {
      try {
        await this.#send([STK.GET_SYNC, STK.EOP]);
        const r = await this.in.read(2, 300);
        if (r[0] === STK.INSYNC && r[1] === STK.OK) {
          this.in.drain();
          return true;
        }
      } catch { /* no answer yet */ }
      await new Promise((r) => setTimeout(r, 50));
      this.in.drain();
    }
    return false;
  }

  async upload(image) {
    const pages = image.length / PAGE;
    let synced = false;
    for (const baud of [115200, 57600]) { // Uno (Optiboot), then older boards
      await this.#open(baud);
      this.log(`Bootloader zoeken op ${baud} baud…`);
      if (await this.#sync()) { synced = true; break; }
      await this.#close();
    }
    if (!synced) {
      throw new Error('Geen bootloader gevonden. Is het een Arduino Uno? Sluit andere programma\'s die de poort gebruiken (Arduino IDE, LabVIEW) en probeer opnieuw.');
    }
    try {
      const sig = await this.#cmd([STK.READ_SIGN], 3);
      const hex = sig.map((b) => b.toString(16).padStart(2, '0')).join(' ');
      if (sig.some((b, i) => b !== SIGNATURE_328P[i])) {
        throw new Error(`Dit is geen ATmega328P (handtekening ${hex}). Upload afgebroken.`);
      }
      this.log(`Bootloader gevonden, chip ATmega328P (${hex}).`);
      await this.#cmd([STK.ENTER_PROGMODE]);

      this.log(`Schrijven: ${image.length} bytes, ${pages} pagina's…`);
      for (let p = 0; p < pages; p++) {
        await this.#loadAddress(p * PAGE);
        const data = image.subarray(p * PAGE, (p + 1) * PAGE);
        await this.#cmd([STK.PROG_PAGE, 0, PAGE, 0x46, ...data], 0, 1000);
        this.progress((p + 1) / (2 * pages), 'schrijven');
      }

      this.log('Controleren…');
      for (let p = 0; p < pages; p++) {
        await this.#loadAddress(p * PAGE);
        const back = await this.#cmd([STK.READ_PAGE, 0, PAGE, 0x46], PAGE, 1000);
        for (let i = 0; i < PAGE; i++) {
          if (back[i] !== image[p * PAGE + i]) {
            throw new Error(`Controle mislukt op adres 0x${(p * PAGE + i).toString(16)}. Upload opnieuw.`);
          }
        }
        this.progress(0.5 + (p + 1) / (2 * pages), 'controleren');
      }
      await this.#cmd([STK.LEAVE_PROGMODE]);
      this.log('Klaar: firmware geschreven en gecontroleerd. De Arduino start opnieuw op.');
    } finally {
      await this.#close();
    }
  }

  async #loadAddress(byteAddr) {
    const word = byteAddr >> 1; // the address is in 16-bit words
    await this.#cmd([STK.LOAD_ADDRESS, word & 0xff, word >> 8]);
  }
}

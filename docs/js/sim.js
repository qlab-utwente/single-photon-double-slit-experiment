// Simulated hardware for ?demo: same interface as UsbTmc and Arduino, so the UI
// can be tried without the setup. It produces a double-slit pattern with Poisson noise.

const NPOI_DEFAULT = 300;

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

// Fraunhofer double slit: slit width 0.1 mm, spacing 0.4 mm, 635 nm, L = 1060 mm, 50 µm per bin.
function intensity(bin) {
  const x = (bin - 150) * 0.05e-3;
  const L = 1.06, lam = 635e-9, a = 0.1e-3, d = 0.4e-3;
  const s = x / L;
  const beta = (Math.PI * a * s) / lam;
  const env = beta === 0 ? 1 : (Math.sin(beta) / beta) ** 2;
  return env * Math.cos((Math.PI * d * s) / lam) ** 2;
}

export const sim = {
  wait: 100,
  scanning: false,
  fifo: [],
  status: 0,
  npoi: NPOI_DEFAULT,
};

export class SimSpcm {
  static async request() { return new SimSpcm(); }
  static async fromGranted() { return null; }
  async query(cmd) {
    await new Promise((r) => setTimeout(r, 3));
    if (cmd === '*IDN?') return 'Thorlabs,SPCM20A/M,SIMULATIE,1.0.0';
    if (cmd === 'SYST:ERR?') return '+0,"No error"';
    if (cmd === 'DATA?') {
      if (sim.fifo.length) return sim.fifo.shift();
      return `0;${sim.status};0`;
    }
    return '0';
  }
  async write(cmd) {
    const m = cmd.match(/ARR:NPOI (\d+)/);
    if (m) sim.npoi = Number(m[1]);
    if (cmd === 'MEAS:STAR') { sim.fifo = []; sim.status = 5; }
    if (cmd.startsWith('MEAS') && cmd.includes('STOP')) sim.status = 0;
  }
  async set(cmd) { await this.write(cmd); }
  async recover() {}
  async close() {}
}

export class SimArduino {
  constructor() { this.onText = null; this.timer = null; }
  static async request() { return new SimArduino(); }
  static async fromGranted() { return null; }
  get label() { return 'simulatie'; }
  async ping() {}
  async setWait(ms) { sim.wait = ms || 100; return ms; }
  async send(c) {
    if (c === 'g' && !sim.scanning) this.#scan();
    if (c === 's') sim.scanning = false;
  }
  #scan() {
    sim.scanning = true;
    let bin = 0;
    const peak = 120;
    const step = () => {
      if (!sim.scanning || bin >= sim.npoi) { sim.scanning = false; sim.status = 0; return; }
      const lambda = 2.5 * (sim.wait / 1000) * 10 + peak * (sim.wait / 100) * intensity(bin);
      bin++;
      sim.status = 3;
      sim.fifo.push(`${poisson(lambda)};3;${bin}`);
      this.timer = setTimeout(step, sim.wait + 23);
    };
    this.timer = setTimeout(step, 300);
  }
  async close() { sim.scanning = false; }
}

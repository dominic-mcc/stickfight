/**
 * Seeded PRNG (mulberry32). Deterministic runs make "reproduce that bug" and
 * "record the same wave twice" possible, which matters once tuning starts.
 */
export class Random {
  constructor(seed = 0x9e3779b9) { this.seed = seed >>> 0; }

  next() {
    this.seed = (this.seed + 0x6d2b79f5) >>> 0;
    let t = this.seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  range(a, b) { return a + this.next() * (b - a); }
  int(a, b) { return Math.floor(this.range(a, b + 1)); }
  sign() { return this.next() < 0.5 ? -1 : 1; }
  pick(arr) { return arr[Math.floor(this.next() * arr.length)]; }
  chance(p) { return this.next() < p; }

  /** Box–Muller; useful for natural-looking scatter instead of flat uniforms. */
  gaussian(mean = 0, sd = 1) {
    const u = Math.max(1e-9, this.next());
    return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * this.next());
  }

  /** uniform point in a disc of `r` — correct sqrt weighting, not r*rand */
  onDisc(r, out) {
    const a = this.next() * Math.PI * 2;
    const d = Math.sqrt(this.next()) * r;
    out.set(Math.cos(a) * d, 0, Math.sin(a) * d);
    return out;
  }
}

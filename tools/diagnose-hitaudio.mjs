/**
 * "Hitting a monster kills the sound until I alt-tab."
 *
 * Stages a real landed hit and watches the whole audio chain across it: context
 * state, every bus gain, the compressor, and the actual output level measured
 * off an analyser. A muted graph and a suspended context look identical from
 * the player's seat but need completely different fixes.
 */
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const BASE = arg('url', 'http://localhost:5173');

// The main menu gates the run, so every harness has to walk through the front
// door before it can test anything behind it. Idempotent: a no-op if the menu
// is already gone.
const dismissMenu = async (pg) => {
  await pg.evaluate(() => {
    const btn = document.querySelector('#ui-root .mm.on [data-a="start"]');
    if (btn) btn.click();
  });
  await pg.waitForTimeout(700);
};

const browser = await chromium.launch({
  args: ['--use-gl=angle', '--use-angle=metal', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(`${BASE}/?debug`, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await dismissMenu(page);
await page.mouse.click(640, 360);
await page.waitForTimeout(1500);

await page.evaluate(() => {
  const a = globalThis.game.systems.get('audio');
  const an = a.ac.createAnalyser();
  an.fftSize = 2048;
  a.master.connect(an);
  globalThis.__p = { an, buf: new Float32Array(an.fftSize) };
});

const snap = () => page.evaluate(() => {
  const g = globalThis.game, a = g.systems.get('audio'), p = globalThis.__p;
  p.an.getFloatTimeDomainData(p.buf);
  let s = 0;
  for (let i = 0; i < p.buf.length; i++) s += p.buf[i] * p.buf[i];
  const gv = (n) => {
    if (!n?.gain) return null;
    const v = n.gain.value;
    return Number.isFinite(v) ? +v.toFixed(3) : `BAD:${v}`;
  };
  return {
    rms: +Math.sqrt(s / p.buf.length).toFixed(5),
    state: a.ac.state,
    // The engine mutes its own update on a throw and never runs it again —
    // including the context watchdog that lives inside it.
    updateFailed: !!(a.updateFailed ?? a._updateFailed ?? false),
    master: gv(a.master), sfx: gv(a.sfxBus), music: gv(a.musicBus), voice: gv(a.voiceBus),
    musicDuck: gv(a.musicDuck), foleyDuck: gv(a.foleyDuck),
    wet: gv(a.musicWetVol), reverbSend: gv(a.reverbSend), early: gv(a.earlyGain),
    reduction: a.limiter?.reduction != null ? +a.limiter.reduction.toFixed(2) : null,
    ready: !!a.ready,
    voices: a.voice ? a.voice.stats().live.length : -1,
  };
});

const out = { errors };
out.before = await snap();

// Stage a guaranteed landed hit.
out.staged = await page.evaluate(async () => {
  const g = globalThis.game;
  await new Promise((r) => {
    const t0 = Date.now();
    const poll = () => {
      const m = g.systems.get('ai')?.monsters ?? [];
      if (m.some((x) => x && x.alive) || Date.now() - t0 > 25000) r();
      else setTimeout(poll, 200);
    };
    poll();
  });
  const p = g.systems.get('combat').player;
  const mons = g.systems.get('ai').monsters.filter((m) => m.alive);
  if (!mons.length) return { ok: false };
  const yaw = p.yaw ?? 0, fx = -Math.sin(yaw), fz = -Math.cos(yaw);
  mons[0].pos.set(p.pos.x + fx * 1.3, p.pos.y, p.pos.z + fz * 1.3);
  mons[0].root?.position.copy(mons[0].pos);
  globalThis.__hits = 0;
  g.events.on('combat:hit', () => globalThis.__hits++);
  return { ok: true };
});

const swing = (heavy) => page.evaluate((h) => {
  const i = globalThis.game.input;
  i.setAction(h ? 'heavy' : 'attack', true);
  setTimeout(() => i.setAction(h ? 'heavy' : 'attack', false), 45);
}, heavy);

out.timeline = [];
for (let i = 0; i < 10; i++) {
  if (i === 1) await swing(false);
  if (i === 4) await swing(true);
  await page.waitForTimeout(420);
  const s = await snap();
  s.t = +(i * 0.42).toFixed(2);
  s.hits = await page.evaluate(() => globalThis.__hits ?? 0);
  out.timeline.push(s);
}

// Does an alt-tab really bring it back?
await page.evaluate(() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  document.dispatchEvent(new Event('visibilitychange'));
});
await page.waitForTimeout(400);
await page.evaluate(() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  document.dispatchEvent(new Event('visibilitychange'));
});
await page.waitForTimeout(700);
await swing(false);
await page.waitForTimeout(500);
out.afterAltTab = await snap();

await browser.close();

console.log(JSON.stringify(out, null, 2));
const loudBefore = out.timeline.slice(0, 2).some((s) => s.rms > 0.002);
const loudAfter = out.timeline.slice(6).some((s) => s.rms > 0.002);
console.log(`\nsound before hit: ${loudBefore}   sound after hit: ${loudAfter}`);
console.log(loudAfter ? 'no dropout reproduced' : 'DROPOUT REPRODUCED');

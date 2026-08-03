/**
 * Proves the stick actually hits arena furniture.
 *
 * The bug: combat's sweep only ever tested against monsters. `world` shoves
 * props in response to EV.HIT, but combat only emits that when a MONSTER is
 * struck — so swinging at a crate did nothing whatsoever. No damage, no sound,
 * no impact, no break. The player reasonably concluded props were not hittable.
 *
 * Drives real swings at a real crate and watches hp fall to zero.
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

const browser = await chromium.launch({ args: ['--use-gl=angle', '--use-angle=metal'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(`${BASE}/?debug`, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await dismissMenu(page);
await page.waitForTimeout(1800);

const out = { errors };

// Park a crate directly in front of the player, inside stick reach.
out.setup = await page.evaluate(() => {
  const g = globalThis.game;
  const w = g.systems.get('world');
  g.systems.get('ai').monsters.forEach((m) => { m.alive = false; });
  const pl = g.systems.get('combat').player;
  const crate = w.props.find((p) => p.type === 'crate' && !p.broken);
  const yaw = pl.yaw ?? 0;
  const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
  crate.pos.set(pl.pos.x + fx * 1.25, crate.pos.y, pl.pos.z + fz * 1.25);
  crate.vel.set(0, 0, 0); crate.angVel.set(0, 0, 0);
  globalThis.__crate = crate;

  globalThis.__log = { impacts: 0, sounds: 0, broken: 0 };
  g.events.on('vfx:impact', (e) => { if (e?.kind === 'wood') globalThis.__log.impacts++; });
  g.events.on('audio:play', (e) => { if (/prop_/.test(e?.id ?? '')) globalThis.__log.sounds++; });
  g.events.on('world:propBroken', () => { globalThis.__log.broken++; });

  return { id: crate.id, hp: crate.hp, maxHp: crate.maxHp, type: crate.type };
});

const swing = (heavy) => page.evaluate((h) => {
  const i = globalThis.game.input;
  i.setAction(h ? 'heavy' : 'attack', true);
  setTimeout(() => i.setAction(h ? 'heavy' : 'attack', false), 45);
}, heavy);

const hpNow = () => page.evaluate(() => ({
  hp: +globalThis.__crate.hp.toFixed(2),
  broken: !!globalThis.__crate.broken,
  log: { ...globalThis.__log },
}));

out.beforeAnySwing = await hpNow();

// A few light swings first: hp must fall.
for (let i = 0; i < 3; i++) { await swing(false); await page.waitForTimeout(650); }
out.afterLightSwings = await hpNow();

// Then heavies until it breaks.
for (let i = 0; i < 6 && !(await hpNow()).broken; i++) {
  await swing(true);
  await page.waitForTimeout(750);
}
out.afterHeavySwings = await hpNow();

await browser.close();

const pass =
  out.beforeAnySwing.hp > 0 &&
  out.afterLightSwings.hp < out.beforeAnySwing.hp &&   // the stick connects at all
  out.afterLightSwings.log.impacts > 0 &&              // and it is not silent
  out.afterLightSwings.log.sounds > 0 &&
  out.afterHeavySwings.broken === true &&              // and it eventually shatters
  out.afterHeavySwings.log.broken > 0 &&
  errors.length === 0;

console.log(JSON.stringify(out, null, 2));
console.log(pass ? '\nPASS — props take hits and break' : '\nFAIL');
process.exit(pass ? 0 : 1);

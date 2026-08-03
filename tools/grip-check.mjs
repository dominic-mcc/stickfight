/**
 * Grip inspector: a turntable around the right hand plus a numeric verdict.
 *
 * Built because every earlier attempt at this was judged from a bad angle or a
 * bad number. Two lessons are baked in:
 *
 *  - The player faces -Z. A camera at +Z is BEHIND them, which is how several
 *    "front views" ended up showing the character's back.
 *  - Wrist-to-shaft distance is not the metric. The wrist is at the base of the
 *    hand; the shaft should pass through the FIST CENTRE, which sits about half
 *    a (squashed) finger length further along the hand's local +Y.
 *
 *   node tools/grip-check.mjs --out shots/grip/check [--pose idle|swing]
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const BASE = arg('url', 'http://localhost:5173');
const OUT = arg('out', 'shots/grip/check');
const POSE = arg('pose', 'idle');
fs.mkdirSync(OUT, { recursive: true });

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
const page = await browser.newPage({ viewport: { width: 900, height: 900 }, deviceScaleFactor: 2 });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));

await page.goto(`${BASE}/?debug`, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction(() => !!globalThis.game, null, { timeout: 60000 });
await dismissMenu(page);
await page.waitForTimeout(2400);

await page.evaluate((pose) => {
  const g = globalThis.game;
  g.systems.get('ai').monsters.forEach((m) => { m.alive = false; });
  const cs = g.systems.get('camera'); if (cs) cs.lateUpdate = () => {};
  const ui = document.getElementById('ui-root'); if (ui) ui.style.display = 'none';
  if (pose === 'swing') {
    const i = g.input;
    i.setAction('attack', true);
    setTimeout(() => i.setAction('attack', false), 45);
  }
}, POSE);
if (POSE === 'swing') await page.waitForTimeout(150);

// Freeze the pose so every angle shows the identical frame.
await page.evaluate(() => {
  const anim = globalThis.game.systems.get('anim');
  if (anim) { anim.update = () => {}; anim.lateUpdate = () => {}; }
});
await page.waitForTimeout(120);

const metric = await page.evaluate(() => {
  const g = globalThis.game;
  const pl = g.systems.get('combat').player;
  const anim = g.systems.get('anim');
  const hand = pl.bones.RightHand;
  const stick = pl.stick;
  hand.updateWorldMatrix(true, false);
  stick.updateWorldMatrix(true, false);
  const V = stick.position.constructor;

  const H = new V().setFromMatrixPosition(hand.matrixWorld);
  // Fist centre: half a squashed finger length along the hand's local +Y,
  // expressed in world. This is the point the shaft should pass through.
  const end = anim.binding.bones.RightHand_end;
  const half = new V(0, (end?.position.y ?? 17.8) * 0.5, 0);
  const FC = half.applyMatrix4(hand.matrixWorld);

  const near = (P) => {
    let best = 1e9, bt = 0;
    for (let t = -0.4; t <= 1.2; t += 0.002) {
      const q = new V(0, t, 0).applyMatrix4(stick.matrixWorld);
      const d = Math.hypot(q.x - P.x, q.y - P.y, q.z - P.z);
      if (d < best) { best = d; bt = t; }
    }
    return { dist: +best.toFixed(4), atLocalY: +bt.toFixed(3) };
  };
  return {
    wristToShaft: near(H),
    fistCentreToShaft: near(FC),
    handScale: [+hand.scale.x.toFixed(3), +hand.scale.y.toFixed(3), +hand.scale.z.toFixed(3)],
  };
});

// Turntable. Radius chosen so the hand fills ~a third of frame: close enough to
// judge, far enough that perspective is not lying.
const R = 0.62;
const shots = [];
for (let i = 0; i < 8; i++) {
  const a = (i / 8) * Math.PI * 2;
  await page.evaluate(({ a, R }) => {
    const g = globalThis.game;
    const pl = g.systems.get('combat').player;
    const hand = pl.bones.RightHand;
    hand.updateWorldMatrix(true, false);
    const V = g.camera.position.constructor;
    const H = new V().setFromMatrixPosition(hand.matrixWorld);
    g.camera.position.set(H.x + Math.sin(a) * R, H.y + 0.16, H.z + Math.cos(a) * R);
    g.camera.lookAt(H.x, H.y, H.z);
    g.camera.updateMatrixWorld(true);
  }, { a, R });
  await page.waitForTimeout(130);
  const f = path.join(OUT, `a${i}.png`);
  await page.screenshot({ path: f });
  shots.push(f);
}

await browser.close();
console.log(JSON.stringify({ pose: POSE, ...metric, errors, shots: shots.length }, null, 2));

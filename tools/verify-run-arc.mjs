/**
 * Proves the run has a destination.
 *
 * Before this, `budget = 2.2 + wave * 1.85` grew forever with the monster cap
 * saturated at five, and there was no win condition anywhere in the codebase —
 * the only possible ending was death, and the only goal was "survive longer".
 *
 * Checks: waves report progress toward a known end, the finale spawns a real
 * boss, killing it wins the run, the victory screen appears, and ENDLESS
 * continues past it.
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
await page.waitForTimeout(1600);

const out = { errors };

await page.evaluate(() => {
  const g = globalThis.game;
  const log = { starts: [], bosses: [], won: [], clears: [] };
  globalThis.__arc = log;
  g.events.on('game:waveStart', (e) => log.starts.push({ wave: e.wave, final: e.final, isBoss: e.isBoss, title: e.title }));
  g.events.on('game:waveClear', (e) => log.clears.push(e.wave));
  g.events.on('game:bossSpawn', (e) => log.bosses.push({ name: e.name, hp: e.monster?.maxHealth, scale: e.monster?.sizeScale }));
  g.events.on('game:won', (e) => log.won.push(e));
  // Immortality: this test is about the arc, not about surviving it.
  const p = g.systems.get('combat').player;
  setInterval(() => { p.health = p.maxHealth; }, 60);
});

/**
 * Clear the field and skip the between-wave breather.
 *
 * Without the breather skip a full ten-wave arc takes minutes of real time
 * (WAVE_GAP is 4.2s each), and an earlier version of this test simply ran out
 * of iterations during wave 9 and reported a false failure.
 */
const clearField = () => page.evaluate(() => {
  const ai = globalThis.game.systems.get('ai');
  for (const m of ai.monsters) if (m.alive) ai.damageMonster(m, 1e6, { heavy: true });
  if (ai.waves.phase === 'breather' || ai.waves.phase === 'warmup') ai.waves.timer = 0.02;
});

for (let i = 0; i < 400; i++) {
  const done = await page.evaluate(() => globalThis.__arc.won.length > 0);
  if (done) break;
  await clearField();
  await page.waitForTimeout(200);
}

out.arc = await page.evaluate(() => {
  const l = globalThis.__arc;
  return {
    wavesStarted: l.starts.length,
    final: l.starts[0]?.final ?? 0,
    titledWaves: l.starts.filter((s) => s.title).length,
    bossWave: l.starts.find((s) => s.isBoss)?.wave ?? null,
    boss: l.bosses[0] ?? null,
    won: l.won[0] ?? null,
    lastWave: l.starts[l.starts.length - 1]?.wave ?? 0,
  };
});

await page.waitForTimeout(1400);   // victory screen has a deliberate beat
out.victoryVisible = await page.evaluate(() => {
  const el = document.querySelector('#ui-root .vic');
  return !!el && el.classList.contains('on');
});

// ENDLESS must carry the run onward rather than ending it.
out.endless = await page.evaluate(async () => {
  const before = globalThis.__arc.starts.length;
  document.querySelector('#ui-root [data-a="endless"]')?.click();
  await new Promise((r) => setTimeout(r, 600));
  const ai = globalThis.game.systems.get('ai');
  return { clicked: true, endlessFlag: !!ai.waves.endless, phase: ai.waves.phase, startsBefore: before };
});
for (let i = 0; i < 60; i++) {
  await clearField();
  await page.waitForTimeout(200);
  if (await page.evaluate(() => globalThis.__arc.starts.length > 10)) break;
}
out.endless.wavesAfter = await page.evaluate(() => globalThis.__arc.starts.length);

await browser.close();

const a = out.arc ?? {};
const pass =
  a.final === 10 &&
  a.bossWave === 10 &&
  !!a.boss && a.boss.hp > 200 && a.boss.scale > 1.5 &&
  !!a.won &&
  a.titledWaves >= 5 &&
  out.victoryVisible === true &&
  out.endless.endlessFlag === true &&
  out.endless.wavesAfter > 10 &&
  errors.length === 0;

console.log(JSON.stringify(out, null, 2));
console.log(pass ? '\nPASS — the run has a destination and can be won' : '\nFAIL');
process.exit(pass ? 0 : 1);

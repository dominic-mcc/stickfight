/**
 * Proves the game does not freeze for no reason.
 *
 * The bug: losing pointer lock auto-paused, and setPaused(true) calls
 * engine.stop() — so the whole loop halted. The handler was one-way: it paused
 * on loss and did nothing on regain, so it stayed stopped. Chrome drops the
 * lock spontaneously while the player is still right there, which presented as
 * the game cutting out at random and only recovering when you clicked back in.
 *
 * Rules now:
 *   lock lost, window still focused  -> keep playing
 *   lock lost, window left/hidden    -> pause (correct)
 *   lock regained after such a pause -> auto-resume
 *   pause the player asked for       -> stays paused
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

/** Frames actually advanced over ~350ms — the only honest "is it running". */
const running = () => page.evaluate(() => new Promise((res) => {
  const f0 = globalThis.game.clock.frame;
  setTimeout(() => res(globalThis.game.clock.frame - f0), 350);
})).then((n) => n > 5);

const out = { errors };
out.baseline = await running();

// --- lock dropped while the window is still focused: must NOT freeze --------
await page.evaluate(() => globalThis.game.events.emit('input:pointerlock', false));
await page.waitForTimeout(250);
out.afterSpuriousLockLoss = {
  running: await running(),
  // The menu root carries .on only while genuinely shown; offsetParent is
  // truthy for the always-present element and was reporting a false positive.
  menuShown: await page.evaluate(() => !!document.querySelector('#ui-root .ov.pz')?.classList.contains('on')),
};

// --- the player's own pause must still work and must STAY -------------------
await page.keyboard.press('Escape');
await page.waitForTimeout(400);
out.afterManualPause = { running: await running() };
// regaining lock must NOT resume a pause the player asked for
await page.evaluate(() => globalThis.game.events.emit('input:pointerlock', true));
await page.waitForTimeout(300);
out.manualPauseSurvivesLockRegain = { running: await running() };
await page.keyboard.press('Escape');           // unpause
await page.waitForTimeout(400);
out.afterManualResume = { running: await running() };

// --- lock lost because the window went away: pause, then auto-resume --------
await page.evaluate(() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
  globalThis.game.events.emit('input:pointerlock', false);
});
await page.waitForTimeout(350);
out.afterLeavingWindow = { running: await running() };

await page.evaluate(() => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  globalThis.game.events.emit('input:pointerlock', true);
});
await page.waitForTimeout(350);
out.afterComingBack = { running: await running() };

await browser.close();

const pass =
  out.baseline === true &&
  out.afterSpuriousLockLoss.running === true &&   // the actual bug
  out.afterSpuriousLockLoss.menuShown === false &&
  out.afterManualPause.running === false &&
  out.manualPauseSurvivesLockRegain.running === false &&
  out.afterManualResume.running === true &&
  out.afterLeavingWindow.running === false &&
  out.afterComingBack.running === true &&         // auto-resume
  errors.length === 0;

console.log(JSON.stringify(out, null, 2));
console.log(pass ? '\nPASS — no spurious freeze, and it recovers' : '\nFAIL');
process.exit(pass ? 0 : 1);

import * as THREE from 'three';

/**
 * Keyboard + mouse + gamepad, unified into named actions.
 *
 * Two things here exist purely for game feel and matter more than they look:
 *
 *  - **Buffering.** `consume('attack')` succeeds if the button was pressed within
 *    the last BUFFER seconds, not just this exact frame. Pressing attack slightly
 *    before the previous animation ends still registers, which is the difference
 *    between a combo system that feels tight and one that feels broken.
 *  - **Analog move vector**, deadzoned and re-normalized, so gamepad walk speed is
 *    continuous and keyboard produces a clean unit vector on diagonals.
 */

const BUFFER = 0.18; // seconds an unconsumed press stays valid
const DEADZONE = 0.22;

const KEYMAP = {
  KeyW: 'up',
  KeyS: 'down',
  KeyA: 'left',
  KeyD: 'right',
  Space: 'dodge',
  ShiftLeft: 'sprint', ShiftRight: 'sprint',
  // Attack on the keyboard as well as the mouse. Mouse attacks are gated behind
  // pointer lock (the first click only requests it), so without these the game
  // is unplayable on a trackpad or with no mouse at all.
  KeyJ: 'attack', KeyF: 'attack', Enter: 'attack',
  KeyK: 'heavy', KeyG: 'heavy',
  KeyE: 'interact',
  KeyR: 'taunt',
  Escape: 'pause',
  KeyP: 'pause',
};

/**
 * Arrow keys turn the camera. They used to duplicate WASD, which was wasted —
 * mouse-look needs pointer lock, so a keyboard-only player previously had no
 * way to turn at all. Values are radians per second.
 */
const KEY_LOOK = {
  ArrowLeft: [1, 0], ArrowRight: [-1, 0],
  ArrowUp: [0, 1], ArrowDown: [0, -1],
};
const KEY_LOOK_YAW = 2.4;
const KEY_LOOK_PITCH = 1.7;

export class Input {
  static name = 'input';

  /** unit-length-or-shorter move intent in camera space (x = right, y = forward) */
  move = new THREE.Vector2();
  /** raw look delta accumulated since last frame, in radians */
  look = new THREE.Vector2();

  #down = new Set();
  #actions = new Map();   // action -> { held:bool, pressedAt:number, consumed:bool }
  #time = 0;
  #pointerLocked = false;
  #el = null;
  #sensitivity = 0.0022;
  #gamepadIndex = null;
  #onBlur = null;

  attach(el, events) {
    this.#el = el;
    this.events = events;

    const setAction = (name, held) => {
      let a = this.#actions.get(name);
      // `queue` holds timestamps of presses not yet consumed. A single
      // pressedAt/consumed pair silently loses the first of two presses that
      // arrive between consume() calls, which at ~40ms cadence dropped roughly
      // 1 in 10 attacks — invisible in code review, fatal to combo feel.
      if (!a) this.#actions.set(name, (a = { held: false, queue: [] }));
      if (held && !a.held) {
        a.queue.push(this.#time);
        // Cap the backlog: mashing must not let ancient presses fire later.
        if (a.queue.length > 3) a.queue.shift();
      }
      a.held = held;
    };
    this.setAction = setAction;

    addEventListener('keydown', (e) => {
      if (KEY_LOOK[e.code]) {
        e.preventDefault();       // stop arrows scrolling the page
        this.#down.add(e.code);
        return;
      }
      if (e.repeat) return;
      const a = KEYMAP[e.code];
      if (!a) return;
      e.preventDefault();
      this.#down.add(e.code);
      setAction(a, true);
    });

    addEventListener('keyup', (e) => {
      if (KEY_LOOK[e.code]) { this.#down.delete(e.code); return; }
      const a = KEYMAP[e.code];
      if (!a) return;
      this.#down.delete(e.code);
      // a direction may be bound to two physical keys; only release when both are up
      const stillHeld = Object.entries(KEYMAP)
        .some(([code, act]) => act === a && this.#down.has(code));
      if (!stillHeld) setAction(a, false);
    });

    el.addEventListener('mousedown', (e) => {
      if (!this.#pointerLocked) { el.requestPointerLock?.(); return; }
      if (e.button === 0) setAction('attack', true);
      if (e.button === 2) setAction('heavy', true);
    });
    el.addEventListener('mouseup', (e) => {
      if (e.button === 0) setAction('attack', false);
      if (e.button === 2) setAction('heavy', false);
    });
    el.addEventListener('contextmenu', (e) => e.preventDefault());

    addEventListener('mousemove', (e) => {
      if (!this.#pointerLocked) return;
      this.look.x -= e.movementX * this.#sensitivity;
      this.look.y -= e.movementY * this.#sensitivity;
    });

    document.addEventListener('pointerlockchange', () => {
      this.#pointerLocked = document.pointerLockElement === el;
      this.events?.emit('input:pointerlock', this.#pointerLocked);
    });

    addEventListener('gamepadconnected', (e) => { this.#gamepadIndex = e.gamepad.index; });
    addEventListener('gamepaddisconnected', () => { this.#gamepadIndex = null; });

    // Losing focus mid-key leaves that key stuck down forever otherwise.
    this.#onBlur = () => this.releaseAll();
    addEventListener('blur', this.#onBlur);
  }

  get pointerLocked() { return this.#pointerLocked; }

  releaseAll() {
    this.#down.clear();
    // Also drop queued presses: tabbing away and back should not replay the
    // swing you were mid-mash on when focus was lost.
    for (const a of this.#actions.values()) { a.held = false; a.queue.length = 0; }
    this.move.set(0, 0);
  }

  /** true while held */
  held(name) { return this.#actions.get(name)?.held ?? false; }

  /**
   * True if `name` was pressed recently and hasn't been used yet. Consuming
   * clears the buffer so one press can't satisfy two gates.
   */
  consume(name) {
    const a = this.#actions.get(name);
    if (!a || a.queue.length === 0) return false;
    // Drop presses that aged out of the buffer window, oldest first, then take
    // the oldest surviving one so inputs fire in the order they were made.
    while (a.queue.length && this.#time - a.queue[0] > BUFFER) a.queue.shift();
    if (a.queue.length === 0) return false;
    a.queue.shift();
    return true;
  }

  /** peek without consuming — for UI prompts and telegraphs */
  buffered(name) {
    const a = this.#actions.get(name);
    if (!a) return false;
    for (let i = 0; i < a.queue.length; i++) {
      if (this.#time - a.queue[i] <= BUFFER) return true;
    }
    return false;
  }

  update(dt) {
    this.#time += dt;
    this.#pollGamepad();

    // Keyboard look, added to the same accumulator the mouse writes to, so the
    // camera consumes both identically and they can be used together.
    for (const code in KEY_LOOK) {
      if (!this.#down.has(code)) continue;
      const [ax, ay] = KEY_LOOK[code];
      this.look.x += ax * KEY_LOOK_YAW * dt;
      this.look.y += ay * KEY_LOOK_PITCH * dt;
    }

    if (!this.#gamepadDrivingMove) {
      const x = (this.held('right') ? 1 : 0) - (this.held('left') ? 1 : 0);
      const y = (this.held('up') ? 1 : 0) - (this.held('down') ? 1 : 0);
      this.move.set(x, y);
      if (this.move.lengthSq() > 1) this.move.normalize();
    }
  }

  /** call at the very end of the frame */
  endFrame() { this.look.set(0, 0); }

  #gamepadDrivingMove = false;

  #pollGamepad() {
    this.#gamepadDrivingMove = false;
    if (this.#gamepadIndex === null || !navigator.getGamepads) return;
    const gp = navigator.getGamepads()[this.#gamepadIndex];
    if (!gp) return;

    const dz = (v) => {
      const a = Math.abs(v);
      // rescale past the deadzone so the stick still reaches full magnitude
      return a < DEADZONE ? 0 : Math.sign(v) * ((a - DEADZONE) / (1 - DEADZONE));
    };

    const mx = dz(gp.axes[0] ?? 0);
    const my = -dz(gp.axes[1] ?? 0);
    if (mx || my) {
      this.move.set(mx, my);
      if (this.move.lengthSq() > 1) this.move.normalize();
      this.#gamepadDrivingMove = true;
    }

    const lx = dz(gp.axes[2] ?? 0);
    const ly = dz(gp.axes[3] ?? 0);
    this.look.x -= lx * 2.6 * (1 / 60);
    this.look.y -= ly * 2.0 * (1 / 60);

    const b = gp.buttons;
    const pressed = (i) => !!b[i]?.pressed;
    this.setAction?.('attack', pressed(2));   // X / Square
    this.setAction?.('heavy', pressed(3) || (b[7]?.value ?? 0) > 0.5); // Y / RT
    this.setAction?.('dodge', pressed(1) || pressed(0)); // B / A
    this.setAction?.('sprint', pressed(10));
    this.setAction?.('pause', pressed(9));
  }
}

import { Engine } from './core/Engine.js';
import { Config } from './core/Config.js';

import { RenderSystem } from './render/RenderSystem.js';
import { WorldSystem } from './world/WorldSystem.js';
import { AnimSystem } from './anim/AnimSystem.js';
import { AISystem } from './ai/AISystem.js';
import { CombatSystem } from './combat/CombatSystem.js';
import { PickupSystem } from './pickups/PickupSystem.js';
import { VFXSystem } from './vfx/VFXSystem.js';
import { PerfSystem } from './perf/PerfSystem.js';
import { CameraSystem } from './camera/CameraSystem.js';
import { AudioSystem } from './audio/AudioSystem.js';
import { UISystem } from './ui/UISystem.js';

const canvas = document.getElementById('game');
const engine = new Engine(canvas);

// Registration order is irrelevant; SYSTEM_ORDER decides init and dispatch order.
engine
  .use('render', new RenderSystem())
  .use('world', new WorldSystem())
  .use('anim', new AnimSystem())
  .use('ai', new AISystem())
  .use('combat', new CombatSystem())
  .use('pickups', new PickupSystem())
  .use('vfx', new VFXSystem())
  .use('perf', new PerfSystem())
  .use('camera', new CameraSystem())
  .use('audio', new AudioSystem())
  .use('ui', new UISystem());

await engine.init();
engine.start();

if (Config.debug.enabled) {
  globalThis.game = engine;
  console.info('[debug] engine exposed as window.game');
}

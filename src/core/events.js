/**
 * Canonical event names. Every cross-subsystem message goes through a constant
 * declared here, with its payload shape documented alongside.
 *
 * Adding an event: add the constant here in the same change as the emitter.
 */
export const EV = {
  // --- combat ---------------------------------------------------------------
  /** { attacker, target, point:Vector3, normal:Vector3, damage:number, heavy:bool, dir:Vector3 } */
  HIT: 'combat:hit',
  /** { duration:number } seconds of freeze-frame; core scales `clock.timeScale` */
  HITSTOP: 'combat:hitstop',
  /** { target, point:Vector3, dir:Vector3, overkill:bool } */
  KILL: 'combat:kill',
  /** { target, point:Vector3 } attack landed but was blocked//armoured */
  DEFLECT: 'combat:deflect',

  // --- player ---------------------------------------------------------------
  /** { index:number (combo step), heavy:bool } */
  ATTACK: 'player:attack',
  /** { dir:Vector3 } */
  DODGE: 'player:dodge',
  /** { amount:number, from } */
  PLAYER_DAMAGED: 'player:damaged',
  PLAYER_DIED: 'player:died',
  /** { step:number, window:bool } combo counter changed */
  COMBO: 'player:combo',

  // --- camera ---------------------------------------------------------------
  /** { amplitude:number, duration:number, frequency?:number } */
  SHAKE: 'camera:shake',
  /** { fov:number, duration:number } transient FOV punch */
  FOV_PUNCH: 'camera:fovPunch',

  // --- vfx ------------------------------------------------------------------
  /** { point:Vector3, normal:Vector3, kind:string, scale?:number, color?:string } */
  IMPACT: 'vfx:impact',
  /** { position:Vector3, count?:number, kind:string } */
  BURST: 'vfx:burst',

  // --- audio ----------------------------------------------------------------
  /** { id:string, position?:Vector3, pitch?:number, gain?:number } */
  SOUND: 'audio:play',
  /** { intensity:number 0..1 } adaptive music intensity target */
  MUSIC_INTENSITY: 'audio:intensity',

  // --- world / pickups ------------------------------------------------------
  /** { type:string, position:Vector3, power:number } a breakable prop shattered */
  PROP_BROKEN: 'world:propBroken',
  /** { kind:string, position:Vector3, amount:number } a pickup was collected */
  PICKUP: 'pickup:collected',

  // --- game flow ------------------------------------------------------------
  /** { wave:number, count:number, final:number, isBoss:bool, title?:string } */
  WAVE_START: 'game:waveStart',
  /** { wave:number, final:number } */
  WAVE_CLEAR: 'game:waveClear',
  /** { monster, name:string } the final-wave boss has entered */
  BOSS_SPAWN: 'game:bossSpawn',
  /** { monster, health01:number } boss health changed; drives the boss bar */
  BOSS_HEALTH: 'game:bossHealth',
  /** { wave:number, endless:bool } the run was WON — the boss is down */
  GAME_WON: 'game:won',
  /** player chose to keep playing past the victory screen */
  ENDLESS_START: 'game:endless',
  GAME_OVER: 'game:over',
  READY: 'game:ready',
  /** { loaded:number, total:number, label:string } */
  LOAD_PROGRESS: 'game:loadProgress',
};

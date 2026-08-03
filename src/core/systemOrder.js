/**
 * Fixed subsystem update order. This is a correctness constraint, not a
 * preference — each stage consumes what the previous one produced:
 *
 *   input  -> intent for this frame
 *   ai     -> monster intent, reads player transform from last frame
 *   combat -> resolves hits using this frame's intent, emits hitstop/knockback
 *   anim   -> poses skeletons, consuming combat state (a hit must bend the pose
 *             on the same frame it lands, or impacts feel a frame late)
 *   world  -> environment reactions to now-final transforms
 *   vfx    -> spawns from events emitted above, so effects are never a frame behind
 *   perf   -> culling/LOD decisions on settled transforms
 *   camera -> lateUpdate only; must see final player position or it judders
 *   ui     -> reads fully settled state
 *   render -> draws
 */
export const SYSTEM_ORDER = [
  'render',   // registered first (owns renderer creation) but renders last
  'audio',
  'world',
  'anim',
  'ai',
  'combat',
  'pickups',
  'vfx',
  'perf',
  'camera',
  'ui',
];

/** Which stage each subsystem participates in, for the ordered dispatch. */
export const UPDATE_ORDER = ['ai', 'combat', 'pickups', 'anim', 'world', 'vfx', 'perf', 'audio', 'ui'];
export const FIXED_ORDER = ['ai', 'combat', 'world'];
export const LATE_ORDER = ['anim', 'camera', 'vfx', 'ui'];

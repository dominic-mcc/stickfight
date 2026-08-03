/**
 * Events the UI *emits*. Everything the UI listens to comes from
 * `src/core/events.js`; these three have no owner there yet, and `src/core/`
 * is not ours to edit, so they are declared here — one place, documented
 * payloads, no inline string literals scattered through the widgets.
 *
 * If/when core adopts them, this file becomes a re-export and nothing else
 * changes.
 */
export const UI_EV = {
  /** {} — the player asked for a fresh run from the game-over screen. */
  RESTART: 'game:restart',
  /** { paused:boolean } — pause state changed. Audio may duck, AI may idle. */
  PAUSED: 'game:paused',
  /** { key:string, value:number } — a settings slider moved (audio gains). */
  SETTING: 'ui:setting',
  /**
   * { active:boolean, top:number, bottom:number } — the HUD has claimed (or
   * released) an exclusive band of the screen for a transient announcement.
   * `top`/`bottom` are normalised viewport Y, 0 = top of frame, and are only
   * meaningful while `active`.
   *
   * Published so in-world effects that land in the same region have the numbers
   * to react to it. Nothing is *required* to listen: the HUD's own contract is
   * that it vacates the band within ~450ms of the first landed blow, so an
   * effect that ignores this event is still only briefly occluded.
   */
  ANNOUNCE: 'ui:announce',
};

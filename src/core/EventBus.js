/**
 * Synchronous pub/sub. Deliberately allocation-free on the hot path: listener
 * arrays are copied only when a handler mutates the list mid-emit.
 */
export class EventBus {
  #map = new Map();
  #emitting = 0;

  /** @returns {() => void} unsubscribe */
  on(type, fn) {
    let list = this.#map.get(type);
    if (!list) this.#map.set(type, (list = []));
    else if (this.#emitting > 0) {
      // copy-on-write so a subscribe during dispatch can't shift the live array
      list = list.slice();
      this.#map.set(type, list);
    }
    list.push(fn);
    return () => this.off(type, fn);
  }

  once(type, fn) {
    const un = this.on(type, (p) => { un(); fn(p); });
    return un;
  }

  off(type, fn) {
    const list = this.#map.get(type);
    if (!list) return;
    const i = list.indexOf(fn);
    if (i < 0) return;
    if (this.#emitting > 0) {
      const copy = list.slice();
      copy.splice(i, 1);
      this.#map.set(type, copy);
    } else {
      list.splice(i, 1);
    }
  }

  emit(type, payload) {
    const list = this.#map.get(type);
    if (!list || list.length === 0) return;
    this.#emitting++;
    try {
      for (let i = 0; i < list.length; i++) {
        try {
          list[i](payload);
        } catch (err) {
          // One bad listener must not sever the rest of the chain — a thrown
          // error in a VFX handler shouldn't stop audio or damage from firing.
          console.error(`[events] listener for "${type}" threw:`, err);
        }
      }
    } finally {
      this.#emitting--;
    }
  }

  clear() { this.#map.clear(); }
}

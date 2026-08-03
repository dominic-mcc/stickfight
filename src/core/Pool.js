/**
 * Fixed-capacity object pool. The engine allocates nothing per-frame; anything
 * transient (particles, damage numbers, decals, hitboxes) comes from a pool.
 *
 * Overflow recycles the oldest live item rather than growing or dropping the
 * request — a burst of 200 impacts should look slightly thinner, never hitch
 * from a mid-combat allocation and never silently stop emitting.
 */
export class Pool {
  constructor(factory, capacity, { reset, onRecycle } = {}) {
    this.items = new Array(capacity);
    this.active = [];
    this.free = [];
    this.reset = reset;
    this.onRecycle = onRecycle;
    for (let i = 0; i < capacity; i++) {
      const it = factory(i);
      it.__poolIndex = i;
      it.__live = false;
      this.items[i] = it;
      this.free.push(it);
    }
  }

  get capacity() { return this.items.length; }
  get liveCount() { return this.active.length; }

  acquire() {
    let it = this.free.pop();
    if (!it) {
      it = this.active.shift();          // oldest live item
      this.onRecycle?.(it);
      it.__live = false;
    }
    it.__live = true;
    this.reset?.(it);
    this.active.push(it);
    return it;
  }

  release(it) {
    if (!it.__live) return;
    const i = this.active.indexOf(it);
    if (i >= 0) this.active.splice(i, 1);
    it.__live = false;
    this.free.push(it);
  }

  /**
   * Iterate live items, releasing any for which `fn` returns false. Safe against
   * mutation because it walks backwards over the live array.
   */
  sweep(fn) {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const it = this.active[i];
      if (fn(it) === false) {
        this.active.splice(i, 1);
        it.__live = false;
        this.free.push(it);
      }
    }
  }

  releaseAll() {
    for (let i = this.active.length - 1; i >= 0; i--) {
      const it = this.active[i];
      it.__live = false;
      this.free.push(it);
    }
    this.active.length = 0;
  }
}

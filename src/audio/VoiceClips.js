/**
 * Sample playback for the recorded voice clips.
 *
 * Everything else in this subsystem is synthesised, so this is the one place
 * that touches files. It stays deliberately separate from SoundBank/Synth: those
 * build voices from oscillators and never await anything, whereas these have to
 * survive a fetch and a decode that may not finish before the first kill.
 *
 * Clips are pre-trimmed by tools/prepare-audio.sh to exactly the segments the
 * game plays, so there is no offset arithmetic here — see that script for why
 * the cut happens at build time rather than in start(offset).
 */

const CLIPS = {
  // whengetkilled.mp3, from 11s (26.9s)
  player_death: { url: 'audio/player_death.mp3', gain: 1.0, retrigger: 'ignore' },
  // whenkillmonster.mp3, first 3s
  monster_kill: { url: 'audio/monster_kill.mp3', gain: 0.85, retrigger: 'restart', minGap: 0.13 },
};

export class VoiceClips {
  #ac;
  #out;
  #buffers = new Map();
  #live = new Map();      // id -> { src, gain, startedAt }
  #ready = false;

  constructor(ac, destination) {
    this.#ac = ac;
    this.#out = destination;
  }

  get ready() { return this.#ready; }

  /**
   * Fire-and-forget. A failed clip must never stop the game booting or break
   * the synthesised audio around it, so every error is swallowed to a warning.
   */
  async load() {
    const jobs = Object.entries(CLIPS).map(async ([id, spec]) => {
      try {
        const res = await fetch(spec.url);
        if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
        const bytes = await res.arrayBuffer();
        // decodeAudioData is callback-style on older Safari; the promise form is
        // fine everywhere we target, but guard anyway.
        const buf = await this.#ac.decodeAudioData(bytes);
        this.#buffers.set(id, buf);
      } catch (err) {
        console.warn(`[audio] voice clip "${id}" unavailable:`, err.message);
      }
    });
    await Promise.all(jobs);
    this.#ready = this.#buffers.size > 0;
    return this;
  }

  play(id, { gain = 1, pitch = 1 } = {}) {
    const buf = this.#buffers.get(id);
    const spec = CLIPS[id];
    if (!buf || !spec || !this.#ac || this.#ac.state === 'closed') return false;

    const now = this.#ac.currentTime;
    const live = this.#live.get(id);

    if (live) {
      // Several monsters can die on the same frame (one heavy swing through a
      // pack). Without this, each death stacks another full copy and the mix
      // turns to mush; the newest kill is the one worth hearing.
      if (spec.retrigger === 'ignore') return false;
      if (spec.minGap && now - live.startedAt < spec.minGap) return false;
      this.#fadeOutAndStop(live, 0.04);
    }

    const src = this.#ac.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = pitch;

    const g = this.#ac.createGain();
    g.gain.value = (spec.gain ?? 1) * gain;
    src.connect(g).connect(this.#out);

    const entry = { src, gain: g, startedAt: now };
    src.onended = () => { if (this.#live.get(id) === entry) this.#live.delete(id); };
    this.#live.set(id, entry);
    src.start();
    return true;
  }

  #fadeOutAndStop(entry, seconds) {
    const t = this.#ac.currentTime;
    try {
      entry.gain.gain.cancelScheduledValues(t);
      entry.gain.gain.setValueAtTime(entry.gain.gain.value, t);
      entry.gain.gain.linearRampToValueAtTime(0.0001, t + seconds);
      entry.src.stop(t + seconds);
    } catch { /* already stopped */ }
  }

  /** Stop one clip, or all of them when called with no id. */
  stop(id, fade = 0.12) {
    if (id) {
      const live = this.#live.get(id);
      if (live) { this.#fadeOutAndStop(live, fade); this.#live.delete(id); }
      return;
    }
    for (const [k, live] of this.#live) { this.#fadeOutAndStop(live, fade); this.#live.delete(k); }
  }

  /** Diagnostics for the capture harness and the F3 overlay. */
  stats() {
    const clips = {};
    for (const [id, b] of this.#buffers) {
      clips[id] = { duration: +b.duration.toFixed(3), channels: b.numberOfChannels, rate: b.sampleRate };
    }
    return { ready: this.#ready, loaded: this.#buffers.size, live: [...this.#live.keys()], clips };
  }

  dispose() { this.stop(null, 0.01); this.#buffers.clear(); }
}

import * as THREE from 'three';
import { TRAIL_VERT, TRAIL_FRAG } from './shaders.js';
import { VFX } from './vfxConfig.js';

const _tip = new THREE.Vector3();
const _grip = new THREE.Vector3();
const _lerpTip = new THREE.Vector3();
const _lerpGrip = new THREE.Vector3();
const _box = new THREE.Box3();
const _local = new THREE.Vector3();
const _mat = new THREE.Matrix4();

/**
 * Minimum tip travel, in metres, before a new pair of samples is captured.
 *
 * A ribbon is a record of *motion*, and a stationary tip has none to record —
 * but the capture used to be unconditional, once per frame, forever. The frame
 * that exposes what that costs is a kill: the killing blow fires a run of
 * hitstops, which scales `clock.timeScale` towards zero, which freezes the
 * pose. The stick stops dead and the strip goes on pushing two samples every
 * frame into the same few millimetres of space.
 *
 * A dozen coincident quads on an *additive* material is not a slightly brighter
 * ribbon. Captured against a real staged kill, it was a hard-edged, fully
 * saturated white chevron hanging behind the player with visible straight
 * facets and no internal gradient at all — bright enough to erase the gibs it
 * was sitting on top of, and the single ugliest thing in the frame.
 *
 * 8mm is two orders of magnitude below a real swing frame (a swing moves the
 * tip 0.3–0.7m per frame) and comfortably above pose jitter on a frozen stick.
 */
const MIN_STEP = 0.008;

/**
 * The ribbon left behind by the stick tip.
 *
 * Structure is a fixed strip of `samples` quads whose vertices are rewritten
 * every frame from a ring buffer of captured (grip, tip) pairs. Nothing is
 * allocated after construction and the index buffer never changes.
 *
 * Two things here matter more than they look:
 *
 *  - **Two samples per frame.** A heavy swing sweeps ~140° in four frames; one
 *    sample per frame turns the ribbon into a visible fan of straight chords.
 *    Capturing an interpolated midpoint as well doubles the arc resolution for
 *    the price of one extra vec3 lerp.
 *  - **Thinning by sliding the inner vertex toward the tip**, not by scaling the
 *    whole quad. The outer edge stays exactly on the path the tip travelled, so
 *    the leading edge reads as a cut rather than a shrinking noodle.
 */
export class SwingTrail {
  constructor(scene) {
    const n = VFX.trail.samples;
    this.n = n;

    this.gripBuf = new Float32Array(n * 3);
    this.tipBuf = new Float32Array(n * 3);
    this.timeBuf = new Float32Array(n);
    // How fast the tip was moving when each sample was captured. A ribbon of
    // constant width is the tell that a trail is a decal stuck to a bone rather
    // than a record of motion: the wind-up and the recovery are slow, and the
    // ribbon has to thin out there or the whole swing reads as one flat sweep.
    this.speedBuf = new Float32Array(n);
    this.head = 0;
    this.count = 0;

    // Live tip state, published for the swing wisps in VFXSystem.
    this.tipSpeed = 0;
    this.tipWorld = new THREE.Vector3();
    this.hasTip = false;

    this.emitting = false;
    this.strength = 0;        // 0..1 master fade, ramps down when the swing ends
    this.targetStrength = 0;
    this.hasLast = false;

    const positions = new Float32Array(n * 2 * 3);
    const uvs = new Float32Array(n * 2 * 2);
    const alphas = new Float32Array(n * 2);
    const index = new Uint16Array((n - 1) * 6);

    for (let j = 0; j < n; j++) {
      const u = j / (n - 1);
      uvs[j * 4 + 0] = u; uvs[j * 4 + 1] = 0;   // inner (grip side)
      uvs[j * 4 + 2] = u; uvs[j * 4 + 3] = 1;   // outer (tip side)
    }
    for (let j = 0; j < n - 1; j++) {
      const a = j * 2, b = j * 2 + 1, c = (j + 1) * 2, d = (j + 1) * 2 + 1;
      const o = j * 6;
      index[o] = a; index[o + 1] = b; index[o + 2] = c;
      index[o + 3] = b; index[o + 4] = d; index[o + 5] = c;
    }

    this.posAttr = new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr = new THREE.BufferAttribute(alphas, 1).setUsage(THREE.DynamicDrawUsage);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('aUv', new THREE.BufferAttribute(uvs, 2));
    geo.setAttribute('aAlpha', this.alphaAttr);
    geo.setIndex(new THREE.BufferAttribute(index, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uColorA: { value: new THREE.Color(VFX.palette.trailA) },
        uColorB: { value: new THREE.Color(VFX.palette.trailB) },
        uColorLead: { value: new THREE.Color(VFX.palette.trailLead) },
        uIntensity: { value: VFX.intensity.trail },
      },
      vertexShader: TRAIL_VERT,
      fragmentShader: TRAIL_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
    });

    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'vfx:swingTrail';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 3;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.visible = false;
    scene.add(this.mesh);

    this.tipLocal = null;      // cached once the stick geometry is measurable
    this.tipSource = null;
    this.lastGrip = new THREE.Vector3();
    this.lastTip = new THREE.Vector3();
  }

  /** heavy swings get a hotter, wider ribbon */
  begin(heavy) {
    this.emitting = true;
    this.targetStrength = 1;
    this.heavy = !!heavy;
    // Start clean. Without this the first segment of a new swing is a chord
    // drawn from wherever the stick was resting to wherever the wind-up put it,
    // which is a bright bar across the character on frame one.
    this.count = 0;
    this.hasLast = false;
    this.material.uniforms.uIntensity.value =
      VFX.intensity.trail * (heavy ? VFX.intensity.trailHeavy : 1);
  }

  end() {
    this.emitting = false;
    this.targetStrength = 0;
  }

  /**
   * Find the stick's tip in its own local space, once. Order of preference:
   * an explicit marker the combat rig exposes, then a named child, then the
   * measured bounding box along the stick's dominant local axis.
   */
  #resolveTip(stick) {
    if (this.tipSource === stick && this.tipLocal) return true;

    stick.updateWorldMatrix(true, true);
    const invStick = _mat.copy(stick.matrixWorld).invert();

    const marker = stick.userData?.tip ?? stick.getObjectByName?.('tip') ?? null;
    if (marker && marker.isObject3D) {
      _local.setFromMatrixPosition(marker.matrixWorld).applyMatrix4(invStick);
      this.tipLocal = _local.clone();
      this.tipSource = stick;
      return true;
    }

    // Measure the stick in *its own* local frame. The offset has to be
    // orientation-independent or the ribbon detaches the moment the hand bone
    // rotates.
    _box.makeEmpty();
    let measured = false;
    stick.traverse((o) => {
      const geo = o.geometry;
      if (!geo) return;
      if (!geo.boundingBox) geo.computeBoundingBox();
      const bb = geo.boundingBox;
      if (!bb || bb.isEmpty()) return;
      for (let c = 0; c < 8; c++) {
        _local.set(
          c & 1 ? bb.max.x : bb.min.x,
          c & 2 ? bb.max.y : bb.min.y,
          c & 4 ? bb.max.z : bb.min.z
        );
        _local.applyMatrix4(o.matrixWorld).applyMatrix4(invStick);
        _box.expandByPoint(_local);
      }
      measured = true;
    });
    if (!measured) return false;

    // The tip is the far end of whichever local axis the stick is longest on.
    _box.getSize(_local);
    const ax = _local.x, ay = _local.y, az = _local.z;
    if (ay >= ax && ay >= az) {
      this.tipLocal = new THREE.Vector3(0, Math.abs(_box.max.y) >= Math.abs(_box.min.y) ? _box.max.y : _box.min.y, 0);
    } else if (az >= ax) {
      this.tipLocal = new THREE.Vector3(0, 0, Math.abs(_box.max.z) >= Math.abs(_box.min.z) ? _box.max.z : _box.min.z);
    } else {
      this.tipLocal = new THREE.Vector3(Math.abs(_box.max.x) >= Math.abs(_box.min.x) ? _box.max.x : _box.min.x, 0, 0);
    }
    this.tipSource = stick;
    return true;
  }

  /** World-space tip position, or null if the stick isn't usable yet. */
  sampleTip(stick, out) {
    if (!stick) return null;
    if (!this.#resolveTip(stick)) return null;
    stick.updateWorldMatrix(true, false);
    out.copy(this.tipLocal).applyMatrix4(stick.matrixWorld);
    // A non-finite bone transform anywhere upstream would otherwise be written
    // straight into the strip's position buffer. The ribbon is additive and
    // feeds the HDR target bloom blurs, so one NaN vertex does not produce a
    // local artefact — it blacks out the frame. Refuse the sample instead.
    if (!Number.isFinite(out.x) || !Number.isFinite(out.y) || !Number.isFinite(out.z)) return null;
    return out;
  }

  #push(gx, gy, gz, tx, ty, tz, now, speed) {
    const o = this.head * 3;
    this.gripBuf[o] = gx; this.gripBuf[o + 1] = gy; this.gripBuf[o + 2] = gz;
    this.tipBuf[o] = tx; this.tipBuf[o + 1] = ty; this.tipBuf[o + 2] = tz;
    this.timeBuf[this.head] = now;
    this.speedBuf[this.head] = speed;
    this.head = (this.head + 1) % this.n;
    if (this.count < this.n) this.count++;
  }

  /**
   * Capture this frame's stick pose and rebuild the strip. Call from lateUpdate
   * so the hand bone has already been posed by anim.
   */
  update(dt, now, stick) {
    // Ramp up almost instantly, let go slowly. The ribbon's real fade is the
    // per-sample age curve below; killing `strength` fast on top of that made
    // the whole arc vanish two frames after the swing ended, which is exactly
    // the moment a player is looking at it.
    this.strength += (this.targetStrength - this.strength) * Math.min(1, dt * (this.emitting ? 30 : 4.5));

    this.hasTip = false;

    if (this.emitting && stick && this.sampleTip(stick, _tip)) {
      stick.getWorldPosition(_grip);

      // Tip speed in m/s. Guarded against a zero dt on the frame a swing starts.
      const step = this.hasLast ? _tip.distanceTo(this.lastTip) : 0;
      const speed = this.hasLast && dt > 1e-5 ? step / dt : 0;

      /* Discontinuity guard.
       *
       * The pose layer does not always move the stick continuously: on the frame
       * an attack takes over from idle, and again when a combo step swaps arcs,
       * the tip can jump the better part of two metres between frames. Measured
       * as a speed that is 130 m/s — ten times anything a swing produces — and
       * the ribbon happily drew a quad spanning the jump, i.e. a bright bar
       * slicing through the character.
       *
       * The threshold has to be generous. The authored arcs genuinely move the
       * tip 0.4–0.7m in a single frame at the peak of a heavy swing, and an
       * earlier, tighter version of this guard tripped three or four times per
       * swing — which reset the ribbon to nothing every time and left the arc
       * permanently invisible. Measured teleports are ~2.2m; real swing frames
       * top out around 0.7m. 1.1m plus a frame-rate allowance sits cleanly
       * between the two. */
      if (this.hasLast && step > 1.1 + 30 * dt) {
        this.count = 0;
        this.hasLast = false;      // next frame re-seeds from the new position
        this.tipSpeed = 0;         // …and the wisps must not fire on a teleport
        this.tipWorld.copy(_tip);
        this.hasTip = true;
        this.mesh.visible = false;
        return;
      }

      this.tipSpeed = speed;
      this.tipWorld.copy(_tip);
      this.hasTip = true;

      // A tip that has not meaningfully moved contributes no arc — capturing it
      // anyway just stacks coincident additive quads (see MIN_STEP). Note the
      // live tip state above is still published: the wisps and the crescent
      // must keep seeing the truth even on a frame the ribbon declines.
      if (this.hasLast && step < MIN_STEP) {
        this.#rebuild(now);
        return;
      }

      if (this.hasLast) {
        // Midpoint first, then the real sample: the ring buffer stays in strict
        // time order and the arc gets twice the angular resolution.
        _lerpGrip.copy(this.lastGrip).lerp(_grip, 0.5);
        _lerpTip.copy(this.lastTip).lerp(_tip, 0.5);
        this.#push(
          _lerpGrip.x, _lerpGrip.y, _lerpGrip.z,
          _lerpTip.x, _lerpTip.y, _lerpTip.z,
          now - dt * 0.5, speed
        );
      }

      this.#push(_grip.x, _grip.y, _grip.z, _tip.x, _tip.y, _tip.z, now, speed);
      this.lastGrip.copy(_grip);
      this.lastTip.copy(_tip);
      this.hasLast = true;
    } else if (!this.emitting) {
      this.hasLast = false;
      this.tipSpeed = 0;
    }

    this.#rebuild(now);
  }

  /** Re-lay the strip over the ring buffer and refresh the age fades. */
  #rebuild(now) {
    const cfg = VFX.trail;
    if (this.count === 0) { this.mesh.visible = false; return; }

    const pos = this.posAttr.array;
    const alpha = this.alphaAttr.array;
    const n = this.n;
    let anyVisible = false;

    // Walk newest -> oldest so strip index 0 is always the leading edge.
    for (let j = 0; j < n; j++) {
      const v = j * 6;
      const va = j * 2;

      if (j >= this.count) {
        // Collapse unused slots onto the newest sample so no stray triangle
        // stretches back to the origin.
        const src = ((this.head - 1) % n + n) % n;
        const so = src * 3;
        pos[v] = pos[v + 3] = this.tipBuf[so];
        pos[v + 1] = pos[v + 4] = this.tipBuf[so + 1];
        pos[v + 2] = pos[v + 5] = this.tipBuf[so + 2];
        alpha[va] = alpha[va + 1] = 0;
        continue;
      }

      const src = ((this.head - 1 - j) % n + n) % n;
      const so = src * 3;
      const age = now - this.timeBuf[src];
      const t = age / cfg.life;

      const gx = this.gripBuf[so], gy = this.gripBuf[so + 1], gz = this.gripBuf[so + 2];
      const tx = this.tipBuf[so], ty = this.tipBuf[so + 1], tz = this.tipBuf[so + 2];

      if (t >= 1 || t < 0) {
        pos[v] = pos[v + 3] = tx;
        pos[v + 1] = pos[v + 4] = ty;
        pos[v + 2] = pos[v + 5] = tz;
        alpha[va] = alpha[va + 1] = 0;
        continue;
      }

      // Speed gate: a few m/s of tip speed is a lazy reposition, 13+ is the
      // middle of a swing. Below the floor the ribbon is a thread, which is what
      // makes the fast part of the arc read as fast.
      const sp = Math.min(1, Math.max(0,
        (this.speedBuf[src] - cfg.speedMin) / (cfg.speedFull - cfg.speedMin)));
      // Floor raised from 0.30: at a third width the ribbon was a thread for
      // most of the arc, and a swing you can only see on its single fastest
      // frame does not read as a swing at all.
      const gate = 0.46 + 0.54 * sp;

      // Width taper: cubic so the ribbon holds its body near the tip and then
      // whips thin, instead of shrinking linearly like a rubber band. `innerFrac`
      // caps the widest the band ever gets, measured back from the tip.
      const w = (cfg.minWidth + (1 - cfg.minWidth) * Math.pow(1 - t, 3))
        * cfg.innerFrac * gate;
      const ix = tx + (gx - tx) * w;
      const iy = ty + (gy - ty) * w;
      const iz = tz + (gz - tz) * w;

      pos[v] = ix; pos[v + 1] = iy; pos[v + 2] = iz;
      pos[v + 3] = tx; pos[v + 4] = ty; pos[v + 5] = tz;

      // Speed weighting on alpha, not just on width.
      //
      // At the old floor of 0.52 a *stationary* sample still drew at half
      // strength, so the wind-up and the recovery — the two slow ends of every
      // swing — were laid down at half opacity on top of the fast middle they
      // arc back across. Additive, so "on top of" means "added to": the two
      // halves of an out-and-back arc summed to a saturated slab wherever they
      // overlapped in screen space, which on a heavy swing is most of them.
      //
      // Measured tip speed saturates `sp` to 1 through the whole fast part of
      // the sweep (peaks are 20–90 m/s against a speedFull of 18), so dropping
      // the floor to 0.22 costs the visible arc nothing and takes 60% of the
      // brightness out of exactly the samples that were never meant to read.
      const a = (1 - t) * (1 - t) * this.strength * (0.22 + 0.78 * sp);
      alpha[va] = alpha[va + 1] = a;
      if (a > 0.002) anyVisible = true;
    }

    this.posAttr.needsUpdate = true;
    this.alphaAttr.needsUpdate = true;
    this.mesh.visible = anyVisible;

    if (!anyVisible && !this.emitting) this.count = 0;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
    this.mesh.parent?.remove(this.mesh);
  }
}

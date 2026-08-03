import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';

import { MaterialLibrary } from './MaterialLibrary.js';
import { SkyDome } from './SkyDome.js';
import { LightRig } from './LightRig.js';
import { GradeShader } from './GradeShader.js';
import { AOPass } from './AOPass.js';
import { Mood } from './Mood.js';
import { QUALITY_TIERS, detectTier } from './quality.js';
import { AMBIENT, AO, BLOOM, FOG, GRADE } from './look.js';
import { EV } from '../core/events.js';

/**
 * Rendering. Inits before everything else because it creates the WebGLRenderer
 * that asset loading and every other subsystem depends on.
 *
 * Owns: the renderer, the shared stylized material system, the sky and its
 * derived environment map, the lighting rig, and the post stack. Nothing
 * outside this directory may call renderer.render().
 *
 * Frame path:  scene -> RenderPass (linear HDR) -> UnrealBloomPass -> Grade -> screen
 */
export class RenderSystem {
  static name = 'render';

  renderer = null;
  composer = null;
  renderPass = null;
  bloomPass = null;
  gradePass = null;
  materials = new MaterialLibrary();
  sky = null;
  lights = null;
  envRT = null;
  quality = 'high';

  #ctx = null;
  #width = 1;
  #height = 1;
  #pixelRatio = 1;
  #time = 0;
  #punch = 0;          // decaying impact-flash amount driving the grade
  #punchDecay = 0;
  #unsubs = [];
  #focus = new THREE.Vector3();
  #onContextLost = null;
  #baseGrain = GRADE.grain;
  #bloomScale = 1;
  #applied = false;
  // Quality-tier multipliers. The mood system owns the *authored* value of each
  // of these; the tier only ever scales it, so the two can never fight over who
  // wrote last.
  #qBloom = 1;
  #qEnv = 1;
  #qAO = 1;
  #look = null;        // the mood's live interpolated values
  #lookSwell = 0;
  // THE most dangerous number in the renderer. The sky probe lights every
  // surface from every direction at once, so it has no shaping power at all —
  // it only ever flattens and tints. At 0.8 (the previous value) it out-lit
  // the key on any surface that wasn't facing the sun, which meant the arena
  // floor, the flagstones and the hard hat all took their colour from a blue
  // dome and the game read as night. See look.js rule 1.
  #baseEnvIntensity = AMBIENT.env;

  async init(ctx) {
    this.#ctx = ctx;
    const cfg = ctx.config;

    this.renderer = new THREE.WebGLRenderer({
      canvas: ctx.canvas,
      antialias: true,
      alpha: false,
      stencil: false,
      depth: true,
      powerPreference: 'high-performance',
      // The composer reads the scene from its own target, so the default
      // framebuffer never needs to be preserved between frames.
      preserveDrawingBuffer: false,
    });

    THREE.ColorManagement.enabled = true;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Only meaningful for anything drawn straight to the canvas; the scene
    // itself renders into a HalfFloat target, where three deliberately skips
    // tone mapping, and GradeShader does the ACES fit at the end of the post
    // stack instead. Kept consistent so the two paths can never disagree.
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = GRADE.exposure;
    this.renderer.shadowMap.enabled = true;
    // r185 deprecated PCFSoftShadowMap and silently downgrades it to PCFShadowMap
    // (with a console warning every boot). PCF is now a noise-rotated 5-tap Vogel
    // disk, so softness comes from light.shadow.radius instead of the map type.
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.info.autoReset = true;

    this.#width = globalThis.innerWidth || 1920;
    this.#height = globalThis.innerHeight || 1080;
    this.#pixelRatio = Math.min(globalThis.devicePixelRatio || 1, cfg.render.maxPixelRatio);
    this.renderer.setPixelRatio(this.#pixelRatio);
    // updateStyle = false: the canvas is sized by CSS at 100%, and letting
    // three write inline pixel sizes fights that on every resize.
    this.renderer.setSize(this.#width, this.#height, false);

    // A lost context normally kills the page silently; preventDefault at least
    // lets the browser restore it, and the log makes the failure legible.
    this.#onContextLost = (e) => {
      e.preventDefault();
      console.warn('[render] WebGL context lost');
    };
    ctx.canvas.addEventListener('webglcontextlost', this.#onContextLost, false);

    this.#buildWorldLook(ctx);
    this.#buildComposer(ctx);
    this.#bindEvents(ctx);

    // Wave 1 is the authored baseline, snapped in with no transition so the
    // first frame is already correct rather than fading in from nothing.
    this.mood = new Mood();
    this.mood.set(1);
    this.mood.update(0, this);

    this.setQuality(cfg.render.quality === 'auto' ? detectTier() : cfg.render.quality);
    return this;
  }

  /**
   * A depth attachment the AO pass can sample. DEPTH_COMPONENT24 (UnsignedInt)
   * rather than float: it is the format three picks for the multisampled depth
   * renderbuffer too, so the MSAA resolve is a straight blit with no conversion.
   */
  static #makeDepthTexture(w, h) {
    const d = new THREE.DepthTexture(w, h);
    d.type = THREE.UnsignedIntType;
    d.format = THREE.DepthFormat;
    d.minFilter = THREE.NearestFilter;
    d.magFilter = THREE.NearestFilter;
    d.generateMipmaps = false;
    d.name = 'sceneDepth';
    return d;
  }

  // ---------------------------------------------------------------------------
  // scene look
  // ---------------------------------------------------------------------------

  #buildWorldLook(ctx) {
    const { scene } = ctx;

    this.sky = new SkyDome();
    scene.add(this.sky.mesh);

    // Bake the visible sky into a prefiltered environment. Every stylized
    // material gets its ambient and its reflections from this, which is why the
    // world holds together without a single HDR download.
    this.envRT = this.sky.buildEnvironment(this.renderer);
    scene.environment = this.envRT.texture;
    scene.environmentIntensity = this.#baseEnvIntensity;
    this.materials.environment = this.envRT.texture;

    // Fog tinted to the sky horizon so distance dissolves into the sky instead
    // of into three's default blue-grey. Exp2 keeps the near field crisp.
    // Warm, and thinner than it was: at 0.0105 with a cyan horizon colour the
    // haze was eating a third of the arena and painting the far grass pale blue.
    scene.fog = new THREE.FogExp2(new THREE.Color(FOG.color), FOG.density);

    this.lights = new LightRig(scene, ctx.config);
    this.lights.setSunDirection(this.sky.sunDir);
    this.materials.rimWorldDir.copy(this.lights.rimDir);
  }

  #buildComposer(ctx) {
    const cfg = ctx.config.render;
    const pr = this.#pixelRatio;

    // HalfFloat throughout: bloom thresholding on an 8-bit LDR buffer clips
    // every highlight to 1.0 first and the bloom loses all its shape.
    // Sized in CSS pixels here because the composer re-scales by its own pixel
    // ratio immediately below; passing device pixels would square the factor.
    const target = new THREE.WebGLRenderTarget(this.#width, this.#height, {
      type: THREE.HalfFloatType,
      // Real MSAA on the scene pass. A post-process AA would have to run after
      // bloom and would smear the bloom along with the edges; the quality tiers
      // drop this to 2x/off rather than replacing it.
      samples: 4,
      depthBuffer: true,
      stencilBuffer: false,
    });
    target.texture.name = 'sceneHDR';
    // The AO pass needs the scene's depth. Attaching a DepthTexture to the
    // composer's own target means the scene pass that already runs fills it —
    // no depth prepass, no second traversal of the scene graph. With samples>0
    // three resolves depth inside the same blit it performs for colour.
    target.depthTexture = RenderSystem.#makeDepthTexture(this.#width, this.#height);

    this.composer = new EffectComposer(this.renderer, target);
    // EffectComposer clones the target for its second buffer, and Texture.copy
    // shares the *Source* — which means the clone would resolve into the same
    // GL depth texture and the two buffers would clobber each other's depth.
    // Replace it with an independent one before anything is allocated.
    this.composer.renderTarget2.depthTexture =
      RenderSystem.#makeDepthTexture(this.#width, this.#height);
    this.composer.setPixelRatio(pr);

    this.renderPass = new RenderPass(ctx.scene, ctx.camera);
    this.composer.addPass(this.renderPass);

    // Contact darkening. This pass only *produces* the occlusion buffer; the
    // grade multiplies it in at the end of the chain, so the pass neither reads
    // nor writes the composer's colour targets and does not swap them.
    this.aoPass = new AOPass(ctx.camera);
    this.composer.addPass(this.aoPass);

    // Threshold above 1.0 is the whole trick. Bloom runs on the linear HDR
    // scene, where a sunlit cream hard hat peaks around 1.2 and the sun disc
    // sits at 4.6. The old 0.72 threshold meant every ordinary lit surface
    // crossed the line, so the hat wore a halo and the frame lost contrast.
    // At 1.05 only genuinely hot things — the sun, the torches, additive VFX
    // — bloom, which is what "generous bloom" is supposed to mean.
    // cfg.render bloom values are treated as the engine's defaults; look.js is
    // the art direction and wins.
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(this.#width * pr, this.#height * pr),
      BLOOM.strength,
      BLOOM.radius,
      BLOOM.threshold
    );
    this.composer.addPass(this.bloomPass);

    // Bloom must run before the grade: bloom belongs in linear HDR where a
    // 12.0 sun and a 1.2 sword glint are genuinely different, and the grade
    // must be the last thing that touches the frame before it hits the screen.
    this.gradePass = new ShaderPass(GradeShader);
    this.gradePass.renderToScreen = true;
    this.gradePass.uniforms.uExposure.value = GRADE.exposure;
    this.gradePass.uniforms.tAO.value = this.aoPass.texture;
    this.composer.addPass(this.gradePass);

    this.#baseGrain = this.gradePass.uniforms.uGrain.value;
    this.resize(this.#width, this.#height);
  }

  #bindEvents(ctx) {
    // A hit brightens and slightly over-saturates the frame for ~90ms. Paired
    // with combat's hitstop and camera shake it is the third leg of impact —
    // cheap here, and impossible to fake in the camera or the VFX.
    this.#unsubs.push(ctx.events.on(EV.HIT, (p) => this.#addPunch(p?.heavy ? 0.75 : 0.4)));
    this.#unsubs.push(ctx.events.on(EV.KILL, () => this.#addPunch(1.0)));
    this.#unsubs.push(ctx.events.on(EV.PLAYER_DAMAGED, () => this.#addPunch(0.9)));
    // The whole afternoon moves one notch per wave. See Mood.js.
    this.#unsubs.push(ctx.events.on(EV.WAVE_START, (p) => this.mood?.goto(p?.wave ?? 1)));
  }

  /**
   * Push one frame of the mood system's interpolated look into the live rig.
   * Called by Mood.update, and again whenever a quality tier changes so the
   * tier multipliers and the authored values can never disagree.
   */
  apply(look, sunDir, swell) {
    this.#look = look;
    this.#lookSwell = swell;

    const { key, rim, hemi } = this.lights;
    key.color.copy(look.key);
    // The wave-start beat pushes the key ~8% for a moment. Small, but it lands
    // on the same frame as the banner and reads as the light acknowledging it.
    key.intensity = look.keyI * (1 + swell * 0.08);
    rim.color.copy(look.rim);
    rim.intensity = look.rimI;
    hemi.color.copy(look.hemiSky);
    hemi.groundColor.copy(look.hemiGround);
    hemi.intensity = look.hemiI;
    this.lights.setSunDirection(sunDir);

    const su = this.sky.uniforms;
    su.uTop.value.copy(look.skyTop);
    su.uMid.value.copy(look.skyMid);
    su.uHorizon.value.copy(look.skyHorizon);
    su.uGround.value.copy(look.skyGround);
    su.uSunDir.value.copy(sunDir);
    su.uSunIntensity.value = look.skySunI;
    su.uCloudAmount.value = look.cloud;

    const fog = this.#ctx?.scene?.fog;
    if (fog) {
      fog.color.copy(look.fog);
      fog.density = look.fogD;
    }
    if (this.#ctx?.scene) this.#ctx.scene.environmentIntensity = look.envI * this.#qEnv;

    const g = this.gradePass.uniforms;
    g.uExposure.value = look.exposure * (1 + swell * 0.10);
    g.uSaturation.value = look.saturation;
    g.uContrast.value = look.contrast;
    g.uSplit.value = look.split;
    g.uShadowTint.value.copy(look.shadowTint);
    g.uHighlightTint.value.copy(look.highlightTint);
    g.uVignette.value = look.vignette;

    this.bloomPass.strength = look.bloom * this.#qBloom * (1 + swell * 0.30);
    g.uAO.value = this.aoPass?.enabled ? look.ao * this.#qAO : 0;
  }

  /** Show the raw occlusion buffer instead of the graded frame. Tuning only. */
  setAODebug(on) {
    if (this.gradePass) this.gradePass.uniforms.uAODebug.value = on ? 1 : 0;
  }

  /** Re-push the current mood after a tier change. */
  #reapply() {
    if (this.#look && this.lights) this.apply(this.#look, this.mood.sunDir, this.#lookSwell);
  }

  #addPunch(amount) {
    this.#punch = Math.min(1.2, this.#punch + amount);
    this.#punchDecay = amount > 0.7 ? 7.5 : 11.0;   // heavier hits ring out longer
  }

  // ---------------------------------------------------------------------------
  // public API for other subsystems
  // ---------------------------------------------------------------------------

  /** @see MaterialLibrary.makeMaterial — the only sanctioned material factory. */
  makeMaterial(options) { return this.materials.makeMaterial(options); }

  /** The player's graded, ORM-mapped skin material. */
  makeCharacterMaterial(options) {
    return this.materials.makeCharacterMaterial(this.#ctx?.assets, options);
  }

  /** Additive/unlit surfaces for VFX. */
  makeUnlitMaterial(options) { return this.materials.makeUnlitMaterial(options); }

  /** Prefiltered sky environment, for anything that wants to sample it directly. */
  get environmentMap() { return this.envRT?.texture ?? null; }

  /**
   * Called by `perf`. Tiers: 'low' | 'medium' | 'high'.
   * Safe to call every frame — repeated calls with the same tier are a no-op.
   */
  setQuality(tier) {
    const t = QUALITY_TIERS[tier] ? tier : 'high';
    if (t === this.quality && this.#applied) return;
    this.quality = t;
    this.#applied = true;

    const q = QUALITY_TIERS[t];
    const cfg = this.#ctx?.config?.render;

    const maxPR = cfg?.maxPixelRatio ?? 2;
    this.#pixelRatio = Math.min(globalThis.devicePixelRatio || 1, q.pixelRatio ?? maxPR, maxPR);
    this.#bloomScale = q.bloomScale;

    this.lights?.setShadowsEnabled(q.shadows);
    this.lights?.setShadowMapSize(q.shadowMapSize ?? cfg?.shadowMapSize ?? 2048);
    this.materials.setEnvIntensity(q.envIntensity);

    this.#qEnv = q.envIntensity;
    this.#qBloom = q.bloomStrength;
    this.#qAO = q.aoIntensity ?? 1;

    // MSAA level. Changing `samples` only takes effect once the target's GPU
    // side is released, and resize() below rebuilds it.
    for (const rt of [this.composer?.renderTarget1, this.composer?.renderTarget2]) {
      if (rt && rt.samples !== q.samples) {
        rt.samples = q.samples;
        rt.dispose();
      }
    }

    if (this.aoPass) {
      this.aoPass.enabled = q.ao !== false;
      this.aoPass.setScale(q.aoScale ?? AO.scale);
      // With AO off nothing reads the depth texture, so skip the MSAA depth
      // resolve blit as well — that is the only reason the attachment costs
      // anything on the tier that can least afford it.
      for (const rt of [this.composer?.renderTarget1, this.composer?.renderTarget2]) {
        if (rt) rt.resolveDepthBuffer = this.aoPass.enabled;
      }
    }

    // Bloom strength, env intensity and AO strength are all authored by the
    // mood and only scaled here, so one re-push settles every one of them.
    this.#reapply();

    if (this.gradePass) {
      this.gradePass.uniforms.uGrain.value = this.#baseGrain * q.grain;
      const wantAberration = q.aberration;
      const hasAberration = this.gradePass.material.defines.USE_ABERRATION !== undefined;
      if (wantAberration !== hasAberration) {
        if (wantAberration) this.gradePass.material.defines.USE_ABERRATION = '';
        else delete this.gradePass.material.defines.USE_ABERRATION;
        this.gradePass.material.needsUpdate = true;
      }
    }

    // Pixel ratio and bloom scale both change real GPU allocations, so a tier
    // switch is not complete until the targets have been rebuilt.
    this.resize(this.#width, this.#height);
  }

  getQuality() { return this.quality; }

  // ---------------------------------------------------------------------------
  // frame
  // ---------------------------------------------------------------------------

  resize(w, h) {
    if (!this.renderer || w <= 0 || h <= 0) return;
    this.#width = w;
    this.#height = h;

    const pr = this.#pixelRatio;
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h, false);

    this.composer.setPixelRatio(pr);
    this.composer.setSize(w, h);   // rebuilds both HDR targets at the new size

    // composer.setSize just resized bloom to full res; bloom is a blur, so it
    // runs at a fraction of that with no visible loss and a large fill saving.
    const bw = Math.max(2, Math.floor(w * pr * this.#bloomScale));
    const bh = Math.max(2, Math.floor(h * pr * this.#bloomScale));
    this.bloomPass.setSize(bw, bh);

    const u = this.gradePass.uniforms;
    u.uTexel.value.set(1 / (w * pr), 1 / (h * pr));
    u.uAspect.value = w / h;
  }

  render(dt, ctx) {
    // Grain and cloud drift run on unscaled time: freezing them during hitstop
    // makes the freeze look like a dropped frame instead of a punch.
    const step = ctx.clock.unscaledDt || dt;
    this.#time += step;

    this.sky.setTime(this.#time);
    this.sky.follow(ctx.camera);

    // The wave-to-wave crossfade. Unscaled time again — hitstop must not stall
    // the sky, and the transition is 2.6s of pure uniform writes.
    this.mood.update(step, this);

    // Shadow box follows the player when combat exists; falls back to the arena
    // centre on the frames (or builds) where it does not.
    const player = ctx.get('combat')?.player;
    if (player?.pos) this.#focus.copy(player.pos);
    else this.#focus.set(0, 0, 0);
    this.lights.update(this.#focus);

    // The rim term lives in view space, so it needs this frame's inverse view
    // matrix — not the one the renderer built last frame, which would leave the
    // rim lagging a frame behind a fast camera whip. Same work the renderer is
    // about to do, no allocation.
    ctx.camera.updateMatrixWorld();
    ctx.camera.matrixWorldInverse.copy(ctx.camera.matrixWorld).invert();
    this.materials.update(ctx.camera);

    if (this.#punch > 0) {
      this.#punch = Math.max(0, this.#punch - this.#punchDecay * step);
      // Squared falloff: the flash should be gone before the player consciously
      // sees it, leaving only the feeling that the hit had weight.
      this.gradePass.uniforms.uPunch.value = this.#punch * this.#punch;
    }
    this.gradePass.uniforms.uTime.value = this.#time;

    this.composer.render(step);
  }

  dispose() {
    for (const un of this.#unsubs) un();
    this.#unsubs.length = 0;

    if (this.#onContextLost && this.#ctx?.canvas) {
      this.#ctx.canvas.removeEventListener('webglcontextlost', this.#onContextLost);
    }

    this.lights?.dispose();
    this.sky?.dispose();
    this.envRT?.dispose();
    this.materials.dispose();

    this.bloomPass?.dispose?.();
    this.aoPass?.dispose?.();
    this.gradePass?.dispose?.();
    this.composer?.renderTarget1?.depthTexture?.dispose();
    this.composer?.renderTarget2?.depthTexture?.dispose();
    this.renderPass?.dispose?.();
    this.composer?.dispose?.();
    this.renderer?.dispose();
  }
}

/**
 * Quality tiers. `perf` calls RenderSystem.setQuality(tier) when frametime
 * slips; the ordering here is deliberate — the things that cost the most and
 * are noticed the least go first (pixel ratio, then shadow resolution, then
 * bloom resolution, then the screen-space garnish).
 */
export const QUALITY_TIERS = {
  low: {
    pixelRatio: 1.0,
    shadowMapSize: 1024,
    shadows: true,
    bloomScale: 0.4,
    bloomStrength: 0.85,   // a lower-res blur loses energy; give it back
    samples: 0,            // no MSAA: the single biggest cost on integrated GPUs
    aberration: false,
    grain: 0.0,
    envIntensity: 0.8,
    // AO survives all the way down to the bottom tier, at quarter res and a
    // little weaker. It is deliberately the LAST thing to go: contact darkening
    // is what makes objects sit on the ground, and a machine slow enough to
    // need this tier is not one where you want everything floating.
    ao: true,
    aoScale: 0.5,
    aoIntensity: 0.85,
  },
  medium: {
    pixelRatio: 1.35,
    shadowMapSize: 1536,
    shadows: true,
    bloomScale: 0.6,
    bloomStrength: 1.0,
    samples: 2,
    aberration: true,
    grain: 0.8,
    envIntensity: 1.0,
    ao: true,
    aoScale: 0.5,
    aoIntensity: 1.0,
  },
  high: {
    pixelRatio: null,      // null = use Config.render.maxPixelRatio
    shadowMapSize: null,   // null = use Config.render.shadowMapSize
    shadows: true,
    bloomScale: 1.0,
    bloomStrength: 1.0,
    samples: 4,
    aberration: true,
    grain: 1.0,
    envIntensity: 1.0,
    ao: true,
    aoScale: 0.5,
    aoIntensity: 1.0,
  },
};

export const TIER_ORDER = ['low', 'medium', 'high'];

/**
 * Pick a starting tier from what the browser will tell us. Deliberately
 * conservative: booting at 'medium' on unknown hardware and being upgraded by
 * `perf` looks better than booting at 'high' and stuttering for two seconds.
 */
export function detectTier() {
  // Unknown means "not Chrome" far more often than it means "weak machine"
  // (deviceMemory ships nowhere else), so unknown defaults optimistic and the
  // frametime watchdog in `perf` corrects downwards if it was wrong.
  const cores = navigator.hardwareConcurrency ?? 8;
  const mem = navigator.deviceMemory ?? 8;
  const dpr = globalThis.devicePixelRatio ?? 1;
  const pixels = (globalThis.innerWidth ?? 1920) * (globalThis.innerHeight ?? 1080) * dpr * dpr;

  if (cores <= 4 || mem <= 4 || pixels > 5.5e6) return 'medium';
  if (cores >= 8 && mem >= 8) return 'high';
  return 'medium';
}

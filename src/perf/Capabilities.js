/**
 * Startup capability probe.
 *
 * The point is to be *right on the first frame*. Booting at 'high' and
 * stuttering for five seconds while the watchdog notices is the single most
 * common way a web game reads as cheap — but so is booting at 'low' on a
 * machine that could have run the pretty version the whole time. So this only
 * moves the starting tier when the hardware says something unambiguous:
 * software rasteriser, a known-weak mobile/integrated part, or conversely a
 * discrete/Apple-silicon GPU that we should not be timid with.
 *
 * Anything unrecognised keeps whatever tier the renderer already chose, and the
 * frametime watchdog corrects from there.
 */

const CLASS = {
  SOFTWARE: 'software',
  MOBILE: 'mobile',
  WEAK_INTEGRATED: 'weak-integrated',
  INTEGRATED: 'integrated',
  DISCRETE: 'discrete',
  UNKNOWN: 'unknown',
};

/** Read the unmasked GPU string. Firefox and locked-down Chrome return null. */
function gpuString(gl) {
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
      const s = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
      if (s) return String(s);
    }
    const s = gl.getParameter(gl.RENDERER);
    return s ? String(s) : '';
  } catch {
    return '';
  }
}

function vendorString(gl) {
  try {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
      const s = gl.getParameter(ext.UNMASKED_VENDOR_WEBGL);
      if (s) return String(s);
    }
    return String(gl.getParameter(gl.VENDOR) ?? '');
  } catch {
    return '';
  }
}

function classify(gpu) {
  const g = gpu.toLowerCase();
  if (!g) return CLASS.UNKNOWN;

  // No GPU at all: CI, a VM, or a browser that blacklisted the driver.
  if (/swiftshader|llvmpipe|software|basic render|microsoft basic/.test(g)) return CLASS.SOFTWARE;

  // Apple silicon runs this workload comfortably; treating an M-series as
  // "integrated" because the string says Apple would be a real quality loss.
  if (/apple m\d/.test(g)) return CLASS.DISCRETE;
  if (/rtx|gtx|geforce|radeon (rx|pro)|quadro|nvidia|arc a\d|radeon r9/.test(g)) return CLASS.DISCRETE;

  if (/adreno|mali|powervr|apple a\d\d/.test(g)) return CLASS.MOBILE;

  // Iris Xe / Iris Plus and Vega integrated are genuinely capable; HD/UHD are
  // the parts this budget was written for.
  if (/iris|vega \d|radeon graphics|apple gpu/.test(g)) return CLASS.INTEGRATED;
  if (/intel|uhd graphics|hd graphics/.test(g)) return CLASS.WEAK_INTEGRATED;

  return CLASS.UNKNOWN;
}

/**
 * @param {import('three').WebGLRenderer|null} renderer
 * @returns {object} a flat, loggable description of what we are running on
 */
export function probeCapabilities(renderer) {
  const caps = {
    gpu: '',
    vendor: '',
    api: 'none',
    class: CLASS.UNKNOWN,
    maxTextureSize: 0,
    maxAnisotropy: 0,
    floatTextures: false,
    floatLinear: false,
    colorBufferFloat: false,
    halfFloat: false,
    maxSamples: 0,
    cores: navigator.hardwareConcurrency ?? 0,
    deviceMemoryGB: navigator.deviceMemory ?? 0,
    dpr: globalThis.devicePixelRatio || 1,
    screenPixels: 0,
  };

  const w = globalThis.innerWidth || 1920;
  const h = globalThis.innerHeight || 1080;
  caps.screenPixels = Math.round(w * h * caps.dpr * caps.dpr);

  if (!renderer) return caps;

  let gl = null;
  try { gl = renderer.getContext(); } catch { gl = null; }

  const rc = renderer.capabilities;
  caps.api = rc?.isWebGL2 ? 'webgl2' : 'webgl';
  caps.maxTextureSize = rc?.maxTextureSize ?? 0;
  try { caps.maxAnisotropy = rc?.getMaxAnisotropy?.() ?? 0; } catch { caps.maxAnisotropy = 0; }

  if (gl) {
    caps.gpu = gpuString(gl);
    caps.vendor = vendorString(gl);
    try { caps.maxSamples = gl.getParameter(gl.MAX_SAMPLES ?? 0x8d57) ?? 0; } catch { caps.maxSamples = 0; }
  }

  const ext = renderer.extensions;
  // WebGL2 has float textures in core; the linear-filtering extension is the
  // one that actually gates smooth HDR bloom downsamples.
  caps.floatTextures = caps.api === 'webgl2' || !!ext?.has?.('OES_texture_float');
  caps.floatLinear = !!ext?.has?.('OES_texture_float_linear');
  caps.colorBufferFloat = !!ext?.has?.('EXT_color_buffer_float') || !!ext?.has?.('WEBGL_color_buffer_float');
  caps.halfFloat = caps.api === 'webgl2' || !!ext?.has?.('OES_texture_half_float');

  caps.class = classify(caps.gpu);
  return caps;
}

/**
 * Decide the boot tier. `current` is whatever the renderer picked from
 * navigator hints alone; we only overrule it when the GPU string or the
 * resolution says something the hints could not know.
 *
 * @returns {{ tier: string, ceiling: string|null, reason: string }}
 *   `ceiling` blocks the adaptive controller from ever promoting above it.
 */
export function chooseInitialTier(caps, current = 'high') {
  const order = ['low', 'medium', 'high'];
  const idx = (t) => Math.max(0, order.indexOf(t));
  let tier = order.includes(current) ? current : 'high';
  let ceiling = null;
  let reason = 'renderer default';

  switch (caps.class) {
    case CLASS.SOFTWARE:
      // No amount of tier stepping saves a software rasteriser; start at the
      // floor so at least the game is playable rather than a slideshow.
      return { tier: 'low', ceiling: 'low', reason: 'software rasteriser' };

    case CLASS.MOBILE:
      tier = 'low';
      ceiling = 'medium';
      reason = 'mobile GPU';
      break;

    case CLASS.WEAK_INTEGRATED:
      tier = 'medium';
      ceiling = 'high';
      reason = 'integrated GPU';
      break;

    case CLASS.INTEGRATED:
      tier = idx(tier) > idx('medium') ? 'medium' : tier;
      reason = 'capable integrated GPU';
      break;

    case CLASS.DISCRETE:
      // Explicitly overrule a timid default. This is the "do not degrade a
      // capable machine" case, and it is the whole reason the probe exists.
      tier = 'high';
      reason = 'discrete GPU';
      break;

    default:
      // Unknown means "Firefox/Safari hid the string" far more often than it
      // means "weak", so trust the renderer's guess and let p95 correct it.
      reason = 'GPU unidentified — deferring to frametime';
      break;
  }

  // Resolution is a multiplier on every fill-bound cost in the frame, and a
  // 4K-scaled canvas on an integrated part is hopeless at high.
  if (caps.screenPixels > 5.0e6 && caps.class !== CLASS.DISCRETE && tier === 'high') {
    tier = 'medium';
    reason += ' at high resolution';
  }
  if (caps.cores > 0 && caps.cores <= 4 && tier === 'high') {
    tier = 'medium';
    reason += ' with few cores';
  }
  if (caps.deviceMemoryGB > 0 && caps.deviceMemoryGB <= 2) {
    tier = 'low';
    reason += ' with little memory';
  }

  return { tier, ceiling, reason };
}

export const GPU_CLASS = CLASS;

import * as THREE from 'three';

/**
 * Every VFX texture is drawn on a canvas at boot. No image files, no download
 * cost, and the shapes can be tuned by editing numbers instead of round-tripping
 * through an art tool.
 *
 * Two conventions everything here relies on:
 *  - CanvasTexture uploads with flipY = true, so an atlas cell at canvas row `r`
 *    (0 = top) occupies v in [1-(r+1)/rows, 1-r/rows]. `atlasRect()` handles it.
 *  - Colour textures are tagged sRGB so the sampler linearizes them; the additive
 *    shaders then multiply by an already-linear vertex colour.
 */

function canvas2d(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c.getContext('2d');
}

function toTexture(ctx, { srgb = true, mips = true } = {}) {
  const t = new THREE.CanvasTexture(ctx.canvas);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
  t.magFilter = THREE.LinearFilter;
  t.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.generateMipmaps = mips;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

/** uv rect for cell (col,row) of a cols×rows atlas, in flipY texture space. */
export function atlasRect(col, row, cols, rows, out) {
  out[0] = col / cols;
  out[1] = 1 - (row + 1) / rows;
  out[2] = 1 / cols;
  out[3] = 1 / rows;
  return out;
}

/* ------------------------------------------------------------------------- */

/** Soft round spark with a blown-out core. Velocity stretching happens in the shader. */
function makeSpark(size = 64) {
  const g = canvas2d(size, size);
  const c = size / 2;
  const grad = g.createRadialGradient(c, c, 0, c, c, c);
  grad.addColorStop(0.0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.22, 'rgba(255,250,225,0.95)');
  grad.addColorStop(0.55, 'rgba(255,210,140,0.35)');
  grad.addColorStop(1.0, 'rgba(255,180,90,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return toTexture(g);
}

/** Lumpy drifting puff. Built from overlapping blobs then masked by one big
 *  falloff, so the silhouette stays soft while the interior has structure. */
function makeDust(size = 128) {
  const g = canvas2d(size, size);
  const c = size / 2;

  for (let i = 0; i < 11; i++) {
    const a = (i / 11) * Math.PI * 2 + i * 0.7;
    const d = c * (0.10 + 0.30 * ((i * 37) % 11) / 11);
    const r = c * (0.26 + 0.24 * ((i * 53) % 7) / 7);
    const x = c + Math.cos(a) * d;
    const y = c + Math.sin(a) * d;
    const bg = g.createRadialGradient(x, y, 0, x, y, r);
    bg.addColorStop(0, 'rgba(255,255,255,0.55)');
    bg.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = bg;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }

  g.globalCompositeOperation = 'destination-in';
  const mask = g.createRadialGradient(c, c, 0, c, c, c);
  mask.addColorStop(0.0, 'rgba(255,255,255,1)');
  mask.addColorStop(0.62, 'rgba(255,255,255,0.85)');
  mask.addColorStop(1.0, 'rgba(255,255,255,0)');
  g.fillStyle = mask;
  g.fillRect(0, 0, size, size);
  return toTexture(g);
}

/**
 * Impact star: a small blazing core inside an irregular crown of tapered spikes.
 *
 * This used to be a flare — a wide soft halo with four rays laid over it — and
 * it was the single worst thing on screen once the arena lighting went from
 * night to sunlit. A soft halo multiplied by an emissive intensity and then run
 * through bloom is, by construction, a featureless white disc: every pixel
 * inside it saturates, so the eye gets **no shape and no scale**, and a heavy
 * hit erased the monster it was meant to punctuate.
 *
 * The fix is not "dimmer". It is to spend the same energy on *silhouette*: the
 * halo is now barely there, and almost all the alpha lives in eleven spikes of
 * varying length that stay legible even when their cores clip to white. That is
 * the anime impact-star read — you can tell how hard the hit was from the shape
 * of the burst, not just from how much of the screen went bright.
 */
function makeFlare(size = 256) {
  const g = canvas2d(size, size);
  const c = size / 2;

  // Core only. The old version carried alpha out to 42% of the radius; this one
  // is effectively dead by 12%, which is what keeps the burst from becoming a
  // disc once bloom widens it.
  const halo = g.createRadialGradient(c, c, 0, c, c, c);
  halo.addColorStop(0.00, 'rgba(255,255,255,1)');
  halo.addColorStop(0.06, 'rgba(255,255,252,1)');
  halo.addColorStop(0.13, 'rgba(240,248,255,0.40)');
  halo.addColorStop(0.24, 'rgba(215,236,255,0.10)');
  halo.addColorStop(0.46, 'rgba(200,228,255,0.018)');
  halo.addColorStop(1.00, 'rgba(190,220,255,0)');
  g.fillStyle = halo;
  g.fillRect(0, 0, size, size);

  g.globalCompositeOperation = 'lighter';

  // A spike is a needle with a slight curve to it, not an isoceles triangle: a
  // dead-straight ray reads as a UI reticle, a bowed one reads as thrown light.
  const spike = (angle, len, wide, bow, hot) => {
    g.save();
    g.translate(c, c);
    g.rotate(angle);
    const lg = g.createLinearGradient(0, 0, len, 0);
    lg.addColorStop(0, `rgba(255,255,255,${hot})`);
    lg.addColorStop(0.22, `rgba(255,253,244,${hot * 0.80})`);
    lg.addColorStop(0.50, `rgba(230,244,255,${hot * 0.34})`);
    lg.addColorStop(0.80, 'rgba(205,232,255,0.09)');
    lg.addColorStop(1, 'rgba(190,222,255,0)');
    g.fillStyle = lg;
    g.beginPath();
    g.moveTo(0, -wide);
    g.quadraticCurveTo(len * 0.5, -wide * 0.30 + bow, len, 0);
    g.quadraticCurveTo(len * 0.5, wide * 0.30 + bow, 0, wide);
    g.closePath();
    g.fill();
    g.restore();
  };

  // Nine rays at irregular angles and four distinct lengths. Prime-ish counts
  // and jittered spacing are what stop a burst reading as a mechanical asterisk.
  //
  // The widths look absurd written down — a "needle" 8% of the radius across —
  // and they are not. This texture is drawn onto a quad roughly 300px wide and
  // then mipmapped: at 2.8% a spike resolved to a sub-pixel hairline that the
  // mip chain averaged into nothing, which is why the burst was invisible on
  // screen while looking perfectly good as a texture.
  const N = 9;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 + Math.sin(i * 2.3) * 0.16;
    const tier = i % 4;
    const len = c * (tier === 0 ? 0.99 : tier === 1 ? 0.54 : tier === 2 ? 0.76 : 0.36);
    const wide = c * (tier === 0 ? 0.080 : tier === 2 ? 0.058 : 0.040);
    spike(a, len, wide, c * 0.02 * Math.sin(i * 1.7), tier === 0 ? 1 : 0.85);
  }

  return toTexture(g);
}

/**
 * Crescent slash streak.
 *
 * Two properties do all the work and neither survives being drawn with canvas
 * gradients over a filled path: the streak must bow (a straight bar reads as a
 * light sabre, a curve reads as a swept edge), and it must have a **razor line
 * on its convex side** with a soft wash falling away behind it. That asymmetry
 * is the difference between "something cut here" and "a glowing lozenge".
 */
function makeSlash(w = 512, h = 128) {
  const g = canvas2d(w, h);
  const img = g.createImageData(w, h);
  const d = img.data;

  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const u = (px + 0.5) / w;              // 0..1 along the streak
      const v = ((py + 0.5) / h - 0.5) * 2;  // -1..1 across it

      const s = Math.sin(Math.PI * u);       // 0 at both tips, 1 in the middle
      if (s <= 0.001) { d[(py * w + px) * 4 + 3] = 0; continue; }

      // Centreline bows toward the leading (top) edge; thickness tapers to a
      // point at both tips but stays fat longer than a plain sine would, so the
      // crescent has a belly instead of two thin horns.
      const cy = -0.34 * s;
      const th = 0.50 * Math.pow(s, 0.55);

      const dist = (v - cy) / th;
      const body = dist * dist < 1 ? Math.pow(1 - dist * dist, 1.7) : 0;

      // Razor: a hard, thin line riding the convex edge of the crescent.
      const leadV = cy - th * 0.70;
      const ld = (v - leadV) / (th * 0.16);
      const razor = Math.exp(-ld * ld) * Math.pow(s, 0.30);

      // Longitudinal envelope, deliberately flat in the middle third so the
      // streak has length rather than being one bright dot with tails.
      const env = Math.pow(s, 0.32);

      const alpha = Math.min(1, body * 0.52 * env + razor * 0.95);

      const o = (py * w + px) * 4;
      // The razor stays white, the wash warms as it falls behind the edge.
      const heat = Math.min(1, razor + body * 0.35);
      d[o] = 255;
      d[o + 1] = 255 * (0.86 + 0.14 * heat);
      d[o + 2] = 255 * (0.58 + 0.42 * heat);
      d[o + 3] = alpha * 255;
    }
  }

  g.putImageData(img, 0, 0);
  return toTexture(g);
}

/**
 * Expanding shockwave ring.
 *
 * The first version of this was a radial gradient with a thin white stop at
 * 0.935 — mathematically a shockwave, visually a hula hoop. Blown up to four
 * metres and multiplied by an emissive intensity it read as a glowing torus
 * floating in the arena, and it was the single most broken thing on screen.
 *
 * What actually reads as a pressure wave is *irregularity*: the radius wobbles
 * with angle, the brightness varies strongly around the circumference, and the
 * lip drags a soft inward wash behind it. So this is drawn per-pixel rather than
 * with canvas gradients, because none of that is expressible as concentric
 * stops.
 */
function makeRing(size = 256) {
  const g = canvas2d(size, size);
  const img = g.createImageData(size, size);
  const d = img.data;
  const c = size / 2;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x + 0.5 - c) / c;
      const dy = (y + 0.5 - c) / c;
      let r = Math.sqrt(dx * dx + dy * dy);
      const a = Math.atan2(dy, dx);

      // Angular wobble on the radius. Three octaves of coprime frequencies so
      // the perimeter never repeats visibly within one turn.
      const wob =
        0.038 * Math.sin(a * 3.0 + 0.7) +
        0.024 * Math.sin(a * 7.0 - 1.9) +
        0.013 * Math.sin(a * 13.0 + 2.6);
      r /= 1 + wob;

      // Brightness varies a lot around the ring — this is the thing that stops
      // it being a mechanical circle. It never fully vanishes, so the ring is
      // still a closed shape, but two or three lobes clearly carry the energy.
      const lobe =
        0.55 +
        0.30 * Math.sin(a * 2.0 + 1.1) +
        0.15 * Math.sin(a * 5.0 - 0.4);

      // The front. Two stacked gaussians: a razor crest riding a much fatter
      // shoulder. The old ring was the crest alone at sigma 0.042, which at a
      // two-metre diameter is an eight-centimetre wire — and a glowing wire
      // hovering in the arena is a hula hoop, which is exactly what it looked
      // like. The shoulder is what turns it into a wave with a direction of
      // travel; the crest is what keeps that wave's leading edge sharp.
      const crestD = (r - 0.905) / 0.036;
      const crest = Math.exp(-crestD * crestD);
      const shoulderD = (r - 0.86) / 0.115;
      const shoulder = Math.exp(-shoulderD * shoulderD);

      // Inward wash: the compressed air dragging behind the front. Falls off
      // fast so the ring never becomes a filled disc.
      const wash = r < 0.90
        ? Math.pow(Math.max(0, (r - 0.34) / 0.56), 3.0) * 0.34
        : 0;

      // Radial striations in the wash only, never in the crest.
      const spoke = 0.5 + 0.5 * Math.sin(a * 23.0 + 0.9);

      let alpha = (crest * 0.85 + shoulder * 0.42) * lobe
        + wash * (0.55 + 0.45 * spoke) * lobe;

      // Outer feather: kill anything past the lip so the quad's edge is invisible.
      if (r > 0.90) alpha *= Math.max(0, 1 - (r - 0.90) / 0.095);
      if (r > 1.0) alpha = 0;

      alpha = Math.min(1, alpha);

      const o = (y * size + x) * 4;
      // Warm slightly towards the trailing wash; the front stays white.
      const warm = 1 - Math.min(1, Math.max(0, (0.90 - r) / 0.35)) * 0.30;
      d[o] = 255;
      d[o + 1] = 255 * (0.90 + 0.10 * warm);
      d[o + 2] = 255 * (0.66 + 0.34 * warm);
      d[o + 3] = alpha * 255;
    }
  }

  g.putImageData(img, 0, 0);
  return toTexture(g);
}

/** Ground scuff. Irregular smudge plus a few gouges; alpha only, tinted per instance. */
function makeScuff(size = 256) {
  const g = canvas2d(size, size);
  const c = size / 2;

  g.fillStyle = 'rgba(255,255,255,0.85)';
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2 + (i % 3) * 0.4;
    const d = c * 0.10 * ((i % 5) + 1) * 0.35;
    const rx = c * (0.30 + 0.22 * ((i * 17) % 9) / 9);
    const ry = rx * (0.5 + 0.5 * ((i * 29) % 7) / 7);
    g.save();
    g.translate(c + Math.cos(a) * d, c + Math.sin(a) * d);
    g.rotate(a * 1.7);
    g.beginPath();
    g.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    g.fill();
    g.restore();
  }

  g.strokeStyle = 'rgba(255,255,255,0.9)';
  g.lineCap = 'round';
  for (let i = 0; i < 7; i++) {
    const a = (i / 7) * Math.PI * 2 + 0.9;
    const len = c * (0.45 + 0.4 * ((i * 13) % 5) / 5);
    g.lineWidth = 2 + (i % 3) * 2.5;
    g.beginPath();
    g.moveTo(c + Math.cos(a) * c * 0.10, c + Math.sin(a) * c * 0.10);
    g.lineTo(c + Math.cos(a + 0.2) * len, c + Math.sin(a + 0.2) * len);
    g.stroke();
  }

  // Blur the whole thing by compositing scaled copies — cheaper than a shadow
  // blur per shape and gives the smudge a dusty edge.
  const soft = canvas2d(size, size);
  soft.globalAlpha = 0.34;
  for (let i = 0; i < 5; i++) {
    const s = 1 + i * 0.035;
    soft.drawImage(g.canvas, c - (c * s), c - (c * s), size * s, size * s);
  }
  soft.globalAlpha = 1;
  soft.globalCompositeOperation = 'destination-in';
  const mask = soft.createRadialGradient(c, c, 0, c, c, c);
  mask.addColorStop(0.0, 'rgba(255,255,255,1)');
  mask.addColorStop(0.66, 'rgba(255,255,255,0.8)');
  mask.addColorStop(1.0, 'rgba(255,255,255,0)');
  soft.fillStyle = mask;
  soft.fillRect(0, 0, size, size);

  return toTexture(soft);
}

/** Damage-direction arc: a thick curved band, feathered at both ends. */
function makeArc(w = 512, h = 256) {
  const g = canvas2d(w, h);
  const cx = w / 2;
  const cy = h * 1.18;          // centre below the cell so the arc bows upward
  const radius = h * 0.92;

  g.lineCap = 'butt';
  for (let pass = 0; pass < 3; pass++) {
    const spread = [1.0, 0.72, 0.42][pass];
    const alpha = [0.30, 0.55, 1.0][pass];
    const width = h * [0.40, 0.24, 0.10][pass];
    const grad = g.createLinearGradient(cx - radius, 0, cx + radius, 0);
    grad.addColorStop(0.00, 'rgba(255,255,255,0)');
    grad.addColorStop(0.28, `rgba(255,255,255,${alpha * 0.55})`);
    grad.addColorStop(0.50, `rgba(255,255,255,${alpha})`);
    grad.addColorStop(0.72, `rgba(255,255,255,${alpha * 0.55})`);
    grad.addColorStop(1.00, 'rgba(255,255,255,0)');
    g.strokeStyle = grad;
    g.lineWidth = width;
    g.beginPath();
    const half = 0.62 * spread;
    g.arc(cx, cy, radius, -Math.PI / 2 - half, -Math.PI / 2 + half);
    g.stroke();
  }

  // Chevron at the apex to make the direction unmistakable at a glance.
  g.strokeStyle = 'rgba(255,255,255,0.95)';
  g.lineWidth = h * 0.075;
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.beginPath();
  g.moveTo(cx - h * 0.22, cy - radius + h * 0.30);
  g.lineTo(cx, cy - radius + h * 0.06);
  g.lineTo(cx + h * 0.22, cy - radius + h * 0.30);
  g.stroke();

  return toTexture(g);
}

/* ------------------------------------------------------------------------- */
/* Comedy gib atlas                                                          */
/* ------------------------------------------------------------------------- */

export const GIB_SHAPES = 8;
const GIB_COLS = 4;
const GIB_ROWS = 2;

function outlined(g, path, fill, lw = 9) {
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.strokeStyle = '#1b1426';
  g.lineWidth = lw;
  path();
  g.stroke();
  g.fillStyle = fill;
  path();
  g.fill();
}

function makeGibAtlas(cell = 128) {
  const g = canvas2d(cell * GIB_COLS, cell * GIB_ROWS);
  const half = cell / 2;

  const inCell = (col, row, draw) => {
    g.save();
    g.translate(col * cell + half, row * cell + half);
    draw();
    g.restore();
  };

  // 0 — five-point star
  inCell(0, 0, () => {
    const p = () => {
      g.beginPath();
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? half * 0.82 : half * 0.36;
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r;
        i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      }
      g.closePath();
    };
    outlined(g, p, '#ffd84d');
  });

  // 1 — googly eye
  inCell(1, 0, () => {
    outlined(g, () => { g.beginPath(); g.arc(0, 0, half * 0.76, 0, Math.PI * 2); }, '#fdfdff', 10);
    g.fillStyle = '#1b1426';
    g.beginPath();
    g.arc(half * 0.16, half * 0.12, half * 0.34, 0, Math.PI * 2);
    g.fill();
    // Catchlight goes *on the pupil* — a white highlight on the white of the eye
    // is invisible, which is how it was drawn the first time.
    g.fillStyle = '#ffffff';
    g.beginPath();
    g.arc(half * 0.04, half * 0.0, half * 0.11, 0, Math.PI * 2);
    g.fill();
  });

  // 2 — splat blob with droplets
  inCell(2, 0, () => {
    const p = () => {
      g.beginPath();
      const n = 13;
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * Math.PI * 2;
        const r = half * (0.52 + 0.26 * Math.sin(a * 3.0 + 0.8) + 0.10 * Math.sin(a * 7.0));
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r;
        i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      }
      g.closePath();
    };
    outlined(g, p, '#7be8a2');
    g.fillStyle = '#7be8a2';
    g.strokeStyle = '#1b1426';
    g.lineWidth = 6;
    for (let i = 0; i < 3; i++) {
      const a = 0.7 + i * 2.1;
      const d = half * 0.86;
      g.beginPath();
      g.arc(Math.cos(a) * d, Math.sin(a) * d, half * 0.11, 0, Math.PI * 2);
      g.fill();
      g.stroke();
    }
  });

  // 3 — cartoon tooth
  inCell(3, 0, () => {
    const p = () => {
      g.beginPath();
      g.moveTo(-half * 0.46, -half * 0.52);
      g.quadraticCurveTo(0, -half * 0.80, half * 0.46, -half * 0.52);
      g.lineTo(half * 0.34, half * 0.24);
      g.quadraticCurveTo(half * 0.20, half * 0.74, half * 0.06, half * 0.22);
      g.quadraticCurveTo(-half * 0.08, half * 0.76, -half * 0.24, half * 0.22);
      g.closePath();
    };
    outlined(g, p, '#fdfdff');
  });

  // 4 — dizzy swirl
  inCell(0, 1, () => {
    g.strokeStyle = '#1b1426';
    g.lineCap = 'round';
    for (let pass = 0; pass < 2; pass++) {
      g.strokeStyle = pass === 0 ? '#1b1426' : '#8ec9ff';
      g.lineWidth = pass === 0 ? 20 : 11;
      g.beginPath();
      for (let i = 0; i <= 64; i++) {
        const t = i / 64;
        const a = t * Math.PI * 4.1;
        const r = half * 0.12 + t * half * 0.66;
        const x = Math.cos(a) * r;
        const y = Math.sin(a) * r;
        i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      }
      g.stroke();
    }
  });

  // 5 — lightning bolt
  inCell(1, 1, () => {
    const p = () => {
      g.beginPath();
      g.moveTo(half * 0.16, -half * 0.84);
      g.lineTo(-half * 0.50, half * 0.12);
      g.lineTo(-half * 0.06, half * 0.12);
      g.lineTo(-half * 0.22, half * 0.86);
      g.lineTo(half * 0.52, -half * 0.14);
      g.lineTo(half * 0.06, -half * 0.14);
      g.closePath();
    };
    outlined(g, p, '#ffd84d');
  });

  // 6 — bouncing bolt/nut (little hex washer)
  inCell(2, 1, () => {
    const p = () => {
      g.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 3;
        const x = Math.cos(a) * half * 0.72;
        const y = Math.sin(a) * half * 0.72;
        i === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      }
      g.closePath();
    };
    outlined(g, p, '#b9c2d6');
    g.globalCompositeOperation = 'destination-out';
    g.beginPath();
    g.arc(0, 0, half * 0.28, 0, Math.PI * 2);
    g.fill();
    g.globalCompositeOperation = 'source-over';
    g.strokeStyle = '#1b1426';
    g.lineWidth = 8;
    g.beginPath();
    g.arc(0, 0, half * 0.28, 0, Math.PI * 2);
    g.stroke();
  });

  // 7 — heart (monsters are lovable really)
  inCell(3, 1, () => {
    const p = () => {
      g.beginPath();
      g.moveTo(0, half * 0.72);
      g.bezierCurveTo(-half * 1.05, half * 0.02, -half * 0.52, -half * 0.90, 0, -half * 0.26);
      g.bezierCurveTo(half * 0.52, -half * 0.90, half * 1.05, half * 0.02, 0, half * 0.72);
      g.closePath();
    };
    outlined(g, p, '#ff789b');
  });

  return toTexture(g);
}

/* ------------------------------------------------------------------------- */
/* Impact word atlas                                                         */
/* ------------------------------------------------------------------------- */

export const WORDS = [
  { text: 'POW!', fill: '#ffe14d', edge: '#ff7a2f' },
  { text: 'BONK!', fill: '#9be6ff', edge: '#2f8fd6' },
  { text: 'WHACK!', fill: '#ffd24d', edge: '#e0632a' },
  { text: 'THWACK!', fill: '#ffb0d8', edge: '#c93f8e' },
  { text: 'SMACK!', fill: '#b6ff9c', edge: '#3d9c46' },
  { text: 'KRAK!', fill: '#fff0a8', edge: '#d69a1e' },
  { text: 'BOP!', fill: '#c8b6ff', edge: '#6b4fd0' },
  { text: 'OOF!', fill: '#ffc98a', edge: '#c2601c' },
  { text: 'KAPOW!', fill: '#ffe14d', edge: '#e04a2f' },
  { text: 'DONK!', fill: '#a8f0e0', edge: '#1f9c86' },
  { text: 'WHUMP!', fill: '#ffd0a0', edge: '#b7541c' },
  { text: 'K.O.!', fill: '#ffffff', edge: '#d61f3f' },
];

const WORD_COLS = 4;
const WORD_ROWS = 3;

function makeWordAtlas(cellW = 256, cellH = 128) {
  const g = canvas2d(cellW * WORD_COLS, cellH * WORD_ROWS);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.lineJoin = 'round';
  g.miterLimit = 2;

  const FONT = '900 96px Impact, "Arial Black", "Haettenschweiler", "Franklin Gothic Bold", sans-serif';

  // Extra advance between glyphs. Without it the thick keylines of adjacent
  // letters merge and a short word like "K.O.!" renders as one black slab —
  // which, blown up to two metres in world space, reads as a bug, not lettering.
  const CHAR_GAP = 15;

  // All strokes for every glyph must be laid down before any fill, or a letter's
  // outline paints over its neighbour's face. Hence pass-per-layer, not
  // pass-per-letter.
  const PASSES = [
    { color: (w) => '#150e21', width: 21, dy: 9 },   // hard drop shadow
    { color: (w) => '#150e21', width: 18, dy: 0 },   // keyline
    { color: () => '#fdfbff', width: 11, dy: 0 },    // sticker border
    { color: (w) => w.edge, width: 5, dy: 0 },       // colour rim
  ];

  const layout = [];

  WORDS.forEach((w, i) => {
    const col = i % WORD_COLS;
    const row = Math.floor(i / WORD_COLS);

    g.save();
    g.translate(col * cellW + cellW / 2, row * cellH + cellH / 2);
    // Alternating tilt keeps a combo's worth of words from stacking into a
    // perfectly aligned column on screen.
    g.rotate((i % 2 === 0 ? -1 : 1) * 0.075);
    g.font = FONT;

    const chars = w.text.split('');
    layout.length = 0;
    let total = 0;
    for (const ch of chars) {
      const adv = g.measureText(ch).width;
      layout.push({ ch, adv });
      total += adv + CHAR_GAP;
    }
    total -= CHAR_GAP;

    const fit = Math.min(1.08, (cellW * 0.80) / Math.max(1, total));
    g.scale(fit, fit * 1.05);

    // Per-letter tilt and bounce. Hand-lettered comic sound effects are never on
    // a baseline; this is the single cheapest thing that stops it looking typeset.
    let x = -total / 2;
    for (let k = 0; k < layout.length; k++) {
      const L = layout[k];
      L.x = x + L.adv / 2;
      L.rot = ((k % 2 === 0 ? 1 : -1) * 0.055) + (k % 3) * 0.012;
      L.dy = (k % 2 === 0 ? -3 : 3) + (k % 3) * 2;
      x += L.adv + CHAR_GAP;
    }

    for (const pass of PASSES) {
      g.strokeStyle = pass.color(w);
      g.lineWidth = pass.width;
      for (const L of layout) {
        g.save();
        g.translate(L.x, L.dy + pass.dy);
        g.rotate(L.rot);
        g.strokeText(L.ch, 0, 0);
        g.restore();
      }
    }

    const grad = g.createLinearGradient(0, -46, 0, 46);
    grad.addColorStop(0.0, '#ffffff');
    grad.addColorStop(0.35, w.fill);
    grad.addColorStop(1.0, w.edge);

    for (const L of layout) {
      g.save();
      g.translate(L.x, L.dy);
      g.rotate(L.rot);
      g.fillStyle = grad;
      g.fillText(L.ch, 0, 0);

      // Specular sliver across the top third — the "shiny sticker" read.
      g.beginPath();
      g.rect(-cellW, -62, cellW * 2, 42);
      g.clip();
      g.fillStyle = 'rgba(255,255,255,0.5)';
      g.fillText(L.ch, 0, 0);
      g.restore();
    }

    g.restore();
  });

  return toTexture(g);
}

/* ------------------------------------------------------------------------- */

/**
 * Build the whole texture set once. Returns plain objects plus the atlas layout
 * so callers never hard-code grid maths.
 */
export function buildVFXTextures() {
  return {
    spark: makeSpark(),
    dust: makeDust(),
    flare: makeFlare(),
    slash: makeSlash(),
    ring: makeRing(),
    scuff: makeScuff(),
    arc: makeArc(),
    gib: makeGibAtlas(),
    word: makeWordAtlas(),
    gibGrid: { cols: GIB_COLS, rows: GIB_ROWS, count: GIB_SHAPES },
    wordGrid: { cols: WORD_COLS, rows: WORD_ROWS, count: WORDS.length },
  };
}

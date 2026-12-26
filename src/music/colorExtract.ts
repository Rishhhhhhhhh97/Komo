import type { DominantPalette } from './types';

export const DEFAULT_PALETTE: DominantPalette = {
  primary: '#e2e8f0',
  secondary: '#64748b',
  accent: '#f8fafc',
  tintRgba: 'rgba(255, 255, 255, 0.14)',
  glowRgba: 'rgba(255, 255, 255, 0.24)',
  rgb: [226, 232, 240],
};

const paletteCache = new Map<string, DominantPalette>();

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case rn:
        h = (gn - bn) / d + (gn < bn ? 6 : 0);
        break;
      case gn:
        h = (bn - rn) / d + 2;
        break;
      default:
        h = (rn - gn) / d + 4;
        break;
    }
    h /= 6;
  }
  return [h * 360, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hn = (((h % 360) + 360) % 360) / 360;
  const hue2rgb = (p: number, q: number, t: number) => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  if (s === 0) {
    const v = Math.round(l * 255);
    return [v, v, v];
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [
    Math.round(hue2rgb(p, q, hn + 1 / 3) * 255),
    Math.round(hue2rgb(p, q, hn) * 255),
    Math.round(hue2rgb(p, q, hn - 1 / 3) * 255),
  ];
}

function rgbHex(r: number, g: number, b: number): string {
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

function hashSeedPalette(seed: string): DominantPalette {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hue = Math.abs(h) % 360;
  const p = hslToRgb(hue, 0.72, 0.52);
  const s = hslToRgb(hue + 48, 0.68, 0.44);
  const a = hslToRgb(hue - 32, 0.78, 0.60);
  return {
    primary: rgbHex(...p),
    secondary: rgbHex(...s),
    accent: rgbHex(...a),
    tintRgba: `rgba(${p[0]}, ${p[1]}, ${p[2]}, 0.24)`,
    glowRgba: `rgba(${a[0]}, ${a[1]}, ${a[2]}, 0.42)`,
    rgb: p,
  };
}

export async function extractDominantPalette(artworkUrl?: string, fallbackSeed = 'ambient'): Promise<DominantPalette> {
  const key = artworkUrl || `seed:${fallbackSeed}`;
  const hit = paletteCache.get(key);
  if (hit) return hit;

  if (!artworkUrl) {
    const seeded = hashSeedPalette(fallbackSeed);
    paletteCache.set(key, seeded);
    return seeded;
  }

  // Use our CORS-safe same-origin artwork proxy so canvas pixel extraction never taints
  const proxiedUrl = artworkUrl.startsWith('https://') && artworkUrl.includes('saavncdn.com')
    ? `/api/music/artwork?url=${encodeURIComponent(artworkUrl)}`
    : artworkUrl;

  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.crossOrigin = 'anonymous';
      el.decoding = 'async';
      const timer = setTimeout(() => reject(new Error('timeout')), 4500);
      el.onload = () => {
        clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        clearTimeout(timer);
        reject(new Error('load failed'));
      };
      el.src = proxiedUrl;
    });

    const canvas = document.createElement('canvas');
    const size = 28;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('no ctx');
    ctx.drawImage(img, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);

    const buckets = new Array(12).fill(0).map(() => ({ r: 0, g: 0, b: 0, w: 0 }));
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 180) continue;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const [h, s, l] = rgbToHsl(r, g, b);
      // Skip near-black, near-white, and dull grey pixels
      if (l < 0.12 || l > 0.88 || s < 0.18) continue;
      const bucketIdx = Math.floor(h / 30) % 12;
      const weight = (s * 1.6 + 0.25) * (1 - Math.abs(l - 0.5) * 1.3);
      buckets[bucketIdx].r += r * weight;
      buckets[bucketIdx].g += g * weight;
      buckets[bucketIdx].b += b * weight;
      buckets[bucketIdx].w += weight;
    }

    const sorted = buckets
      .filter((b) => b.w > 0.2)
      .sort((a, b) => b.w - a.w)
      .map((b) => [b.r / b.w, b.g / b.w, b.b / b.w] as [number, number, number]);

    const rawPrimary = sorted[0] || [16, 185, 129];
    const [ph, ps, pl] = rgbToHsl(...rawPrimary);
    const boostedPrimary = hslToRgb(ph, Math.max(0.58, Math.min(0.86, ps * 1.15)), Math.max(0.42, Math.min(0.58, pl)));

    const rawSecondary = sorted[1] || hslToRgb(ph + 52, 0.72, 0.44);
    const [sh, ss, sl] = rgbToHsl(...rawSecondary);
    const boostedSecondary = hslToRgb(sh, Math.max(0.52, Math.min(0.84, ss * 1.1)), Math.max(0.32, Math.min(0.50, sl)));

    const boostedAccent = hslToRgb(ph - 26, Math.max(0.68, ps), Math.max(0.56, Math.min(0.68, pl + 0.12)));

    const result: DominantPalette = {
      primary: rgbHex(...boostedPrimary),
      secondary: rgbHex(...boostedSecondary),
      accent: rgbHex(...boostedAccent),
      tintRgba: `rgba(${boostedPrimary[0]}, ${boostedPrimary[1]}, ${boostedPrimary[2]}, 0.26)`,
      glowRgba: `rgba(${boostedAccent[0]}, ${boostedAccent[1]}, ${boostedAccent[2]}, 0.44)`,
      rgb: boostedPrimary,
    };
    if (paletteCache.size > 160) paletteCache.clear();
    paletteCache.set(key, result);
    return result;
  } catch {
    const seeded = hashSeedPalette(fallbackSeed || key);
    paletteCache.set(key, seeded);
    return seeded;
  }
}

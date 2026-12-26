"use client";

import * as React from "react";

/**
 * Glass Folder Cards — a tactile frosted-glass folder drawn as a real layered object.
 *
 * Three layers, back to front:
 *   1. Back panel holding procedural domain-warped liquid artwork (or a supplied image)
 *   2. Real file sheets sitting between the panels (lifting & fanning on hover / open)
 *   3. Frosted-glass front pocket that leans forward on its bottom hinge
 *
 * Self-contained: React is the only import.
 */

export type ArtPreset = "aurora" | "ember" | "dusk" | "glacier" | "verdant";

export type ArtRecipe = {
  style: "marble" | "streak";
  colors: string[];
  scale?: number;
  warp?: number;
  angle?: number;
  gloss?: number;
  veins?: number;
};

export type FolderArt = ArtPreset | ArtRecipe | "none";

export type FolderFile = {
  name: string;
  meta?: string;
  art?: ArtPreset | ArtRecipe;
  image?: string;
  href?: string;
};

export type FolderMenuItem = {
  label: string;
  onSelect?: () => void;
  danger?: boolean;
};

export type GlassFolderProps = {
  label?: string;
  meta?: string;
  tone?: "light" | "dark";
  art?: FolderArt;
  seed?: number;
  image?: string;
  files?: FolderFile[];
  action?: "add" | "more" | "none";
  onAdd?: (files: FolderFile[]) => FolderFile | void;
  onFilesChange?: (files: FolderFile[]) => void;
  menu?: FolderMenuItem[];
  labelPlacement?: "bottom-left" | "top-left" | "top-right";
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  onFileSelect?: (file: FolderFile, index: number) => void;
  width?: number;
  appear?: boolean;
  appearDelay?: number;
  className?: string;
  style?: React.CSSProperties;
};

export const ART_PRESETS: Record<ArtPreset, ArtRecipe> = {
  aurora: {
    style: "streak",
    colors: ["#111318", "#1e232b", "#334155", "#64748b", "#94a3b8"],
    scale: 0.7,
    warp: 1.4,
    angle: -0.62,
    gloss: 0.34,
    veins: 0,
  },
  ember: {
    style: "marble",
    colors: ["#0f1115", "#1c1f26", "#2e3440", "#4c566a", "#cbd5e1"],
    scale: 0.62,
    warp: 2.2,
    angle: -0.5,
    gloss: 0.45,
    veins: 0.3,
  },
  dusk: {
    style: "marble",
    colors: ["#12141a", "#222630", "#3a404d", "#64748b", "#e2e8f0"],
    scale: 0.75,
    warp: 2.6,
    angle: 0.8,
    gloss: 0.42,
    veins: 0.2,
  },
  glacier: {
    style: "streak",
    colors: ["#0c0f14", "#1b222c", "#334155", "#64748b", "#cbd5e1"],
    scale: 0.7,
    warp: 1.6,
    angle: 0.35,
    gloss: 0.38,
    veins: 0,
  },
  verdant: {
    style: "marble",
    colors: ["#101214", "#1f2428", "#32383f", "#525c68", "#9ca3af"],
    scale: 0.68,
    warp: 2.4,
    angle: -0.4,
    gloss: 0.4,
    veins: 0.25,
  },
};

export function hexToRgb(hex: string): [number, number, number] {
  let h = hex.trim().replace(/^#/, "");
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const n = /^[0-9a-f]{6}$/i.test(h) ? parseInt(h, 16) : 0x808080;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashString(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function makeFbm(seed: number): (x: number, y: number, octaves: number) => number {
  const r = rng(seed);
  const perm = new Uint8Array(512);
  const grad = new Float32Array(512);
  const p: number[] = [];
  for (let i = 0; i < 256; i++) p.push(i);
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    const t = p[i];
    p[i] = p[j];
    p[j] = t;
  }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  for (let i = 0; i < 256; i++) {
    const a = r() * Math.PI * 2;
    grad[i * 2] = Math.cos(a);
    grad[i * 2 + 1] = Math.sin(a);
  }
  const noise = (x: number, y: number): number => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const xf = x - xi;
    const yf = y - yi;
    const X = xi & 255;
    const Y = yi & 255;
    const h00 = perm[X + perm[Y]] * 2;
    const h10 = perm[X + 1 + perm[Y]] * 2;
    const h01 = perm[X + perm[Y + 1]] * 2;
    const h11 = perm[X + 1 + perm[Y + 1]] * 2;
    const d00 = grad[h00] * xf + grad[h00 + 1] * yf;
    const d10 = grad[h10] * (xf - 1) + grad[h10 + 1] * yf;
    const d01 = grad[h01] * xf + grad[h01 + 1] * (yf - 1);
    const d11 = grad[h11] * (xf - 1) + grad[h11 + 1] * (yf - 1);
    const u = xf * xf * xf * (xf * (xf * 6 - 15) + 10);
    const v = yf * yf * yf * (yf * (yf * 6 - 15) + 10);
    return d00 + u * (d10 - d00) + v * (d01 - d00 + u * (d11 - d01 - d10 + d00));
  };
  return (x, y, octaves) => {
    let sum = 0;
    let amp = 0.5;
    for (let i = 0; i < octaves; i++) {
      sum += amp * noise(x, y);
      const nx = 1.6 * x + 1.2 * y + 7.1;
      y = -1.2 * x + 1.6 * y + 3.3;
      x = nx;
      amp *= 0.5;
    }
    return sum;
  };
}

export type ArtJob = {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  step: (rows: number) => boolean;
};

export function createArtJob(width: number, height: number, recipe: ArtRecipe, seed: number): ArtJob {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const colors = recipe.colors.length >= 2 ? recipe.colors : ["#111111", "#eeeeee"];
  const stops = colors.map((c, i) => ({ t: i / (colors.length - 1), c: hexToRgb(c) }));
  const scale = recipe.scale ?? 0.7;
  const warp = recipe.warp ?? 3;
  const gloss = recipe.gloss ?? 0.4;
  const veins = recipe.veins ?? 0;
  const streak = recipe.style === "streak";
  const fbm = makeFbm(seed * 977 + 13);
  const r = rng(seed + 1);
  const ox = r() * 50;
  const oy = r() * 50;
  const angle = (recipe.angle ?? 0) + (r() - 0.5) * 0.5;
  const ca = Math.cos(angle);
  const sa = Math.sin(angle);
  const m = Math.min(w, h);
  const gw = Math.ceil(w / 2) + 3;
  const gh = Math.ceil(h / 2) + 3;
  const G = new Float32Array(gw * gh);
  const GQ = new Float32Array(gw * gh);
  const F = new Float32Array(w * h);
  const Q = new Float32Array(w * h);
  const pixels = new Uint8ClampedArray(w * h * 4);
  let row = 0;

  const field = (gy: number) => {
    for (let gx = 0; gx < gw; gx++) {
      const u = ((gx - 1) * 2 - w / 2) / m;
      const v = ((gy - 1) * 2 - h / 2) / m;
      let px = (u * ca - v * sa) * scale;
      let py = (u * sa + v * ca) * scale;
      if (streak) {
        px *= 0.14;
        py *= 2.2;
      }
      px += ox;
      py += oy;
      const qx = fbm(px, py, 3);
      const qy = fbm(px + 5.2, py + 1.3, 3);
      const rx = fbm(px + warp * qx + 1.7, py + warp * qy + 9.2, 3);
      const ry = fbm(px + warp * qx + 8.3, py + warp * qy + 2.8, 3);
      G[gy * gw + gx] = fbm(px + warp * rx, py + warp * ry, 4);
      GQ[gy * gw + gx] = Math.sqrt(qx * qx + qy * qy);
    }
  };

  const upsample = () => {
    const cr = (a: number, b: number, c: number, d: number) => (-a + 9 * b + 9 * c - d) / 16;
    const T = new Float32Array(w * gh);
    for (let gy = 0; gy < gh; gy++) {
      const ro = gy * gw;
      for (let x = 0; x < w; x++) {
        const c = (x >> 1) + 1;
        T[gy * w + x] = x & 1 ? cr(G[ro + c - 1], G[ro + c], G[ro + c + 1], G[ro + c + 2]) : G[ro + c];
      }
    }
    for (let y = 0; y < h; y++) {
      const c = (y >> 1) + 1;
      for (let x = 0; x < w; x++) {
        F[y * w + x] =
          y & 1 ? cr(T[(c - 1) * w + x], T[c * w + x], T[(c + 1) * w + x], T[(c + 2) * w + x]) : T[c * w + x];
        const gx = (x >> 1) + 1;
        const q0 = GQ[c * gw + gx];
        const qx = x & 1 ? (q0 + GQ[c * gw + gx + 1]) / 2 : q0;
        const q1 = y & 1 ? (x & 1 ? (GQ[(c + 1) * gw + gx] + GQ[(c + 1) * gw + gx + 1]) / 2 : GQ[(c + 1) * gw + gx]) : qx;
        Q[y * w + x] = (qx + q1) / 2;
      }
    }
  };

  const colorize = () => {
    const sample: number[] = [];
    const stride = Math.max(1, Math.floor(F.length / 4096));
    for (let i = 0; i < F.length; i += stride) sample.push(F[i]);
    sample.sort((a, b) => a - b);
    const lo = sample[Math.floor(sample.length * 0.02)];
    const hi = sample[Math.floor(sample.length * 0.98)];
    const k = 1 / (hi - lo || 1);
    const lx = -0.55;
    const ly = -0.65;
    const lz = 0.52;
    const slope = k * m * 0.012;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        let t = (F[i] - lo) * k;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        let j = 1;
        while (j < stops.length - 1 && stops[j].t < t) j++;
        const a = stops[j - 1];
        const b = stops[j];
        let f = (t - a.t) / (b.t - a.t || 1);
        f = f < 0 ? 0 : f > 1 ? 1 : f;
        f = f * f * (3 - 2 * f);
        const gx = (F[x < w - 1 ? i + 1 : i] - F[x > 0 ? i - 1 : i]) * slope;
        const gy = (F[y < h - 1 ? i + w : i] - F[y > 0 ? i - w : i]) * slope;
        const nd = (-gx * lx - gy * ly + lz) / Math.sqrt(gx * gx + gy * gy + 1);
        const spec = Math.pow(nd > 0 ? nd : 0, 24) * gloss * 255;
        const silk = 1 + 0.035 * Math.sin(t * 150 + Q[i] * 24);
        const vein = veins * Math.max(0, 1 - Math.abs(Q[i] - 0.42) * 14) * 0.6;
        const lit = (0.82 + 0.28 * nd) * silk * (1 - vein);
        pixels[i * 4] = (a.c[0] + (b.c[0] - a.c[0]) * f) * lit + spec;
        pixels[i * 4 + 1] = (a.c[1] + (b.c[1] - a.c[1]) * f) * lit + spec;
        pixels[i * 4 + 2] = (a.c[2] + (b.c[2] - a.c[2]) * f) * lit + spec;
        pixels[i * 4 + 3] = 255;
      }
    }
  };

  const step = (rows: number): boolean => {
    if (row >= gh) return true;
    const end = Math.min(gh, row + Math.max(1, rows));
    while (row < end) field(row++);
    if (row < gh) return false;
    upsample();
    colorize();
    return true;
  };

  return { width: w, height: h, pixels, step };
}

export function fanSlot(index: number, count: number): number {
  return count <= 1 ? 0 : (index / (count - 1)) * 2 - 1;
}

const recipeOf = (art: ArtPreset | ArtRecipe): ArtRecipe => (typeof art === "string" ? ART_PRESETS[art] : art);

type Painted = HTMLCanvasElement;
const artCache = new Map<string, Promise<Painted>>();
const jobQueue: { job: ArtJob; priority: number; done: (c: Painted) => void }[] = [];
let pumping = false;

function pump() {
  if (pumping) return;
  pumping = true;
  const tick = () => {
    const until = performance.now() + 7;
    while (jobQueue.length && performance.now() < until) {
      const head = jobQueue[0];
      if (head.job.step(4)) {
        jobQueue.shift();
        const c = document.createElement("canvas");
        c.width = head.job.width;
        c.height = head.job.height;
        c.getContext("2d")?.putImageData(
          new ImageData(head.job.pixels as Uint8ClampedArray<ArrayBuffer>, c.width, c.height),
          0,
          0
        );
        head.done(c);
      }
    }
    if (jobQueue.length) requestAnimationFrame(tick);
    else pumping = false;
  };
  requestAnimationFrame(tick);
}

function paint(recipe: ArtRecipe, seed: number, w: number, h: number, priority: number): Promise<Painted> {
  const key = JSON.stringify([recipe, seed, w, h]);
  let p = artCache.get(key);
  if (!p) {
    p = new Promise<Painted>((done) => {
      let at = jobQueue.length;
      while (at > 1 && jobQueue[at - 1].priority > priority) at--;
      jobQueue.splice(at, 0, { job: createArtJob(w, h, recipe, seed), priority, done });
      pump();
    });
    artCache.set(key, p);
  }
  return p;
}

function ArtCanvas({
  art,
  seed,
  w,
  h,
  className,
}: {
  art: ArtPreset | ArtRecipe;
  seed: number;
  w: number;
  h: number;
  density: number;
  priority: number;
  className?: string;
}) {
  const recipe = recipeOf(art);
  const cols = recipe.colors.length >= 2 ? recipe.colors : ["#e0f2fe", "#7dd3fc", "#fbcfe8"];
  const c0 = cols[0];
  const c1 = cols[Math.floor(cols.length / 2)] || cols[1];
  const c2 = cols[cols.length - 1];
  const c3 = cols[Math.max(0, Math.floor(cols.length * 0.28))] || c0;
  const deg = 122 + ((seed * 19) % 58);

  return (
    <div
      aria-hidden="true"
      className={className}
      style={{
        width: w,
        height: h,
        maxWidth: "none",
        background: `
          radial-gradient(88% 72% at 18% 22%, ${c0} 0%, transparent 62%),
          radial-gradient(76% 68% at 84% 28%, ${c2} 0%, transparent 60%),
          radial-gradient(82% 64% at 48% 88%, ${c3} 0%, transparent 64%),
          linear-gradient(${deg}deg, ${c0} 0%, ${c1} 52%, ${c2} 100%)
        `,
      }}
    />
  );
}

const W = 340;
const H = 272;
const HEADROOM = 58;
const FRONT_TOP = 74;
const FRONT_H = H - FRONT_TOP;
const SHEET_W = 272;
const SHEET_H = 184;
const BACK_PATH =
  "M0 56A22 22 0 0 1 22 34L146 34C170 34 172 0 198 0L318 0A22 22 0 0 1 340 22L340 250A22 22 0 0 1 318 272L22 272A22 22 0 0 1 0 250Z";
const FRONT_PATH =
  "M0 22A22 22 0 0 1 22 0L118 0C144 0 146 32 172 32L318 32A22 22 0 0 1 340 54L340 " +
  (FRONT_H - 22) +
  "A22 22 0 0 1 318 " +
  FRONT_H +
  "L22 " +
  FRONT_H +
  "A22 22 0 0 1 0 " +
  (FRONT_H - 22) +
  "Z";
const MAX_VISIBLE = 4;

const SAMPLE_FILES: FolderFile[] = [
  { name: "Track 01", meta: "Audio", art: "ember" },
  { name: "Track 02", meta: "Audio", art: "dusk" },
  { name: "Notes", meta: "Playlist" },
];

export default function GlassFolder({
  label = "My Files",
  meta,
  tone = "dark",
  art = "aurora",
  seed = 3,
  image,
  files: initialFiles = SAMPLE_FILES,
  action = "add",
  onAdd,
  onFilesChange,
  menu = [],
  labelPlacement = "bottom-left",
  open: openProp,
  defaultOpen = false,
  onOpenChange,
  onFileSelect,
  width = 300,
  appear = true,
  appearDelay = 0,
  className = "",
  style,
}: GlassFolderProps) {
  const uid = React.useId().replace(/:/g, "");
  const rootRef = React.useRef<HTMLDivElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);

  const [files, setFiles] = React.useState<FolderFile[]>(initialFiles);
  const [droppedIdx, setDroppedIdx] = React.useState<number | null>(null);
  const [bumping, setBumping] = React.useState(false);
  const [hovered, setHovered] = React.useState(false);
  const [focused, setFocused] = React.useState(false);
  const [menuOpen, setMenuOpen] = React.useState(false);
  const [revealed, setRevealed] = React.useState(!appear);
  const [openState, setOpenState] = React.useState(defaultOpen);
  const open = openProp ?? openState;

  // Keep internal files synced when parent updates playlist contents
  React.useEffect(() => {
    setFiles(initialFiles);
  }, [initialFiles]);

  const setOpen = (next: boolean) => {
    if (openProp === undefined) setOpenState(next);
    onOpenChange?.(next);
    if (!next) setMenuOpen(false);
  };

  // Scroll-into-view assembly entrance (matches appear + appearDelay)
  React.useEffect(() => {
    if (!appear || revealed) return;
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setRevealed(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          window.setTimeout(() => setRevealed(true), appearDelay);
          obs.disconnect();
        }
      },
      { threshold: 0.12 }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [appear, appearDelay, revealed]);

  // Close menu on outside click / Escape
  React.useEffect(() => {
    if (!menuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const handleAdd = (e: React.MouseEvent) => {
    e.stopPropagation();
    const added = onAdd?.(files);
    if (added === undefined && onAdd) return;
    const newFile: FolderFile = added || {
      name: `Untitled ${files.length + 1}`,
      meta: "Sheet",
    };
    const next = [...files, newFile];
    setFiles(next);
    onFilesChange?.(next);
    setDroppedIdx(next.length - 1);
    setBumping(true);
    window.setTimeout(() => setBumping(false), 380);
    window.setTimeout(() => setDroppedIdx(null), 550);
  };

  const scale = width / W;
  const stageH = (H + HEADROOM) * scale;
  const isDark = tone === "dark";
  const lifted = open || hovered || focused;
  const visible = files.slice(0, MAX_VISIBLE);

  const labelPosStyle: React.CSSProperties =
    labelPlacement === "top-left"
      ? { top: 48, left: 22, right: 76 }
      : labelPlacement === "top-right"
        ? { top: 48, right: 22, left: 76, textAlign: "right" }
        : { bottom: 20, left: 22, right: 78 };

  const frontRotateX = open ? -26 : hovered || focused ? -13 : 0;
  const frontScaleY = bumping ? 0.965 : 1;
  const folderClipBack = `url(#gf-back-${uid})`;
  const folderClipFront = `url(#gf-front-${uid})`;

  return (
    <div
      ref={rootRef}
      className={`relative select-none ${className}`}
      style={{
        width,
        height: stageH,
        opacity: revealed ? 1 : 0,
        transform: revealed ? "translateY(0) scale(1)" : "translateY(22px) scale(0.95)",
        transition:
          "opacity 0.58s cubic-bezier(0.22, 1, 0.36, 1), transform 0.68s cubic-bezier(0.22, 1, 0.36, 1)",
        ...style,
      }}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      {/* Inline SVG clip-path definitions for the molded folder geometry */}
      <svg width="0" height="0" aria-hidden="true" style={{ position: "absolute", pointerEvents: "none" }}>
        <defs>
          <clipPath id={`gf-back-${uid}`}>
            <path d={BACK_PATH} />
          </clipPath>
          <clipPath id={`gf-front-${uid}`}>
            <path d={FRONT_PATH} />
          </clipPath>
        </defs>
      </svg>

      {/* Scaled 340 × (272 + 58) stage */}
      <div
        style={{
          width: W,
          height: H + HEADROOM,
          transform: `scale(${scale})`,
          transformOrigin: "top left",
          position: "relative",
          perspective: 920,
        }}
      >
        {/* 1. Back panel holding liquid art or supplied image */}
        <div
          style={{
            position: "absolute",
            left: 0,
            top: HEADROOM,
            width: W,
            height: H,
            clipPath: folderClipBack,
            WebkitClipPath: folderClipBack,
            background: isDark ? "#12151a" : "#e5e9ef",
            boxShadow: isDark
              ? "0 24px 48px -18px rgba(0,0,0,0.75)"
              : "0 20px 44px -18px rgba(15,23,42,0.28)",
          }}
        >
          {image ? (
            <img
              src={image}
              alt=""
              loading="lazy"
              style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }}
            />
          ) : art !== "none" ? (
            <ArtCanvas art={art} seed={seed} w={W} h={H} density={0.55} priority={0} />
          ) : null}
          <div
            style={{
              position: "absolute",
              inset: 0,
              background: isDark
                ? "linear-gradient(180deg, rgba(255,255,255,0.12) 0%, rgba(0,0,0,0.28) 100%)"
                : "linear-gradient(180deg, rgba(255,255,255,0.38) 0%, rgba(0,0,0,0.06) 100%)",
              pointerEvents: "none",
            }}
          />
        </div>

        {/* 2. Real file sheets sitting between the back panel and frosted front pocket */}
        <div
          style={{
            position: "absolute",
            left: (W - SHEET_W) / 2,
            top: HEADROOM + 26,
            width: SHEET_W,
            height: SHEET_H,
            pointerEvents: open ? "auto" : "none",
          }}
        >
          {visible.map((file, i) => {
            const slot = fanSlot(i, visible.length);
            const isDropped = droppedIdx === i;
            const translateY = open
              ? -82 + Math.abs(slot) * 14
              : lifted
                ? -28 + i * 4
                : 12 + i * 3;
            const translateX = open ? slot * 58 : slot * 8;
            const rotate = open ? slot * 13 : slot * 2.2;
            const fileScale = open ? 0.94 : 0.96 - i * 0.015;
            const sheetBg = isDark ? "rgba(22, 26, 34, 0.94)" : "rgba(255, 255, 255, 0.96)";

            return (
              <button
                key={`${file.name}-${i}`}
                type="button"
                tabIndex={open ? 0 : -1}
                onClick={(e) => {
                  e.stopPropagation();
                  onFileSelect?.(file, i);
                }}
                style={{
                  position: "absolute",
                  inset: 0,
                  borderRadius: 18,
                  overflow: "hidden",
                  background: sheetBg,
                  border: isDark ? "1px solid rgba(255,255,255,0.18)" : "1px solid rgba(15,23,42,0.12)",
                  boxShadow: "0 12px 28px -10px rgba(0,0,0,0.5)",
                  transform: `translate3d(${translateX}px, ${isDropped ? -110 : translateY}px, 0) rotate(${rotate}deg) scale(${fileScale})`,
                  transition: `transform ${0.52 + i * 0.05}s cubic-bezier(0.22, 1.24, 0.36, 1)`,
                  zIndex: open ? 10 + i : visible.length - i,
                  cursor: open ? "pointer" : "default",
                  textAlign: "left",
                }}
              >
                {file.image ? (
                  <img
                    src={file.image}
                    alt={file.name}
                    loading="lazy"
                    style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover" }}
                  />
                ) : file.art ? (
                  <ArtCanvas
                    art={file.art}
                    seed={hashString(file.name) % 97}
                    w={SHEET_W}
                    h={SHEET_H}
                    density={0.42}
                    priority={1}
                  />
                ) : null}
                <div
                  style={{
                    position: "absolute",
                    inset: 0,
                    background:
                      file.image || file.art
                        ? "linear-gradient(180deg, rgba(0,0,0,0.08) 0%, rgba(0,0,0,0.68) 100%)"
                        : "none",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "flex-end",
                    padding: "12px 14px",
                  }}
                >
                  <div
                    style={{
                      fontSize: 14,
                      fontWeight: 700,
                      color: file.image || file.art || isDark ? "#ffffff" : "#0f172a",
                      whiteSpace: "nowrap",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                    }}
                  >
                    {file.name}
                  </div>
                  {file.meta && (
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 500,
                        color: file.image || file.art || isDark ? "rgba(255,255,255,0.72)" : "rgba(15,23,42,0.58)",
                        marginTop: 2,
                      }}
                    >
                      {file.meta}
                    </div>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        {/* 3. Frosted-glass front pocket leaning forward on its bottom hinge */}
        <div
          role="button"
          tabIndex={0}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setOpen(!open);
            }
          }}
          style={{
            position: "absolute",
            left: 0,
            top: HEADROOM + FRONT_TOP,
            width: W,
            height: FRONT_H,
            transformOrigin: "bottom center",
            transform: `rotateX(${frontRotateX}deg) scaleY(${frontScaleY})`,
            transition: "transform 0.56s cubic-bezier(0.22, 1.24, 0.36, 1)",
            cursor: "pointer",
            zIndex: 24,
            filter: "drop-shadow(0 18px 28px rgba(0,0,0,0.42))",
            outline: "none",
          }}
        >
          <div
            style={{
              position: "absolute",
              inset: 0,
              clipPath: folderClipFront,
              WebkitClipPath: folderClipFront,
              background: isDark
                ? "linear-gradient(155deg, rgba(28,34,44,0.58) 0%, rgba(12,16,22,0.72) 100%)"
                : "linear-gradient(155deg, rgba(255,255,255,0.72) 0%, rgba(235,241,248,0.56) 100%)",
              backdropFilter: "blur(24px) saturate(165%)",
              WebkitBackdropFilter: "blur(24px) saturate(165%)",
            }}
          >
            {/* Subtle specular top rim */}
            <div
              style={{
                position: "absolute",
                inset: 0,
                background: isDark
                  ? "linear-gradient(180deg, rgba(255,255,255,0.22) 0%, transparent 28%, rgba(255,255,255,0.06) 100%)"
                  : "linear-gradient(180deg, rgba(255,255,255,0.78) 0%, transparent 32%, rgba(255,255,255,0.22) 100%)",
                pointerEvents: "none",
              }}
            />

            {/* Label & rolling count */}
            <div style={{ position: "absolute", ...labelPosStyle }}>
              <div
                style={{
                  fontSize: 22,
                  fontWeight: 700,
                  letterSpacing: "-0.02em",
                  lineHeight: 1.15,
                  color: isDark ? "#ffffff" : "#0f172a",
                  whiteSpace: "nowrap",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                }}
              >
                {label}
              </div>
              <div
                style={{
                  fontSize: 13,
                  fontWeight: 500,
                  color: isDark ? "rgba(255,255,255,0.62)" : "rgba(15,23,42,0.58)",
                  marginTop: 4,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {meta ?? `${files.length} item${files.length === 1 ? "" : "s"}`}
              </div>
            </div>

            {/* Action key (+ or ···) */}
            {action !== "none" && (
              <div
                ref={menuRef}
                style={{ position: "absolute", bottom: 18, right: 18, zIndex: 30 }}
                onClick={(e) => e.stopPropagation()}
              >
                {action === "add" ? (
                  <button
                    type="button"
                    aria-label="Add item"
                    onClick={handleAdd}
                    style={{
                      width: 44,
                      height: 44,
                      borderRadius: 999,
                      border: isDark ? "1px solid rgba(255,255,255,0.26)" : "1px solid rgba(15,23,42,0.14)",
                      background: isDark ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.7)",
                      color: isDark ? "#ffffff" : "#0f172a",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: 24,
                      fontWeight: 400,
                      cursor: "pointer",
                      backdropFilter: "blur(12px)",
                      transition: "transform 0.28s cubic-bezier(0.22, 1.35, 0.36, 1)",
                    }}
                  >
                    +
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      aria-label="Folder options"
                      aria-expanded={menuOpen}
                      onClick={() => setMenuOpen((v) => !v)}
                      style={{
                        width: 44,
                        height: 44,
                        borderRadius: 999,
                        border: isDark ? "1px solid rgba(255,255,255,0.24)" : "1px solid rgba(15,23,42,0.14)",
                        background: isDark ? "rgba(255,255,255,0.12)" : "rgba(255,255,255,0.7)",
                        color: isDark ? "#ffffff" : "#0f172a",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        fontSize: 20,
                        letterSpacing: 1.5,
                        cursor: "pointer",
                        backdropFilter: "blur(12px)",
                      }}
                    >
                      ···
                    </button>
                    {menuOpen && (
                      <div
                        role="menu"
                        style={{
                          position: "absolute",
                          bottom: 52,
                          right: 0,
                          minWidth: 168,
                          borderRadius: 16,
                          padding: 6,
                          background: isDark ? "rgba(18,22,28,0.92)" : "rgba(255,255,255,0.92)",
                          backdropFilter: "blur(24px) saturate(160%)",
                          border: isDark ? "1px solid rgba(255,255,255,0.16)" : "1px solid rgba(15,23,42,0.12)",
                          boxShadow: "0 18px 40px -12px rgba(0,0,0,0.65)",
                          zIndex: 50,
                        }}
                      >
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setOpen(!open);
                            setMenuOpen(false);
                          }}
                          style={{
                            width: "100%",
                            textAlign: "left",
                            padding: "10px 12px",
                            borderRadius: 10,
                            fontSize: 13.5,
                            fontWeight: 600,
                            color: isDark ? "#ffffff" : "#0f172a",
                            background: "transparent",
                            border: "none",
                            cursor: "pointer",
                          }}
                        >
                          {open ? "Close folder" : "Open folder"}
                        </button>
                        {menu.map((item, idx) => (
                          <button
                            key={idx}
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              item.onSelect?.();
                              setMenuOpen(false);
                            }}
                            style={{
                              width: "100%",
                              textAlign: "left",
                              padding: "10px 12px",
                              borderRadius: 10,
                              fontSize: 13.5,
                              fontWeight: 600,
                              color: item.danger ? "#fb7185" : isDark ? "#e2e8f0" : "#1e293b",
                              background: "transparent",
                              border: "none",
                              cursor: "pointer",
                            }}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

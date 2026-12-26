import React, { useMemo } from 'react';
import { motion, type HTMLMotionProps } from 'motion/react';
import type { GlassAppearance, GlassMaterial, GlassMotionMode } from './types';

export const SQUIRCLE_SMOOTHING = 0.8125;
export const RUBBER_BAND_COEFF = 0.55;

/** Lightweight low-RAM / reduced-motion check */
export function isLowEndDevice(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.classList.contains('komo-low-end')) {
    return true;
  }
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { deviceMemory?: number };
  if (typeof nav.deviceMemory === 'number' && nav.deviceMemory <= 4) return true;
  if (typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 4) return true;
  return false;
}

/** Rubber-band resistance formula (coefficient 0.55) for drag-to-dismiss sheets */
export function rubberBand(offset: number, dimension: number, coeff = RUBBER_BAND_COEFF): number {
  const safeDim = Math.max(1, dimension);
  const abs = Math.abs(offset);
  const sign = offset < 0 ? -1 : 1;
  return sign * ((1.0 - 1.0 / ((abs * coeff) / safeDim + 1.0)) * safeDim);
}

/**
 * No-op placeholder kept for clean module compatibility.
 * Heavy SVG feDisplacementMap filters are intentionally omitted so even low-RAM
 * devices stay silky smooth with zero readback stalls.
 */
export const LiquidGlassDefs: React.FC = () => null;

export interface LiquidGlassProps extends React.HTMLAttributes<HTMLDivElement> {
  material?: GlassMaterial;
  appearance?: GlassAppearance;
  radius?: number;
  squircle?: boolean;
  refraction?: number;
  nested?: boolean;
  tint?: string;
  dispersion?: boolean;
  fluid?: boolean;
  interactive?: boolean;
  motionMode?: GlassMotionMode;
  layoutId?: string;
  children: React.ReactNode;
}

/**
 * Pure transparent, translucent frosted glass surface with crisp hairline specular edges.
 * Zero pink/red/purple tint, zero ResizeObserver, zero SVG displacement.
 */
export const LiquidGlass: React.FC<LiquidGlassProps> = ({
  material = 'regular',
  appearance = 'dark',
  radius = 24,
  nested = true,
  tint,
  dispersion = false,
  fluid = false,
  interactive = false,
  layoutId,
  squircle: _squircle,
  refraction: _refraction,
  motionMode: _motionMode,
  className = '',
  style,
  children,
  ...rest
}) => {
  const lowEnd = useMemo(() => isLowEndDevice(), []);
  const isDark = appearance === 'dark';
  const isClear = material === 'clear';

  // Only top-level non-nested floating chrome gets light GPU blur on capable devices
  const useBlur = !lowEnd && !nested;
  const blurCss = useBlur ? (isClear ? 'blur(16px) saturate(130%)' : 'blur(22px) saturate(140%)') : undefined;

  const baseFill = isDark
    ? isClear
      ? 'linear-gradient(155deg, rgba(255, 255, 255, 0.10) 0%, rgba(255, 255, 255, 0.04) 52%, rgba(255, 255, 255, 0.06) 100%)'
      : 'linear-gradient(155deg, rgba(255, 255, 255, 0.11) 0%, rgba(255, 255, 255, 0.05) 55%, rgba(15, 23, 42, 0.24) 100%)'
    : isClear
      ? 'linear-gradient(155deg, rgba(255, 255, 255, 0.62) 0%, rgba(255, 255, 255, 0.34) 100%)'
      : 'linear-gradient(155deg, rgba(255, 255, 255, 0.72) 0%, rgba(248, 250, 252, 0.44) 100%)';

  const borderCss = isDark
    ? dispersion
      ? '1px solid rgba(255, 255, 255, 0.22)'
      : '1px solid rgba(255, 255, 255, 0.14)'
    : '1px solid rgba(255, 255, 255, 0.78)';

  const shadowCss = isDark
    ? dispersion
      ? '0 16px 38px -14px rgba(0, 0, 0, 0.56), inset 0 1px 0 rgba(255, 255, 255, 0.26), inset 0 -1px 0 rgba(255, 255, 255, 0.06)'
      : '0 12px 30px -14px rgba(0, 0, 0, 0.46), inset 0 1px 0 rgba(255, 255, 255, 0.18), inset 0 -1px 0 rgba(255, 255, 255, 0.05)'
    : '0 10px 26px -12px rgba(15, 23, 42, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.92)';

  const mergedStyle: React.CSSProperties = {
    borderRadius: radius,
    background: tint ? `linear-gradient(145deg, ${tint}, rgba(15, 23, 42, 0.38) 78%)` : baseFill,
    border: borderCss,
    boxShadow: shadowCss,
    backdropFilter: blurCss,
    WebkitBackdropFilter: blurCss,
    ...style,
  };

  const interactiveCls = interactive
    ? 'transition-transform duration-150 active:scale-[0.982] hover:-translate-y-[1px]'
    : '';

  const highlightBg = isDark
    ? 'linear-gradient(180deg, rgba(255, 255, 255, 0.10) 0%, rgba(255, 255, 255, 0.01) 52%, transparent 100%)'
    : 'linear-gradient(180deg, rgba(255, 255, 255, 0.60) 0%, rgba(255, 255, 255, 0.08) 58%, transparent 100%)';

  if (fluid || layoutId) {
    return (
      <motion.div
        layoutId={layoutId}
        className={`relative overflow-hidden ${interactiveCls} ${className}`}
        style={mergedStyle}
        transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
        {...(rest as unknown as HTMLMotionProps<'div'>)}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-1/2"
          style={{ background: highlightBg }}
        />
        <div className="relative z-10 h-full w-full">{children}</div>
      </motion.div>
    );
  }

  return (
    <div
      className={`relative overflow-hidden ${interactiveCls} ${className}`}
      style={mergedStyle}
      {...rest}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-1/2"
        style={{ background: highlightBg }}
      />
      <div className="relative z-10 h-full w-full">{children}</div>
    </div>
  );
};

export interface LiquidGlassButtonProps extends Omit<HTMLMotionProps<'button'>, 'children'> {
  size?: 'icon' | 'sm' | 'md' | 'pill';
  material?: GlassMaterial;
  appearance?: GlassAppearance;
  refraction?: number;
  nested?: boolean;
  tint?: string;
  active?: boolean;
  interactive?: boolean;
  dispersion?: boolean;
  motionMode?: GlassMotionMode;
  children: React.ReactNode;
}

/**
 * Pure transparent, translucent glass button with clean specular rim.
 * Active state uses crisp frosted white translucent glass (zero pink/red/purple).
 */
export const LiquidGlassButton: React.FC<LiquidGlassButtonProps> = ({
  size = 'icon',
  material = 'clear',
  appearance = 'dark',
  tint,
  active = false,
  interactive = true,
  dispersion = false,
  className = '',
  style,
  type = 'button',
  children,
  ...rest
}) => {
  const isDark = appearance === 'dark';

  const sizeClasses =
    size === 'icon'
      ? 'h-10 w-10 rounded-full'
      : size === 'sm'
        ? 'h-8 px-3 rounded-full text-xs font-semibold'
        : size === 'pill'
          ? 'h-10 px-4 rounded-full text-xs font-semibold gap-1.5'
          : 'h-11 px-5 rounded-full text-sm font-semibold gap-2';

  const bgCss = active
    ? tint ||
      (isDark
        ? 'linear-gradient(155deg, rgba(255, 255, 255, 0.94) 0%, rgba(226, 232, 240, 0.86) 100%)'
        : 'linear-gradient(155deg, rgba(15, 23, 42, 0.88) 0%, rgba(30, 41, 59, 0.80) 100%)')
    : isDark
      ? material === 'clear'
        ? 'linear-gradient(155deg, rgba(255, 255, 255, 0.11) 0%, rgba(255, 255, 255, 0.04) 100%)'
        : 'linear-gradient(155deg, rgba(255, 255, 255, 0.14) 0%, rgba(255, 255, 255, 0.06) 100%)'
      : 'linear-gradient(160deg, rgba(255, 255, 255, 0.72) 0%, rgba(255, 255, 255, 0.42) 100%)';

  const textCls = active
    ? tint
      ? 'text-white'
      : isDark
        ? 'text-slate-950'
        : 'text-white'
    : isDark
      ? 'text-white/90 hover:text-white'
      : 'text-slate-800 hover:text-slate-950';

  const borderCss = active
    ? isDark
      ? '1px solid rgba(255, 255, 255, 0.96)'
      : '1px solid rgba(255, 255, 255, 0.32)'
    : isDark
      ? dispersion
        ? '1px solid rgba(255, 255, 255, 0.28)'
        : '1px solid rgba(255, 255, 255, 0.16)'
      : '1px solid rgba(255, 255, 255, 0.85)';

  const shadowCss = active
    ? isDark
      ? '0 8px 22px -8px rgba(0, 0, 0, 0.50), inset 0 1px 0 rgba(255, 255, 255, 1)'
      : '0 8px 20px -8px rgba(15, 23, 42, 0.32), inset 0 1px 0 rgba(255, 255, 255, 0.28)'
    : isDark
      ? '0 6px 16px -8px rgba(0, 0, 0, 0.44), inset 0 1px 0 rgba(255, 255, 255, 0.20)'
      : '0 4px 14px -6px rgba(15, 23, 42, 0.10), inset 0 1px 0 rgba(255, 255, 255, 0.95)';

  return (
    <motion.button
      type={type}
      whileTap={interactive ? { scale: 0.92 } : undefined}
      transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
      className={`relative inline-flex items-center justify-center overflow-hidden select-none whitespace-nowrap shrink-0 cursor-pointer transition-shadow duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 disabled:opacity-45 disabled:pointer-events-none ${sizeClasses} ${textCls} ${className}`}
      style={{
        background: bgCss,
        border: borderCss,
        boxShadow: shadowCss,
        ...style,
      }}
      {...rest}
    >
      {/* Top glossy specular edge */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-1 top-[1px] h-[45%] rounded-full"
        style={{
          background: active
            ? 'linear-gradient(180deg, rgba(255, 255, 255, 0.38) 0%, rgba(255, 255, 255, 0.04) 100%)'
            : isDark
              ? 'linear-gradient(180deg, rgba(255, 255, 255, 0.18) 0%, rgba(255, 255, 255, 0.01) 100%)'
              : 'linear-gradient(180deg, rgba(255, 255, 255, 0.85) 0%, rgba(255, 255, 255, 0.10) 100%)',
        }}
      />
      <span className="relative z-10 inline-flex items-center justify-center gap-1.5">{children}</span>
    </motion.button>
  );
};

export interface WarmToggleSwitchProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  className?: string;
}

/**
 * Rounded frosted-glass toggle switch with soft warm orange & cream lighting,
 * subtle inner sheen, and crisp layered depth.
 */
export const WarmToggleSwitch: React.FC<WarmToggleSwitchProps> = ({
  checked,
  onChange,
  label = 'Toggle switch',
  className = '',
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    onClick={() => onChange(!checked)}
    className={`relative inline-flex h-8 w-[58px] shrink-0 items-center rounded-full p-1 cursor-pointer transition-all duration-250 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-orange-300/90 ${className}`}
    style={{
      background: checked
        ? 'linear-gradient(135deg, #ffedd5 0%, #fdba74 32%, #fb923c 68%, #ea580c 100%)'
        : 'linear-gradient(145deg, rgba(255, 247, 237, 0.92) 0%, rgba(254, 215, 170, 0.52) 100%)',
      border: checked
        ? '1px solid rgba(255, 237, 213, 0.92)'
        : '1px solid rgba(255, 247, 237, 0.78)',
      boxShadow: checked
        ? '0 6px 18px -6px rgba(234, 88, 12, 0.56), 0 0 12px -2px rgba(251, 146, 60, 0.45), inset 0 1.5px 1px rgba(255, 255, 255, 0.72), inset 0 -1.5px 3px rgba(194, 65, 12, 0.22)'
        : '0 4px 12px -6px rgba(154, 52, 18, 0.24), inset 0 1.5px 2px rgba(255, 255, 255, 0.85), inset 0 -1px 2px rgba(251, 146, 60, 0.18)',
    }}
  >
    {/* Subtle frosted specular sheen along top edge of track */}
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-1.5 top-[1px] h-[42%] rounded-full"
      style={{
        background: 'linear-gradient(180deg, rgba(255, 255, 255, 0.65) 0%, rgba(255, 255, 255, 0.05) 100%)',
      }}
    />
    {/* Glossy cream & pearl rounded thumb */}
    <span
      className={`relative z-10 h-6 w-6 rounded-full transition-transform duration-250 ease-out ${
        checked ? 'translate-x-[24px]' : 'translate-x-0'
      }`}
      style={{
        background: checked
          ? 'linear-gradient(145deg, #fffdf8 0%, #fff7ed 58%, #fed7aa 100%)'
          : 'linear-gradient(145deg, #ffffff 0%, #fff7ed 68%, #ffedd5 100%)',
        border: '1px solid rgba(255, 255, 255, 0.96)',
        boxShadow: checked
          ? '0 3px 10px -2px rgba(154, 52, 18, 0.36), inset 0 1.5px 1px #ffffff'
          : '0 3px 8px -2px rgba(124, 45, 18, 0.22), inset 0 1.5px 1px #ffffff',
      }}
    />
  </button>
);

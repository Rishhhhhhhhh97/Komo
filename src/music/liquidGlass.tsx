import React from 'react';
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
 * Pure Matte AMOLED Black Surface matching Kōmō's Dynamic Island aesthetic.
 * Zero backdrop-blur, zero glass gloss, crisp subtle borders & bouncy spring motion.
 */
export const LiquidGlass: React.FC<LiquidGlassProps> = ({
  material = 'regular',
  appearance = 'dark',
  radius = 24,
  nested: _nested = true,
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
  const isDark = appearance === 'dark';
  const isClear = material === 'clear';

  const baseFill = isDark
    ? isClear
      ? '#0a0a0a'
      : '#101010'
    : '#f4f4f5';

  const borderCss = isDark
    ? dispersion
      ? '1px solid rgba(255, 255, 255, 0.14)'
      : '1px solid rgba(255, 255, 255, 0.08)'
    : '1px solid rgba(15, 23, 42, 0.12)';

  const shadowCss = isDark
    ? '0 10px 28px -12px rgba(0, 0, 0, 0.85)'
    : '0 6px 20px -10px rgba(15, 23, 42, 0.12)';

  const mergedStyle: React.CSSProperties = {
    borderRadius: radius,
    background: tint || baseFill,
    border: borderCss,
    boxShadow: shadowCss,
    ...style,
  };

  const interactiveCls = interactive
    ? 'transition-transform duration-150 active:scale-[0.97]'
    : '';

  if (fluid || layoutId) {
    return (
      <motion.div
        layoutId={layoutId}
        className={`relative overflow-hidden ${interactiveCls} ${className}`}
        style={mergedStyle}
        transition={{ type: 'spring', stiffness: 460, damping: 28, mass: 0.7 }}
        {...(rest as unknown as HTMLMotionProps<'div'>)}
      >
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
 * Pure Matte AMOLED Button matching Kōmō's Dynamic Island aesthetic.
 * Active state uses crisp solid white on true black. Zero blur, zero glossy shine.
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
    ? tint || (isDark ? '#ffffff' : '#000000')
    : isDark
      ? material === 'clear'
        ? '#141414'
        : '#181818'
      : '#e4e4e7';

  const textCls = active
    ? tint
      ? 'text-white'
      : isDark
        ? 'text-black'
        : 'text-white'
    : isDark
      ? 'text-white/90 hover:text-white'
      : 'text-slate-800 hover:text-black';

  const borderCss = active
    ? isDark
      ? '1px solid #ffffff'
      : '1px solid #000000'
    : isDark
      ? dispersion
        ? '1px solid rgba(255, 255, 255, 0.16)'
        : '1px solid rgba(255, 255, 255, 0.09)'
      : '1px solid rgba(0, 0, 0, 0.12)';

  return (
    <motion.button
      type={type}
      whileTap={interactive ? { scale: 0.9 } : undefined}
      transition={{ type: 'spring', stiffness: 520, damping: 24, mass: 0.6 }}
      className={`mw-btn-core relative inline-flex items-center justify-center leading-none overflow-hidden select-none whitespace-nowrap shrink-0 cursor-pointer transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 disabled:opacity-45 disabled:pointer-events-none ${sizeClasses} ${textCls} ${className}`}
      style={{
        background: bgCss,
        border: borderCss,
        ...style,
      }}
      {...rest}
    >
      <span className="relative z-10 inline-flex items-center justify-center gap-1.5 leading-none">{children}</span>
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
 * Clean Matte AMOLED Toggle Switch matching Dynamic Island aesthetic.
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
    className={`relative inline-flex h-8 w-[56px] shrink-0 items-center rounded-full p-1 cursor-pointer transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${className}`}
    style={{
      background: checked ? '#22c55e' : '#1f1f1f',
      border: checked ? '1px solid #4ade80' : '1px solid rgba(255, 255, 255, 0.14)',
    }}
  >
    <span
      className={`relative z-10 h-6 w-6 rounded-full bg-white transition-transform duration-200 ease-out ${
        checked ? 'translate-x-[22px]' : 'translate-x-0'
      }`}
    />
  </button>
);

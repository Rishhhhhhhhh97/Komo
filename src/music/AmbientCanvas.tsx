import React from 'react';
import type { DominantPalette } from './types';

interface AmbientCanvasProps {
  palette: DominantPalette;
  isPlaying: boolean;
  dimOpacity: number;
  blendWithLiveWallpaper?: boolean;
}

/**
 * Zero-CPU Transparent Translucent Smoked-Glass Backdrop (100% opaque — isolates Music World cleanly).
 * Neutral charcoal/obsidian base with whisper-soft translucent silver-white specular mist.
 * Zero harsh pink/red/purple washes, zero requestAnimationFrame overhead.
 */
export const AmbientCanvas: React.FC<AmbientCanvasProps> = ({
  isPlaying,
  dimOpacity,
}) => {
  const sheen = isPlaying ? 0.14 : 0.10;
  const scrimAlpha = Math.max(0.18, Math.min(0.72, dimOpacity * 0.58));

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
      style={{
        background:
          'linear-gradient(160deg, #0b0d12 0%, #13161d 42%, #0e1116 74%, #07080b 100%)',
      }}
    >
      {/* Subtle top-left translucent silver-white light refraction */}
      <div
        className="absolute inset-0 transition-opacity duration-700"
        style={{
          background:
            'radial-gradient(68% 52% at 18% 10%, rgba(255, 255, 255, 0.16) 0%, rgba(203, 213, 225, 0.06) 44%, transparent 74%)',
          opacity: sheen / 0.14,
        }}
      />
      {/* Subtle lower-right cool slate depth haze */}
      <div
        className="absolute inset-0 transition-opacity duration-700"
        style={{
          background:
            'radial-gradient(64% 48% at 86% 84%, rgba(148, 163, 184, 0.12) 0%, rgba(100, 116, 139, 0.05) 48%, transparent 76%)',
          opacity: 0.9,
        }}
      />
      {/* Adjustable neutral contrast scrim */}
      <div
        className="absolute inset-0 transition-opacity duration-300"
        style={{
          background: 'rgba(6, 8, 12, 0.85)',
          opacity: scrimAlpha,
        }}
      />
    </div>
  );
};

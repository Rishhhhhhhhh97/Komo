import React from 'react';
import type { DominantPalette } from './types';

interface AmbientCanvasProps {
  palette: DominantPalette;
  isPlaying: boolean;
  dimOpacity: number;
  blendWithLiveWallpaper?: boolean;
}

/**
 * Pure Matte AMOLED Black Canvas (#000000) matching the Dynamic Island aesthetic.
 * Zero glass, zero haze, zero blur, zero GPU overhead.
 */
export const AmbientCanvas: React.FC<AmbientCanvasProps> = () => {
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden bg-black"
      style={{ background: '#000000' }}
    />
  );
};

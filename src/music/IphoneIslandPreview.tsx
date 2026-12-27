import React, { useEffect, useRef } from 'react';
import { render } from 'lit-html';
import { X, Play, Pause, SkipForward, SkipBack } from 'lucide-react';
import { Iphone } from '@/src/components/iphone';
import { html } from '@/lib/html';
import type { Track } from './types';

interface IphoneIslandPreviewProps {
  open: boolean;
  track: Track | null;
  isPlaying: boolean;
  onClose: () => void;
  onTogglePlay: () => void;
  onNext: () => void;
  onPrev: () => void;
}

/**
 * Pure AMOLED Black React wrapper mounting the real `src/components/iphone.ts`
 * component (Dynamic Island notch, side buttons, lit-html helpers) with the
 * active music track displayed inside the iPhone frame. Zero blur, zero glass.
 */
export const IphoneIslandPreview: React.FC<IphoneIslandPreviewProps> = ({
  open,
  track,
  isPlaying,
  onClose,
  onTogglePlay,
  onNext,
  onPrev,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!open || !el) return;

    const screenOverlay = html`
      <div class="absolute inset-0 flex flex-col justify-between bg-black text-white p-5 pt-16 pb-7 select-none">
        <div class="flex flex-col items-center gap-4 mt-4">
          <div class="w-44 h-44 rounded-2xl overflow-hidden bg-[#121212] border border-white/10 shadow-2xl">
            ${track?.artwork
              ? html`<img src=${track.artwork} alt=${track.title} class="w-full h-full object-cover" />`
              : html`<div class="w-full h-full flex items-center justify-center text-white/30 text-xs">No Art</div>`}
          </div>
          <div class="text-center px-2 w-full">
            <div class="text-base font-bold text-white truncate">${track?.title || 'Nothing Playing'}</div>
            <div class="text-xs text-white/55 truncate mt-0.5">${track?.artist || 'Kōmō Music'}</div>
          </div>
        </div>

        <div class="flex flex-col items-center gap-3 pb-2">
          <div class="flex items-center gap-5">
            <button
              type="button"
              aria-label="Previous track"
              @click=${() => onPrev()}
              class="w-10 h-10 rounded-full bg-[#161616] border border-white/10 text-white flex items-center justify-center active:scale-90 transition-transform"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M19 20 9 12l10-8v16ZM5 19V5h2v14H5Z" />
              </svg>
            </button>
            <button
              type="button"
              aria-label=${isPlaying ? 'Pause' : 'Play'}
              @click=${() => onTogglePlay()}
              class="w-14 h-14 rounded-full bg-white text-black flex items-center justify-center active:scale-90 transition-transform"
            >
              ${isPlaying
                ? html`<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>`
                : html`<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M6 4l15 8-15 8V4z"/></svg>`}
            </button>
            <button
              type="button"
              aria-label="Next track"
              @click=${() => onNext()}
              class="w-10 h-10 rounded-full bg-[#161616] border border-white/10 text-white flex items-center justify-center active:scale-90 transition-transform"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M5 4l10 8-10 8V4Zm14 1v14h-2V5h2Z" />
              </svg>
            </button>
          </div>
          <div class="w-28 h-1 rounded-full bg-white/25 mt-2"></div>
        </div>
      </div>
    `;

    render(
      Iphone(
        {
          class: 'w-[280px] sm:w-[300px] mx-auto drop-shadow-2xl komo-iphone-amoled',
          alt: track ? `${track.title} by ${track.artist}` : 'Kōmō Music iPhone Preview',
        },
        screenOverlay
      ),
      el
    );

    // Apply crisp AMOLED black colors to the SVG frame and Dynamic Island pill
    const frameRects = el.querySelectorAll('[data-slot="iphone-frame"] rect, [data-slot="iphone-frame"] path');
    if (frameRects.length >= 6) {
      // Side buttons & outer bezel
      frameRects.forEach((node, idx) => {
        if (idx === 5) {
          node.setAttribute('fill', '#000000');
        } else {
          node.setAttribute('fill', '#27272a');
        }
      });
    }
    const islandRect = el.querySelector('[data-slot="iphone-island"] rect');
    if (islandRect) islandRect.setAttribute('fill', '#000000');
    const islandLens = el.querySelector('[data-slot="iphone-island"] circle');
    if (islandLens) islandLens.setAttribute('fill', '#1f2937');
  }, [open, track, isPlaying, onNext, onPrev, onTogglePlay]);

  if (!open) return null;

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-[1090] bg-black/95 flex flex-col items-center justify-center p-4 select-none"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm flex flex-col items-center gap-4"
      >
        <div className="w-full flex items-center justify-between px-1">
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-white/45">iPhone Preview</p>
            <h3 className="text-base font-bold text-white">Dynamic Island</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close iPhone preview"
            className="w-9 h-9 rounded-full bg-[#161616] border border-white/10 text-white flex items-center justify-center active:scale-90 transition-transform"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div ref={hostRef} className="w-full flex justify-center" />

        {/* Quick external controls fallback for accessibility */}
        <div className="flex items-center gap-3 text-xs text-white/50">
          <button type="button" onClick={onPrev} className="p-2 hover:text-white" aria-label="Previous">
            <SkipBack className="w-4 h-4" />
          </button>
          <button type="button" onClick={onTogglePlay} className="px-4 py-1.5 rounded-full bg-[#161616] border border-white/10 text-white font-semibold flex items-center gap-1.5">
            {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span>{isPlaying ? 'Pause' : 'Play'}</span>
          </button>
          <button type="button" onClick={onNext} className="p-2 hover:text-white" aria-label="Next">
            <SkipForward className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
};

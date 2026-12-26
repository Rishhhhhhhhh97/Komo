import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence, useMotionValue, useTransform, animate } from 'motion/react';
import {
  AlignLeft,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  Clock,
  Disc3,
  Download,
  Heart,
  ListMusic,
  ListPlus,
  MessageSquareShare,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Share2,
  Shuffle,
  SkipBack,
  SkipForward,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { LiquidGlass, LiquidGlassButton, WarmToggleSwitch, rubberBand } from './liquidGlass';
import type { AudioQuality, DominantPalette, LyricsPayload, Playlist, RepeatMode, Track } from './types';

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, '0')}`;
}

/**
 * Iridescent Bubble Audio Visualizer Orb with seamless cover-art overlay (no harsh edges).
 * Pure GPU-composited transforms + feathered radial mask for silky 60fps on low-RAM devices.
 */
export const IridescentAudioOrb: React.FC<{
  src?: string;
  alt: string;
  isPlaying: boolean;
}> = ({ src, alt, isPlaying }) => {
  const [pulse, setPulse] = useState(0);

  useEffect(() => {
    if (!isPlaying) {
      setPulse(0);
      return;
    }
    let raf = 0;
    let last = 0;
    const t0 = performance.now();
    const tick = (now: number) => {
      // Throttled ~24fps organic multi-harmonic pulse so CPU stays near zero
      if (now - last >= 42) {
        last = now;
        const t = (now - t0) / 1000;
        const raw =
          0.45 * Math.sin(t * 5.2) +
          0.32 * Math.sin(t * 8.7 + 1.1) +
          0.23 * Math.sin(t * 13.4 + 2.3);
        setPulse(Math.max(0, Math.min(1, (raw + 1) * 0.5)));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying]);

  const orbScale = isPlaying ? 1 + pulse * 0.068 : 0.94;
  const ring1Scale = isPlaying ? 1.06 + pulse * 0.16 : 1.0;
  const ring2Scale = isPlaying ? 1.12 + pulse * 0.24 : 1.02;

  return (
    <div className="relative flex items-center justify-center w-[280px] h-[280px] sm:w-[308px] sm:h-[308px] select-none">
      {/* Outer iridescent expanding sound halos */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-3 rounded-full transition-transform duration-150"
        style={{
          transform: `scale(${ring2Scale.toFixed(3)})`,
          opacity: isPlaying ? 0.22 + pulse * 0.26 : 0.10,
          background:
            'radial-gradient(circle, transparent 48%, rgba(56,189,248,0.34) 68%, rgba(168,85,247,0.28) 82%, transparent 100%)',
        }}
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-5 rounded-full transition-transform duration-100"
        style={{
          transform: `scale(${ring1Scale.toFixed(3)})`,
          opacity: isPlaying ? 0.34 + pulse * 0.34 : 0.16,
          border: '1.5px solid rgba(255, 255, 255, 0.22)',
          boxShadow:
            '0 0 38px -6px rgba(56, 189, 248, 0.45), 0 0 54px -10px rgba(167, 139, 250, 0.38)',
        }}
      />

      {/* Main Iridescent Glass Bubble Sphere */}
      <div
        className="relative w-[228px] h-[228px] sm:w-[252px] sm:h-[252px] rounded-full overflow-hidden flex items-center justify-center transition-transform duration-100"
        style={{
          transform: `scale(${orbScale.toFixed(3)})`,
          boxShadow:
            '0 22px 56px -12px rgba(0, 0, 0, 0.72), 0 0 42px -6px rgba(56, 189, 248, 0.38), 0 0 34px -8px rgba(192, 132, 252, 0.34), inset 0 2px 18px rgba(255, 255, 255, 0.44), inset 0 -14px 28px rgba(15, 23, 42, 0.56)',
        }}
      >
        {/* Rotating iridescent liquid bubble shell */}
        <div
          aria-hidden="true"
          className={`pointer-events-none absolute -inset-4 rounded-full mw-spin-slow ${isPlaying ? '' : 'mw-spin-paused'}`}
          style={{
            background:
              'conic-gradient(from 18deg, #22d3ee, #60a5fa, #a78bfa, #f472b6, #fb923c, #fef08a, #22d3ee)',
            filter: 'saturate(1.22)',
            opacity: 0.92,
          }}
        />
        {/* Deep dark glass core for contrast & ethereal bubble depth */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-[6px] rounded-full"
          style={{
            background:
              'radial-gradient(circle at 32% 28%, rgba(255,255,255,0.22) 0%, rgba(15,23,42,0.52) 48%, rgba(5,8,16,0.82) 100%)',
          }}
        />

        {/* Seamlessly blended album cover art (zero square borders!) */}
        {src ? (
          <img
            src={src}
            alt={alt}
            loading="eager"
            decoding="async"
            className={`relative z-10 w-full h-full object-cover mw-spin-slow ${isPlaying ? '' : 'mw-spin-paused'}`}
            style={{
              animationDuration: '28s',
              opacity: 0.88,
              WebkitMaskImage:
                'radial-gradient(circle at 50% 50%, rgba(0,0,0,1) 42%, rgba(0,0,0,0.72) 64%, rgba(0,0,0,0.18) 82%, transparent 98%)',
              maskImage:
                'radial-gradient(circle at 50% 50%, rgba(0,0,0,1) 42%, rgba(0,0,0,0.72) 64%, rgba(0,0,0,0.18) 82%, transparent 98%)',
            }}
          />
        ) : (
          <Disc3 className="relative z-10 w-16 h-16 text-white/80" />
        )}

        {/* Iridescent chromatic rim refraction overlay */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-20 rounded-full"
          style={{
            boxShadow:
              'inset 0 0 22px rgba(255, 255, 255, 0.34), inset 6px -6px 24px rgba(56, 189, 248, 0.42), inset -6px 6px 24px rgba(251, 146, 60, 0.28), inset 0 -10px 26px rgba(168, 85, 247, 0.36)',
          }}
        />

        {/* High-gloss bubble top specular reflection */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute top-[9%] left-[18%] z-30 w-[52%] h-[28%] rounded-full"
          style={{
            background:
              'linear-gradient(180deg, rgba(255, 255, 255, 0.62) 0%, rgba(255, 255, 255, 0.08) 72%, transparent 100%)',
            transform: 'rotate(-16deg)',
          }}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute bottom-[14%] right-[20%] z-30 w-[20%] h-[10%] rounded-full"
          style={{
            background: 'radial-gradient(circle, rgba(255,255,255,0.45) 0%, transparent 74%)',
            transform: 'rotate(-20deg)',
          }}
        />
      </div>
    </div>
  );
};

export const TrackArtwork: React.FC<{
  src?: string;
  alt: string;
  className?: string;
  radius?: number;
}> = ({ src, alt, className = 'w-12 h-12', radius = 14 }) => {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setLoaded(false);
    setFailed(false);
  }, [src]);

  if (!src || failed) {
    return (
      <div
        className={`relative flex items-center justify-center overflow-hidden text-white/75 shrink-0 ${className}`}
        style={{
          borderRadius: radius,
          background: 'linear-gradient(135deg, rgba(255,255,255,0.14) 0%, rgba(255,255,255,0.05) 100%)',
          border: '1px solid rgba(255,255,255,0.14)',
        }}
      >
        <Disc3 className="w-5 h-5" />
      </div>
    );
  }

  return (
    <div
      className={`relative overflow-hidden bg-white/10 shrink-0 ${className}`}
      style={{
        borderRadius: radius,
        boxShadow: '0 6px 18px -6px rgba(0, 0, 0, 0.45)',
      }}
    >
      {!loaded && <div className="absolute inset-0 mw-skeleton" />}
      <img
        src={src}
        alt={alt}
        loading="lazy"
        decoding="async"
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
        className={`h-full w-full object-cover transition-opacity duration-200 ${loaded ? 'opacity-100' : 'opacity-0'}`}
      />
    </div>
  );
};

export const PlaylistCover: React.FC<{ playlist: Playlist; sizeClass?: string; radius?: number }> = ({
  playlist,
  sizeClass = 'w-full aspect-square',
  radius = 18,
}) => {
  const uniqueArts = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const t of playlist.tracks || []) {
      if (t?.artwork && !seen.has(t.artwork)) {
        seen.add(t.artwork);
        out.push(t.artwork);
      }
      if (out.length >= 4) break;
    }
    return out;
  }, [playlist.tracks]);

  if (uniqueArts.length >= 4) {
    return (
      <div className={`grid grid-cols-2 grid-rows-2 overflow-hidden ${sizeClass}`} style={{ borderRadius: radius }}>
        {uniqueArts.map((a, i) => (
          <img key={`${a}-${i}`} src={a} alt="" loading="lazy" className="h-full w-full object-cover" />
        ))}
      </div>
    );
  }
  if (uniqueArts.length >= 1) {
    return <TrackArtwork src={uniqueArts[0]} alt={playlist.name} className={sizeClass} radius={radius} />;
  }
  return (
    <div
      className={`flex items-center justify-center text-white ${sizeClass}`}
      style={{
        borderRadius: radius,
        background: playlist.gradient || 'linear-gradient(135deg, rgba(255,255,255,0.18), rgba(100,116,139,0.28))',
      }}
    >
      <ListMusic className="w-8 h-8" />
    </div>
  );
};

export const SkeletonRow: React.FC = () => (
  <div className="flex items-center gap-3 p-2.5 rounded-2xl bg-white/10 border border-white/15">
    <div className="w-12 h-12 rounded-xl mw-skeleton shrink-0" />
    <div className="flex-1 min-w-0 space-y-2">
      <div className="h-3.5 w-3/5 rounded-full mw-skeleton" />
      <div className="h-2.5 w-2/5 rounded-full mw-skeleton" />
    </div>
    <div className="w-9 h-9 rounded-full mw-skeleton shrink-0" />
  </div>
);

/** Debounced IntersectionObserver sentinel for silky infinite scroll */
export const InfiniteSentinel: React.FC<{
  hasMore: boolean;
  isLoading: boolean;
  onLoadMore: () => void;
  rootRef?: React.RefObject<HTMLElement | null>;
  label?: string;
}> = ({ hasMore, isLoading, onLoadMore, rootRef, label }) => {
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const cbRef = useRef(onLoadMore);
  cbRef.current = onLoadMore;
  const lastFireRef = useRef(0);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !hasMore || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry || !entry.isIntersecting) return;
        const now = Date.now();
        if (isLoading || now - lastFireRef.current < 420) return;
        lastFireRef.current = now;
        cbRef.current();
      },
      {
        root: rootRef?.current || null,
        rootMargin: '220px 0px',
        threshold: 0.01,
      }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [hasMore, isLoading, rootRef]);

  if (!hasMore && !isLoading) {
    return (
      <div className="py-6 text-center text-xs font-medium text-white/50">
        {label || 'You reached the end of this list'}
      </div>
    );
  }
  return (
    <div ref={sentinelRef} className="py-4 space-y-2.5">
      {isLoading && (
        <>
          <SkeletonRow />
          <SkeletonRow />
        </>
      )}
    </div>
  );
};

export const TrackRow: React.FC<{
  track: Track;
  isActive: boolean;
  isPlaying: boolean;
  isLiked: boolean;
  isDownloading: boolean;
  tint: string;
  onPlay: () => void;
  onToggleLike: () => void;
  onAddPlaylist: () => void;
  onDownload: () => void;
  onRemove?: () => void;
}> = ({
  track,
  isActive,
  isPlaying,
  isLiked,
  isDownloading,
  onPlay,
  onToggleLike,
  onAddPlaylist,
  onDownload,
  onRemove,
}) => {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onPlay}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onPlay();
        }
      }}
      className={`group relative flex items-center gap-3 p-2.5 rounded-2xl cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/60 ${
        isActive ? 'mw-track-row mw-track-row-active' : 'mw-track-row'
      }`}
    >
      <div className="relative shrink-0">
        <TrackArtwork src={track.artwork} alt={track.title} className="w-12 h-12" radius={13} />
        {isActive && isPlaying && (
          <div className="absolute inset-0 rounded-[13px] bg-black/50 flex items-end justify-center gap-[2.5px] pb-2.5">
            <span className="mw-eq-bar" />
            <span className="mw-eq-bar" />
            <span className="mw-eq-bar" />
          </div>
        )}
      </div>

      <div className="min-w-0 flex-1">
        <div className={`text-[13.5px] font-semibold truncate ${isActive ? 'text-white' : 'text-white/95'}`}>
          {track.title}
        </div>
        <div className="text-[11.5px] text-white/60 truncate mt-0.5">
          <span>{track.artist}</span>
          {track.album ? (
            <>
              <span className="mx-1.5 opacity-45">·</span>
              <span>{track.album}</span>
            </>
          ) : null}
        </div>
      </div>

      <span className="hidden sm:inline text-[11px] font-medium text-white/50 tabular-nums shrink-0 pr-1">
        {formatTime(track.durationSec)}
      </span>

      <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
        <LiquidGlassButton
          size="icon"
          material="clear"
          appearance="dark"
          aria-label="Download track"
          title="Download"
          onClick={onDownload}
          className="!h-9 !w-9"
        >
          {isDownloading ? (
            <span className="w-3.5 h-3.5 rounded-full border-2 border-white/30 border-t-white animate-spin" />
          ) : (
            <Download className="w-4 h-4 text-white/80" />
          )}
        </LiquidGlassButton>
        {onRemove ? (
          <LiquidGlassButton
            size="icon"
            material="clear"
            appearance="dark"
            aria-label="Remove from playlist"
            title="Remove"
            onClick={onRemove}
            className="!h-9 !w-9"
          >
            <X className="w-4 h-4 text-white/80" />
          </LiquidGlassButton>
        ) : (
          <LiquidGlassButton
            size="icon"
            material="clear"
            appearance="dark"
            aria-label="Add to playlist"
            title="Add to playlist"
            onClick={onAddPlaylist}
            className="!h-9 !w-9"
          >
            <ListPlus className="w-4 h-4 text-white/80" />
          </LiquidGlassButton>
        )}
        <LiquidGlassButton
          size="icon"
          material="clear"
          appearance="dark"
          active={isLiked}
          aria-label={isLiked ? 'Unlike track' : 'Like track'}
          title={isLiked ? 'Liked' : 'Like'}
          onClick={onToggleLike}
          className="!h-9 !w-9"
        >
          <Heart className={`w-4 h-4 ${isLiked ? 'fill-slate-950 text-slate-950' : 'text-white/80'}`} />
        </LiquidGlassButton>
      </div>
    </div>
  );
};

export const ShelfCard: React.FC<{
  track: Track;
  isActive: boolean;
  isPlaying: boolean;
  tint: string;
  onPlay: () => void;
}> = ({ track, isActive, isPlaying, onPlay }) => (
  <LiquidGlass
    material="regular"
    appearance="dark"
    radius={22}
    nested
    dispersion={isActive}
    interactive
    onClick={onPlay}
    className="w-[148px] sm:w-[162px] shrink-0 cursor-pointer group"
  >
    <div className="p-2.5 space-y-2.5">
      <div className="relative">
        <TrackArtwork src={track.artwork} alt={track.title} className="w-full aspect-square" radius={15} />
        <div
          className={`absolute bottom-2 right-2 w-8 h-8 rounded-full border border-white/60 flex items-center justify-center transition-all duration-150 ${
            isActive && isPlaying ? 'opacity-100 scale-100' : 'opacity-90 group-hover:scale-105'
          }`}
          style={{
            background: 'rgba(15, 23, 42, 0.72)',
            boxShadow: '0 6px 16px -4px rgba(0, 0, 0, 0.5)',
          }}
        >
          {isActive && isPlaying ? (
            <Pause className="w-3.5 h-3.5 fill-white text-white" />
          ) : (
            <Play className="w-3.5 h-3.5 fill-white text-white ml-0.5" />
          )}
        </div>
      </div>
      <div className="min-w-0 px-0.5">
        <div className="text-[13px] font-semibold text-white truncate">{track.title}</div>
        <div className="text-[11px] text-white/60 truncate mt-0.5">{track.artist}</div>
      </div>
    </div>
  </LiquidGlass>
);

export interface FullScreenPlayerProps {
  open: boolean;
  track: Track | null;
  palette: DominantPalette;
  isPlaying: boolean;
  isLiked: boolean;
  isDownloading: boolean;
  currentTime: number;
  duration: number;
  shuffle: boolean;
  repeat: RepeatMode;
  quality: AudioQuality;
  playbackRate: number;
  crossfadeSec: number;
  sleepRemainingMin: number | null;
  lyrics: LyricsPayload | null;
  lyricsLoading: boolean;
  queue: Track[];
  queueIndex: number;
  autoplayEnabled: boolean;
  onClose: () => void;
  onTogglePlay: () => void;
  onNext: () => void;
  onPrev: () => void;
  onSeek: (sec: number) => void;
  onToggleShuffle: () => void;
  onCycleRepeat: () => void;
  onToggleLike: () => void;
  onDownload: () => void;
  onAddPlaylist: () => void;
  onShareToChat: () => void;
  onPostStatus: () => void;
  onSetQuality: (q: AudioQuality) => void;
  onSetPlaybackRate: (r: number) => void;
  onSetCrossfade: (s: number) => void;
  onSetSleepTimer: (mins: number | null) => void;
  onToggleAutoplay: () => void;
  onPlayQueueIndex: (idx: number) => void;
  onMoveQueueItem: (from: number, to: number) => void;
  onRemoveQueueItem: (idx: number) => void;
  onClearUpcoming: () => void;
}

export const FullScreenPlayer: React.FC<FullScreenPlayerProps> = (props) => {
  const {
    open,
    track,
    palette,
    isPlaying,
    isLiked,
    isDownloading,
    currentTime,
    duration,
    shuffle,
    repeat,
    quality,
    playbackRate,
    crossfadeSec,
    sleepRemainingMin,
    lyrics,
    lyricsLoading,
    queue,
    queueIndex,
    autoplayEnabled,
    onClose,
  } = props;

  const [panel, setPanel] = useState<'art' | 'lyrics' | 'queue'>('art');
  const [showAudioOpts, setShowAudioOpts] = useState(false);
  const [dragSeekSec, setDragSeekSec] = useState<number | null>(null);
  const lyricsWrapRef = useRef<HTMLDivElement | null>(null);
  const activeLyricRef = useRef<HTMLButtonElement | null>(null);

  const dragY = useMotionValue(0);
  const sheetOpacity = useTransform(dragY, [0, 300], [1, 0.78]);
  const startYRef = useRef<number | null>(null);

  useEffect(() => {
    if (!open) {
      setPanel('art');
      setShowAudioOpts(false);
      dragY.set(0);
    }
  }, [open, dragY]);

  const activeLyricIdx = useMemo(() => {
    if (!lyrics?.hasSynced || !lyrics.synced.length) return -1;
    const ms = currentTime * 1000 + 180;
    let idx = -1;
    for (let i = 0; i < lyrics.synced.length; i++) {
      if (lyrics.synced[i].timeMs <= ms) idx = i;
      else break;
    }
    return idx;
  }, [lyrics, currentTime]);

  useEffect(() => {
    if (panel !== 'lyrics' || activeLyricIdx < 0 || !activeLyricRef.current) return;
    activeLyricRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [panel, activeLyricIdx]);

  const handleDragStart = (e: React.PointerEvent) => {
    startYRef.current = e.clientY;
  };
  const handleDragMove = (e: React.PointerEvent) => {
    if (startYRef.current === null) return;
    const raw = e.clientY - startYRef.current;
    if (raw > 0) {
      dragY.set(rubberBand(raw, window.innerHeight * 0.75, 0.55) * 1.4);
    } else {
      dragY.set(rubberBand(raw, 120, 0.55) * 0.3);
    }
  };
  const handleDragEnd = () => {
    if (startYRef.current === null) return;
    const cur = dragY.get();
    startYRef.current = null;
    if (cur > 92) {
      onClose();
      dragY.set(0);
    } else {
      animate(dragY, 0, { duration: 0.34, ease: [0.22, 1, 0.36, 1] });
    }
  };

  const displayTime = dragSeekSec !== null ? dragSeekSec : currentTime;
  const safeDur = duration > 0 ? duration : track?.durationSec || 180;
  const pct = Math.max(0, Math.min(100, (displayTime / safeDur) * 100));

  return (
    <AnimatePresence>
      {open && track && (
        <motion.div
          key="fullscreen-player"
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ duration: 0.32, ease: [0.22, 1, 0.36, 1] }}
          className="fixed inset-0 z-[1065] flex flex-col text-white overflow-hidden select-none"
          style={{
            background:
              'linear-gradient(160deg, #0b0d12 0%, #14171f 40%, #0e1116 74%, #07080b 100%)',
          }}
        >
          {/* Subtle neutral translucent silver sheen */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0"
            style={{
              background:
                'radial-gradient(72% 52% at 20% 12%, rgba(255,255,255,0.14) 0%, rgba(203,213,225,0.05) 45%, transparent 74%), radial-gradient(64% 48% at 84% 84%, rgba(148,163,184,0.10) 0%, transparent 74%)',
            }}
          />

          <motion.div
            style={{ y: dragY, opacity: sheetOpacity }}
            className="relative z-10 flex flex-col h-full w-full max-w-md mx-auto px-5"
          >
            {/* Drag handle + Top Bar */}
            <div
              onPointerDown={handleDragStart}
              onPointerMove={handleDragMove}
              onPointerUp={handleDragEnd}
              onPointerCancel={handleDragEnd}
              className="touch-none pt-3 pb-2"
              style={{ paddingTop: 'max(14px, env(safe-area-inset-top))' }}
            >
              <div className="mx-auto mb-3 h-1 w-10 rounded-full bg-white/30" />
              <div className="flex items-center justify-between gap-3">
                <LiquidGlassButton size="icon" appearance="dark" aria-label="Minimize player" onClick={onClose}>
                  <ChevronDown className="w-5 h-5" />
                </LiquidGlassButton>

                <div className="min-w-0 text-center flex-1">
                  <div className="text-[11px] font-medium text-white/60 truncate">Now Playing</div>
                  <div className="text-xs font-bold text-white truncate">{track.album || 'Single'}</div>
                </div>

                <LiquidGlassButton
                  size="icon"
                  appearance="dark"
                  active={showAudioOpts}
                  aria-label="Audio settings"
                  onClick={() => setShowAudioOpts((v) => !v)}
                >
                  <SlidersHorizontal className="w-4 h-4" />
                </LiquidGlassButton>
              </div>
            </div>

            {/* Audio Options Popover */}
            <AnimatePresence>
              {showAudioOpts && (
                <motion.div
                  initial={{ opacity: 0, y: -8, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -6, scale: 0.97 }}
                  transition={{ duration: 0.2 }}
                  className="mb-3"
                >
                  <LiquidGlass appearance="dark" radius={22} nested dispersion className="p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white/85">Quality</span>
                      <div className="flex items-center gap-1.5">
                        {(['96kbps', '160kbps', '320kbps'] as AudioQuality[]).map((q) => (
                          <LiquidGlassButton
                            key={q}
                            size="sm"
                            appearance="dark"
                            active={quality === q}
                            onClick={() => props.onSetQuality(q)}
                          >
                            {q === '320kbps' ? '320k' : q === '160kbps' ? '160k' : '96k'}
                          </LiquidGlassButton>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white/85">Speed</span>
                      <div className="flex items-center gap-1.5">
                        {[0.75, 1, 1.25, 1.5].map((r) => (
                          <LiquidGlassButton
                            key={r}
                            size="sm"
                            appearance="dark"
                            active={playbackRate === r}
                            onClick={() => props.onSetPlaybackRate(r)}
                          >
                            {r}x
                          </LiquidGlassButton>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white/85 flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5" /> Sleep
                      </span>
                      <div className="flex items-center gap-1.5">
                        {[null, 15, 30, 60].map((m) => (
                          <LiquidGlassButton
                            key={String(m)}
                            size="sm"
                            appearance="dark"
                            active={m === null ? sleepRemainingMin === null : sleepRemainingMin !== null && Math.abs(sleepRemainingMin - m) < 16}
                            onClick={() => props.onSetSleepTimer(m)}
                          >
                            {m === null ? 'Off' : `${m}m`}
                          </LiquidGlassButton>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-white/85">Crossfade</span>
                      <div className="flex items-center gap-1.5">
                        {[0, 3, 6].map((s) => (
                          <LiquidGlassButton
                            key={s}
                            size="sm"
                            appearance="dark"
                            active={crossfadeSec === s}
                            onClick={() => props.onSetCrossfade(s)}
                          >
                            {s === 0 ? 'Off' : `${s}s`}
                          </LiquidGlassButton>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 pt-1 border-t border-white/12">
                      <span className="text-xs font-semibold text-white/85 flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-white/75" /> Autoplay
                      </span>
                      <WarmToggleSwitch
                        checked={autoplayEnabled}
                        onChange={() => props.onToggleAutoplay()}
                        label="Toggle autoplay"
                      />
                    </div>
                  </LiquidGlass>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Primary Stage: Iridescent Audio-Reactive Bubble Orb with Seamless Cover Art / Lyrics / Queue */}
            <div className="flex-1 min-h-0 flex flex-col justify-center overflow-hidden my-1">
              {panel === 'art' && (
                <div className="flex flex-col items-center justify-center py-2">
                  <IridescentAudioOrb
                    src={track.artwork}
                    alt={track.title}
                    isPlaying={isPlaying}
                  />
                </div>
              )}

              {panel === 'lyrics' && (
                <div ref={lyricsWrapRef} className="flex-1 min-h-0 overflow-y-auto mw-hide-scroll py-6 px-2 space-y-4">
                  {lyricsLoading && (
                    <div className="space-y-4 py-8">
                      <div className="h-6 w-3/4 rounded-full mw-skeleton" />
                      <div className="h-6 w-5/6 rounded-full mw-skeleton" />
                      <div className="h-6 w-2/3 rounded-full mw-skeleton" />
                      <div className="h-6 w-4/5 rounded-full mw-skeleton" />
                    </div>
                  )}
                  {!lyricsLoading && lyrics?.hasSynced && lyrics.synced.map((line, i) => {
                    const dist = activeLyricIdx < 0 ? 1 : Math.abs(i - activeLyricIdx);
                    const cls = dist === 0 ? 'mw-lyric-active' : dist === 1 ? 'mw-lyric-near' : 'mw-lyric-far';
                    return (
                      <button
                        key={`${line.timeMs}-${i}`}
                        ref={dist === 0 ? activeLyricRef : undefined}
                        type="button"
                        onClick={() => props.onSeek(line.timeMs / 1000)}
                        className={`block w-full text-left text-xl sm:text-2xl font-bold leading-snug tracking-tight mw-lyric-line ${cls}`}
                      >
                        {line.text}
                      </button>
                    );
                  })}
                  {!lyricsLoading && !lyrics?.hasSynced && lyrics?.plain?.length ? (
                    <div className="space-y-3">
                      <div className="text-xs font-medium text-white/55">Plain lyrics</div>
                      {lyrics.plain.map((line, i) => (
                        <p key={i} className="text-lg font-semibold text-white/90 leading-relaxed">
                          {line}
                        </p>
                      ))}
                    </div>
                  ) : null}
                  {!lyricsLoading && !lyrics?.hasSynced && !lyrics?.plain?.length && (
                    <div className="h-full flex flex-col items-center justify-center text-center py-12 space-y-3 text-white/55">
                      <AlignLeft className="w-8 h-8 opacity-60" />
                      <p className="text-sm font-medium">No synchronized lyrics found for this track yet.</p>
                    </div>
                  )}
                </div>
              )}

              {panel === 'queue' && (
                <div className="flex-1 min-h-0 flex flex-col overflow-hidden py-2">
                  <div className="flex items-center justify-between mb-3 px-1 gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-white">Up Next</h3>
                      <p className="text-[11px] text-white/55">{Math.max(0, queue.length - queueIndex - 1)} tracks queued</p>
                    </div>
                    <div className="flex items-center gap-2.5">
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11px] font-semibold text-white/80">Auto</span>
                        <WarmToggleSwitch
                          checked={autoplayEnabled}
                          onChange={() => props.onToggleAutoplay()}
                          label="Toggle autoplay"
                        />
                      </div>
                      <LiquidGlassButton size="sm" appearance="dark" onClick={props.onClearUpcoming}>
                        Clear
                      </LiquidGlassButton>
                    </div>
                  </div>
                  <div className="flex-1 min-h-0 overflow-y-auto mw-hide-scroll space-y-2 pb-4">
                    {queue.map((qTrack, idx) => {
                      const isCur = idx === queueIndex;
                      return (
                        <div
                          key={`${qTrack.id}-${idx}`}
                          onClick={() => props.onPlayQueueIndex(idx)}
                          className={`flex items-center gap-2.5 p-2 rounded-2xl cursor-pointer ${
                            isCur ? 'mw-track-row mw-track-row-active' : 'mw-track-row'
                          }`}
                        >
                          <TrackArtwork src={qTrack.artwork} alt={qTrack.title} className="w-10 h-10" radius={10} />
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-semibold text-white truncate">{qTrack.title}</div>
                            <div className="text-[10.5px] text-white/55 truncate">{qTrack.artist}</div>
                          </div>
                          {!isCur && (
                            <div className="flex items-center gap-0.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                disabled={idx <= 0}
                                onClick={() => props.onMoveQueueItem(idx, idx - 1)}
                                className="p-1.5 rounded-full text-white/60 hover:text-white disabled:opacity-25"
                                aria-label="Move up"
                              >
                                <ArrowUp className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={idx >= queue.length - 1}
                                onClick={() => props.onMoveQueueItem(idx, idx + 1)}
                                className="p-1.5 rounded-full text-white/60 hover:text-white disabled:opacity-25"
                                aria-label="Move down"
                              >
                                <ArrowDown className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => props.onRemoveQueueItem(idx)}
                                className="p-1.5 rounded-full text-white/60 hover:text-white"
                                aria-label="Remove from queue"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Bottom Frosted Glass Controls Card */}
            <LiquidGlass
              material="regular"
              appearance="dark"
              radius={30}
              nested
              dispersion
              className="p-4 sm:p-5 space-y-4 mb-3"
              style={{ marginBottom: 'max(18px, env(safe-area-inset-bottom))' }}
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <h2 className="text-[20px] sm:text-[22px] font-bold tracking-tight text-white truncate">{track.title}</h2>
                  <p className="text-[13px] text-white/65 truncate mt-0.5">{track.artist}</p>
                </div>
                <LiquidGlassButton
                  size="icon"
                  appearance="dark"
                  active={isLiked}
                  aria-label={isLiked ? 'Unlike' : 'Like'}
                  onClick={props.onToggleLike}
                >
                  <Heart className={`w-5 h-5 ${isLiked ? 'fill-slate-950 text-slate-950' : 'text-white/85'}`} />
                </LiquidGlassButton>
              </div>

              {/* Clean frosted translucent scrubber */}
              <div className="space-y-1.5">
                <input
                  type="range"
                  min={0}
                  max={safeDur}
                  step={0.1}
                  value={Math.min(safeDur, displayTime)}
                  onChange={(e) => setDragSeekSec(Number(e.target.value))}
                  onPointerUp={() => {
                    if (dragSeekSec !== null) {
                      props.onSeek(dragSeekSec);
                      setDragSeekSec(null);
                    }
                  }}
                  onMouseUp={() => {
                    if (dragSeekSec !== null) {
                      props.onSeek(dragSeekSec);
                      setDragSeekSec(null);
                    }
                  }}
                  onTouchEnd={() => {
                    if (dragSeekSec !== null) {
                      props.onSeek(dragSeekSec);
                      setDragSeekSec(null);
                    }
                  }}
                  aria-label="Seek track"
                  className="mw-scrubber"
                  style={{
                    background: `linear-gradient(90deg, rgba(255,255,255,0.92) 0%, rgba(226,232,240,0.85) ${pct}%, rgba(255,255,255,0.16) ${pct}%)`,
                  }}
                />
                <div className="flex items-center justify-between text-[11px] font-medium text-white/60 tabular-nums">
                  <span>{formatTime(displayTime)}</span>
                  <span>
                    {quality === '320kbps' ? '320k' : quality === '160kbps' ? '160k' : '96k'}
                    {sleepRemainingMin !== null ? ` · Sleep ${sleepRemainingMin}m` : ''}
                  </span>
                  <span>{formatTime(safeDur)}</span>
                </div>
              </div>

              {/* Translucent Transport Controls */}
              <div className="flex items-center justify-between gap-2 px-1">
                <LiquidGlassButton size="icon" appearance="dark" active={shuffle} aria-label="Shuffle" onClick={props.onToggleShuffle}>
                  <Shuffle className="w-4 h-4" />
                </LiquidGlassButton>

                <LiquidGlassButton size="icon" appearance="dark" aria-label="Previous" onClick={props.onPrev}>
                  <SkipBack className="w-5 h-5 fill-white text-white" />
                </LiquidGlassButton>

                <LiquidGlassButton
                  size="icon"
                  appearance="dark"
                  active
                  dispersion
                  aria-label={isPlaying ? 'Pause' : 'Play'}
                  onClick={props.onTogglePlay}
                  className="!h-16 !w-16"
                >
                  {isPlaying ? <Pause className="w-7 h-7 fill-slate-950 text-slate-950" /> : <Play className="w-7 h-7 fill-slate-950 text-slate-950 ml-0.5" />}
                </LiquidGlassButton>

                <LiquidGlassButton size="icon" appearance="dark" aria-label="Next" onClick={props.onNext}>
                  <SkipForward className="w-5 h-5 fill-white text-white" />
                </LiquidGlassButton>

                <LiquidGlassButton size="icon" appearance="dark" active={repeat !== 'off'} aria-label="Repeat mode" onClick={props.onCycleRepeat}>
                  {repeat === 'one' ? <Repeat1 className="w-4 h-4" /> : <Repeat className="w-4 h-4" />}
                </LiquidGlassButton>
              </div>

              {/* Clean Utility Row */}
              <div className="flex items-center justify-between gap-2 pt-0.5">
                <LiquidGlassButton
                  size="icon"
                  appearance="dark"
                  active={panel === 'lyrics'}
                  title="Lyrics"
                  aria-label="Toggle lyrics"
                  onClick={() => setPanel((p) => (p === 'lyrics' ? 'art' : 'lyrics'))}
                >
                  <AlignLeft className="w-4 h-4" />
                </LiquidGlassButton>

                <LiquidGlassButton
                  size="icon"
                  appearance="dark"
                  active={panel === 'queue'}
                  title="Queue"
                  aria-label="Toggle queue"
                  onClick={() => setPanel((p) => (p === 'queue' ? 'art' : 'queue'))}
                >
                  <ListMusic className="w-4 h-4" />
                </LiquidGlassButton>

                <LiquidGlassButton size="icon" appearance="dark" title="Add to playlist" aria-label="Add to playlist" onClick={props.onAddPlaylist}>
                  <ListPlus className="w-4 h-4 text-white/85" />
                </LiquidGlassButton>

                <LiquidGlassButton size="icon" appearance="dark" title="Download" aria-label="Download song" onClick={props.onDownload}>
                  {isDownloading ? (
                    <span className="w-4 h-4 rounded-full border-2 border-white/30 border-t-white animate-spin" />
                  ) : (
                    <Download className="w-4 h-4 text-white/85" />
                  )}
                </LiquidGlassButton>

                <LiquidGlassButton size="icon" appearance="dark" title="Send track to chat" aria-label="Send track to chat" onClick={props.onShareToChat}>
                  <MessageSquareShare className="w-4 h-4 text-white/85" />
                </LiquidGlassButton>

                <LiquidGlassButton size="icon" appearance="dark" title="Post to status" aria-label="Post track to status" onClick={props.onPostStatus}>
                  <Share2 className="w-4 h-4 text-white/85" />
                </LiquidGlassButton>
              </div>
            </LiquidGlass>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

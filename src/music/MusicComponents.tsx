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
  style?: React.CSSProperties;
}> = ({ src, alt, className = 'w-12 h-12', radius = 14, style }) => {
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
          ...style,
        }}
      >
        <Disc3 className="w-5 h-5" />
      </div>
    );
  }

  return (
    <div
      className={`relative overflow-hidden bg-[#141414] shrink-0 ${className}`}
      style={{
        borderRadius: radius,
        boxShadow: '0 6px 18px -6px rgba(0, 0, 0, 0.45)',
        ...style,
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
  <div className="flex items-center gap-3 p-2.5 rounded-2xl bg-[#0c0c0c] border border-white/[0.08]">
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
    isPlaying,
    isLiked,
    currentTime,
    duration,
    lyrics,
    lyricsLoading,
    onClose,
  } = props;

  const [showLyrics, setShowLyrics] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [dragSeekSec, setDragSeekSec] = useState<number | null>(null);
  const activeLyricRef = useRef<HTMLButtonElement | null>(null);
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);

  const clearHideTimer = () => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };

  const revealControls = (autoHideAfter = true) => {
    setControlsVisible(true);
    clearHideTimer();
    if (autoHideAfter && open && isPlaying) {
      hideTimerRef.current = setTimeout(() => {
        setControlsVisible(false);
      }, 5000);
    }
  };

  // Reset state cleanly when opening/closing
  useEffect(() => {
    if (!open) {
      clearHideTimer();
      setShowLyrics(false);
      setControlsVisible(true);
      setDragSeekSec(null);
      return;
    }
    revealControls(true);
    return clearHideTimer;
  }, [open]);

  // Keep controls visible while paused; start 5s auto-hide timer while playing
  useEffect(() => {
    if (!open) return;
    if (!isPlaying) {
      clearHideTimer();
      setControlsVisible(true);
      return;
    }
    if (controlsVisible) {
      clearHideTimer();
      hideTimerRef.current = setTimeout(() => {
        setControlsVisible(false);
      }, 5000);
    }
    return clearHideTimer;
  }, [isPlaying, open, controlsVisible]);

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
    if (!showLyrics || activeLyricIdx < 0 || !activeLyricRef.current) return;
    activeLyricRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [showLyrics, activeLyricIdx]);

  const displayTime = dragSeekSec !== null ? dragSeekSec : currentTime;
  const safeDur = duration > 0 ? duration : track?.durationSec || 180;
  const pct = Math.max(0, Math.min(100, (displayTime / safeDur) * 100));

  const seekFromClientX = (clientX: number, commit: boolean) => {
    const el = timelineRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const nextSec = ratio * safeDur;
    if (commit) {
      props.onSeek(nextSec);
      setDragSeekSec(null);
    } else {
      setDragSeekSec(nextSec);
    }
  };

  const handleCardInteract = () => {
    revealControls(true);
  };

  const handleToggleLyrics = (e: React.MouseEvent) => {
    e.stopPropagation();
    setShowLyrics((v) => !v);
    revealControls(true);
  };

  const controlAnimClass = controlsVisible
    ? 'opacity-100 translate-y-0 pointer-events-auto'
    : 'opacity-0 translate-y-2.5 pointer-events-none';

  return (
    <AnimatePresence>
      {open && track && (
        <motion.div
          key="fullscreen-player"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
          onClick={onClose}
          className="fixed inset-0 z-[1065] flex items-center justify-center p-4 sm:p-6 select-none overflow-hidden"
          style={{
            background:
              'radial-gradient(circle at 22% 18%, rgba(14, 116, 144, 0.34) 0%, transparent 48%), radial-gradient(circle at 80% 82%, rgba(29, 78, 216, 0.30) 0%, transparent 52%), rgba(2, 6, 16, 0.84)',
            backdropFilter: 'blur(18px)',
            WebkitBackdropFilter: 'blur(18px)',
          }}
        >
          {/* Centered Smoked-Glass Deep-Blue & Teal Popup Card */}
          <motion.div
            key="smoked-player-card"
            initial={{ opacity: 0, scale: 0.92, y: 18 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.94, y: 16 }}
            transition={{ type: 'spring', stiffness: 310, damping: 28 }}
            onClick={(e) => {
              e.stopPropagation();
              handleCardInteract();
            }}
            onPointerMove={() => {
              if (!controlsVisible) revealControls(true);
            }}
            className="relative w-full max-w-[376px] rounded-[32px] overflow-hidden text-white flex flex-col"
            style={{
              background:
                'linear-gradient(155deg, rgba(10, 26, 48, 0.78) 0%, rgba(5, 17, 34, 0.88) 55%, rgba(6, 28, 38, 0.86) 100%)',
              border: '1px solid rgba(94, 234, 212, 0.22)',
              boxShadow:
                '0 30px 70px rgba(0, 0, 0, 0.65), 0 0 42px rgba(20, 184, 166, 0.14), inset 0 1px 0 rgba(255, 255, 255, 0.12)',
              backdropFilter: 'blur(30px) saturate(135%)',
              WebkitBackdropFilter: 'blur(30px) saturate(135%)',
            }}
          >
            {/* Subtle ethereal internal glow accents */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-20 -right-16 w-52 h-52 rounded-full"
              style={{
                background: 'radial-gradient(circle, rgba(45, 212, 191, 0.22) 0%, transparent 70%)',
              }}
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -bottom-24 -left-16 w-56 h-56 rounded-full"
              style={{
                background: 'radial-gradient(circle, rgba(59, 130, 246, 0.20) 0%, transparent 70%)',
              }}
            />

            {/* Top Edge: OnePlus-Style Slim Aura Timeline + Quiet Side Time + Close */}
            <div className="relative z-20 px-5 pt-4 pb-2 space-y-2">
              <div className="flex items-center gap-3">
                {/* Scrubbable slim glowing aura progress line */}
                <div
                  ref={timelineRef}
                  role="slider"
                  aria-label="Track progress"
                  aria-valuemin={0}
                  aria-valuemax={Math.round(safeDur)}
                  aria-valuenow={Math.round(displayTime)}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    try {
                      e.currentTarget.setPointerCapture(e.pointerId);
                    } catch {}
                    seekFromClientX(e.clientX, false);
                    revealControls(true);
                  }}
                  onPointerMove={(e) => {
                    if (dragSeekSec !== null) {
                      e.stopPropagation();
                      seekFromClientX(e.clientX, false);
                    }
                  }}
                  onPointerUp={(e) => {
                    if (dragSeekSec !== null) {
                      e.stopPropagation();
                      try {
                        e.currentTarget.releasePointerCapture(e.pointerId);
                      } catch {}
                      seekFromClientX(e.clientX, true);
                    }
                  }}
                  onPointerCancel={() => {
                    if (dragSeekSec !== null) {
                      setDragSeekSec(null);
                    }
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    revealControls(true);
                  }}
                  className="relative flex-1 h-4 flex items-center cursor-pointer touch-none"
                >
                  <div className="w-full h-[3px] rounded-full bg-white/15 overflow-visible relative">
                    <div
                      className="h-full rounded-full relative transition-[width] duration-150"
                      style={{
                        width: `${pct}%`,
                        background: 'linear-gradient(90deg, #38bdf8 0%, #2dd4bf 100%)',
                        boxShadow: '0 0 10px rgba(45, 212, 191, 0.72), 0 0 20px rgba(56, 189, 248, 0.45)',
                      }}
                    >
                      <span
                        className="absolute right-0 top-1/2 -translate-y-1/2 translate-x-1/2 w-2.5 h-2.5 rounded-full bg-cyan-100"
                        style={{
                          boxShadow: '0 0 10px rgba(94, 234, 212, 0.95)',
                        }}
                      />
                    </div>
                  </div>
                </div>

                {/* Quiet side time readout (OnePlus lockscreen aura style) */}
                <span className="text-[11px] font-medium text-teal-100/75 tabular-nums shrink-0">
                  {formatTime(displayTime)} / {formatTime(safeDur)}
                </span>

                {/* Minimal close button (auto-hides after 5s) */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClose();
                  }}
                  aria-label="Close player"
                  className={`w-8 h-8 rounded-full flex items-center justify-center text-white/80 hover:text-white bg-white/8 hover:bg-white/15 border border-white/12 transition-all duration-300 shrink-0 ${controlAnimClass}`}
                >
                  <ChevronDown className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Hero Stage: Cover Art with Seamless Blurred Cover-Art Lyrics Overlay */}
            <div className="relative z-10 px-5 pt-1">
              <div
                className="relative w-full aspect-[4/4.35] rounded-[24px] overflow-hidden"
                style={{
                  border: '1px solid rgba(148, 210, 235, 0.16)',
                  boxShadow: '0 18px 40px rgba(0, 0, 0, 0.5)',
                }}
              >
                {/* Live Cover Art Layer — blurs smoothly right behind lyrics */}
                <TrackArtwork
                  src={track.artwork}
                  alt={track.title}
                  className={`w-full h-full object-cover transition-all duration-500 ease-out ${
                    showLyrics ? 'scale-110' : isPlaying ? 'scale-[1.02]' : 'scale-100'
                  }`}
                  radius={24}
                  style={{
                    filter: showLyrics
                      ? 'blur(22px) brightness(0.42) saturate(1.35)'
                      : 'blur(0px) brightness(0.96) saturate(1.06)',
                  }}
                />

                {/* Soft ethereal bottom vignette for visual depth */}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 transition-opacity duration-500"
                  style={{
                    background: showLyrics
                      ? 'linear-gradient(180deg, rgba(4, 15, 30, 0.62) 0%, rgba(5, 19, 34, 0.48) 50%, rgba(4, 16, 28, 0.72) 100%)'
                      : 'linear-gradient(180deg, rgba(4, 12, 24, 0.04) 55%, rgba(4, 14, 28, 0.58) 100%)',
                  }}
                />

                {/* Aesthetic Lyrics Overlay (high-contrast crisp white + teal aura glow directly over blurred cover art) */}
                <AnimatePresence>
                  {showLyrics && (
                    <motion.div
                      key="lyrics-overlay"
                      initial={{ opacity: 0 }}
                      animate={{ opacity: 1 }}
                      exit={{ opacity: 0 }}
                      transition={{ duration: 0.3 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        revealControls(true);
                      }}
                      className="absolute inset-0 z-10 overflow-y-auto mw-hide-scroll px-5 py-8 text-center"
                    >
                      {lyricsLoading && (
                        <div className="h-full flex flex-col items-center justify-center gap-3 text-teal-100/80">
                          <span className="w-6 h-6 rounded-full border-2 border-teal-200/30 border-t-teal-200 animate-spin" />
                          <span className="text-xs font-medium tracking-wide">Loading lyrics…</span>
                        </div>
                      )}

                      {!lyricsLoading && lyrics?.hasSynced && lyrics.synced.length > 0 && (
                        <div className="space-y-4 py-10">
                          {lyrics.synced.map((line, i) => {
                            const dist = activeLyricIdx < 0 ? 1 : Math.abs(i - activeLyricIdx);
                            const isActive = dist === 0;
                            const isNear = dist === 1;
                            return (
                              <button
                                key={`${line.timeMs}-${i}`}
                                ref={isActive ? activeLyricRef : undefined}
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  props.onSeek(line.timeMs / 1000);
                                  revealControls(true);
                                }}
                                className={`block w-full text-center transition-all duration-300 leading-snug tracking-tight ${
                                  isActive
                                    ? 'text-[20px] font-bold text-white scale-[1.03]'
                                    : isNear
                                      ? 'text-[15.5px] font-medium text-slate-200/80'
                                      : 'text-[14px] font-normal text-slate-300/50'
                                }`}
                                style={
                                  isActive
                                    ? {
                                        textShadow:
                                          '0 0 18px rgba(94, 234, 212, 0.55), 0 2px 10px rgba(0, 0, 0, 0.7)',
                                      }
                                    : { textShadow: '0 1px 6px rgba(0, 0, 0, 0.6)' }
                                }
                              >
                                {line.text}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {!lyricsLoading && !lyrics?.hasSynced && lyrics?.plain?.length ? (
                        <div className="space-y-3.5 py-6">
                          {lyrics.plain.map((line, i) => (
                            <p
                              key={i}
                              className="text-[16px] font-semibold text-white/95 leading-relaxed"
                              style={{ textShadow: '0 1px 8px rgba(0, 0, 0, 0.7)' }}
                            >
                              {line}
                            </p>
                          ))}
                        </div>
                      ) : null}

                      {!lyricsLoading && !lyrics?.hasSynced && !lyrics?.plain?.length && (
                        <div className="h-full flex flex-col items-center justify-center gap-2.5 text-slate-100/80">
                          <AlignLeft className="w-7 h-7 text-teal-200/80" />
                          <p className="text-sm font-medium">No lyrics available for this track.</p>
                        </div>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </div>

            {/* Song Identity (always crisp & legible) */}
            <div className="relative z-10 px-6 pt-4 pb-2 text-center">
              <h2 className="text-[20px] font-bold tracking-tight text-white truncate">{track.title}</h2>
              <p className="text-[13px] text-teal-100/65 truncate mt-0.5">{track.artist}</p>
            </div>

            {/* Minimal Smoked-Glass Controls — Auto-hide smoothly after 5s of idle while playing */}
            <div
              className={`relative z-20 px-5 pt-2 pb-5 transition-all duration-300 ease-out ${controlAnimClass}`}
            >
              <div className="flex items-center justify-between gap-2 px-1 py-2 rounded-full bg-white/[0.06] border border-teal-200/15 backdrop-blur-xl">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onToggleLike();
                    revealControls(true);
                  }}
                  aria-label={isLiked ? 'Unlike' : 'Like'}
                  className={`w-11 h-11 rounded-full flex items-center justify-center transition-all active:scale-90 ${
                    isLiked
                      ? 'bg-teal-400/20 text-teal-300'
                      : 'text-white/75 hover:text-white hover:bg-white/10'
                  }`}
                >
                  <Heart className={`w-5 h-5 ${isLiked ? 'fill-teal-300 text-teal-300' : ''}`} />
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onPrev();
                    revealControls(true);
                  }}
                  aria-label="Previous track"
                  className="w-11 h-11 rounded-full flex items-center justify-center text-white/90 hover:bg-white/10 transition-all active:scale-90"
                >
                  <SkipBack className="w-5 h-5 fill-current" />
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onTogglePlay();
                    revealControls(true);
                  }}
                  aria-label={isPlaying ? 'Pause' : 'Play'}
                  className="w-14 h-14 rounded-full flex items-center justify-center text-slate-950 transition-all active:scale-95"
                  style={{
                    background: 'linear-gradient(135deg, #67e8f9 0%, #2dd4bf 55%, #38bdf8 100%)',
                    boxShadow:
                      '0 0 24px rgba(45, 212, 191, 0.55), 0 8px 20px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.55)',
                  }}
                >
                  {isPlaying ? (
                    <Pause className="w-6 h-6 fill-slate-950" />
                  ) : (
                    <Play className="w-6 h-6 fill-slate-950 ml-0.5" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onNext();
                    revealControls(true);
                  }}
                  aria-label="Next track"
                  className="w-11 h-11 rounded-full flex items-center justify-center text-white/90 hover:bg-white/10 transition-all active:scale-90"
                >
                  <SkipForward className="w-5 h-5 fill-current" />
                </button>

                <button
                  type="button"
                  onClick={handleToggleLyrics}
                  aria-label="Toggle lyrics"
                  title="Lyrics"
                  className={`w-11 h-11 rounded-full flex items-center justify-center transition-all active:scale-90 ${
                    showLyrics
                      ? 'bg-teal-400/25 text-teal-200 ring-1 ring-teal-300/40'
                      : 'text-white/75 hover:text-white hover:bg-white/10'
                  }`}
                >
                  <AlignLeft className="w-5 h-5" />
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

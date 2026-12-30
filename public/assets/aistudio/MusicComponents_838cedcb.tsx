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

import { AUDIO_FILTER_OPTIONS, type AudioFilterMode } from './audioEffectsEngine';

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
  audioFilter?: AudioFilterMode;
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
  onSetAudioFilter?: (mode: AudioFilterMode) => void;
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
    isDownloading,
    currentTime,
    duration,
    shuffle,
    repeat,
    quality,
    lyrics,
    lyricsLoading,
    queue,
    queueIndex,
    onClose,
    onTogglePlay,
    onNext,
    onPrev,
    onSeek,
    onToggleShuffle,
    onCycleRepeat,
    onToggleLike,
    onDownload,
    onAddPlaylist,
    onSetQuality,
    onPlayQueueIndex,
    onMoveQueueItem,
    onRemoveQueueItem,
    onClearUpcoming,
    audioFilter = 'normal',
    onSetAudioFilter,
  } = props;

  const [panelMode, setPanelMode] = useState<'art' | 'lyrics' | 'queue'>('art');
  const [dragSeekSec, setDragSeekSec] = useState<number | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const activeLyricRef = useRef<HTMLButtonElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const sheetDragY = useMotionValue(0);
  const sheetOpacity = useTransform(sheetDragY, [0, 320], [1, 0.55]);

  useEffect(() => {
    if (!open) {
      setPanelMode('art');
      setDragSeekSec(null);
      setIsScrubbing(false);
      sheetDragY.set(0);
    }
  }, [open, sheetDragY]);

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
    if (panelMode !== 'lyrics' || activeLyricIdx < 0 || !activeLyricRef.current) return;
    activeLyricRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [panelMode, activeLyricIdx]);

  const displayTime = dragSeekSec !== null ? dragSeekSec : currentTime;
  const safeDur = duration > 0 ? duration : track?.durationSec || 180;
  const pct = Math.max(0, Math.min(100, (displayTime / safeDur) * 100));
  const remainingSec = Math.max(0, safeDur - displayTime);

  const seekFromClientX = (clientX: number, commit: boolean) => {
    const el = timelineRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const nextSec = ratio * safeDur;
    if (commit) {
      onSeek(nextSec);
      setDragSeekSec(null);
      setIsScrubbing(false);
    } else {
      setDragSeekSec(nextSec);
    }
  };

  const cycleQuality = () => {
    const order: AudioQuality[] = ['96kbps', '160kbps', '320kbps'];
    const idx = order.indexOf(quality);
    onSetQuality(order[(idx + 1) % order.length]);
  };

  const upcomingCount = Math.max(0, queue.length - queueIndex - 1);

  return (
    <AnimatePresence>
      {open && track && (
        <motion.div
          key="fullscreen-player-amoled"
          initial={{ y: '100%' }}
          animate={{ y: 0 }}
          exit={{ y: '100%' }}
          transition={{ type: 'spring', stiffness: 360, damping: 36, mass: 0.9 }}
          style={{ y: sheetDragY, opacity: sheetOpacity }}
          className="fixed inset-0 z-[1065] bg-black text-white flex flex-col select-none overflow-hidden overscroll-none"
        >
          {/* Apple Music / Spotify Top Header + Drag Handle */}
          <motion.div
            drag="y"
            dragConstraints={{ top: 0, bottom: 260 }}
            dragElastic={{ top: 0, bottom: 0.45 }}
            onDrag={(_, info) => {
              if (info.offset.y > 0) sheetDragY.set(info.offset.y);
            }}
            onDragEnd={(_, info) => {
              if (info.offset.y > 110 || info.velocity.y > 520) {
                onClose();
              } else {
                animate(sheetDragY, 0, { type: 'spring', stiffness: 420, damping: 32 });
              }
            }}
            className="shrink-0 px-5 pb-2 flex flex-col items-center cursor-grab active:cursor-grabbing"
            style={{ paddingTop: 'max(14px, env(safe-area-inset-top))' }}
          >
            <div className="w-10 h-1 rounded-full bg-white/25 mb-3" />
            <div className="w-full max-w-md flex items-center justify-between gap-3 min-h-[40px]">
              <button
                type="button"
                onClick={onClose}
                aria-label="Minimize player"
                className="w-9 h-9 rounded-full bg-[#141414] hover:bg-[#1f1f1f] text-white/90 inline-flex items-center justify-center leading-none active:scale-90 transition-transform shrink-0"
              >
                <ChevronDown className="w-5 h-5" />
              </button>

              <div className="min-w-0 flex-1 text-center flex flex-col items-center justify-center">
                <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-white/45 leading-none m-0">
                  {panelMode === 'lyrics' ? 'Lyrics' : panelMode === 'queue' ? 'Up Next' : 'Now Playing'}
                </p>
                <p className="text-xs font-semibold text-white/80 truncate leading-tight mt-1 m-0 max-w-full">
                  {track.album || track.artist || 'Kōmō Music'}
                </p>
              </div>

              <button
                type="button"
                onClick={onAddPlaylist}
                aria-label="Add to playlist"
                className="w-9 h-9 rounded-full bg-[#141414] hover:bg-[#1f1f1f] text-white/90 inline-flex items-center justify-center leading-none active:scale-90 transition-transform shrink-0"
              >
                <ListPlus className="w-4 h-4" />
              </button>
            </div>
          </motion.div>

          {/* Main Stage: Pure AMOLED Black — Art OR Synced Lyrics OR Queue */}
          <div className="flex-1 min-h-0 w-full max-w-md mx-auto px-6 flex flex-col justify-center overflow-hidden">
            <AnimatePresence mode="wait">
              {panelMode === 'art' && (
                <motion.div
                  key="stage-art"
                  initial={{ opacity: 0, scale: 0.96 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.96 }}
                  transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                  className="w-full flex items-center justify-center py-2"
                >
                  <motion.div
                    animate={{ scale: isPlaying ? 1 : 0.91 }}
                    transition={{ type: 'spring', stiffness: 260, damping: 24 }}
                    className="w-full max-w-[360px] aspect-square rounded-[18px] overflow-hidden bg-[#101010] border border-white/[0.08]"
                    style={{
                      boxShadow: isPlaying
                        ? '0 26px 56px -14px rgba(0, 0, 0, 0.95)'
                        : '0 14px 32px -12px rgba(0, 0, 0, 0.85)',
                    }}
                  >
                    <TrackArtwork
                      src={track.artwork}
                      alt={track.title}
                      className="w-full h-full object-cover"
                      radius={18}
                    />
                  </motion.div>
                </motion.div>
              )}

              {panelMode === 'lyrics' && (
                <motion.div
                  key="stage-lyrics"
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -12 }}
                  transition={{ duration: 0.2 }}
                  className="w-full h-full overflow-y-auto mw-hide-scroll py-6 touch-pan-y"
                >
                  {lyricsLoading && (
                    <div className="h-full flex flex-col items-center justify-center gap-3 text-white/60">
                      <span className="w-6 h-6 rounded-full border-2 border-white/20 border-t-white animate-spin" />
                      <span className="text-xs font-medium">Loading lyrics…</span>
                    </div>
                  )}

                  {!lyricsLoading && lyrics?.hasSynced && lyrics.synced.length > 0 && (
                    <div className="space-y-5 py-14">
                      {lyrics.synced.map((line, i) => {
                        const dist = activeLyricIdx < 0 ? 1 : Math.abs(i - activeLyricIdx);
                        const isActive = dist === 0;
                        const isNear = dist === 1;
                        return (
                          <button
                            key={`${line.timeMs}-${i}`}
                            ref={isActive ? activeLyricRef : undefined}
                            type="button"
                            onClick={() => onSeek(line.timeMs / 1000)}
                            className={`mw-lyric-btn block w-full text-left leading-[1.28] tracking-tight transition-all duration-200 origin-left ${
                              isActive
                                ? 'text-[24px] sm:text-[26px] font-bold text-white'
                                : isNear
                                  ? 'text-[20px] font-semibold text-white/45 hover:text-white/75'
                                  : 'text-[18px] font-semibold text-white/25 hover:text-white/55'
                            }`}
                          >
                            {line.text}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {!lyricsLoading && !lyrics?.hasSynced && lyrics?.plain?.length ? (
                    <div className="space-y-4 py-6">
                      {lyrics.plain.map((line, i) => (
                        <p key={i} className="text-[19px] font-semibold text-white/90 leading-snug">
                          {line}
                        </p>
                      ))}
                    </div>
                  ) : null}

                  {!lyricsLoading && !lyrics?.hasSynced && !lyrics?.plain?.length && (
                    <div className="h-full flex flex-col items-center justify-center gap-2.5 text-white/50">
                      <AlignLeft className="w-8 h-8 text-white/40" />
                      <p className="text-sm font-semibold">No lyrics found for this song</p>
                    </div>
                  )}
                </motion.div>
              )}

              {panelMode === 'queue' && (
                <motion.div
                  key="stage-queue"
                  initial={{ opacity: 0, y: 12 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -12 }}
                  transition={{ duration: 0.2 }}
                  className="w-full h-full flex flex-col overflow-hidden py-2"
                >
                  <div className="flex items-center justify-between pb-3">
                    <div>
                      <h3 className="text-base font-bold text-white">Playing Next</h3>
                      <p className="text-[11px] text-white/45">{upcomingCount} upcoming</p>
                    </div>
                    {upcomingCount > 0 && (
                      <button
                        type="button"
                        onClick={onClearUpcoming}
                        className="text-xs font-semibold text-white/70 hover:text-white px-3 py-1.5 rounded-full bg-[#161616] border border-white/10"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <div className="flex-1 overflow-y-auto mw-hide-scroll space-y-1.5 touch-pan-y pb-3">
                    {queue.map((qTrack, idx) => {
                      const isCurrent = idx === queueIndex;
                      const isPast = idx < queueIndex;
                      return (
                        <div
                          key={`q-${qTrack.id}-${idx}`}
                          onClick={() => onPlayQueueIndex(idx)}
                          className={`flex items-center gap-3 p-2 rounded-xl cursor-pointer transition-colors ${
                            isCurrent
                              ? 'bg-[#1a1a1a] border border-white/20'
                              : isPast
                                ? 'bg-[#090909] opacity-45 hover:opacity-80 border border-transparent'
                                : 'bg-[#0c0c0c] hover:bg-[#141414] border border-white/[0.06]'
                          }`}
                        >
                          <TrackArtwork src={qTrack.artwork} alt={qTrack.title} className="w-11 h-11 shrink-0" radius={8} />
                          <div className="min-w-0 flex-1">
                            <p className={`text-[13.5px] font-semibold truncate ${isCurrent ? 'text-white' : 'text-white/90'}`}>
                              {qTrack.title}
                            </p>
                            <p className="text-[11.5px] text-white/50 truncate">{qTrack.artist}</p>
                          </div>
                          {!isCurrent && (
                            <div className="flex items-center gap-0.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                              {idx > queueIndex + 1 && (
                                <button
                                  type="button"
                                  aria-label="Move up"
                                  onClick={() => onMoveQueueItem(idx, idx - 1)}
                                  className="p-1.5 text-white/45 hover:text-white"
                                >
                                  <ArrowUp className="w-3.5 h-3.5" />
                                </button>
                              )}
                              {idx < queue.length - 1 && (
                                <button
                                  type="button"
                                  aria-label="Move down"
                                  onClick={() => onMoveQueueItem(idx, idx + 1)}
                                  className="p-1.5 text-white/45 hover:text-white"
                                >
                                  <ArrowDown className="w-3.5 h-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                aria-label="Remove from queue"
                                onClick={() => onRemoveQueueItem(idx)}
                                className="p-1.5 text-white/45 hover:text-red-400"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Bottom Controls Zone — Pure Solid Black, Zero Blur */}
          <div
            className="shrink-0 w-full max-w-md mx-auto px-6 pt-3 space-y-5 bg-black"
            style={{ paddingBottom: 'max(22px, env(safe-area-inset-bottom))' }}
          >
            {/* Title + Artist + Like & Download */}
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h2 className="text-[22px] sm:text-[24px] font-bold tracking-tight text-white truncate leading-tight">
                  {track.title}
                </h2>
                <p className="text-[14.5px] font-medium text-white/60 truncate mt-0.5">
                  {track.artist}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={onDownload}
                  aria-label="Download song"
                  className="w-10 h-10 rounded-full bg-[#141414] hover:bg-[#1f1f1f] text-white/80 hover:text-white flex items-center justify-center active:scale-90 transition-transform"
                >
                  {isDownloading ? (
                    <span className="w-4 h-4 rounded-full border-2 border-white/25 border-t-white animate-spin" />
                  ) : (
                    <Download className="w-[18px] h-[18px]" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={onToggleLike}
                  aria-label={isLiked ? 'Unlike song' : 'Like song'}
                  className={`w-10 h-10 rounded-full flex items-center justify-center active:scale-90 transition-all ${
                    isLiked
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-[#141414] hover:bg-[#1f1f1f] text-white/80 hover:text-white'
                  }`}
                >
                  <Heart className={`w-[19px] h-[19px] ${isLiked ? 'fill-emerald-400 text-emerald-400' : ''}`} />
                </button>
              </div>
            </div>

            {/* Apple Music / Spotify Crisp Scrubbable Timeline */}
            <div className="space-y-2">
              <div
                ref={timelineRef}
                role="slider"
                aria-label="Track progress"
                aria-valuemin={0}
                aria-valuemax={Math.round(safeDur)}
                aria-valuenow={Math.round(displayTime)}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  setIsScrubbing(true);
                  try {
                    e.currentTarget.setPointerCapture(e.pointerId);
                  } catch {}
                  seekFromClientX(e.clientX, false);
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
                  setDragSeekSec(null);
                  setIsScrubbing(false);
                }}
                className="relative w-full py-2 flex items-center cursor-pointer touch-none"
              >
                <div
                  className={`w-full rounded-full bg-white/20 transition-all duration-150 relative ${
                    isScrubbing ? 'h-[7px]' : 'h-[4px]'
                  }`}
                >
                  <div
                    className="h-full rounded-full bg-white relative"
                    style={{ width: `${pct}%` }}
                  >
                    <span
                      className={`absolute right-0 top-1/2 -translate-y-1/2 translate-x-1/2 rounded-full bg-white transition-transform duration-150 ${
                        isScrubbing ? 'w-3.5 h-3.5 scale-100' : 'w-3 h-3 scale-90'
                      }`}
                    />
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-between text-[11.5px] font-medium text-white/50 tabular-nums">
                <span>{formatTime(displayTime)}</span>
                <span>-{formatTime(remainingSec)}</span>
              </div>
            </div>

            {/* Iconic Transport Controls */}
            <div className="flex items-center justify-between px-1">
              <button
                type="button"
                onClick={onToggleShuffle}
                aria-label="Toggle shuffle"
                className={`w-10 h-10 rounded-full flex items-center justify-center active:scale-90 transition-colors ${
                  shuffle ? 'text-emerald-400' : 'text-white/55 hover:text-white'
                }`}
              >
                <Shuffle className="w-[19px] h-[19px]" />
              </button>

              <button
                type="button"
                onClick={onPrev}
                aria-label="Previous track"
                className="w-12 h-12 rounded-full flex items-center justify-center text-white hover:bg-[#141414] active:scale-90 transition-transform"
              >
                <SkipBack className="w-8 h-8 fill-current" />
              </button>

              <button
                type="button"
                onClick={onTogglePlay}
                aria-label={isPlaying ? 'Pause' : 'Play'}
                className="w-[70px] h-[70px] rounded-full bg-white text-black flex items-center justify-center active:scale-92 transition-transform"
              >
                {isPlaying ? (
                  <Pause className="w-8 h-8 fill-black" />
                ) : (
                  <Play className="w-8 h-8 fill-black ml-1" />
                )}
              </button>

              <button
                type="button"
                onClick={onNext}
                aria-label="Next track"
                className="w-12 h-12 rounded-full flex items-center justify-center text-white hover:bg-[#141414] active:scale-90 transition-transform"
              >
                <SkipForward className="w-8 h-8 fill-current" />
              </button>

              <button
                type="button"
                onClick={onCycleRepeat}
                aria-label="Repeat mode"
                className={`w-10 h-10 rounded-full flex items-center justify-center active:scale-90 transition-colors ${
                  repeat !== 'off' ? 'text-emerald-400' : 'text-white/55 hover:text-white'
                }`}
              >
                {repeat === 'one' ? (
                  <Repeat1 className="w-[19px] h-[19px]" />
                ) : (
                  <Repeat className="w-[19px] h-[19px]" />
                )}
              </button>
            </div>

            {/* Apple Liquid Glass 3-Way Web Audio Filter Toggle */}
            {onSetAudioFilter && (
              <div
                className="mw-filter-seg w-full flex items-center gap-1 p-1 rounded-2xl"
                role="radiogroup"
                aria-label="Audio filter mode"
              >
                {AUDIO_FILTER_OPTIONS.map((opt) => {
                  const active = audioFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      onClick={() => onSetAudioFilter(opt.id)}
                      className={`mw-filter-pill flex-1 py-1.5 px-2 rounded-xl text-[11px] font-semibold tracking-tight transition-all ${
                        active ? 'mw-filter-pill-active text-white' : 'text-white/60 hover:text-white/90'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            )}

            {/* Minimal Bottom Utility Strip (Zero Clutter, Solid Matte) */}
            <div className="flex items-center justify-between pt-1">
              <button
                type="button"
                onClick={() => setPanelMode((m) => (m === 'lyrics' ? 'art' : 'lyrics'))}
                className={`px-3.5 py-2 rounded-full text-xs font-semibold flex items-center gap-1.5 transition-colors active:scale-95 ${
                  panelMode === 'lyrics'
                    ? 'bg-white text-black'
                    : 'bg-[#121212] text-white/75 hover:text-white border border-white/[0.08]'
                }`}
              >
                <AlignLeft className="w-3.5 h-3.5" />
                <span>Lyrics</span>
              </button>

              <button
                type="button"
                onClick={cycleQuality}
                className="px-3 py-1.5 rounded-full bg-[#121212] border border-white/[0.08] text-[10.5px] font-bold tracking-wide text-white/65 hover:text-white uppercase active:scale-95 transition-colors"
                title="Switch audio quality"
              >
                {quality === '320kbps' ? 'HQ · 320' : quality === '160kbps' ? 'STD · 160' : 'ECO · 96'}
              </button>

              <button
                type="button"
                onClick={() => setPanelMode((m) => (m === 'queue' ? 'art' : 'queue'))}
                className={`px-3.5 py-2 rounded-full text-xs font-semibold flex items-center gap-1.5 transition-colors active:scale-95 ${
                  panelMode === 'queue'
                    ? 'bg-white text-black'
                    : 'bg-[#121212] text-white/75 hover:text-white border border-white/[0.08]'
                }`}
              >
                <ListMusic className="w-3.5 h-3.5" />
                <span>Queue</span>
              </button>
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};

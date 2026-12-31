import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Check,
  Compass,
  Disc3,
  Download,
  Heart,
  Home,
  Library,
  MessageCircle,
  Pause,
  Play,
  Plus,
  Search,
  SkipForward,
  SlidersHorizontal,
  Smartphone,
  Square,
  X,
} from 'lucide-react';
import GlassFolder, { type ArtPreset } from '../components/ui/glass-folder-cards';
import { AmbientCanvas } from './AmbientCanvas';
import { DEFAULT_PALETTE, extractDominantPalette } from './colorExtract';
import { IphoneIslandPreview } from './IphoneIslandPreview';
import { LiquidGlass, LiquidGlassButton, LiquidGlassDefs } from './liquidGlass';
import {
  deduplicateTracks,
  fetchLyricsForTrack,
  fetchMusicSearch,
  fetchSongDetails,
  getSuggestedFallbackQuery,
  getTrackCompositeKey,
  preloadArtwork,
  rankTracksByFuzzyQuery,
} from './musicApi';
import {
  FullScreenPlayer,
  InfiniteSentinel,
  PlaylistCover,
  ShelfCard,
  SkeletonRow,
  TrackArtwork,
  TrackRow,
} from './MusicComponents';
import {
  buildAutoplayQueue,
  buildRecommendationShelves,
  clearRecentSearches,
  getRecentSearches,
  getTimeBucketMeta,
  getTopAffinitySeed,
  recordSearchQuery,
  recordTrackLike,
  recordTrackOutcome,
  recordTrackPlay,
  removeRecentSearch,
} from './recommendationEngine';
import type {
  AudioQuality,
  DominantPalette,
  LyricsPayload,
  Playlist,
  RepeatMode,
  SearchFilter,
  Track,
  WorldTab,
} from './types';

const LIKED_KEY = 'komo_music_liked';
const RECENT_KEY = 'komo_music_recent';
const PLAYLISTS_KEY = 'komo_music_playlists';
const QUALITY_KEY = 'komo_music_quality';

const FOLDER_ART_PRESETS: ArtPreset[] = ['aurora', 'ember', 'dusk', 'glacier', 'verdant'];
const MOOD_CHIPS = [
  { label: 'Trending', q: 'trending hindi' },
  { label: 'Bollywood', q: 'latest bollywood' },
  { label: 'Punjabi', q: 'punjabi hits' },
  { label: 'Lo-Fi Chill', q: 'lofi chill hindi' },
  { label: 'Romantic', q: 'romantic hindi' },
  { label: 'English Pop', q: 'english pop hits' },
  { label: '90s Retro', q: '90s bollywood hits' },
  { label: 'Party', q: 'party dance hindi' },
  { label: 'Acoustic', q: 'acoustic unplugged hindi' },
  { label: 'Late Night', q: 'sad hindi songs' },
];

const PLAYLIST_GRADIENTS = [
  'linear-gradient(135deg, rgba(255,255,255,0.20) 0%, rgba(100,116,139,0.26) 100%)',
  'linear-gradient(135deg, rgba(203,213,225,0.22) 0%, rgba(51,65,85,0.34) 100%)',
  'linear-gradient(135deg, rgba(148,163,184,0.22) 0%, rgba(30,41,59,0.40) 100%)',
  'linear-gradient(135deg, rgba(241,245,249,0.18) 0%, rgba(71,85,105,0.30) 100%)',
  'linear-gradient(135deg, rgba(226,232,240,0.16) 0%, rgba(15,23,42,0.46) 100%)',
];

function safeLoad<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function getStreamUrl(track: Track, q: AudioQuality): string {
  const map = track.downloadUrls || {};
  const order: Array<'320kbps' | '160kbps' | '96kbps' | '48kbps'> =
    q === '320kbps'
      ? ['320kbps', '160kbps', '96kbps', '48kbps']
      : q === '96kbps'
        ? ['96kbps', '160kbps', '48kbps', '320kbps']
        : ['160kbps', '320kbps', '96kbps', '48kbps'];
  for (const k of order) {
    if (map[k]) return map[k]!;
  }
  return track.previewUrl || track.fallbackUrl || '';
}

function resolveAbsoluteArtworkUrl(src?: string): string {
  const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';
  const fallback = origin ? `${origin}/pwa-512x512.png` : '/pwa-512x512.png';
  if (!src) return fallback;
  let trimmed = String(src).trim();
  if (!trimmed || trimmed.startsWith('data:')) return fallback;
  if (trimmed.startsWith('//')) trimmed = `https:${trimmed}`;
  if (trimmed.startsWith('http://')) trimmed = trimmed.replace(/^http:\/\//i, 'https://');

  // Always upgrade JioSaavn thumbnail resolution to crisp 500x500 cover art
  if (/saavncdn\.com/i.test(trimmed)) {
    trimmed = trimmed.replace(/-(?:50x50|150x150|200x200|250x250)\.(jpg|jpeg|png|webp)/i, '-500x500.$1');
  }

  // Already a relative/same-origin proxy URL
  if (trimmed.startsWith('/')) return origin ? `${origin}${trimmed}` : trimmed;

  // Route external HTTPS artwork through same-origin /api/music/artwork proxy
  // so Android Chrome / OnePlus MediaSession never blocks hotlinked CDN cover art!
  if (trimmed.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed);
      if (origin && parsed.origin !== origin) {
        return `${origin}/api/music/artwork?url=${encodeURIComponent(trimmed)}`;
      }
    } catch {
      // fall through
    }
    return trimmed;
  }
  return origin ? `${origin}/${trimmed}` : trimmed;
}

function detectArtworkMime(url: string): string {
  // Check the proxied target URL when present
  let target = url;
  try {
    if (url.includes('/api/music/artwork?')) {
      const u = new URL(url, typeof window !== 'undefined' ? window.location.origin : 'https://komochat.tech');
      const inner = u.searchParams.get('url');
      if (inner) target = inner;
    }
  } catch {
    // ignore
  }
  const clean = target.split('?')[0].toLowerCase();
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

function buildMusicMediaArtwork(rawSrc?: string): MediaImage[] {
  const abs = resolveAbsoluteArtworkUrl(rawSrc);
  const type = detectArtworkMime(abs);
  const sizes = ['96x96', '128x128', '192x192', '256x256', '384x384', '512x512'];
  const list: MediaImage[] = sizes.map((sz) => ({ src: abs, sizes: sz, type }));
  if (type !== 'image/png') {
    list.push({ src: abs, sizes: '512x512', type: 'image/png' });
  }
  return list;
}

function notifyAndroidMusicMetadata(
  track: Track | null,
  audio: HTMLAudioElement | null,
  isPlaying: boolean
) {
  try {
    const bridge = (
      window as unknown as {
        AndroidBridge?: {
          updateMusicMetadata?: (
            title: string,
            artist: string,
            coverImageUrl: string,
            durationMs: number,
            isPlaying: boolean
          ) => void;
          onMusicPlay?: (
            title: string,
            artist: string,
            coverImageUrl: string,
            durationMs: number
          ) => void;
          onMusicPause?: () => void;
        };
      }
    ).AndroidBridge;
    if (!bridge) return;
    if (!track) {
      if (typeof bridge.updateMusicMetadata === 'function') {
        bridge.updateMusicMetadata('', '', '', 0, false);
      }
      if (typeof bridge.onMusicPause === 'function') {
        bridge.onMusicPause();
      }
      return;
    }
    const title = track.title || 'Unknown Track';
    const artist = track.artist || 'Unknown Artist';
    const coverImageUrl = resolveAbsoluteArtworkUrl(track.artwork);
    const durSec =
      audio && Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : track.durationSec || 0;
    const durationMs = Math.max(0, Math.round(durSec * 1000));
    if (typeof bridge.updateMusicMetadata === 'function') {
      bridge.updateMusicMetadata(title, artist, coverImageUrl, durationMs, isPlaying);
    }
    if (isPlaying) {
      if (typeof bridge.onMusicPlay === 'function') {
        bridge.onMusicPlay(title, artist, coverImageUrl, durationMs);
      }
    } else if (typeof bridge.onMusicPause === 'function') {
      bridge.onMusicPause();
    }
  } catch {
    // ignore on non-Android clients
  }
}

function notifyAndroidMusicPosition(audio: HTMLAudioElement | null, playing: boolean) {
  if (!audio) return;
  const durSec = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  const posSec = Math.max(0, durSec > 0 ? Math.min(audio.currentTime || 0, durSec) : (audio.currentTime || 0));
  if (durSec > 0 && typeof navigator !== 'undefined' && 'mediaSession' in navigator && typeof navigator.mediaSession.setPositionState === 'function') {
    try {
      navigator.mediaSession.setPositionState({
        duration: durSec,
        playbackRate: audio.playbackRate || 1,
        position: posSec,
      });
    } catch { /* ignore */ }
  }
  try {
    const bridge = (
      window as unknown as {
        AndroidBridge?: {
          onMusicPosition?: (posMs: number, durMs: number, playing: boolean) => void;
        };
      }
    ).AndroidBridge;
    if (bridge && typeof bridge.onMusicPosition === 'function') {
      bridge.onMusicPosition(Math.round(posSec * 1000), Math.round(durSec * 1000), playing);
    }
  } catch {
    // ignore on non-Android clients
  }
}

export const MusicWorldApp: React.FC = () => {
  const [worldOpen, setWorldOpen] = useState(false);
  const [introVisible, setIntroVisible] = useState(false);
  const [activeTab, setActiveTab] = useState<WorldTab>('home');
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null);
  const [fullPlayerOpen, setFullPlayerOpen] = useState(false);
  const [ambientDim, setAmbientDim] = useState(0.72);
  const [showDimControl, setShowDimControl] = useState(false);

  // Playback state
  const [queue, setQueue] = useState<Track[]>([]);
  const [queueIndex, setQueueIndex] = useState(-1);
  const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [shuffle, setShuffle] = useState(false);
  const [repeat, setRepeat] = useState<RepeatMode>('off');
  const [autoplayEnabled, setAutoplayEnabled] = useState(true);
  const [quality, setQuality] = useState<AudioQuality>(() => {
    try {
      const q = localStorage.getItem(QUALITY_KEY);
      if (q === '96kbps' || q === '160kbps' || q === '320kbps') return q;
    } catch {
      // ignore
    }
    return '160kbps';
  });
  const [playbackRate, setPlaybackRate] = useState(1);
  const [crossfadeSec, setCrossfadeSec] = useState(0);
  const [sleepEndAt, setSleepEndAt] = useState<number | null>(null);
  const [sleepRemainingMin, setSleepRemainingMin] = useState<number | null>(null);

  // Library & Persistent state
  const [liked, setLiked] = useState<Track[]>(() => deduplicateTracks(safeLoad<Track[]>(LIKED_KEY, [])));
  const [recent, setRecent] = useState<Track[]>(() => deduplicateTracks(safeLoad<Track[]>(RECENT_KEY, [])));
  const [playlists, setPlaylists] = useState<Playlist[]>(() => safeLoad<Playlist[]>(PLAYLISTS_KEY, []));
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(() => new Set());
  const [bulkDownload, setBulkDownload] = useState<{
    playlistKey: string;
    done: number;
    total: number;
    failed: number;
  } | null>(null);
  const bulkCancelRef = useRef(false);
  const [iphonePreviewOpen, setIphonePreviewOpen] = useState(false);

  // Dominant live palette & Lyrics
  const [palette, setPalette] = useState<DominantPalette>(DEFAULT_PALETTE);
  const [lyrics, setLyrics] = useState<LyricsPayload | null>(null);
  const [lyricsLoading, setLyricsLoading] = useState(false);

  // Home Discovery Feed + Infinite Scroll
  const [activeMood, setActiveMood] = useState(MOOD_CHIPS[0]);
  const [feedTracks, setFeedTracks] = useState<Track[]>([]);
  const [feedPage, setFeedPage] = useState(0);
  const [feedHasMore, setFeedHasMore] = useState(true);
  const [feedLoading, setFeedLoading] = useState(false);
  const [feedError, setFeedError] = useState<string | null>(null);
  const [seedTracks, setSeedTracks] = useState<Track[]>([]);
  const [seedLabel, setSeedLabel] = useState<string | undefined>(undefined);
  const [timeVibeTracks, setTimeVibeTracks] = useState<Track[]>([]);

  // Search / Discover + Infinite Scroll
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFilter, setSearchFilter] = useState<SearchFilter>('all');
  const [searchResults, setSearchResults] = useState<Track[]>([]);
  const [searchFallback, setSearchFallback] = useState<Track[]>([]);
  const [searchPage, setSearchPage] = useState(0);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [recentSearches, setRecentSearches] = useState<string[]>(() => getRecentSearches());

  // Modals: Add-to-Playlist / Create / Rename Playlist
  const [addModalTrack, setAddModalTrack] = useState<Track | null>(null);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<Playlist | null>(null);
  const [plNameDraft, setPlNameDraft] = useState('');
  const [plGradDraft, setPlGradDraft] = useState(PLAYLIST_GRADIENTS[0]);
  const [createFromAdd, setCreateFromAdd] = useState(false);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const playStartTrackRef = useRef<{ track: Track; listened: number; dur: number } | null>(null);
  const queueRef = useRef<Track[]>([]);
  const queueIndexRef = useRef(-1);
  const repeatRef = useRef<RepeatMode>('off');
  const shuffleRef = useRef(false);
  const autoplayRef = useRef(true);
  const poolRef = useRef<Track[]>([]);
  const crossfadeRef = useRef(0);
  const fadeIntervalRef = useRef<number | null>(null);
  const currentTrackRef = useRef<Track | null>(null);
  const lastMsPosSyncRef = useRef(0);

  queueRef.current = queue;
  queueIndexRef.current = queueIndex;
  repeatRef.current = repeat;
  shuffleRef.current = shuffle;
  autoplayRef.current = autoplayEnabled;
  crossfadeRef.current = crossfadeSec;
  currentTrackRef.current = currentTrack;

  // Keep combined unique track pool for autoplay & recommendation engine
  const combinedPool = useMemo(
    () => deduplicateTracks([...feedTracks, ...seedTracks, ...timeVibeTracks, ...searchResults, ...liked, ...recent]),
    [feedTracks, seedTracks, timeVibeTracks, searchResults, liked, recent]
  );
  poolRef.current = combinedPool;

  // Persist Library
  useEffect(() => {
    try { localStorage.setItem(LIKED_KEY, JSON.stringify(liked.slice(0, 250))); } catch { /* ignore */ }
  }, [liked]);
  useEffect(() => {
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(recent.slice(0, 48))); } catch { /* ignore */ }
  }, [recent]);
  useEffect(() => {
    try { localStorage.setItem(PLAYLISTS_KEY, JSON.stringify(playlists)); } catch { /* ignore */ }
  }, [playlists]);
  useEffect(() => {
    try { localStorage.setItem(QUALITY_KEY, quality); } catch { /* ignore */ }
  }, [quality]);

  // Extract live dominant color palette whenever active track changes
  useEffect(() => {
    let alive = true;
    const target = currentTrack || feedTracks[0] || null;
    if (!target) return;
    extractDominantPalette(target.artwork, target.title).then((p) => {
      if (alive) setPalette(p);
    });
    return () => { alive = false; };
  }, [currentTrack, feedTracks]);

  // Fetch synchronized lyrics when active track changes
  useEffect(() => {
    if (!currentTrack) {
      setLyrics(null);
      return;
    }
    let alive = true;
    setLyricsLoading(true);
    fetchLyricsForTrack(currentTrack).then((res) => {
      if (!alive) return;
      setLyrics(res);
      setLyricsLoading(false);
    });
    return () => { alive = false; };
  }, [currentTrack]);

  // Sleep timer countdown tick
  useEffect(() => {
    if (!sleepEndAt) {
      setSleepRemainingMin(null);
      return;
    }
    const tick = () => {
      const rem = sleepEndAt - Date.now();
      if (rem <= 0) {
        setSleepEndAt(null);
        setSleepRemainingMin(null);
        if (audioRef.current && !audioRef.current.paused) audioRef.current.pause();
        window.showToast?.('Sleep timer finished', 'Playback paused');
      } else {
        setSleepRemainingMin(Math.ceil(rem / 60000));
      }
    };
    tick();
    const id = window.setInterval(tick, 15000);
    return () => window.clearInterval(id);
  }, [sleepEndAt]);

  // Playback rate sync
  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = playbackRate;
  }, [playbackRate]);

  // Load initial Home feed + Recommendation seeds
  const loadFeedPage = useCallback(async (moodQ: string, moodLabel: string, page: number, replace = false) => {
    setFeedLoading(true);
    setFeedError(null);
    try {
      const batch = await fetchMusicSearch(moodQ, page, 18, moodLabel);
      preloadArtwork(batch.tracks.map((t) => t.artwork));
      setFeedTracks((prev) => {
        if (replace) return deduplicateTracks(batch.tracks);
        const existingKeys = new Set<string>(prev.map(getTrackCompositeKey));
        const fresh = deduplicateTracks(batch.tracks, existingKeys);
        if (fresh.length === 0 && page > 0) {
          setFeedHasMore(false);
          return prev;
        }
        return [...prev, ...fresh];
      });
      setFeedPage(page);
      setFeedHasMore(batch.hasMore && page < 8);
    } catch {
      setFeedError('Unable to load tracks right now. Tap Retry to refresh.');
    } finally {
      setFeedLoading(false);
    }
  }, []);

  const loadRecommendationSeeds = useCallback(async () => {
    const timeMeta = getTimeBucketMeta();
    const seed = getTopAffinitySeed(liked, recent);
    if (seed) setSeedLabel(seed.label);
    const jobs: Promise<void>[] = [
      fetchMusicSearch(timeMeta.query, 0, 12, timeMeta.mood)
        .then((r) => setTimeVibeTracks(deduplicateTracks(r.tracks)))
        .catch(() => {}),
    ];
    if (seed) {
      jobs.push(
        fetchMusicSearch(seed.query, 0, 12, seed.artist || 'related')
          .then((r) => setSeedTracks(deduplicateTracks(r.tracks)))
          .catch(() => {})
      );
    }
    await Promise.all(jobs);
  }, [liked, recent]);

  // Lazy-boot feed the first time Music World opens
  const bootedRef = useRef(false);
  useEffect(() => {
    if (!worldOpen || bootedRef.current) return;
    bootedRef.current = true;
    loadFeedPage(activeMood.q, activeMood.label, 0, true);
    loadRecommendationSeeds();
  }, [worldOpen, activeMood.q, activeMood.label, loadFeedPage, loadRecommendationSeeds]);

  // Debounced Fuzzy Search
  const searchTimerRef = useRef<number | null>(null);
  const runSearch = useCallback(async (q: string, page = 0, replace = true) => {
    const trimmed = q.trim();
    if (!trimmed) {
      setSearchResults([]);
      setSearchFallback([]);
      setSearchHasMore(false);
      setSearchError(null);
      return;
    }
    setSearchLoading(true);
    setSearchError(null);
    try {
      const batch = await fetchMusicSearch(trimmed, page, 18);
      const ranked = rankTracksByFuzzyQuery(deduplicateTracks(batch.tracks), trimmed);
      preloadArtwork(ranked.map((t) => t.artwork));
      setSearchResults((prev) => {
        if (replace) return ranked;
        const existing = new Set<string>(prev.map(getTrackCompositeKey));
        const fresh = deduplicateTracks(ranked, existing);
        if (fresh.length === 0 && page > 0) setSearchHasMore(false);
        return [...prev, ...fresh];
      });
      setSearchPage(page);
      setSearchHasMore(batch.hasMore && page < 6);
      if (replace) {
        recordSearchQuery(trimmed);
        setRecentSearches(getRecentSearches());
        // Smart Related Fallback when API returns sparse results
        if (ranked.length < 6) {
          const fallbackQ = ranked[0] ? getSuggestedFallbackQuery(ranked[0]) : 'trending popular hits';
          fetchMusicSearch(fallbackQ, 0, 12)
            .then((fb) => {
              const exist = new Set<string>(ranked.map(getTrackCompositeKey));
              setSearchFallback(deduplicateTracks(fb.tracks, exist).slice(0, 10));
            })
            .catch(() => {});
        } else {
          setSearchFallback([]);
        }
      }
    } catch {
      setSearchError('Search timed out. Check your connection and try again.');
    } finally {
      setSearchLoading(false);
    }
  }, []);

  const handleSearchChange = (val: string) => {
    setSearchQuery(val);
    if (searchTimerRef.current) window.clearTimeout(searchTimerRef.current);
    if (!val.trim()) {
      setSearchResults([]);
      setSearchFallback([]);
      setSearchHasMore(false);
      return;
    }
    searchTimerRef.current = window.setTimeout(() => runSearch(val, 0, true), 300);
  };

  const userDismissedRef = useRef(false);
  const isCallActiveNow = useCallback(() => {
    try {
      return Boolean((window as unknown as { __KOMO_CALL_ACTIVE__?: boolean }).__KOMO_CALL_ACTIVE__);
    } catch {
      return false;
    }
  }, []);

  const syncMusicMediaSession = useCallback(
    (track: Track | null, audio: HTMLAudioElement | null, state: 'playing' | 'paused' | 'none') => {
      if (isCallActiveNow()) return; // Never overwrite active call lock-screen controls!
      if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
        try {
          if (!track || state === 'none') {
            navigator.mediaSession.playbackState = 'none';
            navigator.mediaSession.metadata = null;
          } else {
            const coverImageUrl = resolveAbsoluteArtworkUrl(track.artwork);
            if (typeof MediaMetadata === 'function') {
              navigator.mediaSession.metadata = new MediaMetadata({
                title: track.title || 'Unknown Track',
                artist: track.artist || 'Unknown Artist',
                album: track.album || '',
                artwork: [
                  { src: coverImageUrl, sizes: '512x512', type: 'image/png' },
                  ...buildMusicMediaArtwork(track.artwork),
                ],
              });
            }
            navigator.mediaSession.playbackState = state;
            const handlers: Array<[MediaSessionAction, MediaSessionActionHandler | null]> = [
              ['play', () => {
                const a = audioRef.current;
                if (a && !userDismissedRef.current && !isCallActiveNow()) a.play().catch(() => {});
              }],
              ['pause', () => {
                const a = audioRef.current;
                if (a) a.pause();
              }],
              ['stop', () => {
                const a = audioRef.current;
                if (a) a.pause();
              }],
              ['nexttrack', () => {
                if (!userDismissedRef.current && !isCallActiveNow()) playNextRef.current();
              }],
              ['previoustrack', () => {
                if (!userDismissedRef.current && !isCallActiveNow()) playPrevRef.current();
              }],
              ['seekbackward', (details) => {
                const a = audioRef.current;
                if (!a) return;
                const offset = (details && details.seekOffset) || 10;
                a.currentTime = Math.max(0, a.currentTime - offset);
              }],
              ['seekforward', (details) => {
                const a = audioRef.current;
                if (!a) return;
                const offset = (details && details.seekOffset) || 10;
                const maxD = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : a.currentTime + offset;
                a.currentTime = Math.min(maxD, a.currentTime + offset);
              }],
              ['seekto', (details) => {
                const a = audioRef.current;
                if (!a || !details || typeof details.seekTime !== 'number') return;
                if (details.fastSeek && 'fastSeek' in a) {
                  try { (a as HTMLAudioElement & { fastSeek: (t: number) => void }).fastSeek(details.seekTime); return; } catch { /* fallback */ }
                }
                a.currentTime = Math.max(0, Math.min(details.seekTime, Number.isFinite(a.duration) && a.duration > 0 ? a.duration : details.seekTime));
              }],
            ];
            for (const [action, fn] of handlers) {
              try { navigator.mediaSession.setActionHandler(action, fn); } catch { /* unsupported action */ }
            }
            notifyAndroidMusicPosition(audio, state === 'playing');
          }
        } catch {
          // ignore
        }
      }
      // Set navigator.mediaSession.metadata BEFORE notifying AndroidBridge.onMusicPlay
      notifyAndroidMusicMetadata(state === 'none' ? null : track, audio, state === 'playing');
    },
    [isCallActiveNow]
  );

  // Singleton Audio Controller
  const ensureAudio = useCallback(() => {
    if (audioRef.current) return audioRef.current;
    const audio = new Audio();
    audio.preload = 'auto';
    audio.setAttribute('playsinline', 'true');
    audio.setAttribute('webkit-playsinline', 'true');
    audio.setAttribute('x-webkit-airplay', 'allow');
    audio.playbackRate = playbackRate;
    (window as unknown as { __komoMusicAudioEl?: HTMLAudioElement }).__komoMusicAudioEl = audio;
    audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
      }
      if (currentTrackRef.current && !isCallActiveNow()) {
        syncMusicMediaSession(currentTrackRef.current, audio, audio.paused ? 'paused' : 'playing');
      }
      if (!isCallActiveNow()) notifyAndroidMusicPosition(audio, !audio.paused);
    });
    audio.addEventListener('timeupdate', () => {
      setCurrentTime(audio.currentTime || 0);
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        setDuration(audio.duration);
        if (playStartTrackRef.current) {
          playStartTrackRef.current.listened = Math.max(playStartTrackRef.current.listened, audio.currentTime);
          playStartTrackRef.current.dur = audio.duration;
        }
        const now = Date.now();
        if (now - lastMsPosSyncRef.current >= 1000 && !isCallActiveNow()) {
          lastMsPosSyncRef.current = now;
          notifyAndroidMusicPosition(audio, !audio.paused);
        }
      }
    });
    audio.addEventListener('seeked', () => {
      if (!isCallActiveNow()) {
        notifyAndroidMusicPosition(audio, !audio.paused);
      }
    });
    audio.addEventListener('play', () => {
      if (userDismissedRef.current || isCallActiveNow()) {
        try { audio.pause(); } catch { /* ignore */ }
        setIsPlaying(false);
        return;
      }
      setIsPlaying(true);
      if (currentTrackRef.current) syncMusicMediaSession(currentTrackRef.current, audio, 'playing');
      notifyAndroidMusicPosition(audio, true);
    });
    audio.addEventListener('playing', () => {
      if (userDismissedRef.current || isCallActiveNow()) return;
      setIsPlaying(true);
      if (currentTrackRef.current) syncMusicMediaSession(currentTrackRef.current, audio, 'playing');
      notifyAndroidMusicPosition(audio, true);
    });
    audio.addEventListener('pause', () => {
      setIsPlaying(false);
      if (currentTrackRef.current && !userDismissedRef.current && !isCallActiveNow()) {
        syncMusicMediaSession(currentTrackRef.current, audio, 'paused');
        notifyAndroidMusicPosition(audio, false);
      }
    });
    audio.addEventListener('ended', () => {
      if (playStartTrackRef.current) {
        recordTrackOutcome(playStartTrackRef.current.track, playStartTrackRef.current.dur, playStartTrackRef.current.dur);
        playStartTrackRef.current = null;
      }
      if (userDismissedRef.current || isCallActiveNow()) return;
      if (repeatRef.current === 'one') {
        audio.currentTime = 0;
        audio.play().catch(() => {});
        return;
      }
      playNextRef.current();
    });
    audio.addEventListener('error', () => {
      if (userDismissedRef.current || isCallActiveNow()) return;
      const cur = playStartTrackRef.current?.track;
      if (cur?.fallbackUrl && audio.src !== cur.fallbackUrl) {
        audio.src = cur.fallbackUrl;
        audio.play().catch(() => {});
      }
    });
    audioRef.current = audio;
    return audio;
  }, [playbackRate, isCallActiveNow, syncMusicMediaSession]);

  const fadeInAudio = useCallback((audio: HTMLAudioElement) => {
    if (fadeIntervalRef.current) {
      window.clearInterval(fadeIntervalRef.current);
      fadeIntervalRef.current = null;
    }
    const secs = crossfadeRef.current;
    if (!secs || secs <= 0) {
      audio.volume = 1;
      return;
    }
    audio.volume = 0.08;
    const steps = 16;
    const stepMs = (secs * 1000) / steps;
    let i = 0;
    fadeIntervalRef.current = window.setInterval(() => {
      i += 1;
      audio.volume = Math.min(1, 0.08 + (0.92 * i) / steps);
      if (i >= steps && fadeIntervalRef.current) {
        window.clearInterval(fadeIntervalRef.current);
        fadeIntervalRef.current = null;
      }
    }, stepMs);
  }, []);

  const playTrackNow = useCallback(
    (track: Track, newQueue?: Track[], startIdx?: number) => {
      if (!track) return;
      const src = getStreamUrl(track, quality);
      if (!src) return;

      // Record outcome of previous track (early skip penalty vs full listen reward)
      if (playStartTrackRef.current && playStartTrackRef.current.track.id !== track.id) {
        recordTrackOutcome(
          playStartTrackRef.current.track,
          playStartTrackRef.current.listened,
          playStartTrackRef.current.dur || playStartTrackRef.current.track.durationSec || 180
        );
      }

      if (isCallActiveNow()) {
        window.showToast?.('Call in progress', 'Music pauses during calls');
        return;
      }
      userDismissedRef.current = false;
      try { window.stopStatusAudio?.(); } catch { /* ignore */ }

      const audio = ensureAudio();
      audio.src = src;
      const safeTitle = track.title || 'Unknown Track';
      const safeArtist = track.artist || 'Unknown Artist';
      audio.title = `${safeTitle} — ${safeArtist}`;
      audio.setAttribute('data-title', safeTitle);
      audio.setAttribute('data-artist', safeArtist);
      audio.playbackRate = playbackRate;
      fadeInAudio(audio);
      currentTrackRef.current = track;
      syncMusicMediaSession(track, audio, 'playing');
      audio.play()
        .then(() => {
          syncMusicMediaSession(track, audio, 'playing');
        })
        .catch(() => window.showToast?.('Tap play to start audio', 'info'));

      playStartTrackRef.current = { track, listened: 0, dur: track.durationSec || 180 };
      recordTrackPlay(track);

      setCurrentTrack(track);
      setCurrentTime(0);
      setDuration(track.durationSec || 180);
      setRecent((prev) => deduplicateTracks([track, ...prev]).slice(0, 48));

      if (newQueue && newQueue.length) {
        const cleanQ = deduplicateTracks(newQueue);
        const idx = startIdx !== undefined && startIdx >= 0 ? startIdx : cleanQ.findIndex((t) => t.id === track.id);
        setQueue(cleanQ);
        setQueueIndex(idx >= 0 ? idx : 0);
      } else {
        const curQ = queueRef.current;
        const hitIdx = curQ.findIndex((t) => t.id === track.id);
        if (hitIdx >= 0) {
          setQueueIndex(hitIdx);
        } else {
          const autoTail = autoplayRef.current ? buildAutoplayQueue(track, poolRef.current, [track]) : [];
          setQueue([track, ...autoTail]);
          setQueueIndex(0);
        }
      }
    },
    [ensureAudio, fadeInAudio, playbackRate, quality, isCallActiveNow, syncMusicMediaSession]
  );

  const playNext = useCallback(() => {
    const q = queueRef.current;
    const idx = queueIndexRef.current;
    if (!q.length) return;
    if (shuffleRef.current && q.length > 1) {
      let next = Math.floor(Math.random() * q.length);
      if (next === idx) next = (next + 1) % q.length;
      playTrackNow(q[next], q, next);
      return;
    }
    if (idx + 1 < q.length) {
      playTrackNow(q[idx + 1], q, idx + 1);
      return;
    }
    if (repeatRef.current === 'all') {
      playTrackNow(q[0], q, 0);
      return;
    }
    if (autoplayRef.current && q[idx]) {
      const more = buildAutoplayQueue(q[idx], poolRef.current, q);
      if (more.length) {
        const merged = [...q, ...more];
        playTrackNow(more[0], merged, q.length);
      }
    }
  }, [playTrackNow]);

  const playPrev = useCallback(() => {
    const audio = audioRef.current;
    if (audio && audio.currentTime > 4) {
      audio.currentTime = 0;
      return;
    }
    const q = queueRef.current;
    const idx = queueIndexRef.current;
    if (!q.length) return;
    const prevIdx = (idx - 1 + q.length) % q.length;
    playTrackNow(q[prevIdx], q, prevIdx);
  }, [playTrackNow]);

  const playNextRef = useRef(playNext);
  const playPrevRef = useRef(playPrev);
  playNextRef.current = playNext;
  playPrevRef.current = playPrev;

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio || !currentTrack) return;
    if (audio.paused) {
      if (isCallActiveNow()) {
        window.showToast?.('Call in progress', 'Music pauses during calls');
        return;
      }
      userDismissedRef.current = false;
      audio.play().catch(() => {});
    } else {
      audio.pause();
    }
  };

  const handleSeek = (sec: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.currentTime = Math.max(0, Math.min(sec, duration || currentTrack?.durationSec || sec));
    setCurrentTime(audio.currentTime);
  };

  const handleSetQuality = async (q: AudioQuality) => {
    setQuality(q);
    window.showToast?.(`Audio quality: ${q === '320kbps' ? '320k' : q === '160kbps' ? '160k' : '96k'}`, 'success');
    if (currentTrack && audioRef.current) {
      let target = currentTrack.downloadUrls?.[q];
      if (!target) {
        const fresh = await fetchSongDetails(currentTrack.id);
        if (fresh) {
          setCurrentTrack(fresh);
          target = getStreamUrl(fresh, q);
        }
      }
      if (target && audioRef.current.src !== target) {
        const pos = audioRef.current.currentTime;
        const wasPlaying = !audioRef.current.paused;
        audioRef.current.src = target;
        audioRef.current.addEventListener('loadedmetadata', function onMeta() {
          audioRef.current?.removeEventListener('loadedmetadata', onMeta);
          if (audioRef.current) {
            audioRef.current.currentTime = Math.min(pos, audioRef.current.duration || pos);
            if (wasPlaying && !userDismissedRef.current && !isCallActiveNow()) {
              audioRef.current.play().catch(() => {});
            }
          }
        });
      }
    }
  };

  const isLiked = useCallback((id: string) => liked.some((t) => t.id === id), [liked]);

  const toggleLike = (track: Track) => {
    const exists = isLiked(track.id);
    recordTrackLike(track, !exists);
    setLiked((prev) => (exists ? prev.filter((t) => t.id !== track.id) : deduplicateTracks([track, ...prev])));
    window.showToast?.(exists ? 'Removed from Liked Songs' : 'Saved to Liked Songs', 'success');
  };

  const triggerBrowserDownload = (blob: Blob, track: Track) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const clean = (s: string) => s.replace(/[<>:"/\\|?*]+/g, ' ').trim();
    a.href = url;
    a.download = `${clean(track.artist) ? clean(track.artist) + ' - ' : ''}${clean(track.title)}.m4a`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
  };

  const downloadTrack = async (track: Track, silent = false): Promise<boolean> => {
    if (downloadingIds.has(track.id)) return false;
    setDownloadingIds((prev) => new Set(prev).add(track.id));
    if (!silent) window.showToast?.(`Downloading "${track.title}"...`, 'info');
    try {
      const res = await fetch(`/api/music/download?id=${encodeURIComponent(track.id)}&quality=${encodeURIComponent(quality)}`);
      if (!res.ok) throw new Error('download failed');
      const blob = await res.blob();
      triggerBrowserDownload(blob, track);
      if (!silent) window.showToast?.(`Downloaded "${track.title}"`, 'success');
      return true;
    } catch {
      if (!silent) window.showToast?.('Download failed — try again', 'error');
      return false;
    } finally {
      setDownloadingIds((prev) => {
        const next = new Set(prev);
        next.delete(track.id);
        return next;
      });
    }
  };

  const cancelBulkDownload = () => {
    bulkCancelRef.current = true;
  };

  const downloadPlaylistAll = async (tracks: Track[], playlistKey: string, label: string) => {
    if (!tracks.length) {
      window.showToast?.('No songs to download', 'info');
      return;
    }
    if (bulkDownload) {
      window.showToast?.('Another playlist download is in progress', 'info');
      return;
    }
    bulkCancelRef.current = false;
    setBulkDownload({ playlistKey, done: 0, total: tracks.length, failed: 0 });
    window.showToast?.(`Downloading ${tracks.length} songs from "${label}"...`, 'info');

    let done = 0;
    let failed = 0;
    for (const track of tracks) {
      if (bulkCancelRef.current) break;
      const ok = await downloadTrack(track, true);
      if (ok) done += 1;
      else failed += 1;
      setBulkDownload({ playlistKey, done: done + failed, total: tracks.length, failed });
      // Gentle pause between browser downloads so Chrome doesn't throttle bulk saves
      if (!bulkCancelRef.current && done + failed < tracks.length) {
        await new Promise((r) => window.setTimeout(r, 420));
      }
    }

    const cancelled = bulkCancelRef.current;
    bulkCancelRef.current = false;
    setBulkDownload(null);
    if (cancelled) {
      window.showToast?.(`Stopped (${done} downloaded)`, 'info');
    } else if (failed === 0) {
      window.showToast?.(`All ${done} songs downloaded!`, 'success');
    } else {
      window.showToast?.(`${done} downloaded, ${failed} failed`, done > 0 ? 'info' : 'error');
    }
  };

  const shareTrackToChat = (track: Track) => {
    if (typeof window.kimoSendTrackCard === 'function') {
      setFullPlayerOpen(false);
      exitWorld();
      window.kimoSendTrackCard(track);
      return;
    }
    const text = `Listening to: ${track.title} — ${track.artist}${track.album ? ` (${track.album})` : ''}`;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(
        () => window.showToast?.('Track copied', 'Open any chat and paste to share'),
        () => window.showToast?.(text, 'info')
      );
    } else {
      window.showToast?.('Track ready to share', text);
    }
    setFullPlayerOpen(false);
    exitWorld();
  };

  // World open / close + cinematic transition
  const introTimerRef = useRef<number | null>(null);
  const openWorld = useCallback(() => {
    if (introTimerRef.current) {
      window.clearTimeout(introTimerRef.current);
      introTimerRef.current = null;
    }
    setIntroVisible(false);
    setWorldOpen(true);
    document.body.classList.add('km-world-open');
    window.dispatchEvent(new CustomEvent('km-world-toggle', { detail: { open: true } }));
    window.pushNavLayer?.('view-music-world', () => exitWorld(true));
  }, []);

  const skipIntro = useCallback(() => {
    setIntroVisible(false);
    setWorldOpen(true);
    document.body.classList.add('km-world-open');
    window.dispatchEvent(new CustomEvent('km-world-toggle', { detail: { open: true } }));
    window.pushNavLayer?.('view-music-world', () => exitWorld(true));
  }, []);

  const exitWorld = useCallback((fromPop = false) => {
    setFullPlayerOpen(false);
    setWorldOpen(false);
    document.body.classList.remove('km-world-open');
    window.dispatchEvent(new CustomEvent('km-world-toggle', { detail: { open: false } }));
    window.popNavLayer?.('view-music-world', fromPop);
  }, []);

  const pauseForExternalOrCall = useCallback(() => {
    if (fadeIntervalRef.current) {
      window.clearInterval(fadeIntervalRef.current);
      fadeIntervalRef.current = null;
    }
    const a = audioRef.current;
    if (a) {
      try {
        a.pause();
      } catch {
        // ignore
      }
    }
    notifyAndroidMusicMetadata(currentTrackRef.current, audioRef.current, false);
    setIsPlaying(false);
  }, []);

  const dismissMusic = useCallback(() => {
    userDismissedRef.current = true;
    if (fadeIntervalRef.current) {
      window.clearInterval(fadeIntervalRef.current);
      fadeIntervalRef.current = null;
    }
    const a = audioRef.current;
    if (a) {
      try {
        a.pause();
        a.currentTime = 0;
        a.removeAttribute('src');
        a.load();
      } catch {
        // ignore
      }
    }
    playStartTrackRef.current = null;
    notifyAndroidMusicMetadata(null, null, false);
    setIsPlaying(false);
    setFullPlayerOpen(false);
    setCurrentTrack(null);
    setQueue([]);
    setQueueIndex(-1);
  }, []);

  // Register global host bridge so existing header button & Story Studio work seamlessly
  useEffect(() => {
    window.launchMusicWorld = openWorld;
    window.skipMusicWorldIntro = skipIntro;
    window.exitMusicWorld = exitWorld;
    window.openKmFullPlayer = () => {
      if (currentTrack) setFullPlayerOpen(true);
    };
    window.closeKmFullPlayer = () => setFullPlayerOpen(false);
    window.kmPauseForExternal = pauseForExternalOrCall;
    (window as unknown as { komoPauseMusicForCall?: () => void }).komoPauseMusicForCall = pauseForExternalOrCall;
    window.kmPlayTrack = (t: Track) => playTrackNow(t);
    window.kmTogglePlay = togglePlay;
    window.kmNextTrack = playNext;
    const extWin = window as unknown as {
      __komoMusicAudioEl?: HTMLAudioElement | null;
      kmPlay?: () => void;
      kmPause?: () => void;
      kmPrevTrack?: () => void;
      kmSeekTo?: (sec: number) => void;
      komoRestoreMusicMediaSession?: () => void;
    };
    extWin.__komoMusicAudioEl = audioRef.current;
    extWin.kmPlay = () => {
      const a = audioRef.current;
      if (a && currentTrackRef.current && !isCallActiveNow()) {
        userDismissedRef.current = false;
        a.play().catch(() => {});
      }
    };
    extWin.kmPause = () => {
      const a = audioRef.current;
      if (a) a.pause();
    };
    extWin.kmPrevTrack = () => {
      if (!userDismissedRef.current && !isCallActiveNow()) playPrevRef.current();
    };
    extWin.kmSeekTo = (sec: number) => {
      const a = audioRef.current;
      if (!a || typeof sec !== 'number' || !Number.isFinite(sec)) return;
      const maxD = Number.isFinite(a.duration) && a.duration > 0 ? a.duration : sec;
      a.currentTime = Math.max(0, Math.min(sec, maxD));
      setCurrentTime(a.currentTime);
      notifyAndroidMusicPosition(a, !a.paused);
    };
    window.kmOpenPlayerFromIsland = () => {
      if (currentTrack) setFullPlayerOpen(true);
    };
    window.kmDismissMusic = dismissMusic;
    extWin.komoRestoreMusicMediaSession = () => {
      if (currentTrackRef.current && audioRef.current && !userDismissedRef.current && !isCallActiveNow()) {
        syncMusicMediaSession(currentTrackRef.current, audioRef.current, audioRef.current.paused ? 'paused' : 'playing');
      }
    };
    const keepMediaSessionAlive = () => {
      if (currentTrackRef.current && audioRef.current && !userDismissedRef.current && !isCallActiveNow()) {
        syncMusicMediaSession(currentTrackRef.current, audioRef.current, audioRef.current.paused ? 'paused' : 'playing');
      }
    };
    document.addEventListener('visibilitychange', keepMediaSessionAlive);
    return () => {
      document.removeEventListener('visibilitychange', keepMediaSessionAlive);
    };
  }, [openWorld, skipIntro, exitWorld, currentTrack, playTrackNow, togglePlay, playNext, dismissMusic, pauseForExternalOrCall, isCallActiveNow, syncMusicMediaSession]);

  // Keep the draggable Dynamic Island synced with live music playback
  useEffect(() => {
    const w = window as unknown as {
      syncDynamicIslandMusic?: (info: {
        active: boolean;
        title?: string;
        artist?: string;
        artwork?: string;
        isPlaying?: boolean;
      }) => void;
    };
    if (typeof w.syncDynamicIslandMusic === 'function') {
      w.syncDynamicIslandMusic(
        currentTrack && !fullPlayerOpen && !worldOpen
          ? {
              active: true,
              title: currentTrack.title,
              artist: currentTrack.artist,
              artwork: currentTrack.artwork,
              isPlaying,
            }
          : { active: false }
      );
    }
  }, [currentTrack, isPlaying, fullPlayerOpen, worldOpen]);

  // Playlist CRUD + Reorder
  const openCreatePlaylist = (fromAdd = false) => {
    setRenameTarget(null);
    setCreateFromAdd(fromAdd);
    setPlNameDraft('');
    setPlGradDraft(PLAYLIST_GRADIENTS[0]);
    setCreateModalOpen(true);
  };
  const openRenamePlaylist = (pl: Playlist) => {
    setRenameTarget(pl);
    setCreateFromAdd(false);
    setPlNameDraft(pl.name);
    setPlGradDraft(pl.gradient || PLAYLIST_GRADIENTS[0]);
    setCreateModalOpen(true);
  };
  const submitPlaylistModal = () => {
    const name = plNameDraft.trim().slice(0, 48);
    if (!name) return;
    if (renameTarget) {
      setPlaylists((prev) => prev.map((p) => (p.id === renameTarget.id ? { ...p, name, gradient: plGradDraft, updatedAt: Date.now() } : p)));
      window.showToast?.(`Renamed to "${name}"`, 'success');
    } else {
      const pl: Playlist = {
        id: `pl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        gradient: plGradDraft,
        tracks: createFromAdd && addModalTrack ? [addModalTrack] : [],
        createdAt: Date.now(),
      };
      setPlaylists((prev) => [pl, ...prev]);
      window.showToast?.(createFromAdd && addModalTrack ? `Added to "${name}"` : `Created "${name}"`, 'success');
    }
    setCreateModalOpen(false);
  };
  const deletePlaylist = (plId: string) => {
    setPlaylists((prev) => prev.filter((p) => p.id !== plId));
    if (activePlaylistId === plId) {
      setActivePlaylistId(null);
      setActiveTab('library');
    }
    window.showToast?.('Playlist deleted', 'success');
  };
  const movePlaylist = (idx: number, dir: -1 | 1) => {
    setPlaylists((prev) => {
      const target = idx + dir;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      [copy[idx], copy[target]] = [copy[target], copy[idx]];
      return copy;
    });
  };
  const toggleTrackInPlaylist = (plId: string, track: Track) => {
    setPlaylists((prev) =>
      prev.map((p) => {
        if (p.id !== plId) return p;
        const exists = p.tracks.some((t) => t.id === track.id);
        return {
          ...p,
          tracks: exists ? p.tracks.filter((t) => t.id !== track.id) : deduplicateTracks([track, ...p.tracks]),
          updatedAt: Date.now(),
        };
      })
    );
  };
  const removeTrackFromPlaylist = (plId: string, trackId: string) => {
    setPlaylists((prev) =>
      prev.map((p) => (p.id === plId ? { ...p, tracks: p.tracks.filter((t) => t.id !== trackId) } : p))
    );
  };

  // Queue editing
  const moveQueueItem = (from: number, to: number) => {
    setQueue((prev) => {
      if (to < 0 || to >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(from, 1);
      copy.splice(to, 0, item);
      if (queueIndex === from) setQueueIndex(to);
      else if (from < queueIndex && to >= queueIndex) setQueueIndex((i) => i - 1);
      else if (from > queueIndex && to <= queueIndex) setQueueIndex((i) => i + 1);
      return copy;
    });
  };
  const removeQueueItem = (idx: number) => {
    setQueue((prev) => prev.filter((_, i) => i !== idx));
    if (idx < queueIndex) setQueueIndex((i) => i - 1);
  };
  const clearUpcoming = () => {
    if (queueIndex >= 0 && queue[queueIndex]) {
      setQueue([queue[queueIndex]]);
      setQueueIndex(0);
    }
  };

  // Dynamic Recommendation Shelves
  const shelves = useMemo(
    () =>
      buildRecommendationShelves({
        pool: combinedPool,
        liked,
        recent,
        seedTracks,
        timeVibeTracks,
        seedLabel,
      }),
    [combinedPool, liked, recent, seedTracks, timeVibeTracks, seedLabel]
  );

  // Artist groups for Discover filter chips
  const matchingArtists = useMemo(() => {
    const map = new Map<string, { name: string; art?: string; tracks: Track[] }>();
    for (const t of searchResults) {
      const first = t.artist.split(',')[0]?.trim();
      if (!first) continue;
      const k = first.toLowerCase();
      if (!map.has(k)) map.set(k, { name: first, art: t.artwork, tracks: [] });
      map.get(k)!.tracks.push(t);
    }
    return [...map.values()].slice(0, 8);
  }, [searchResults]);

  const matchingPlaylists = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return playlists;
    return playlists.filter((p) => p.name.toLowerCase().includes(q) || p.tracks.some((t) => t.title.toLowerCase().includes(q)));
  }, [playlists, searchQuery]);

  const activePlaylist = useMemo(
    () => (activePlaylistId === '__liked__' ? null : playlists.find((p) => p.id === activePlaylistId) || null),
    [activePlaylistId, playlists]
  );

  const progressPct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;

  return (
    <>
      <LiquidGlassDefs />

      {/* Main Standalone Fullscreen Music World (100% opaque & completely separated from Chat) */}
      <AnimatePresence>
        {worldOpen && (
          <motion.div
            key="music-world-shell"
            initial={{ opacity: 0, y: 14 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 14 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            className="fixed inset-0 z-[95] flex flex-col text-white overflow-hidden bg-black overscroll-none"
          >
            {/* Pure Matte AMOLED Black Canvas */}
            <AmbientCanvas palette={palette} isPlaying={isPlaying} dimOpacity={ambientDim} />

            {/* Pure Matte AMOLED Header (zero glass, zero blur) */}
            <header
              className="relative z-30 shrink-0 px-4 sm:px-6 lg:px-10 pb-3 flex items-center justify-between gap-3 bg-black border-b border-white/[0.08]"
              style={{ paddingTop: 'max(14px, env(safe-area-inset-top))' }}
            >
              <div className="flex items-center gap-3 min-w-0 min-h-[40px]">
                <LiquidGlassButton size="pill" appearance="dark" onClick={() => exitWorld()}>
                  <ArrowLeft className="w-4 h-4 text-white/85" />
                  <span>Chat</span>
                </LiquidGlassButton>
                <h1 className="text-[19px] sm:text-xl font-bold tracking-tight text-white truncate leading-none m-0">
                  {activeTab === 'home' ? 'Listen Now' : activeTab === 'search' ? 'Discover' : 'Library'}
                </h1>
              </div>

              <div className="flex items-center gap-2 shrink-0 min-h-[40px]">
                <LiquidGlassButton
                  size="icon"
                  appearance="dark"
                  active={iphonePreviewOpen}
                  title="iPhone Dynamic Island preview"
                  aria-label="Open iPhone Dynamic Island preview"
                  onClick={() => setIphonePreviewOpen(true)}
                >
                  <Smartphone className="w-4 h-4 text-white/90" />
                </LiquidGlassButton>
                <LiquidGlassButton
                  size="icon"
                  appearance="dark"
                  title="New folder"
                  aria-label="Create playlist"
                  onClick={() => openCreatePlaylist(false)}
                >
                  <Plus className="w-5 h-5 text-white/85" />
                </LiquidGlassButton>
              </div>
            </header>

            {/* Backdrop Softness Slider */}
            <AnimatePresence>
              {showDimControl && (
                <motion.div
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.16 }}
                  className="relative z-20 px-4 sm:px-6 lg:px-10 pb-2"
                >
                  <div className="max-w-xs ml-auto">
                    <LiquidGlass appearance="dark" radius={18} nested className="px-4 py-2.5 flex items-center gap-3">
                      <span className="text-xs font-semibold text-white/80 whitespace-nowrap">Depth</span>
                      <input
                        type="range"
                        min={0.1}
                        max={0.95}
                        step={0.05}
                        value={ambientDim}
                        onChange={(e) => setAmbientDim(Number(e.target.value))}
                        className="mw-scrubber"
                      />
                    </LiquidGlass>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Scrollable Body (generous bottom clearance so mini-player + nav never cover last row) */}
            <main ref={scrollRef} className="relative z-10 flex-1 min-h-0 overflow-y-auto mw-hide-scroll px-4 sm:px-6 lg:px-10 pt-4 pb-52">
              <div className="max-w-5xl mx-auto space-y-7">

                {/* TAB 1: LISTEN NOW */}
                {activeTab === 'home' && (
                  <>
                    {/* Frosted Glowing Mood Pills */}
                    <div className="flex items-center gap-2 overflow-x-auto mw-hide-scroll pb-1">
                      {MOOD_CHIPS.map((m) => (
                        <LiquidGlassButton
                          key={m.label}
                          size="sm"
                          appearance="dark"
                          active={activeMood.label === m.label}
                          onClick={() => {
                            setActiveMood(m);
                            setFeedHasMore(true);
                            loadFeedPage(m.q, m.label, 0, true);
                          }}
                        >
                          {m.label}
                        </LiquidGlassButton>
                      ))}
                    </div>

                    {/* Featured Hero Audio Card (Pure Transparent Translucent Glass) */}
                    {feedTracks[0] && (
                      <LiquidGlass
                        material="regular"
                        appearance="dark"
                        radius={30}
                        nested
                        dispersion
                        className="w-full"
                      >
                        <div className="p-5 sm:p-6 flex flex-col sm:flex-row items-start sm:items-center gap-5 sm:gap-6">
                          <div onClick={() => playTrackNow(feedTracks[0], feedTracks, 0)} className="cursor-pointer shrink-0">
                            <TrackArtwork
                              src={feedTracks[0].artwork}
                              alt={feedTracks[0].title}
                              className="w-24 h-24 sm:w-32 sm:h-32 shadow-lg"
                              radius={22}
                            />
                          </div>
                          <div className="min-w-0 flex-1 space-y-2">
                            <div className="text-xs font-semibold text-white/60">
                              {getTimeBucketMeta().title}
                              <span className="mx-1.5 opacity-55">·</span>
                              {activeMood.label}
                            </div>
                            <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-white text-balance truncate">
                              {feedTracks[0].title}
                            </h2>
                            <p className="text-sm text-white/65 truncate">
                              {feedTracks[0].artist}
                              {feedTracks[0].album ? ` · ${feedTracks[0].album}` : ''}
                            </p>
                            <div className="flex flex-wrap items-center gap-2.5 pt-1.5">
                              <LiquidGlassButton
                                size="pill"
                                appearance="dark"
                                active
                                dispersion
                                onClick={() => playTrackNow(feedTracks[0], feedTracks, 0)}
                              >
                                <Play className="w-4 h-4 fill-slate-950 text-slate-950" />
                                <span className="font-bold">Play Now</span>
                              </LiquidGlassButton>
                              <LiquidGlassButton
                                size="icon"
                                appearance="dark"
                                active={isLiked(feedTracks[0].id)}
                                aria-label="Like featured track"
                                onClick={() => toggleLike(feedTracks[0])}
                              >
                                <Heart className={`w-4 h-4 ${isLiked(feedTracks[0].id) ? 'fill-slate-950 text-slate-950' : 'text-white/85'}`} />
                              </LiquidGlassButton>
                              <LiquidGlassButton
                                size="icon"
                                appearance="dark"
                                aria-label="Add featured track to playlist"
                                onClick={() => setAddModalTrack(feedTracks[0])}
                              >
                                <Plus className="w-4 h-4 text-white/85" />
                              </LiquidGlassButton>
                            </div>
                          </div>
                        </div>
                      </LiquidGlass>
                    )}

                    {/* Glass Folder Cards Shelf (Clean Smoked Translucent Glass) */}
                    <section className="space-y-3">
                      <div className="flex items-center justify-between px-0.5">
                        <div>
                          <h3 className="text-lg font-bold tracking-tight text-white">Your Folders</h3>
                          <p className="text-xs text-white/55">Tap a folder to fan out its tracks</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveTab('library')}
                          className="text-xs font-semibold text-white/75 hover:text-white transition-colors"
                        >
                          See all
                        </button>
                      </div>
                      <div className="flex items-end gap-5 overflow-x-auto mw-hide-scroll pt-3 pb-4 -mx-1 px-1">
                        <GlassFolder
                          label="Liked Songs"
                          meta={`${liked.length} saved`}
                          tone="dark"
                          art="aurora"
                          seed={7}
                          width={206}
                          action="more"
                          menu={[
                            { label: 'Play all', onSelect: () => liked.length && playTrackNow(liked[0], liked, 0) },
                            {
                              label: 'Open library',
                              onSelect: () => {
                                setActivePlaylistId('__liked__');
                                setActiveTab('playlist');
                              },
                            },
                          ]}
                          files={liked.slice(0, 4).map((t) => ({ name: t.title, meta: t.artist, image: t.artwork }))}
                          onFileSelect={(_, i) => liked[i] && playTrackNow(liked[i], liked, i)}
                        />
                        {playlists.slice(0, 4).map((pl, idx) => (
                          <GlassFolder
                            key={pl.id}
                            label={pl.name}
                            meta={`${pl.tracks.length} track${pl.tracks.length === 1 ? '' : 's'}`}
                            tone="dark"
                            art={FOLDER_ART_PRESETS[(idx + 1) % FOLDER_ART_PRESETS.length]}
                            seed={idx * 17 + 11}
                            width={206}
                            action="more"
                            menu={[
                              { label: 'Play playlist', onSelect: () => pl.tracks.length && playTrackNow(pl.tracks[0], pl.tracks, 0) },
                              { label: 'View all tracks', onSelect: () => { setActivePlaylistId(pl.id); setActiveTab('playlist'); } },
                              { label: 'Rename', onSelect: () => openRenamePlaylist(pl) },
                              { label: 'Delete', danger: true, onSelect: () => deletePlaylist(pl.id) },
                            ]}
                            files={pl.tracks.slice(0, 4).map((t) => ({ name: t.title, meta: t.artist, image: t.artwork }))}
                            onFileSelect={(_, i) => pl.tracks[i] && playTrackNow(pl.tracks[i], pl.tracks, i)}
                          />
                        ))}
                        <GlassFolder
                          label="New Playlist"
                          meta="Tap + to create"
                          tone="dark"
                          art="verdant"
                          seed={31}
                          width={206}
                          action="add"
                          files={[]}
                          onAdd={() => openCreatePlaylist(false)}
                        />
                      </div>
                    </section>

                    {/* Personalized Recommendation Shelves */}
                    {shelves.map((shelf) => (
                      <section key={shelf.id} className="space-y-3">
                        <div className="px-0.5">
                          <h3 className="text-lg font-bold tracking-tight text-white">{shelf.title}</h3>
                          <p className="text-xs text-white/55">{shelf.subtitle}</p>
                        </div>
                        <div className="flex items-stretch gap-3.5 overflow-x-auto mw-hide-scroll pb-1">
                          {shelf.tracks.map((t, i) => (
                            <ShelfCard
                              key={`${shelf.id}-${getTrackCompositeKey(t)}`}
                              track={t}
                              isActive={currentTrack?.id === t.id}
                              isPlaying={isPlaying}
                              tint={palette.tintRgba}
                              onPlay={() => playTrackNow(t, shelf.tracks, i)}
                            />
                          ))}
                        </div>
                      </section>
                    ))}

                    {/* Infinite Scroll Main Feed */}
                    <section className="space-y-3">
                      <div className="flex items-center justify-between px-0.5">
                        <h3 className="text-lg font-bold tracking-tight text-white">{activeMood.label} Feed</h3>
                        {feedError && (
                          <button
                            type="button"
                            onClick={() => loadFeedPage(activeMood.q, activeMood.label, feedPage, feedPage === 0)}
                            className="text-xs font-semibold text-white/80 underline"
                          >
                            Retry
                          </button>
                        )}
                      </div>

                      {feedError && !feedTracks.length && (
                        <LiquidGlass appearance="dark" radius={24} nested className="p-6 text-center space-y-3">
                          <p className="text-sm text-white/75">{feedError}</p>
                          <LiquidGlassButton size="pill" appearance="dark" active onClick={() => loadFeedPage(activeMood.q, activeMood.label, 0, true)}>
                            Retry
                          </LiquidGlassButton>
                        </LiquidGlass>
                      )}

                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
                        {feedTracks.map((t, i) => (
                          <TrackRow
                            key={getTrackCompositeKey(t)}
                            track={t}
                            isActive={currentTrack?.id === t.id}
                            isPlaying={isPlaying}
                            isLiked={isLiked(t.id)}
                            isDownloading={downloadingIds.has(t.id)}
                            tint={palette.tintRgba}
                            onPlay={() => playTrackNow(t, feedTracks, i)}
                            onToggleLike={() => toggleLike(t)}
                            onAddPlaylist={() => setAddModalTrack(t)}
                            onDownload={() => downloadTrack(t)}
                          />
                        ))}
                        {feedLoading && feedTracks.length === 0 && (
                          <>
                            <SkeletonRow />
                            <SkeletonRow />
                            <SkeletonRow />
                            <SkeletonRow />
                          </>
                        )}
                      </div>

                      <InfiniteSentinel
                        rootRef={scrollRef}
                        hasMore={feedHasMore}
                        isLoading={feedLoading}
                        onLoadMore={() => loadFeedPage(activeMood.q, activeMood.label, feedPage + 1, false)}
                      />
                    </section>
                  </>
                )}

                {/* TAB 2: DISCOVER / FUZZY SEARCH */}
                {activeTab === 'search' && (
                  <div className="space-y-6">
                    <LiquidGlass appearance="dark" radius={24} nested dispersion>
                      <div className="flex items-center gap-3 px-4 py-3">
                        <Search className="w-5 h-5 text-white/65 shrink-0" />
                        <input
                          type="text"
                          value={searchQuery}
                          onChange={(e) => handleSearchChange(e.target.value)}
                          onKeyDown={(e) => { if (e.key === 'Enter') runSearch(searchQuery, 0, true); }}
                          placeholder="Search songs, artists, albums, or moods..."
                          className="w-full bg-transparent text-white placeholder-white/45 text-sm sm:text-[15px] font-medium focus:outline-none"
                        />
                        {searchQuery && (
                          <button
                            type="button"
                            onClick={() => handleSearchChange('')}
                            className="p-1.5 rounded-full bg-white/15 text-white hover:bg-white/25"
                            aria-label="Clear search"
                          >
                            <X className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </LiquidGlass>

                    {/* Filter Chips */}
                    <div className="flex items-center gap-2 overflow-x-auto mw-hide-scroll">
                      {(['all', 'songs', 'artists', 'playlists', 'moods'] as SearchFilter[]).map((f) => (
                        <LiquidGlassButton
                          key={f}
                          size="sm"
                          appearance="dark"
                          active={searchFilter === f}
                          onClick={() => setSearchFilter(f)}
                        >
                          {f.charAt(0).toUpperCase() + f.slice(1)}
                        </LiquidGlassButton>
                      ))}
                    </div>

                    {!searchQuery.trim() && (
                      <div className="space-y-6">
                        {recentSearches.length > 0 && (
                          <section className="space-y-3">
                            <div className="flex items-center justify-between px-0.5">
                              <h3 className="text-sm font-bold text-white">Recent Searches</h3>
                              <button
                                type="button"
                                onClick={() => {
                                  clearRecentSearches();
                                  setRecentSearches([]);
                                }}
                                className="text-xs font-semibold text-white/70 hover:text-white"
                              >
                                Clear all
                              </button>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              {recentSearches.map((q) => (
                                <div key={q} className="inline-flex items-center gap-1">
                                  <LiquidGlassButton
                                    size="sm"
                                    appearance="dark"
                                    onClick={() => {
                                      setSearchQuery(q);
                                      runSearch(q, 0, true);
                                    }}
                                  >
                                    {q}
                                  </LiquidGlassButton>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      removeRecentSearch(q);
                                      setRecentSearches(getRecentSearches());
                                    }}
                                    className="p-1 text-white/50 hover:text-white"
                                    aria-label={`Remove ${q}`}
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                </div>
                              ))}
                            </div>
                          </section>
                        )}

                        <section className="space-y-3">
                          <h3 className="text-sm font-bold text-white px-0.5">Browse by Mood</h3>
                          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                            {MOOD_CHIPS.map((m, idx) => (
                              <button
                                key={m.label}
                                type="button"
                                onClick={() => {
                                  setSearchQuery(m.q);
                                  runSearch(m.q, 0, true);
                                }}
                                className="relative h-24 rounded-2xl overflow-hidden text-left p-4 font-bold text-white text-sm transition-transform active:scale-95"
                                style={{
                                  background: PLAYLIST_GRADIENTS[idx % PLAYLIST_GRADIENTS.length],
                                  border: '1px solid rgba(255,255,255,0.18)',
                                  boxShadow: '0 10px 24px -12px rgba(0,0,0,0.48), inset 0 1px 0 rgba(255,255,255,0.22)',
                                }}
                              >
                                <span
                                  aria-hidden="true"
                                  className="pointer-events-none absolute inset-x-0 top-0 h-1/2"
                                  style={{ background: 'linear-gradient(180deg, rgba(255,255,255,0.12), transparent)' }}
                                />
                                <span className="relative z-10">{m.label}</span>
                              </button>
                            ))}
                          </div>
                        </section>
                      </div>
                    )}

                    {searchQuery.trim() && (
                      <div className="space-y-6">
                        {searchError && (
                          <LiquidGlass appearance="dark" radius={22} nested className="p-5 text-center space-y-2">
                            <p className="text-sm text-white/75">{searchError}</p>
                            <LiquidGlassButton size="sm" appearance="dark" active onClick={() => runSearch(searchQuery, 0, true)}>Retry</LiquidGlassButton>
                          </LiquidGlass>
                        )}

                        {(searchFilter === 'all' || searchFilter === 'artists') && matchingArtists.length > 0 && (
                          <section className="space-y-3">
                            <h3 className="text-sm font-bold text-white">Artists</h3>
                            <div className="flex items-stretch gap-3 overflow-x-auto mw-hide-scroll pb-1">
                              {matchingArtists.map((ar) => (
                                <button
                                  key={ar.name}
                                  type="button"
                                  onClick={() => ar.tracks[0] && playTrackNow(ar.tracks[0], ar.tracks, 0)}
                                  className="shrink-0 w-24 flex flex-col items-center gap-2 text-center cursor-pointer active:scale-95 transition-transform"
                                >
                                  <TrackArtwork src={ar.art} alt={ar.name} className="w-20 h-20" radius={999} />
                                  <span className="text-xs font-semibold text-white truncate w-full">{ar.name}</span>
                                </button>
                              ))}
                            </div>
                          </section>
                        )}

                        {(searchFilter === 'all' || searchFilter === 'playlists') && matchingPlaylists.length > 0 && (
                          <section className="space-y-3">
                            <h3 className="text-sm font-bold text-white">Matching Playlists</h3>
                            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                              {matchingPlaylists.map((pl) => (
                                <LiquidGlass
                                  key={pl.id}
                                  appearance="dark"
                                  radius={20}
                                  nested
                                  interactive
                                  onClick={() => {
                                    setActivePlaylistId(pl.id);
                                    setActiveTab('playlist');
                                  }}
                                  className="p-2.5 cursor-pointer"
                                >
                                  <PlaylistCover playlist={pl} />
                                  <div className="mt-2.5 px-0.5">
                                    <div className="text-xs font-bold text-white truncate">{pl.name}</div>
                                    <div className="text-[11px] text-white/55">{pl.tracks.length} tracks</div>
                                  </div>
                                </LiquidGlass>
                              ))}
                            </div>
                          </section>
                        )}

                        {(searchFilter === 'all' || searchFilter === 'songs' || searchFilter === 'moods') && (
                          <section className="space-y-3">
                            <h3 className="text-sm font-bold text-white">Songs</h3>
                            <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
                              {searchResults.map((t, i) => (
                                <TrackRow
                                  key={`sr-${getTrackCompositeKey(t)}`}
                                  track={t}
                                  isActive={currentTrack?.id === t.id}
                                  isPlaying={isPlaying}
                                  isLiked={isLiked(t.id)}
                                  isDownloading={downloadingIds.has(t.id)}
                                  tint={palette.tintRgba}
                                  onPlay={() => playTrackNow(t, searchResults, i)}
                                  onToggleLike={() => toggleLike(t)}
                                  onAddPlaylist={() => setAddModalTrack(t)}
                                  onDownload={() => downloadTrack(t)}
                                />
                              ))}
                              {searchLoading && searchResults.length === 0 && (
                                <>
                                  <SkeletonRow />
                                  <SkeletonRow />
                                  <SkeletonRow />
                                  <SkeletonRow />
                                </>
                              )}
                            </div>

                            <InfiniteSentinel
                              rootRef={scrollRef}
                              hasMore={searchHasMore}
                              isLoading={searchLoading}
                              onLoadMore={() => runSearch(searchQuery, searchPage + 1, false)}
                            />
                          </section>
                        )}

                        {searchFallback.length > 0 && (
                          <section className="space-y-3 pt-2">
                            <h3 className="text-sm font-bold text-white">Similar Tracks You Might Like</h3>
                            <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
                              {searchFallback.map((t, i) => (
                                <TrackRow
                                  key={`fb-${getTrackCompositeKey(t)}`}
                                  track={t}
                                  isActive={currentTrack?.id === t.id}
                                  isPlaying={isPlaying}
                                  isLiked={isLiked(t.id)}
                                  isDownloading={downloadingIds.has(t.id)}
                                  tint={palette.tintRgba}
                                  onPlay={() => playTrackNow(t, searchFallback, i)}
                                  onToggleLike={() => toggleLike(t)}
                                  onAddPlaylist={() => setAddModalTrack(t)}
                                  onDownload={() => downloadTrack(t)}
                                />
                              ))}
                            </div>
                          </section>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* TAB 3: LIBRARY (Clean Transparent Smoked-Glass Folder Grid) */}
                {activeTab === 'library' && (
                  <div className="space-y-6">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <h2 className="text-2xl font-bold tracking-tight text-white">Your Library</h2>
                        <p className="text-xs text-white/55 mt-0.5">{playlists.length + 1} folders · {liked.length} liked songs</p>
                      </div>
                      <LiquidGlassButton
                        size="pill"
                        appearance="dark"
                        active
                        onClick={() => openCreatePlaylist(false)}
                      >
                        <Plus className="w-4 h-4" />
                        <span>New Folder</span>
                      </LiquidGlassButton>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-8 justify-items-center pt-2">
                      <GlassFolder
                        label="Liked Songs"
                        meta={`${liked.length} saved tracks`}
                        tone="dark"
                        art="aurora"
                        seed={5}
                        width={272}
                        action="more"
                        menu={[
                          { label: 'Play all', onSelect: () => liked.length && playTrackNow(liked[0], liked, 0) },
                          {
                            label: 'Open full list',
                            onSelect: () => {
                              setActivePlaylistId('__liked__');
                              setActiveTab('playlist');
                            },
                          },
                        ]}
                        files={liked.slice(0, 4).map((t) => ({ name: t.title, meta: t.artist, image: t.artwork }))}
                        onFileSelect={(_, i) => liked[i] && playTrackNow(liked[i], liked, i)}
                      />

                      {playlists.map((pl, idx) => (
                        <GlassFolder
                          key={pl.id}
                          label={pl.name}
                          meta={`${pl.tracks.length} track${pl.tracks.length === 1 ? '' : 's'}`}
                          tone="dark"
                          art={FOLDER_ART_PRESETS[idx % FOLDER_ART_PRESETS.length]}
                          seed={idx * 23 + 9}
                          width={272}
                          action="more"
                          menu={[
                            { label: 'Play all', onSelect: () => pl.tracks.length && playTrackNow(pl.tracks[0], pl.tracks, 0) },
                            {
                              label: 'Open full list',
                              onSelect: () => {
                                setActivePlaylistId(pl.id);
                                setActiveTab('playlist');
                              },
                            },
                            { label: 'Rename', onSelect: () => openRenamePlaylist(pl) },
                            ...(idx > 0 ? [{ label: 'Move earlier', onSelect: () => movePlaylist(idx, -1) }] : []),
                            ...(idx < playlists.length - 1 ? [{ label: 'Move later', onSelect: () => movePlaylist(idx, 1) }] : []),
                            { label: 'Delete', danger: true, onSelect: () => deletePlaylist(pl.id) },
                          ]}
                          files={pl.tracks.slice(0, 4).map((t) => ({ name: t.title, meta: t.artist, image: t.artwork }))}
                          onFileSelect={(_, i) => pl.tracks[i] && playTrackNow(pl.tracks[i], pl.tracks, i)}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {/* TAB 4: PLAYLIST / LIKED DETAIL VIEW */}
                {activeTab === 'playlist' && (
                  <div className="space-y-5">
                    <LiquidGlassButton size="pill" appearance="dark" onClick={() => setActiveTab('library')}>
                      <ArrowLeft className="w-4 h-4 text-white/85" />
                      <span>Library</span>
                    </LiquidGlassButton>

                    {activePlaylistId === '__liked__' ? (
                      <>
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                          <div>
                            <h2 className="text-3xl font-bold tracking-tight text-white">Liked Songs</h2>
                            <p className="text-xs text-white/55 mt-1">{liked.length} saved tracks</p>
                          </div>
                          <div className="flex items-center flex-wrap gap-2">
                            <LiquidGlassButton
                              size="pill"
                              appearance="dark"
                              active
                              onClick={() => liked.length && playTrackNow(liked[0], liked, 0)}
                            >
                              <Play className="w-4 h-4 fill-black text-black" />
                              <span>Play All</span>
                            </LiquidGlassButton>
                            {bulkDownload?.playlistKey === '__liked__' ? (
                              <LiquidGlassButton size="pill" appearance="dark" onClick={cancelBulkDownload}>
                                <Square className="w-3.5 h-3.5 fill-red-400 text-red-400" />
                                <span className="tabular-nums">
                                  {bulkDownload.done}/{bulkDownload.total} · Stop
                                </span>
                              </LiquidGlassButton>
                            ) : (
                              <LiquidGlassButton
                                size="pill"
                                appearance="dark"
                                onClick={() => downloadPlaylistAll(liked, '__liked__', 'Liked Songs')}
                              >
                                <Download className="w-4 h-4 text-white/85" />
                                <span>Download All</span>
                              </LiquidGlassButton>
                            )}
                          </div>
                        </div>
                        {bulkDownload?.playlistKey === '__liked__' && (
                          <div className="w-full h-1.5 rounded-full bg-[#1a1a1a] overflow-hidden">
                            <div
                              className="h-full bg-white transition-all duration-300"
                              style={{ width: `${Math.round((bulkDownload.done / Math.max(1, bulkDownload.total)) * 100)}%` }}
                            />
                          </div>
                        )}
                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
                          {liked.map((t, i) => (
                            <TrackRow
                              key={`lk-${getTrackCompositeKey(t)}`}
                              track={t}
                              isActive={currentTrack?.id === t.id}
                              isPlaying={isPlaying}
                              isLiked
                              isDownloading={downloadingIds.has(t.id)}
                              tint={palette.tintRgba}
                              onPlay={() => playTrackNow(t, liked, i)}
                              onToggleLike={() => toggleLike(t)}
                              onAddPlaylist={() => setAddModalTrack(t)}
                              onDownload={() => downloadTrack(t)}
                            />
                          ))}
                          {!liked.length && (
                            <div className="col-span-full py-12 text-center text-sm text-white/55">
                              Tap the heart on any song to save it here.
                            </div>
                          )}
                        </div>
                      </>
                    ) : activePlaylist ? (
                      <>
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                          <div className="flex items-center gap-4 min-w-0">
                            <div className="w-24 h-24 shrink-0">
                              <PlaylistCover playlist={activePlaylist} sizeClass="w-24 h-24" radius={22} />
                            </div>
                            <div className="min-w-0">
                              <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-white truncate">
                                {activePlaylist.name}
                              </h2>
                              <p className="text-xs text-white/55 mt-1">{activePlaylist.tracks.length} tracks</p>
                            </div>
                          </div>
                          <div className="flex items-center flex-wrap gap-2">
                            <LiquidGlassButton
                              size="pill"
                              appearance="dark"
                              active
                              onClick={() => activePlaylist.tracks.length && playTrackNow(activePlaylist.tracks[0], activePlaylist.tracks, 0)}
                            >
                              <Play className="w-4 h-4 fill-black text-black" />
                              <span>Play</span>
                            </LiquidGlassButton>
                            {bulkDownload?.playlistKey === activePlaylist.id ? (
                              <LiquidGlassButton size="pill" appearance="dark" onClick={cancelBulkDownload}>
                                <Square className="w-3.5 h-3.5 fill-red-400 text-red-400" />
                                <span className="tabular-nums">
                                  {bulkDownload.done}/{bulkDownload.total} · Stop
                                </span>
                              </LiquidGlassButton>
                            ) : (
                              <LiquidGlassButton
                                size="pill"
                                appearance="dark"
                                onClick={() => downloadPlaylistAll(activePlaylist.tracks, activePlaylist.id, activePlaylist.name)}
                              >
                                <Download className="w-4 h-4 text-white/85" />
                                <span>Download All</span>
                              </LiquidGlassButton>
                            )}
                            <LiquidGlassButton size="pill" appearance="dark" onClick={() => openRenamePlaylist(activePlaylist)}>
                              Rename
                            </LiquidGlassButton>
                            <LiquidGlassButton size="pill" appearance="dark" onClick={() => deletePlaylist(activePlaylist.id)}>
                              Delete
                            </LiquidGlassButton>
                          </div>
                        </div>
                        {bulkDownload?.playlistKey === activePlaylist.id && (
                          <div className="w-full h-1.5 rounded-full bg-[#1a1a1a] overflow-hidden">
                            <div
                              className="h-full bg-white transition-all duration-300"
                              style={{ width: `${Math.round((bulkDownload.done / Math.max(1, bulkDownload.total)) * 100)}%` }}
                            />
                          </div>
                        )}

                        <div className="grid grid-cols-1 lg:grid-cols-2 gap-2.5">
                          {activePlaylist.tracks.map((t, i) => (
                            <TrackRow
                              key={`pl-${activePlaylist.id}-${getTrackCompositeKey(t)}`}
                              track={t}
                              isActive={currentTrack?.id === t.id}
                              isPlaying={isPlaying}
                              isLiked={isLiked(t.id)}
                              isDownloading={downloadingIds.has(t.id)}
                              tint={palette.tintRgba}
                              onPlay={() => playTrackNow(t, activePlaylist.tracks, i)}
                              onToggleLike={() => toggleLike(t)}
                              onAddPlaylist={() => setAddModalTrack(t)}
                              onDownload={() => downloadTrack(t)}
                              onRemove={() => removeTrackFromPlaylist(activePlaylist.id, t.id)}
                            />
                          ))}
                          {!activePlaylist.tracks.length && (
                            <div className="col-span-full py-12 text-center text-sm text-white/55">
                              This folder is empty. Use the + icon on any track to add songs here.
                            </div>
                          )}
                        </div>
                      </>
                    ) : null}
                  </div>
                )}
              </div>
            </main>

            {/* Stacked Bottom Dock (Mini-Player sits cleanly ABOVE Nav Bar — zero overlap!) */}
            <div
              className="relative z-30 shrink-0 px-3 pt-2 flex flex-col items-center gap-2 bg-black border-t border-white/[0.07]"
              style={{ paddingBottom: 'max(10px, env(safe-area-inset-bottom))' }}
            >
              {currentTrack && !fullPlayerOpen && (
                <motion.div
                  key="mini-player-capsule"
                  initial={{ y: 18, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  exit={{ y: 18, opacity: 0 }}
                  transition={{ type: 'spring', stiffness: 460, damping: 28, mass: 0.7 }}
                  onClick={() => setFullPlayerOpen(true)}
                  className="w-full max-w-md cursor-pointer rounded-2xl overflow-hidden bg-[#0e0e0e] border border-white/[0.12] shadow-2xl"
                >
                  <div className="h-[2.5px] w-full bg-[#242424]">
                    <div
                      className="h-full transition-all duration-200"
                      style={{
                        width: `${progressPct}%`,
                        background: 'linear-gradient(90deg, #34d399 0%, #ffffff 100%)',
                      }}
                    />
                  </div>
                  <div className="flex items-center gap-3 px-3 py-2">
                    <div className={`relative shrink-0 mw-spin-slow ${isPlaying ? '' : 'mw-spin-paused'}`}>
                      <TrackArtwork src={currentTrack.artwork} alt={currentTrack.title} className="w-10 h-10" radius={999} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold text-white truncate">{currentTrack.title}</div>
                      <div className="text-[10.5px] text-white/60 truncate">{currentTrack.artist}</div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                      <LiquidGlassButton
                        size="icon"
                        appearance="dark"
                        active
                        aria-label={isPlaying ? 'Pause' : 'Play'}
                        onClick={togglePlay}
                        className="!h-9 !w-9"
                      >
                        {isPlaying ? <Pause className="w-4 h-4 fill-slate-950 text-slate-950" /> : <Play className="w-4 h-4 fill-slate-950 text-slate-950 ml-0.5" />}
                      </LiquidGlassButton>
                      <LiquidGlassButton
                        size="icon"
                        appearance="dark"
                        aria-label="Next"
                        onClick={playNext}
                        className="!h-9 !w-9"
                      >
                        <SkipForward className="w-4 h-4 fill-white text-white" />
                      </LiquidGlassButton>
                      <LiquidGlassButton
                        size="icon"
                        appearance="dark"
                        aria-label="Close music player"
                        onClick={dismissMusic}
                        className="!h-8 !w-8 opacity-80 hover:opacity-100"
                      >
                        <X className="w-3.5 h-3.5 text-white" />
                      </LiquidGlassButton>
                    </div>
                  </div>
                </motion.div>
              )}

              <nav className="w-full max-w-md rounded-full bg-[#0c0c0c] border border-white/[0.12] shadow-2xl">
                <div className="flex items-center justify-between gap-1 px-2 py-1.5">
                  {[
                    { id: 'home' as WorldTab, label: 'Listen', Icon: Home },
                    { id: 'search' as WorldTab, label: 'Discover', Icon: Compass },
                    { id: 'library' as WorldTab, label: 'Library', Icon: Library },
                  ].map(({ id, label, Icon }) => {
                    const active = activeTab === id || (id === 'library' && activeTab === 'playlist');
                    return (
                      <LiquidGlassButton
                        key={id}
                        size="pill"
                        appearance="dark"
                        active={active}
                        onClick={() => setActiveTab(id)}
                        className="flex-1 !px-2 !h-10"
                      >
                        <Icon className="w-4 h-4 shrink-0" />
                        <span className="text-[11.5px] leading-none">{label}</span>
                      </LiquidGlassButton>
                    );
                  })}
                  <LiquidGlassButton
                    size="pill"
                    appearance="dark"
                    onClick={() => exitWorld()}
                    className="!h-10 !px-3"
                  >
                    <MessageCircle className="w-4 h-4 text-white/85 shrink-0" />
                    <span className="text-[11.5px] leading-none">Chat</span>
                  </LiquidGlassButton>
                </div>
              </nav>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Mini-player is rendered inside the stacked bottom dock above to guarantee zero overlap */}

      {/* Full-Screen Now Playing Sheet */}
      <FullScreenPlayer
        open={fullPlayerOpen}
        track={currentTrack}
        palette={palette}
        isPlaying={isPlaying}
        isLiked={currentTrack ? isLiked(currentTrack.id) : false}
        isDownloading={currentTrack ? downloadingIds.has(currentTrack.id) : false}
        currentTime={currentTime}
        duration={duration}
        shuffle={shuffle}
        repeat={repeat}
        quality={quality}
        playbackRate={playbackRate}
        crossfadeSec={crossfadeSec}
        sleepRemainingMin={sleepRemainingMin}
        lyrics={lyrics}
        lyricsLoading={lyricsLoading}
        queue={queue}
        queueIndex={queueIndex}
        autoplayEnabled={autoplayEnabled}
        onClose={() => setFullPlayerOpen(false)}
        onTogglePlay={togglePlay}
        onNext={playNext}
        onPrev={playPrev}
        onSeek={handleSeek}
        onToggleShuffle={() => setShuffle((v) => !v)}
        onCycleRepeat={() => setRepeat((r) => (r === 'off' ? 'all' : r === 'all' ? 'one' : 'off'))}
        onToggleLike={() => currentTrack && toggleLike(currentTrack)}
        onDownload={() => currentTrack && downloadTrack(currentTrack)}
        onAddPlaylist={() => currentTrack && setAddModalTrack(currentTrack)}
        onShareToChat={() => currentTrack && shareTrackToChat(currentTrack)}
        onPostStatus={() => {
          if (!currentTrack) return;
          setFullPlayerOpen(false);
          window.openStatusCreateModal?.(currentTrack);
        }}
        onSetQuality={handleSetQuality}
        onSetPlaybackRate={setPlaybackRate}
        onSetCrossfade={setCrossfadeSec}
        onSetSleepTimer={(mins) => setSleepEndAt(mins ? Date.now() + mins * 60000 : null)}
        onToggleAutoplay={() => setAutoplayEnabled((v) => !v)}
        onPlayQueueIndex={(idx) => queue[idx] && playTrackNow(queue[idx], queue, idx)}
        onMoveQueueItem={moveQueueItem}
        onRemoveQueueItem={removeQueueItem}
        onClearUpcoming={clearUpcoming}
      />

      {/* Add-to-Playlist Sheet */}
      <AnimatePresence>
        {addModalTrack && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setAddModalTrack(null)}
            className="fixed inset-0 z-[1075] bg-black/85 flex items-end sm:items-center justify-center p-0 sm:p-5"
          >
            <motion.div
              initial={{ y: 40, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 30, opacity: 0 }}
              transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-md"
            >
              <LiquidGlass appearance="dark" radius={28} nested={false} dispersion className="p-5 space-y-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-base font-bold text-white">Add to Folder</h3>
                    <p className="text-xs text-white/60 truncate">{addModalTrack.title} · {addModalTrack.artist}</p>
                  </div>
                  <LiquidGlassButton size="icon" appearance="dark" onClick={() => setAddModalTrack(null)} aria-label="Close">
                    <X className="w-4 h-4" />
                  </LiquidGlassButton>
                </div>

                <LiquidGlassButton
                  size="md"
                  appearance="dark"
                  active
                  onClick={() => openCreatePlaylist(true)}
                  className="w-full"
                >
                  <Plus className="w-4 h-4" />
                  <span>Create New Folder</span>
                </LiquidGlassButton>

                <div className="max-h-64 overflow-y-auto mw-hide-scroll space-y-2">
                  {playlists.map((pl) => {
                    const has = pl.tracks.some((t) => t.id === addModalTrack.id);
                    return (
                      <button
                        key={pl.id}
                        type="button"
                        onClick={() => toggleTrackInPlaylist(pl.id, addModalTrack)}
                        className={`w-full flex items-center gap-3 p-2.5 rounded-2xl text-left ${
                          has ? 'mw-track-row mw-track-row-active' : 'mw-track-row'
                        }`}
                      >
                        <div className="w-11 h-11 shrink-0">
                          <PlaylistCover playlist={pl} sizeClass="w-11 h-11" radius={10} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-sm font-semibold text-white truncate">{pl.name}</div>
                          <div className="text-[11px] text-white/55">{pl.tracks.length} tracks</div>
                        </div>
                        {has ? <Check className="w-5 h-5 text-white shrink-0" /> : <Plus className="w-5 h-5 text-white/55 shrink-0" />}
                      </button>
                    );
                  })}
                  {!playlists.length && (
                    <p className="py-6 text-center text-xs text-white/50">No folders yet — create your first one above.</p>
                  )}
                </div>
              </LiquidGlass>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Create / Rename Playlist Sheet */}
      <AnimatePresence>
        {createModalOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => setCreateModalOpen(false)}
            className="fixed inset-0 z-[1085] bg-black/85 flex items-center justify-center p-5"
          >
            <motion.div
              initial={{ scale: 0.94, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.96, opacity: 0 }}
              transition={{ duration: 0.2 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-sm"
            >
              <LiquidGlass appearance="dark" radius={28} nested={false} dispersion className="p-5 space-y-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-lg font-bold text-white">{renameTarget ? 'Rename Folder' : 'New Folder'}</h3>
                  <LiquidGlassButton size="icon" appearance="dark" onClick={() => setCreateModalOpen(false)} aria-label="Close">
                    <X className="w-4 h-4" />
                  </LiquidGlassButton>
                </div>
                <input
                  type="text"
                  autoFocus
                  maxLength={48}
                  value={plNameDraft}
                  onChange={(e) => setPlNameDraft(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') submitPlaylistModal(); }}
                  placeholder="Folder name..."
                  className="w-full px-4 py-3 rounded-2xl bg-[#111111] border border-white/[0.12] text-white placeholder-white/45 text-sm font-medium focus:outline-none focus:border-white/40"
                />
                <div className="flex items-center gap-2.5">
                  {PLAYLIST_GRADIENTS.map((g) => (
                    <button
                      key={g}
                      type="button"
                      onClick={() => setPlGradDraft(g)}
                      aria-label="Pick folder color"
                      className={`w-9 h-9 rounded-xl transition-transform border border-white/30 ${plGradDraft === g ? 'scale-110 ring-2 ring-white/80' : 'opacity-80'}`}
                      style={{ background: g }}
                    />
                  ))}
                </div>
                <div className="flex items-center gap-2.5 pt-1">
                  <LiquidGlassButton size="md" appearance="dark" onClick={() => setCreateModalOpen(false)} className="flex-1">
                    Cancel
                  </LiquidGlassButton>
                  <LiquidGlassButton
                    size="md"
                    appearance="dark"
                    active
                    className="flex-1 font-bold"
                    onClick={submitPlaylistModal}
                  >
                    {renameTarget ? 'Save' : 'Create'}
                  </LiquidGlassButton>
                </div>
              </LiquidGlass>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Interactive iPhone Dynamic Island Frame Preview (uses src/components/iphone.ts) */}
      <IphoneIslandPreview
        open={iphonePreviewOpen}
        track={currentTrack}
        isPlaying={isPlaying}
        onClose={() => setIphonePreviewOpen(false)}
        onTogglePlay={togglePlay}
        onNext={playNext}
        onPrev={playPrev}
      />
    </>
  );
};

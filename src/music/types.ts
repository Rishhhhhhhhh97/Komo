export type AudioQuality = '96kbps' | '160kbps' | '320kbps';
export type RepeatMode = 'off' | 'all' | 'one';
export type GlassMaterial = 'clear' | 'regular';
export type GlassAppearance = 'dark' | 'light';
export type GlassMotionMode = 'full' | 'reduced' | 'none';
export type WorldTab = 'home' | 'search' | 'library' | 'playlist';
export type SearchFilter = 'all' | 'songs' | 'artists' | 'playlists' | 'moods';

export interface Track {
  id: string;
  title: string;
  artist: string;
  album?: string;
  artwork?: string;
  previewUrl: string;
  fallbackUrl?: string;
  downloadUrls?: Partial<Record<'48kbps' | '96kbps' | '160kbps' | '320kbps', string>>;
  quality?: string;
  durationSec: number;
  durationMs?: number;
  year?: string;
  language?: string;
  playCount?: number;
  moodTag?: string;
  source?: string;
}

export interface Playlist {
  id: string;
  name: string;
  gradient: string;
  tracks: Track[];
  createdAt: number;
  updatedAt?: number;
}

export interface LyricLine {
  timeMs: number;
  text: string;
}

export interface LyricsPayload {
  ok: boolean;
  hasSynced: boolean;
  synced: LyricLine[];
  plain: string[];
}

export interface DominantPalette {
  primary: string;
  secondary: string;
  accent: string;
  tintRgba: string;
  glowRgba: string;
  rgb: [number, number, number];
}

export interface TrackStats {
  plays: number;
  fullListens: number;
  earlySkips: number;
  replays: number;
  lastPlayedAt: number;
  liked?: boolean;
  artist?: string;
  language?: string;
  mood?: string;
  title?: string;
}

export interface AffinityState {
  tracks: Record<string, TrackStats>;
  artists: Record<string, number>;
  languages: Record<string, number>;
  moods: Record<string, number>;
  timeBuckets: Record<'morning' | 'afternoon' | 'evening' | 'night', Record<string, number>>;
  recentSearches: string[];
}

export interface RecommendationShelf {
  id: string;
  title: string;
  subtitle: string;
  tracks: Track[];
  reason?: string;
}

declare global {
  interface Window {
    launchMusicWorld?: () => void;
    exitMusicWorld?: (fromPop?: boolean) => void;
    skipMusicWorldIntro?: () => void;
    openKmFullPlayer?: () => void;
    closeKmFullPlayer?: (fromPop?: boolean) => void;
    kmPauseForExternal?: () => void;
    kmPlayTrack?: (track: Track) => void;
    kmTogglePlay?: () => void;
    kmNextTrack?: () => void;
    kmOpenPlayerFromIsland?: () => void;
    kmDismissMusic?: () => void;
    syncDynamicIslandMusic?: (info: {
      active: boolean;
      title?: string;
      artist?: string;
      artwork?: string;
      isPlaying?: boolean;
    }) => void;
    stopStatusAudio?: () => void;
    openStatusCreateModal?: (track?: Track) => void;
    showToast?: (titleOrMsg: string, subOrType?: string, dp?: string, chatId?: string | null, extra?: unknown) => void;
    pushNavLayer?: (id: string, onBack: () => void) => void;
    popNavLayer?: (id: string, fromPop?: boolean) => void;
    currentChatId?: string | null;
    kimoSendTrackCard?: (track: Track) => void;
    openSpotlight?: () => void;
    _kmTrackPool?: Record<string, Track>;
  }
}

import type { LyricsPayload, Track } from './types';

const CACHE_KEY = 'mw_api_cache_v2';
const CACHE_TTL_MS = 12 * 60 * 1000;
const LYRICS_TTL_MS = 24 * 60 * 60 * 1000;

interface CacheEntry<T> {
  ts: number;
  data: T;
}

const memCache = new Map<string, CacheEntry<Track[]>>();
const lyricsMemCache = new Map<string, CacheEntry<LyricsPayload>>();
const inFlightSearches = new Map<string, Promise<Track[]>>();

function loadDiskCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, CacheEntry<Track[]>>;
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed)) {
      if (v && Array.isArray(v.data) && now - v.ts < CACHE_TTL_MS) {
        memCache.set(k, v);
      }
    }
  } catch {
    // ignore corrupt cache
  }
}

let diskTimer: number | null = null;
function persistDiskCache() {
  if (diskTimer) window.clearTimeout(diskTimer);
  diskTimer = window.setTimeout(() => {
    try {
      const entries = [...memCache.entries()]
        .sort((a, b) => b[1].ts - a[1].ts)
        .slice(0, 32);
      const obj: Record<string, CacheEntry<Track[]>> = {};
      for (const [k, v] of entries) obj[k] = v;
      localStorage.setItem(CACHE_KEY, JSON.stringify(obj));
    } catch {
      // ignore quota errors
    }
  }, 450);
}

loadDiskCache();

/** Strict composite track key eliminating duplicate songs across feeds, search, and pagination */
export function getTrackCompositeKey(track: Partial<Track> | null | undefined): string {
  if (!track) return '';
  if (track.id && String(track.id).trim().length > 0) return `id:${String(track.id).trim()}`;
  const t = String(track.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const a = String(track.artist || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return `ta:${t}|${a}`;
}

function getTitleArtistKey(track: Partial<Track>): string {
  const t = String(track.title || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const firstArtist = String(track.artist || '')
    .toLowerCase()
    .split(',')[0]
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return `${t}|${firstArtist}`;
}

/** Deduplicate by composite ID, normalized title+artist, and prevent duplicate repeated cover art URLs where possible */
export function deduplicateTracks(tracks: Track[], existingKeys?: Set<string>): Track[] {
  const seenIds = new Set<string>(existingKeys ? [...existingKeys] : []);
  const seenTA = new Set<string>();
  const out: Track[] = [];
  for (const t of tracks) {
    if (!t || (!t.id && !t.title)) continue;
    const idKey = getTrackCompositeKey(t);
    const taKey = getTitleArtistKey(t);
    if (!idKey || seenIds.has(idKey)) continue;
    if (taKey.length > 2 && seenTA.has(taKey)) continue;
    seenIds.add(idKey);
    if (taKey.length > 2) seenTA.add(taKey);
    out.push(t);
  }
  return out;
}

/** Fast edit-distance similarity for fuzzy / typo-tolerant search scoring */
function similarity(a: string, b: string): number {
  const s1 = a.toLowerCase().trim();
  const s2 = b.toLowerCase().trim();
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s2.includes(s1)) return 0.88;
  const tokens1 = s1.split(/\s+/).filter(Boolean);
  const tokens2 = s2.split(/\s+/).filter(Boolean);
  let hits = 0;
  for (const t1 of tokens1) {
    if (tokens2.some((t2) => t2.startsWith(t1) || t1.startsWith(t2) || (t1.length >= 4 && levenshtein(t1, t2) <= 2))) {
      hits += 1;
    }
  }
  return tokens1.length ? hits / tokens1.length : 0;
}

function levenshtein(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 4;
  const prev = new Array(b.length + 1).fill(0).map((_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + cost);
      diag = tmp;
    }
  }
  return prev[b.length];
}

export function rankTracksByFuzzyQuery(tracks: Track[], query: string): Track[] {
  const q = query.trim().toLowerCase();
  if (!q) return tracks;
  return tracks
    .map((track, idx) => {
      const titleScore = similarity(q, track.title || '') * 3.0;
      const artistScore = similarity(q, track.artist || '') * 2.2;
      const albumScore = similarity(q, track.album || '') * 1.1;
      const metaScore = similarity(q, `${track.language || ''} ${track.moodTag || ''} ${track.year || ''}`) * 0.8;
      const popBoost = Math.min(0.45, Math.log10((track.playCount || 1) + 1) * 0.06);
      return { track, score: titleScore + artistScore + albumScore + metaScore + popBoost - idx * 0.01 };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.track);
}

export interface SearchBatchResult {
  tracks: Track[];
  hasMore: boolean;
  fromCache: boolean;
}

const STALE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export async function fetchMusicSearch(
  query: string,
  page = 0,
  limit = 18,
  moodTag?: string,
  forceRefresh = false
): Promise<SearchBatchResult> {
  const cleanQ = (query || 'trending hindi').trim().slice(0, 80) || 'trending hindi';
  const cacheKey = `${cleanQ.toLowerCase()}|${page}|${limit}`;

  const existing = memCache.get(cacheKey);
  if (!forceRefresh && existing && Date.now() - existing.ts < CACHE_TTL_MS) {
    return {
      tracks: existing.data.map((t) => (moodTag && !t.moodTag ? { ...t, moodTag } : t)),
      hasMore: existing.data.length >= Math.min(limit, 8),
      fromCache: true,
    };
  }

  let promise = inFlightSearches.get(cacheKey);
  if (!promise) {
    promise = (async () => {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 9000);
      try {
        const res = await fetch(
          `/api/music/search?q=${encodeURIComponent(cleanQ)}&page=${page}&limit=${limit}`,
          { signal: controller.signal }
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        const raw: Track[] = Array.isArray(json?.tracks) ? json.tracks : [];
        const deduped = deduplicateTracks(raw).map((t) => (moodTag ? { ...t, moodTag } : t));
        if (deduped.length > 0) {
          memCache.set(cacheKey, { ts: Date.now(), data: deduped });
          if (memCache.size > 110) {
            const oldest = [...memCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
            if (oldest) memCache.delete(oldest[0]);
          }
          persistDiskCache();
        }
        return deduped;
      } finally {
        window.clearTimeout(timeout);
        inFlightSearches.delete(cacheKey);
      }
    })();
    inFlightSearches.set(cacheKey, promise);
  }

  // Stale-while-revalidate: serve stale cache instantly (0ms) while refreshing silently
  if (!forceRefresh && existing && existing.data.length > 0 && Date.now() - existing.ts < STALE_CACHE_TTL_MS) {
    promise.catch(() => {});
    return {
      tracks: existing.data.map((t) => (moodTag && !t.moodTag ? { ...t, moodTag } : t)),
      hasMore: existing.data.length >= Math.min(limit, 8),
      fromCache: true,
    };
  }

  try {
    const tracks = await promise;
    return {
      tracks,
      hasMore: tracks.length >= Math.min(limit, 8),
      fromCache: false,
    };
  } catch (err) {
    if (existing && existing.data.length > 0) {
      return {
        tracks: existing.data.map((t) => (moodTag && !t.moodTag ? { ...t, moodTag } : t)),
        hasMore: existing.data.length >= Math.min(limit, 8),
        fromCache: true,
      };
    }
    throw err;
  }
}

export async function fetchSongDetails(id: string): Promise<Track | null> {
  if (!id) return null;
  try {
    const res = await fetch(`/api/music/song/${encodeURIComponent(id)}`);
    if (!res.ok) return null;
    const json = await res.json();
    return json?.track || null;
  } catch {
    return null;
  }
}

export async function fetchLyricsForTrack(track: Track): Promise<LyricsPayload> {
  const key = `${track.title.toLowerCase()}|${track.artist.split(',')[0]?.toLowerCase() || ''}`;
  const cached = lyricsMemCache.get(key);
  if (cached && Date.now() - cached.ts < LYRICS_TTL_MS) return cached.data;

  try {
    const params = new URLSearchParams({
      title: track.title || '',
      artist: track.artist || '',
      album: track.album || '',
      duration: String(Math.round(track.durationSec || 0)),
    });
    const res = await fetch(`/api/music/lyrics?${params.toString()}`);
    if (!res.ok) throw new Error('Lyrics fetch failed');
    const data = (await res.json()) as LyricsPayload;
    const clean: LyricsPayload = {
      ok: true,
      hasSynced: Boolean(data?.hasSynced && Array.isArray(data.synced) && data.synced.length),
      synced: Array.isArray(data?.synced) ? data.synced : [],
      plain: Array.isArray(data?.plain) ? data.plain : [],
    };
    lyricsMemCache.set(key, { ts: Date.now(), data: clean });
    return clean;
  } catch {
    return { ok: false, hasSynced: false, synced: [], plain: [] };
  }
}

export function getSuggestedFallbackQuery(track?: Track | null): string {
  if (!track) return 'trending hits';
  const primaryArtist = String(track.artist || '').split(',')[0]?.trim();
  if (primaryArtist && primaryArtist.length >= 3) return `${primaryArtist} hits`;
  if (track.language) return `${track.language} trending songs`;
  return 'popular melodies';
}

export function preloadArtwork(urls: Array<string | undefined>): void {
  const seen = new Set<string>();
  for (const url of urls.slice(0, 12)) {
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
  }
}

import type { AffinityState, RecommendationShelf, Track } from './types';
import { deduplicateTracks, getTrackCompositeKey } from './musicApi';

const AFFINITY_KEY = 'mw_affinity_v2';

export type TimeBucket = 'morning' | 'afternoon' | 'evening' | 'night';

export function getCurrentTimeBucket(date = new Date()): TimeBucket {
  const h = date.getHours();
  if (h >= 5 && h < 12) return 'morning';
  if (h >= 12 && h < 17) return 'afternoon';
  if (h >= 17 && h < 22) return 'evening';
  return 'night';
}

export function getTimeBucketMeta(bucket = getCurrentTimeBucket()): { title: string; subtitle: string; query: string; mood: string } {
  switch (bucket) {
    case 'morning':
      return {
        title: 'Morning Clarity',
        subtitle: 'Fresh acoustic & uplifting tracks to ease into the day',
        query: 'morning acoustic fresh hindi',
        mood: 'morning',
      };
    case 'afternoon':
      return {
        title: 'Afternoon Flow',
        subtitle: 'Steady grooves & upbeat picks for midday focus',
        query: 'feel good upbeat hits',
        mood: 'upbeat',
      };
    case 'evening':
      return {
        title: 'Golden Hour Vibes',
        subtitle: 'Warm melodies & sunset drives tailored for right now',
        query: 'romantic chill evening hindi',
        mood: 'chill',
      };
    default:
      return {
        title: 'Late Night Vibes',
        subtitle: 'Slow lo-fi, deep vocals & after-hours atmosphere',
        query: 'lofi late night sad hindi',
        mood: 'night',
      };
  }
}

function emptyAffinity(): AffinityState {
  return {
    tracks: {},
    artists: {},
    languages: {},
    moods: {},
    timeBuckets: {
      morning: {},
      afternoon: {},
      evening: {},
      night: {},
    },
    recentSearches: [],
  };
}

let state: AffinityState = emptyAffinity();
try {
  const raw = localStorage.getItem(AFFINITY_KEY);
  if (raw) {
    const parsed = JSON.parse(raw) as Partial<AffinityState>;
    state = {
      ...emptyAffinity(),
      ...parsed,
      timeBuckets: {
        morning: parsed.timeBuckets?.morning || {},
        afternoon: parsed.timeBuckets?.afternoon || {},
        evening: parsed.timeBuckets?.evening || {},
        night: parsed.timeBuckets?.night || {},
      },
      recentSearches: Array.isArray(parsed.recentSearches) ? parsed.recentSearches.slice(0, 12) : [],
    };
  }
} catch {
  state = emptyAffinity();
}

let persistTimer: number | null = null;
function saveAffinity() {
  if (persistTimer) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(AFFINITY_KEY, JSON.stringify(state));
    } catch {
      // ignore quota
    }
  }, 300);
}

function primaryArtistsOf(track: Track): string[] {
  return String(track.artist || '')
    .split(',')
    .map((a) => a.trim().toLowerCase())
    .filter((a) => a.length >= 2)
    .slice(0, 3);
}

export function getAffinitySnapshot(): AffinityState {
  return state;
}

export function getRecentSearches(): string[] {
  return state.recentSearches || [];
}

export function recordSearchQuery(query: string): void {
  const q = query.trim();
  if (q.length < 2) return;
  state.recentSearches = [q, ...state.recentSearches.filter((s) => s.toLowerCase() !== q.toLowerCase())].slice(0, 10);
  saveAffinity();
}

export function removeRecentSearch(query: string): void {
  state.recentSearches = state.recentSearches.filter((s) => s.toLowerCase() !== query.toLowerCase());
  saveAffinity();
}

export function clearRecentSearches(): void {
  state.recentSearches = [];
  saveAffinity();
}

export function recordTrackPlay(track: Track): void {
  if (!track || !track.id) return;
  const now = Date.now();
  const prev = state.tracks[track.id] || {
    plays: 0,
    fullListens: 0,
    earlySkips: 0,
    replays: 0,
    lastPlayedAt: 0,
  };
  const isReplay = prev.plays > 0 && now - prev.lastPlayedAt < 2 * 60 * 60 * 1000;
  state.tracks[track.id] = {
    ...prev,
    plays: prev.plays + 1,
    replays: prev.replays + (isReplay ? 1 : 0),
    lastPlayedAt: now,
    artist: track.artist,
    language: track.language,
    mood: track.moodTag,
    title: track.title,
  };
  const bucket = getCurrentTimeBucket();
  for (const artist of primaryArtistsOf(track)) {
    state.artists[artist] = (state.artists[artist] || 0) + (isReplay ? 2.2 : 1.2);
    state.timeBuckets[bucket][artist] = (state.timeBuckets[bucket][artist] || 0) + 1;
  }
  if (track.language) {
    const lang = track.language.toLowerCase();
    state.languages[lang] = (state.languages[lang] || 0) + 0.8;
  }
  if (track.moodTag) {
    const mood = track.moodTag.toLowerCase();
    state.moods[mood] = (state.moods[mood] || 0) + 1.0;
  }
  saveAffinity();
}

export function recordTrackOutcome(track: Track, listenedSec: number, durationSec: number): void {
  if (!track || !track.id || !durationSec || durationSec <= 0) return;
  const ratio = listenedSec / durationSec;
  const prev = state.tracks[track.id];
  if (!prev) return;
  if (ratio >= 0.72) {
    prev.fullListens += 1;
    for (const artist of primaryArtistsOf(track)) {
      state.artists[artist] = (state.artists[artist] || 0) + 2.5;
    }
    if (track.moodTag) {
      const m = track.moodTag.toLowerCase();
      state.moods[m] = (state.moods[m] || 0) + 1.8;
    }
    if (track.language) {
      const l = track.language.toLowerCase();
      state.languages[l] = (state.languages[l] || 0) + 1.1;
    }
  } else if (listenedSec > 2 && ratio < 0.25) {
    // Early skip penalty (<25% duration)
    prev.earlySkips += 1;
    for (const artist of primaryArtistsOf(track)) {
      state.artists[artist] = Math.max(-6, (state.artists[artist] || 0) - 1.6);
    }
    if (track.moodTag) {
      const m = track.moodTag.toLowerCase();
      state.moods[m] = Math.max(-5, (state.moods[m] || 0) - 1.2);
    }
  }
  saveAffinity();
}

export function recordTrackLike(track: Track, liked: boolean): void {
  if (!track || !track.id) return;
  const prev = state.tracks[track.id] || {
    plays: 0,
    fullListens: 0,
    earlySkips: 0,
    replays: 0,
    lastPlayedAt: Date.now(),
    artist: track.artist,
    language: track.language,
    mood: track.moodTag,
    title: track.title,
  };
  prev.liked = liked;
  state.tracks[track.id] = prev;
  const delta = liked ? 5.0 : -3.0;
  for (const artist of primaryArtistsOf(track)) {
    state.artists[artist] = Math.max(-6, (state.artists[artist] || 0) + delta);
  }
  if (track.language) {
    const l = track.language.toLowerCase();
    state.languages[l] = Math.max(-4, (state.languages[l] || 0) + delta * 0.45);
  }
  if (track.moodTag) {
    const m = track.moodTag.toLowerCase();
    state.moods[m] = Math.max(-4, (state.moods[m] || 0) + delta * 0.55);
  }
  saveAffinity();
}

export function scoreTrackAffinity(track: Track): number {
  const bucket = getCurrentTimeBucket();
  const s = state.tracks[track.id];
  let score = 0;

  if (s) {
    score += s.plays * 1.1;
    score += s.fullListens * 2.8;
    score += s.replays * 2.2;
    score -= s.earlySkips * 3.4;
    if (s.liked) score += 7.5;
  }

  for (const artist of primaryArtistsOf(track)) {
    score += (state.artists[artist] || 0) * 1.35;
    score += (state.timeBuckets[bucket][artist] || 0) * 0.9;
  }

  if (track.language) {
    score += (state.languages[track.language.toLowerCase()] || 0) * 0.7;
  }
  if (track.moodTag) {
    score += (state.moods[track.moodTag.toLowerCase()] || 0) * 0.95;
  }
  // Small baseline popularity tie-breaker
  score += Math.min(2.0, Math.log10((track.playCount || 1) + 1) * 0.25);
  return score;
}

export function getTopAffinitySeed(likedTracks: Track[], recentTracks: Track[]): { label: string; query: string; artist?: string } | null {
  const topArtistEntry = Object.entries(state.artists)
    .filter(([, v]) => v > 1.5)
    .sort((a, b) => b[1] - a[1])[0];
  if (likedTracks[0]) {
    const artist = primaryArtistsOf(likedTracks[0])[0];
    return {
      label: likedTracks[0].title,
      query: artist ? `${artist} hits` : `${likedTracks[0].title} mix`,
      artist,
    };
  }
  if (topArtistEntry) {
    const proper = topArtistEntry[0].replace(/\b\w/g, (c) => c.toUpperCase());
    return { label: proper, query: `${proper} best songs`, artist: proper };
  }
  if (recentTracks[0]) {
    const artist = primaryArtistsOf(recentTracks[0])[0];
    return {
      label: recentTracks[0].title,
      query: artist ? `${artist} hits` : `${recentTracks[0].title}`,
      artist,
    };
  }
  return null;
}

export function buildRecommendationShelves(opts: {
  pool: Track[];
  liked: Track[];
  recent: Track[];
  seedTracks: Track[];
  timeVibeTracks: Track[];
  seedLabel?: string;
}): RecommendationShelf[] {
  const { pool, liked, recent, seedTracks, timeVibeTracks, seedLabel } = opts;
  const shelves: RecommendationShelf[] = [];
  const usedGlobal = new Set<string>();

  const takeUnique = (candidates: Track[], max: number, allowReuse = false): Track[] => {
    const list = deduplicateTracks(candidates, allowReuse ? undefined : usedGlobal).slice(0, max);
    if (!allowReuse) list.forEach((t) => usedGlobal.add(getTrackCompositeKey(t)));
    return list;
  };

  // 1. Picked for You (weighted by affinity score)
  const rankedPool = [...pool].sort((a, b) => scoreTrackAffinity(b) - scoreTrackAffinity(a));
  const picked = takeUnique(rankedPool, 10);
  if (picked.length) {
    shelves.push({
      id: 'picked',
      title: 'Picked for You',
      subtitle: 'Weighted by your listens, likes & skip signals',
      tracks: picked,
    });
  }

  // 2. Heavy Rotation (most played / replayed / liked)
  const heavyCandidates = [...recent, ...liked, ...pool]
    .filter((t) => {
      const st = state.tracks[t.id];
      return st && (st.plays >= 1 || st.liked);
    })
    .sort((a, b) => {
      const sa = state.tracks[a.id];
      const sb = state.tracks[b.id];
      const va = (sa?.fullListens || 0) * 3 + (sa?.replays || 0) * 2.5 + (sa?.plays || 0) + (sa?.liked ? 4 : 0);
      const vb = (sb?.fullListens || 0) * 3 + (sb?.replays || 0) * 2.5 + (sb?.plays || 0) + (sb?.liked ? 4 : 0);
      return vb - va;
    });
  const heavy = takeUnique(heavyCandidates, 8, true);
  if (heavy.length >= 2) {
    shelves.push({
      id: 'heavy',
      title: 'Heavy Rotation',
      subtitle: 'Songs you keep coming back to',
      tracks: heavy,
    });
  }

  // 3. Because You Liked [Track / Artist]
  if (seedLabel && seedTracks.length) {
    const related = takeUnique(seedTracks, 10);
    if (related.length) {
      shelves.push({
        id: 'because',
        title: `Because You Liked ${seedLabel}`,
        subtitle: 'Similar mood, tone & vocals',
        tracks: related,
      });
    }
  }

  // 4. Time-of-Day Vibes
  const meta = getTimeBucketMeta();
  const timeList = takeUnique(timeVibeTracks.length ? timeVibeTracks : pool, 10);
  if (timeList.length) {
    shelves.push({
      id: 'time-vibes',
      title: meta.title,
      subtitle: meta.subtitle,
      tracks: timeList,
    });
  }

  return shelves;
}

export function buildAutoplayQueue(current: Track, pool: Track[], existingQueue: Track[]): Track[] {
  const existingKeys = new Set(existingQueue.map((t) => getTrackCompositeKey(t)));
  existingKeys.add(getTrackCompositeKey(current));
  const curArtists = primaryArtistsOf(current);
  const candidates = deduplicateTracks(pool, existingKeys)
    .map((t) => {
      const aOverlap = primaryArtistsOf(t).some((a) => curArtists.includes(a)) ? 4.5 : 0;
      const langMatch = current.language && t.language && current.language.toLowerCase() === t.language.toLowerCase() ? 2.0 : 0;
      const moodMatch = current.moodTag && t.moodTag && current.moodTag.toLowerCase() === t.moodTag.toLowerCase() ? 1.8 : 0;
      const skipPenalty = (state.tracks[t.id]?.earlySkips || 0) * 3.0;
      return { t, score: scoreTrackAffinity(t) + aOverlap + langMatch + moodMatch - skipPenalty };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map((x) => x.t);
  return candidates;
}

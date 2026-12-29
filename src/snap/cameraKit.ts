// Lazy-loaded Snap Camera Kit Web SDK Controller for Kōmō
// Token & Lens Group IDs are read securely from server `/api/snap-kit/config` (never hardcoded!).

import type { CameraKit, CameraKitSession, Lens } from '@snap/camera-kit';

interface SnapKitConfig {
  ok: boolean;
  configured: boolean;
  apiToken: string;
  lensGroupIds: string[];
}

export interface SnapKitLensSummary {
  id: string;
  groupId: string;
  name: string;
  iconUrl: string;
}

type SdkModule = typeof import('@snap/camera-kit');

let _sdkPromise: Promise<SdkModule> | null = null;
let _sdk: SdkModule | null = null;
let _config: SnapKitConfig | null = null;
let _cameraKit: CameraKit | null = null;
let _session: CameraKitSession | null = null;
let _lenses: Lens[] = [];
let _activeLensId = '';
let _lastStream: MediaStream | null = null;
let _lastFacing: 'user' | 'environment' = 'user';
let _initError = '';

async function loadSdk(): Promise<SdkModule> {
  if (_sdk) return _sdk;
  if (!_sdkPromise) {
    _sdkPromise = import('@snap/camera-kit');
  }
  _sdk = await _sdkPromise;
  return _sdk;
}

async function fetchConfig(): Promise<SnapKitConfig> {
  if (_config) return _config;
  const res = await fetch('/api/snap-kit/config');
  if (!res.ok) throw new Error('Could not load Camera Kit config');
  const data = (await res.json()) as SnapKitConfig;
  _config = data;
  return data;
}

function getPreferredFpsLimit(): number {
  const mode = document.documentElement.getAttribute('data-komo-perf') || 'auto';
  if (mode === 'ultra') return 60;
  if (mode === 'cool') return 24;
  return 30;
}

export async function ensureSnapKitReady(
  targetCanvas: HTMLCanvasElement,
  stream: MediaStream,
  facing: 'user' | 'environment'
): Promise<{ ok: boolean; lenses: SnapKitLensSummary[]; error?: string }> {
  try {
    const cfg = await fetchConfig();
    if (!cfg.configured || !cfg.apiToken) {
      return {
        ok: false,
        lenses: [],
        error: 'Add SNAP_CAMERA_KIT_API_TOKEN to your server .env to enable live Snapchat AR Lenses.',
      };
    }

    const sdk = await loadSdk();

    if (!_cameraKit) {
      _cameraKit = await sdk.bootstrapCameraKit({ apiToken: cfg.apiToken });
    }

    if (!_session) {
      _session = await _cameraKit.createSession({ liveRenderTarget: targetCanvas });
      _session.events.addEventListener('error', (event: any) => {
        const err = event?.detail?.error;
        if (err?.name === 'LensExecutionError') {
          _activeLensId = '';
          _initError = 'That lens could not run on this device and was removed.';
          window.dispatchEvent(new CustomEvent('komo-snapkit-error', { detail: { message: _initError } }));
        }
      });
    }

    // Bind or swap camera source when stream or facing changes
    if (stream && (_lastStream !== stream || _lastFacing !== facing)) {
      _lastStream = stream;
      _lastFacing = facing;
      const source = sdk.createMediaStreamSource(stream, {
        transform: facing === 'user' ? sdk.Transform2D.MirrorX : sdk.Transform2D.Identity,
        cameraType: facing,
        fpsLimit: getPreferredFpsLimit(),
      });
      await _session.setSource(source);
    }

    try {
      await _session.setFPSLimit(getPreferredFpsLimit());
    } catch {
      // older builds handle fpsLimit via source
    }

    if (!_lenses.length && cfg.lensGroupIds.length) {
      const repoRes = await _cameraKit.lensRepository.loadLensGroups(cfg.lensGroupIds);
      _lenses = Array.isArray(repoRes?.lenses) ? repoRes.lenses : [];
    }

    await _session.play('live');

    const summaries: SnapKitLensSummary[] = _lenses.map((l) => ({
      id: l.id,
      groupId: l.groupId,
      name: l.name || 'Snap Lens',
      iconUrl: l.iconUrl || '',
    }));

    return { ok: true, lenses: summaries };
  } catch (err: any) {
    const msg = err?.message || 'Camera Kit failed to initialize';
    _initError = msg;
    return { ok: false, lenses: [], error: msg };
  }
}

export async function applySnapKitLens(lensId: string): Promise<boolean> {
  if (!_session) return false;
  if (!lensId) {
    await clearSnapKitLens();
    return true;
  }
  const hit = _lenses.find((l) => l.id === lensId);
  if (!hit) return false;
  await _session.applyLens(hit);
  _activeLensId = hit.id;
  await _session.play('live');
  return true;
}

export async function clearSnapKitLens(): Promise<void> {
  if (!_session) return;
  try {
    await _session.removeLens();
  } catch {
    // ignore if none applied
  }
  _activeLensId = '';
}

export async function pauseSnapKit(): Promise<void> {
  if (!_session) return;
  try {
    await _session.pause();
  } catch {
    // ignore
  }
}

export async function updateSnapKitSource(stream: MediaStream, facing: 'user' | 'environment'): Promise<void> {
  if (!_session || !_sdk) return;
  _lastStream = stream;
  _lastFacing = facing;
  const source = _sdk.createMediaStreamSource(stream, {
    transform: facing === 'user' ? _sdk.Transform2D.MirrorX : _sdk.Transform2D.Identity,
    cameraType: facing,
    fpsLimit: getPreferredFpsLimit(),
  });
  await _session.setSource(source);
  try {
    await _session.setFPSLimit(getPreferredFpsLimit());
  } catch {
    // ignore
  }
  if (_activeLensId) {
    const hit = _lenses.find((l) => l.id === _activeLensId);
    if (hit) await _session.applyLens(hit);
  }
  await _session.play('live');
}

export function getSnapKitState() {
  return {
    ready: Boolean(_session),
    activeLensId: _activeLensId,
    lensCount: _lenses.length,
    error: _initError,
  };
}

declare global {
  interface Window {
    KomoSnapKit?: {
      ensureReady: typeof ensureSnapKitReady;
      applyLens: typeof applySnapKitLens;
      clearLens: typeof clearSnapKitLens;
      pause: typeof pauseSnapKit;
      updateSource: typeof updateSnapKitSource;
      getState: typeof getSnapKitState;
    };
  }
}

window.KomoSnapKit = {
  ensureReady: ensureSnapKitReady,
  applyLens: applySnapKitLens,
  clearLens: clearSnapKitLens,
  pause: pauseSnapKit,
  updateSource: updateSnapKitSource,
  getState: getSnapKitState,
};

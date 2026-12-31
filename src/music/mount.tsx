import React from 'react';
import { createRoot } from 'react-dom/client';
import './music.css';

let mountPromise: Promise<void> | null = null;

function mountMusicWorld(): Promise<void> {
  if (mountPromise) return mountPromise;
  mountPromise = (async () => {
    const existing = document.getElementById('music-world-root');
    const container =
      existing ||
      (() => {
        const el = document.createElement('div');
        el.id = 'music-world-root';
        document.body.appendChild(el);
        return el;
      })();

    if ((container as HTMLElement & { __mwMounted?: boolean }).__mwMounted) return;
    (container as HTMLElement & { __mwMounted?: boolean }).__mwMounted = true;

    const { MusicWorldApp } = await import('./MusicWorldApp');
    createRoot(container).render(
      <React.StrictMode>
        <MusicWorldApp />
      </React.StrictMode>
    );
  })();
  return mountPromise;
}

// Expose immediate mount hook so opening Music triggers load instantly if still idle
(window as unknown as Record<string, unknown>).__mountKomoMusic = mountMusicWorld;

function scheduleIdleMount() {
  const w = window as unknown as {
    requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
  };
  if (typeof w.requestIdleCallback === 'function') {
    w.requestIdleCallback(() => { void mountMusicWorld(); }, { timeout: 4000 });
  } else {
    window.setTimeout(() => { void mountMusicWorld(); }, 2500);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', scheduleIdleMount, { once: true });
} else {
  scheduleIdleMount();
}

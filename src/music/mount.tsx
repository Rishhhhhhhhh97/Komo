import React from 'react';
import { createRoot } from 'react-dom/client';
import './music.css';
import { MusicWorldApp } from './MusicWorldApp';

function mountMusicWorld() {
  const existing = document.getElementById('music-world-root');
  const container = existing || (() => {
    const el = document.createElement('div');
    el.id = 'music-world-root';
    document.body.appendChild(el);
    return el;
  })();

  if ((container as HTMLElement & { __mwMounted?: boolean }).__mwMounted) return;
  (container as HTMLElement & { __mwMounted?: boolean }).__mwMounted = true;

  createRoot(container).render(
    <React.StrictMode>
      <MusicWorldApp />
    </React.StrictMode>
  );
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountMusicWorld, { once: true });
} else {
  mountMusicWorld();
}

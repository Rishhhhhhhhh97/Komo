// Kōmō Service Worker — Instant App-Shell + Aggressive Local Caching (Cache-First / SWR)
// + FCM-compatible stacked notifications & high-priority call alerts.
const SHELL_CACHE = 'komo-shell-v5';
const STATIC_CACHE = 'komo-static-v5';
const MEDIA_CACHE = 'komo-media-v5';
const EMOJI_CACHE = 'komo-apple-emojis-v1';
const ACTIVE_CACHES = new Set([SHELL_CACHE, STATIC_CACHE, MEDIA_CACHE, EMOJI_CACHE]);

const PRECACHE_URLS = [
  '/',
  '/manifest.json',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/apple-touch-icon.png',
  '/sounds/slipping.mp3',
  '/sounds/strict.mp3',
];

const _msgStacks = new Map();
const MAX_STACK_LINES = 6;

async function showStackedMessageNotification(opts) {
  const contactId = String(opts.contactId || 'chat');
  const tag = 'komo-msg-' + contactId;
  const senderName = String(opts.title || opts.senderName || 'New Message').trim();
  const nextLine = String(opts.body || 'New message').trim();
  const icon = opts.icon || '/pwa-192x192.png';

  let entry = _msgStacks.get(tag);
  if (!entry) {
    try {
      const existing = await self.registration.getNotifications({ tag });
      if (existing && existing.length > 0) {
        const prevData = existing[0].data || {};
        if (Array.isArray(prevData.messages) && prevData.messages.length > 0) {
          entry = {
            count: Number(prevData.totalCount || prevData.messages.length),
            messages: prevData.messages.slice(-MAX_STACK_LINES),
          };
        } else if (existing[0].body) {
          entry = { count: 1, messages: [String(existing[0].body)] };
        }
      }
    } catch (_) {}
  }
  if (!entry) entry = { count: 0, messages: [] };
  entry.count += 1;
  entry.messages.push(nextLine.length > 90 ? nextLine.slice(0, 90) + '…' : nextLine);
  if (entry.messages.length > MAX_STACK_LINES) {
    entry.messages = entry.messages.slice(-MAX_STACK_LINES);
  }
  _msgStacks.set(tag, entry);

  const displayTitle = entry.count > 1 ? `${senderName} (${entry.count} messages)` : senderName;
  const displayBody = entry.messages.join('\n');

  return self.registration.showNotification(displayTitle, {
    body: displayBody,
    icon,
    badge: '/pwa-192x192.png',
    tag,
    renotify: true,
    silent: false,
    vibrate: [180, 80, 180],
    timestamp: Date.now(),
    data: {
      ...(opts.data || {}),
      kind: 'message',
      contactId,
      senderName,
      totalCount: entry.count,
      messages: entry.messages,
      url:
        opts.url ||
        (contactId && contactId !== 'chat'
          ? `/?openChat=${encodeURIComponent(contactId)}&senderName=${encodeURIComponent(senderName)}`
          : '/'),
    },
    actions: [{ action: 'open', title: 'Reply' }],
  });
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  if (cached) return cached;
  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) {
      try { await cache.put(req, res.clone()); } catch (_) {}
    }
    return res;
  } catch (err) {
    return cached || Response.error();
  }
}

async function staleWhileRevalidate(req, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(req);
  const networkPromise = fetch(req)
    .then((res) => {
      if (res && (res.ok || res.type === 'opaque')) {
        try { cache.put(req, res.clone()); } catch (_) {}
      }
      return res;
    })
    .catch(() => cached || Response.error());
  return cached || networkPromise;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) =>
      Promise.allSettled(
        PRECACHE_URLS.map((u) =>
          cache.add(new Request(u, { cache: 'reload' })).catch(() => {})
        )
      )
    ).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith('komo-') && !ACTIVE_CACHES.has(k))
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let parsed;
  try {
    parsed = new URL(req.url);
  } catch (_) {
    return;
  }

  const url = req.url || '';
  const path = parsed.pathname || '';
  const sameOrigin = parsed.origin === self.location.origin;

  // Never intercept Socket.IO, uploads, streaming downloads, well-known verification, or mutating/realtime APIs
  if (
    sameOrigin &&
    (path.startsWith('/.well-known/') ||
      path.startsWith('/socket.io/') ||
      path.startsWith('/api/files/') ||
      path.startsWith('/api/music/download') ||
      path.startsWith('/api/push/') ||
      path.startsWith('/api/auth/') ||
      path.startsWith('/api/db/') ||
      path.startsWith('/api/rtc-config') ||
      path.startsWith('/api/sfu-status') ||
      path.startsWith('/api/admin/'))
  ) {
    return;
  }

  // 1. Apple emoji pack PNGs: Cache-First (0ms offline render)
  if (url.includes('emoji-datasource-apple') && path.endsWith('.png')) {
    event.respondWith(cacheFirst(req, EMOJI_CACHE));
    return;
  }

  // 2. Audio ringtones/alerts, fonts, icons, and hashed Vite bundles: Cache-First
  if (
    (sameOrigin && (path.startsWith('/sounds/') || path.startsWith('/assets/') || /\.(?:woff2?|ttf|otf|eot|mp3|ogg|wav|ico)$/i.test(path))) ||
    parsed.hostname.includes('fonts.gstatic.com') ||
    parsed.hostname.includes('cdn.fontshare.com')
  ) {
    event.respondWith(cacheFirst(req, STATIC_CACHE));
    return;
  }

  // 3. Album art proxy & static images: Cache-First for instant scrolling
  if (
    (sameOrigin && (path.startsWith('/api/music/artwork') || /\.(?:png|jpg|jpeg|webp|svg|avif)$/i.test(path)))
  ) {
    event.respondWith(cacheFirst(req, MEDIA_CACHE));
    return;
  }

  // 4. App Shell navigations: Network-First using the original Request (preserves headers/credentials/redirects) with fast offline cache fallback
  if (req.mode === 'navigate' || (sameOrigin && (path === '/' || path === '/index.html'))) {
    event.respondWith(
      caches.open(SHELL_CACHE).then(async (cache) => {
        const cached = await cache.match('/').catch(() => null);
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 6000) : null;
        try {
          const fresh = await fetch(req, controller ? { signal: controller.signal } : undefined);
          if (timer) clearTimeout(timer);
          if (fresh && fresh.ok) {
            if (!fresh.redirected) {
              try { cache.put('/', fresh.clone()); } catch (_) {}
              return fresh;
            }
            // Strip redirected flag so Chrome/TWA never fails a navigate respondWith
            const body = await fresh.arrayBuffer();
            return new Response(body, {
              status: fresh.status,
              statusText: fresh.statusText,
              headers: fresh.headers,
            });
          }
          if (cached && (!fresh || fresh.status >= 500)) return cached;
          return fresh;
        } catch (_) {
          if (timer) clearTimeout(timer);
          if (cached) return cached;
          return fetch(req);
        }
      })
    );
    return;
  }

  // 5. User DPs, manifest, Google Fonts CSS, music search/lyrics metadata: Stale-While-Revalidate
  if (
    (sameOrigin &&
      (path.startsWith('/api/dp/') ||
        path === '/manifest.json' ||
        path.startsWith('/api/music/search') ||
        path.startsWith('/api/music/lyrics'))) ||
    parsed.hostname.includes('fonts.googleapis.com') ||
    parsed.hostname.includes('api.fontshare.com')
  ) {
    event.respondWith(staleWhileRevalidate(req, MEDIA_CACHE));
  }
});

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (data.type === 'SHOW_CALL_NOTIFICATION') {
    const isVideo = Boolean(data.isVideo);
    const title = data.title || (isVideo ? 'Incoming Video Call' : 'Incoming Voice Call');
    const options = {
      body: data.body || (isVideo ? 'Tap to answer video call on Kōmō' : 'Tap to answer call on Kōmō'),
      icon: data.icon || '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      tag: 'komo-call-' + (data.callId || 'active'),
      renotify: true,
      requireInteraction: true,
      silent: false,
      vibrate: [500, 220, 500, 220, 500, 220, 500, 220, 500],
      timestamp: Date.now(),
      data: {
        kind: isVideo ? 'video_call' : 'call',
        isVideo,
        callId: data.callId || '',
        fromId: data.fromId || '',
        url: `/?openCall=${encodeURIComponent(data.callId || 'active')}&isVideo=${isVideo ? '1' : '0'}`,
      },
      actions: [
        { action: 'accept', title: isVideo ? 'Answer Video' : 'Answer' },
        { action: 'decline', title: 'Decline' },
      ],
    };
    const fallbackOpts = {
      body: options.body,
      icon: '/pwa-192x192.png?v=2',
      badge: '/pwa-192x192.png?v=2',
      tag: options.tag,
      renotify: true,
      requireInteraction: true,
      data: options.data,
      actions: options.actions,
    };
    event.waitUntil(
      self.registration.showNotification(title, options).catch(() =>
        self.registration.showNotification(title, fallbackOpts).catch(() => {})
      )
    );
  } else if (data.type === 'CLOSE_CALL_NOTIFICATION') {
    event.waitUntil(
      self.registration
        .getNotifications({ tag: 'komo-call-' + (data.callId || 'active') })
        .then((list) => list.forEach((n) => n.close()))
    );
  } else if (data.type === 'SHOW_ONGOING_CALL_NOTIFICATION') {
    const isVideo = Boolean(data.isVideo);
    const title = data.title || (isVideo ? 'Ongoing Video Call' : 'Ongoing Voice Call');
    event.waitUntil(
      self.registration.showNotification(title, {
        body: data.body || 'Active in background · Tap to return to call',
        icon: data.icon || '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag: 'komo-ongoing-call',
        renotify: false,
        requireInteraction: true,
        silent: true,
        data: {
          kind: 'ongoing_call',
          isVideo,
          callId: data.callId || '',
          fromId: data.fromId || '',
        },
        actions: [
          { action: 'return', title: 'Open Call' },
          { action: 'hangup', title: 'End Call' },
        ],
      })
    );
  } else if (data.type === 'CLOSE_ONGOING_CALL_NOTIFICATION') {
    event.waitUntil(
      self.registration
        .getNotifications({ tag: 'komo-ongoing-call' })
        .then((list) => list.forEach((n) => n.close()))
    );
  } else if (data.type === 'SHOW_MSG_NOTIFICATION') {
    event.waitUntil(
      showStackedMessageNotification({
        title: data.title || 'New Message',
        body: data.body || '',
        icon: data.icon || '/pwa-192x192.png',
        contactId: data.contactId || 'chat',
        senderName: data.title || 'New Message',
      })
    );
  }
});

self.addEventListener('notificationclick', (event) => {
  const nData = (event.notification && event.notification.data) || {};
  const action = event.action || 'open';
  if (action !== 'return') {
    event.notification.close();
  }
  if (event.notification && event.notification.tag && event.notification.tag.startsWith('komo-msg-')) {
    _msgStacks.delete(event.notification.tag);
  }

  const isCallKind =
    nData.kind === 'call' ||
    nData.kind === 'video_call' ||
    nData.kind === 'group_call' ||
    nData.kind === 'ongoing_call';

  const baseUrl = String(nData.url || '/');
  const targetUrl =
    isCallKind && (action === 'accept' || action === 'decline')
      ? `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}callAction=${encodeURIComponent(action)}`
      : baseUrl;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const target =
        clients.find((c) => c.url && c.url.startsWith(self.location.origin) && 'focus' in c) ||
        clients.find((c) => 'focus' in c);
      if (target) {
        return target.focus().then(() => {
          target.postMessage({
            type: isCallKind ? 'KOMO_CALL_ACTION' : 'KOMO_OPEN_CHAT',
            action,
            kind: nData.kind || '',
            isVideo: Boolean(nData.isVideo),
            isGroupCall: Boolean(nData.isGroupCall),
            callId: nData.callId || '',
            roomId: nData.roomId || '',
            groupId: nData.groupId || '',
            contactId: nData.contactId || nData.fromId || '',
            senderName: nData.senderName || nData.fromName || '',
          });
        });
      }
      return self.clients.openWindow(targetUrl);
    })
  );
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (e) {
    payload = { title: 'Kōmō', body: event.data ? event.data.text() : 'New activity' };
  }
  const kind = String(payload.kind || 'message').toLowerCase();

  if ((kind === 'call_cancelled' || kind === 'call_ended') && payload.callId) {
    event.waitUntil(
      self.registration
        .getNotifications({ tag: 'komo-call-' + payload.callId })
        .then((list) => {
          list.forEach((n) => n.close());
          if (payload.title && /missed/i.test(String(payload.title))) {
            return self.registration.showNotification(String(payload.title), {
              body: String(payload.body || 'Missed call on Kōmō'),
              icon: payload.icon || '/pwa-192x192.png?v=2',
              badge: '/pwa-192x192.png?v=2',
              tag: 'komo-missed-' + payload.callId,
              renotify: false,
              requireInteraction: false,
              data: {
                kind: 'missed_call',
                callId: payload.callId,
                url: payload.url || '/',
              },
            }).catch(() => {});
          }
        })
    );
    return;
  }

  const title = payload.title || 'Kōmō';
  const isVideo = Boolean(payload.isVideo || kind === 'video_call');
  const isGroupCall = kind === 'group_call';
  const isCall = kind === 'call' || isVideo || isGroupCall;
  const tag = isCall
    ? 'komo-call-' + (payload.callId || payload.roomId || 'active')
    : 'komo-msg-' + (payload.fromId || payload.contactId || 'chat');

  if (!isCall) {
    event.waitUntil(
      showStackedMessageNotification({
        title,
        body: payload.body || 'New message',
        icon: payload.icon || '/pwa-192x192.png',
        contactId: payload.fromId || payload.contactId || 'chat',
        senderName: payload.fromName || title,
        url: payload.url || '',
        data: payload,
      })
    );
    return;
  }

  const pushCallOpts = {
    body: payload.body || (isVideo ? 'Incoming video call...' : 'Incoming voice call...'),
    icon: payload.icon || '/pwa-192x192.png?v=2',
    badge: '/pwa-192x192.png?v=2',
    requireInteraction: true,
    renotify: true,
    silent: false,
    vibrate: [500, 220, 500, 220, 500, 220, 500, 220, 500],
    tag,
    timestamp: Date.now(),
    data: {
      ...payload,
      kind: isVideo ? 'video_call' : isGroupCall ? 'group_call' : 'call',
      isVideo,
      isGroupCall,
      contactId: payload.fromId || payload.contactId || '',
      senderName: payload.fromName || payload.title || '',
      url:
        payload.url ||
        `/?openCall=${encodeURIComponent(payload.callId || payload.roomId || 'active')}&isVideo=${isVideo ? '1' : '0'}`,
    },
    actions: [
      { action: 'accept', title: isVideo ? 'Answer Video' : 'Answer' },
      { action: 'decline', title: 'Decline' },
    ],
  };
  event.waitUntil(
    self.registration.showNotification(title, pushCallOpts).catch(() =>
      self.registration.showNotification(title, {
        body: pushCallOpts.body,
        icon: '/pwa-192x192.png?v=2',
        badge: '/pwa-192x192.png?v=2',
        tag,
        requireInteraction: true,
        data: pushCallOpts.data,
        actions: pushCallOpts.actions,
      }).catch(() => {})
    )
  );
});


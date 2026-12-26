// Kōmō Service Worker — instant Apple Emoji pack caching + background call/message notifications
const EMOJI_CACHE = 'komo-apple-emojis-v1';

self.addEventListener('install', (event) => {
  // Safe background install — do not violently interrupt in-progress calls.
  // The app will prompt the user when ready, or auto-activate on fresh launch.
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k.startsWith('komo-apple-emojis-') && k !== EMOJI_CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Cache-first for exact iPhone (Apple) emoji pack PNGs so they render in 0ms on low-end devices & offline
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = req.url || '';
  if (url.includes('emoji-datasource-apple') && url.endsWith('.png')) {
    event.respondWith(
      caches.open(EMOJI_CACHE).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && res.ok) {
              try { cache.put(req, res.clone()); } catch (_) {}
            }
            return res;
          }).catch(() => cached || Response.error());
        })
      )
    );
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
      vibrate: [500, 220, 500, 220, 500, 220, 500],
      data: {
        kind: isVideo ? 'video_call' : 'call',
        isVideo,
        callId: data.callId || '',
        fromId: data.fromId || ''
      },
      actions: [
        { action: 'accept', title: isVideo ? 'Answer Video' : 'Answer' },
        { action: 'decline', title: 'Decline' }
      ]
    };
    event.waitUntil(self.registration.showNotification(title, options));
  } else if (data.type === 'CLOSE_CALL_NOTIFICATION') {
    event.waitUntil(
      self.registration.getNotifications({ tag: 'komo-call-' + (data.callId || 'active') })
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
          fromId: data.fromId || ''
        },
        actions: [
          { action: 'return', title: 'Open Call' },
          { action: 'hangup', title: 'End Call' }
        ]
      })
    );
  } else if (data.type === 'CLOSE_ONGOING_CALL_NOTIFICATION') {
    event.waitUntil(
      self.registration.getNotifications({ tag: 'komo-ongoing-call' })
        .then((list) => list.forEach((n) => n.close()))
    );
  } else if (data.type === 'SHOW_MSG_NOTIFICATION') {
    event.waitUntil(
      self.registration.showNotification(data.title || 'New Message', {
        body: data.body || '',
        icon: data.icon || '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag: 'komo-msg-' + (data.contactId || 'chat'),
        renotify: true,
        data: {
          kind: 'msg',
          contactId: data.contactId || '',
          senderName: data.title || ''
        }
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

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const target = clients.find((c) => 'focus' in c);
      if (target) {
        return target.focus().then(() => {
          const isCallKind = nData.kind === 'call' || nData.kind === 'video_call' || nData.kind === 'ongoing_call';
          target.postMessage({
            type: isCallKind ? 'KOMO_CALL_ACTION' : 'KOMO_OPEN_CHAT',
            action,
            kind: nData.kind || '',
            isVideo: Boolean(nData.isVideo),
            callId: nData.callId || '',
            contactId: nData.contactId || '',
            senderName: nData.senderName || ''
          });
        });
      }
      return self.clients.openWindow('/');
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
  const title = payload.title || 'Kōmō';
  const isVideo = Boolean(payload.isVideo || payload.kind === 'video_call');
  const isCall = payload.kind === 'call' || isVideo;
  event.waitUntil(
    self.registration.showNotification(title, {
      body: payload.body || (isVideo ? 'Incoming video call...' : (isCall ? 'Incoming voice call...' : 'New message')),
      icon: payload.icon || '/pwa-192x192.png',
      badge: '/pwa-192x192.png',
      requireInteraction: isCall,
      renotify: true,
      vibrate: isCall ? [500, 220, 500, 220, 500] : [180, 80, 180],
      tag: isCall ? 'komo-call-' + (payload.callId || 'active') : 'komo-msg',
      data: { ...payload, isVideo },
      actions: isCall ? [{ action: 'accept', title: isVideo ? 'Answer Video' : 'Answer' }, { action: 'decline', title: 'Decline' }] : []
    })
  );
});

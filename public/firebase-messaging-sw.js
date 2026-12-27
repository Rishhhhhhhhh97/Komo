// Kōmō Firebase Cloud Messaging Service Worker (root-served at /firebase-messaging-sw.js)
// Uses Firebase Messaging Compat v10.14.1 (required for classic Service Worker importScripts)
// Handles background & killed-tab push notifications with Call vs Message differentiation,
// Answer/Decline actions, custom vibration patterns, and deep-link navigation.

importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js');

// Public web Firebase config (matches firebase-applet-config.json)
const KOMO_FIREBASE_CONFIG = {
  apiKey: 'AIzaSyCVu6VY4vkShy93pZAEKoXt6fgDh2Mo7bY',
  authDomain: 'cool-link-p6tp2.firebaseapp.com',
  projectId: 'cool-link-p6tp2',
  storageBucket: 'cool-link-p6tp2.firebasestorage.app',
  messagingSenderId: '53698000791',
  appId: '1:53698000791:web:8a40b281d6f7d20df976d2',
};

if (!firebase.apps.length) {
  firebase.initializeApp(KOMO_FIREBASE_CONFIG);
}

const messaging = firebase.messaging();

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

function normalizePayloadData(rawPayload) {
  const data = (rawPayload && rawPayload.data) || {};
  const notif = (rawPayload && rawPayload.notification) || {};
  const kind = String(data.kind || data.type || 'message').toLowerCase();
  const isVideo = kind === 'video_call' || data.callType === 'video' || String(data.isVideo) === 'true';
  const isGroupCall = kind === 'group_call';
  const isCall = kind === 'call' || kind === 'incoming_call' || isVideo || isGroupCall;
  const isCancel = kind === 'call_cancelled' || kind === 'call_ended';

  return {
    raw: rawPayload,
    data,
    notif,
    kind: isVideo ? 'video_call' : isGroupCall ? 'group_call' : isCall ? 'call' : isCancel ? 'call_cancelled' : 'message',
    isCall,
    isVideo,
    isGroupCall,
    isCancel,
    callId: String(data.callId || ''),
    roomId: String(data.roomId || ''),
    groupId: String(data.groupId || ''),
    fromId: String(data.fromId || data.contactId || data.senderId || ''),
    fromName: String(data.fromName || data.senderName || notif.title || 'Kōmō'),
    title: String(notif.title || data.title || (isVideo ? 'Incoming Video Call' : isCall ? 'Incoming Voice Call' : 'New Message')),
    body: String(notif.body || data.body || (isVideo ? 'Tap to answer video call' : isCall ? 'Tap to answer voice call' : 'Tap to open chat')),
    icon: String(data.icon || notif.icon || '/pwa-192x192.png'),
    clickUrl: String(data.clickUrl || data.url || ''),
  };
}

function buildDeepLinkUrl(info, action) {
  if (info.clickUrl && info.clickUrl.startsWith('/')) return info.clickUrl;
  const params = new URLSearchParams();
  if (info.isCall) {
    params.set('openCall', info.callId || info.roomId || 'active');
    if (info.isVideo) params.set('isVideo', '1');
    if (info.isGroupCall && info.roomId) params.set('roomId', info.roomId);
    if (info.fromId) params.set('fromId', info.fromId);
    if (info.fromName) params.set('fromName', info.fromName);
    if (action && action !== 'open') params.set('callAction', action);
  } else if (info.fromId) {
    params.set('openChat', info.fromId);
    if (info.fromName) params.set('senderName', info.fromName);
  }
  const qs = params.toString();
  return qs ? `/?${qs}` : '/';
}

// Primary FCM HTTP v1 background handler (fires for data-only AND notification+data messages when tab is inactive/closed)
messaging.onBackgroundMessage((payload) => {
  const info = normalizePayloadData(payload);

  // If caller hung up before recipient answered, dismiss the ringing notification cleanly
  if (info.isCancel && info.callId) {
    return self.registration
      .getNotifications({ tag: 'komo-call-' + info.callId })
      .then((list) => list.forEach((n) => n.close()));
  }

  const tag = info.isCall
    ? 'komo-call-' + (info.callId || info.roomId || 'active')
    : 'komo-msg-' + (info.fromId || 'chat');

  const options = info.isCall
    ? {
        body: info.body,
        icon: info.icon,
        badge: '/pwa-192x192.png',
        tag,
        renotify: true,
        requireInteraction: true,
        silent: false,
        vibrate: [500, 220, 500, 220, 500, 220, 500],
        timestamp: Date.now(),
        data: {
          ...info.data,
          kind: info.kind,
          isVideo: info.isVideo,
          isGroupCall: info.isGroupCall,
          callId: info.callId,
          roomId: info.roomId,
          groupId: info.groupId,
          fromId: info.fromId,
          fromName: info.fromName,
          url: buildDeepLinkUrl(info, 'open'),
        },
        actions: [
          { action: 'accept', title: info.isVideo ? 'Answer Video' : 'Answer' },
          { action: 'decline', title: 'Decline' },
        ],
      }
    : {
        body: info.body,
        icon: info.icon,
        badge: '/pwa-192x192.png',
        tag,
        renotify: true,
        requireInteraction: false,
        silent: false,
        vibrate: [180, 80, 180],
        timestamp: Date.now(),
        data: {
          ...info.data,
          kind: 'message',
          contactId: info.fromId,
          senderName: info.fromName,
          url: buildDeepLinkUrl(info, 'open'),
        },
        actions: [{ action: 'open', title: 'Reply' }],
      };

  return self.registration.showNotification(info.title, options);
});

// Notification click & action button handler (Answer / Decline / Open Chat)
self.addEventListener('notificationclick', (event) => {
  const nData = (event.notification && event.notification.data) || {};
  const action = event.action || 'open';

  if (action !== 'return') {
    event.notification.close();
  }

  const isCallKind =
    nData.kind === 'call' ||
    nData.kind === 'video_call' ||
    nData.kind === 'group_call' ||
    nData.kind === 'ongoing_call';

  const targetUrl = (() => {
    const base = String(nData.url || '/');
    if (isCallKind && (action === 'accept' || action === 'decline')) {
      const sep = base.includes('?') ? '&' : '?';
      return `${base}${sep}callAction=${encodeURIComponent(action)}`;
    }
    return base;
  })();

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      // Notify existing app window immediately if open
      const existing = clients.find((c) => c.url && c.url.startsWith(self.location.origin) && 'focus' in c);
      if (existing) {
        return existing.focus().then(() => {
          existing.postMessage({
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
      // App was killed/closed — open straight to the exact chat or call deep link
      return self.clients.openWindow(targetUrl);
    })
  );
});

// Tell any open client to re-register its FCM token if the browser rotates push keys
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      clients.forEach((client) => {
        client.postMessage({ type: 'KOMO_FCM_TOKEN_REFRESH_NEEDED' });
      });
    })
  );
});

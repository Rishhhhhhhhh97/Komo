// Kōmō Zero-Key Real-Time Push & APK WebView Bridge Client
// Primary: Standard RFC 8291/8292 Web Push with server auto-generated VAPID keys
//          (delivers through Google FCM / Mozilla / Apple push gateways with ZERO Firebase Console keys!).
// Secondary: Optional native APK FCM token bridge (window.KomoPushBridge.registerNativeToken)
//            + Android WebView polling fallback (/api/push/pending).

export type KomoPushDiagnostics = {
  permission: NotificationPermission | 'unsupported';
  swRegistered: boolean;
  pushReady: boolean;
  webPushSubscribed: boolean;
  webPushReady: boolean;
  fcmTokenPresent: boolean;
  fcmTokenMasked: string;
  vapidConfigured: boolean;
  httpV1Configured: boolean;
  isWebView: boolean;
  hasNativeBridge: boolean;
  bridgeName: string;
  pollingActive: boolean;
  lastError: string;
  lastSyncedAt: number;
};

type PushConfigResponse = {
  ok: boolean;
  webPushReady?: boolean;
  webPushPublicKey?: string;
  vapidKey?: string;
  httpV1Configured?: boolean;
};

type PendingPushEvent = {
  id: string;
  kind: 'call' | 'video_call' | 'group_call' | 'message' | 'call_cancelled';
  title: string;
  body: string;
  callId?: string;
  roomId?: string;
  groupId?: string;
  fromId?: string;
  fromName?: string;
  isVideo?: boolean;
  ts: number;
  data?: Record<string, string>;
};

const STORAGE_NATIVE_TOKEN_KEY = 'komo_fcm_token_v1';
const STORAGE_SUB_ENDPOINT_KEY = 'komo_webpush_endpoint_v1';
const STORAGE_SUB_USER_KEY = 'komo_webpush_user_v1';
const STORAGE_LAST_SEEN_TS = 'komo_push_poll_cursor_v1';

let swReg: ServiceWorkerRegistration | null = null;
let cachedSubscription: PushSubscription | null = null;
let cachedNativeToken = '';
let cachedConfig: PushConfigResponse | null = null;
let swMessageBound = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let lastError = '';
let lastSyncedAt = 0;

function getCurrentUser(): { shortId?: string; username?: string } | null {
  try {
    const w = window as any;
    if (w.currentUser && w.currentUser.shortId) return w.currentUser;
    const raw = localStorage.getItem('komo_session_user');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.shortId) return parsed;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

export function isAndroidWebView(): boolean {
  const ua = navigator.userAgent || '';
  const w = window as any;
  if (w.Android || w.AndroidInterface || w.ReactNativeWebView || w.flutter_inappwebview || w.KOMO_NATIVE_BRIDGE) {
    return true;
  }
  return /\bwv\b/i.test(ua) || (/Android/i.test(ua) && /Version\/[\d.]+/i.test(ua) && !/Chrome\/[\d.]+\s+Mobile\s+Safari/i.test(ua));
}

function getDevicePlatform(): 'android-webview' | 'android-web' | 'ios-web' | 'desktop-web' {
  if (isAndroidWebView()) return 'android-webview';
  const ua = (navigator.userAgent || '').toLowerCase();
  if (/android/.test(ua)) return 'android-web';
  if (/iphone|ipad|ipod/.test(ua)) return 'ios-web';
  return 'desktop-web';
}

function getNativeBridgeInfo(): { present: boolean; name: string } {
  const w = window as any;
  if (w.Android) return { present: true, name: 'window.Android' };
  if (w.AndroidInterface) return { present: true, name: 'window.AndroidInterface' };
  if (w.ReactNativeWebView) return { present: true, name: 'ReactNativeWebView' };
  if (w.flutter_inappwebview) return { present: true, name: 'flutter_inappwebview' };
  if (w.KOMO_NATIVE_BRIDGE) return { present: true, name: 'KOMO_NATIVE_BRIDGE' };
  return { present: false, name: 'None' };
}

function maskToken(tok: string): string {
  if (!tok) return '';
  if (tok.length <= 20) return tok;
  return `${tok.slice(0, 12)}…${tok.slice(-6)}`;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

function notifyNativeWrapper(eventType: string, payload: Record<string, any>) {
  try {
    const w = window as any;
    const envelope = JSON.stringify({ source: 'komo', event: eventType, ...payload });
    if (w.Android) {
      if (eventType === 'incoming_call' && typeof w.Android.onIncomingCall === 'function') {
        w.Android.onIncomingCall(envelope);
      } else if (eventType === 'message' && typeof w.Android.onNewMessage === 'function') {
        w.Android.onNewMessage(envelope);
      } else if (typeof w.Android.showNotification === 'function' && payload.title) {
        w.Android.showNotification(String(payload.title), String(payload.body || ''));
      } else if (typeof w.Android.postMessage === 'function') {
        w.Android.postMessage(envelope);
      }
    }
    if (w.AndroidInterface) {
      if (typeof w.AndroidInterface.postMessage === 'function') w.AndroidInterface.postMessage(envelope);
      else if (typeof w.AndroidInterface.showNotification === 'function' && payload.title) {
        w.AndroidInterface.showNotification(String(payload.title), String(payload.body || ''));
      }
    }
    if (w.ReactNativeWebView && typeof w.ReactNativeWebView.postMessage === 'function') {
      w.ReactNativeWebView.postMessage(envelope);
    }
    if (w.flutter_inappwebview && typeof w.flutter_inappwebview.callHandler === 'function') {
      w.flutter_inappwebview.callHandler('komoPushEvent', { event: eventType, ...payload });
    }
    if (w.KOMO_NATIVE_BRIDGE && typeof w.KOMO_NATIVE_BRIDGE.notify === 'function') {
      w.KOMO_NATIVE_BRIDGE.notify({ event: eventType, ...payload });
    }
  } catch {
    // ignore wrapper errors
  }
}

async function fetchPushConfig(force = false): Promise<PushConfigResponse> {
  if (cachedConfig && !force) return cachedConfig;
  try {
    const res = await fetch('/api/push/config', { cache: 'no-store' });
    if (res.ok) {
      cachedConfig = (await res.json()) as PushConfigResponse;
      return cachedConfig;
    }
  } catch {
    lastError = 'Could not reach push server config.';
  }
  return { ok: false, webPushReady: false, webPushPublicKey: '' };
}

async function ensureRootServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!('serviceWorker' in navigator)) return null;
  if (swReg) return swReg;
  try {
    const w = window as any;
    if (w.komoSwReg && w.komoSwReg.pushManager) {
      swReg = w.komoSwReg;
      return swReg;
    }
    swReg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    try {
      await navigator.serviceWorker.ready;
    } catch {
      // continue with registration object
    }
    w.komoSwReg = swReg;
    return swReg;
  } catch (err) {
    lastError = `Service Worker error: ${err instanceof Error ? err.message : String(err)}`;
    return null;
  }
}

async function saveWebPushSubscription(userId: string, sub: PushSubscription): Promise<boolean> {
  try {
    const res = await fetch('/api/push/register-webpush', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId,
        subscription: sub.toJSON(),
        platform: getDevicePlatform(),
      }),
    });
    if (res.ok) {
      cachedSubscription = sub;
      lastSyncedAt = Date.now();
      localStorage.setItem(STORAGE_SUB_ENDPOINT_KEY, sub.endpoint);
      localStorage.setItem(STORAGE_SUB_USER_KEY, userId);
      return true;
    }
    lastError = `Could not save push subscription (${res.status})`;
  } catch (err) {
    lastError = `Subscription save failed: ${err instanceof Error ? err.message : String(err)}`;
  }
  return false;
}

async function saveNativeTokenToBackend(userId: string, token: string): Promise<boolean> {
  try {
    const res = await fetch('/api/push/register-token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId,
        token,
        platform: getDevicePlatform(),
        source: 'fcm-native',
        userAgent: (navigator.userAgent || '').slice(0, 180),
      }),
    });
    if (res.ok) {
      cachedNativeToken = token;
      lastSyncedAt = Date.now();
      localStorage.setItem(STORAGE_NATIVE_TOKEN_KEY, token);
      localStorage.setItem(STORAGE_SUB_USER_KEY, userId);
      return true;
    }
  } catch {
    // ignore transient errors
  }
  return false;
}

function handleForegroundPayload(payload: any) {
  const data = (payload && payload.data) || {};
  const notif = (payload && payload.notification) || {};
  const kind = String(data.kind || 'message').toLowerCase();
  const isVideo = kind === 'video_call' || String(data.isVideo) === 'true';
  const isCall = kind === 'call' || isVideo || kind === 'group_call';
  const title = String(notif.title || data.title || 'Kōmō');
  const body = String(notif.body || data.body || '');

  notifyNativeWrapper(isCall ? 'incoming_call' : 'message', {
    ...data,
    title,
    body,
    isVideo,
  });

  const w = window as any;
  if (isCall) {
    if (document.visibilityState === 'visible') return; // Socket.IO owns live foreground ring overlay
    if (typeof w.sendSwMessage === 'function') {
      w.sendSwMessage({
        type: 'SHOW_CALL_NOTIFICATION',
        title,
        body,
        isVideo,
        callId: data.callId || '',
        fromId: data.fromId || '',
        icon: data.icon || '/pwa-192x192.png',
      });
    }
    return;
  }

  if (document.visibilityState === 'visible') {
    if (data.fromId && w.currentChatId === data.fromId) return;
    if (typeof w.showToast === 'function') {
      w.showToast(title, body || 'New message', data.icon || 'info', data.fromId || '');
    }
  } else if (typeof w.sendSwMessage === 'function') {
    w.sendSwMessage({
      type: 'SHOW_MSG_NOTIFICATION',
      title,
      body,
      contactId: data.fromId || '',
      icon: data.icon || '/pwa-192x192.png',
    });
  }
}

function bindSwMessageBridge() {
  if (swMessageBound || !('serviceWorker' in navigator)) return;
  swMessageBound = true;
  navigator.serviceWorker.addEventListener('message', (ev) => {
    const msg = ev.data || {};
    if (msg.type === 'KOMO_FCM_TOKEN_REFRESH_NEEDED') {
      const user = getCurrentUser();
      if (user?.shortId) syncExistingTokenIfGranted(user.shortId).catch(() => {});
    }
  });
}

function dispatchDeepLinkFromUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const openChat = params.get('openChat');
    const openCall = params.get('openCall');
    const senderName = params.get('senderName') || 'Chat';
    if (!openChat && !openCall) return;

    const w = window as any;
    let attempts = 0;
    const timer = setInterval(() => {
      attempts += 1;
      if (attempts > 25) {
        clearInterval(timer);
        return;
      }
      if (!w.currentUser || !w.currentUser.shortId) return;
      clearInterval(timer);

      if (openChat && typeof w.openChat === 'function') {
        w.openChat(openChat, senderName);
      } else if (openCall) {
        const callAction = params.get('callAction') || '';
        const isVideo = params.get('isVideo') === '1';
        const roomId = params.get('roomId') || '';
        if (roomId && typeof w.joinMeetRoom === 'function') {
          w.joinMeetRoom(roomId);
        } else if (callAction === 'accept') {
          if (isVideo && typeof w.acceptVideoCall === 'function' && w._vidIncomingData) w.acceptVideoCall();
          else if (typeof w.acceptIncomingCall === 'function' && w.currentIncomingCall) w.acceptIncomingCall();
        } else if (callAction === 'decline') {
          if (isVideo && typeof w.declineVideoCall === 'function' && w._vidIncomingData) w.declineVideoCall();
          else if (typeof w.declineIncomingCall === 'function' && w.currentIncomingCall) w.declineIncomingCall();
        }
      }

      try {
        window.history.replaceState({}, '', window.location.pathname + window.location.hash || '/');
      } catch {
        // ignore history errors
      }
    }, 350);
  } catch {
    // ignore URL errors
  }
}

function startPendingPolling(userId: string) {
  stopPendingPolling();
  const pollOnce = async () => {
    const user = getCurrentUser();
    if (!user?.shortId || user.shortId !== userId) return;
    const w = window as any;
    const sock = typeof w.getKomoSocket === 'function' ? w.getKomoSocket() : null;
    if (sock && sock.connected && document.visibilityState === 'visible' && !isAndroidWebView()) return;

    try {
      const since = Number(localStorage.getItem(STORAGE_LAST_SEEN_TS) || '0') || Date.now() - 60_000;
      const res = await fetch(`/api/push/pending?userId=${encodeURIComponent(userId)}&since=${since}`, {
        cache: 'no-store',
      });
      if (!res.ok) return;
      const json = (await res.json()) as { ok: boolean; events?: PendingPushEvent[]; serverTime?: number };
      if (!json.ok || !Array.isArray(json.events)) return;
      let maxTs = since;
      for (const evt of json.events) {
        if (evt.ts > maxTs) maxTs = evt.ts;
        handleForegroundPayload({
          notification: { title: evt.title, body: evt.body },
          data: {
            kind: evt.kind,
            callId: evt.callId || '',
            roomId: evt.roomId || '',
            groupId: evt.groupId || '',
            fromId: evt.fromId || '',
            fromName: evt.fromName || '',
            isVideo: evt.isVideo ? 'true' : 'false',
            ...(evt.data || {}),
          },
        });
      }
      localStorage.setItem(STORAGE_LAST_SEEN_TS, String(json.serverTime || maxTs));
    } catch {
      // silent transient error
    }
  };
  pollOnce();
  pollTimer = setInterval(pollOnce, isAndroidWebView() ? 10_000 : 25_000);
}

function stopPendingPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function subscribeBrowserWebPush(userId: string): Promise<PushSubscription | null> {
  const cfg = await fetchPushConfig(true);
  const reg = await ensureRootServiceWorker();
  if (!reg || !('pushManager' in reg)) {
    lastError = 'Web Push not supported in this browser/WebView — polling & APK bridge active.';
    return null;
  }
  if (!cfg.webPushPublicKey) {
    lastError = 'Server push key is initializing — please retry in a moment.';
    return null;
  }

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(cfg.webPushPublicKey),
    });
  }
  if (sub) {
    cachedSubscription = sub;
    lastError = '';
    if (userId) await saveWebPushSubscription(userId, sub);
    return sub;
  }
  return null;
}

export async function syncExistingTokenIfGranted(explicitUserId?: string): Promise<string | null> {
  const userId = explicitUserId || getCurrentUser()?.shortId || '';
  if (!userId) return null;

  bindSwMessageBridge();
  await fetchPushConfig();
  startPendingPolling(userId);

  const savedNative = localStorage.getItem(STORAGE_NATIVE_TOKEN_KEY) || '';
  if (savedNative) cachedNativeToken = savedNative;

  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const sub = await subscribeBrowserWebPush(userId);
      if (sub) {
        notifyDiagnosticsChanged();
        return sub.endpoint;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (savedNative && isAndroidWebView()) {
    await saveNativeTokenToBackend(userId, savedNative);
  }
  notifyDiagnosticsChanged();
  return cachedSubscription?.endpoint || cachedNativeToken || null;
}

export async function requestPermissionAndRegister(explicitUserId?: string): Promise<{
  ok: boolean;
  permission: NotificationPermission | 'unsupported';
  token?: string;
  reason?: string;
}> {
  const userId = explicitUserId || getCurrentUser()?.shortId || '';

  if (isAndroidWebView() && !('Notification' in window)) {
    notifyNativeWrapper('request_notification_permission', { userId });
    lastError = 'Using native APK notification bridge.';
    notifyDiagnosticsChanged();
    return { ok: false, permission: 'unsupported', reason: lastError };
  }

  if (!('Notification' in window)) {
    lastError = 'This browser does not support Notifications.';
    notifyDiagnosticsChanged();
    return { ok: false, permission: 'unsupported', reason: lastError };
  }

  let perm: NotificationPermission = Notification.permission;
  if (perm === 'default') {
    try {
      perm = await Notification.requestPermission();
    } catch {
      lastError = 'Permission prompt was dismissed or blocked.';
      notifyDiagnosticsChanged();
      return { ok: false, permission: Notification.permission, reason: lastError };
    }
  }

  if (perm === 'denied') {
    notifyNativeWrapper('permission_blocked', { userId });
    lastError = isAndroidWebView()
      ? 'Blocked by Android — open Phone Settings → Apps → Kōmō → Notifications → Allow.'
      : 'Auto-blocked by browser — tap the tune/lock icon in the address bar → Permissions → Notifications → Allow, then reload.';
    notifyDiagnosticsChanged();
    return { ok: false, permission: 'denied', reason: lastError };
  }

  localStorage.setItem('komo_bg_alerts', '1');
  try {
    // Only opt in to OneSignal inside this explicit Settings tap gesture (never on page load!)
    const w = window as any;
    if (w.OneSignalDeferred && Array.isArray(w.OneSignalDeferred)) {
      w.OneSignalDeferred.push(async (OneSignal: any) => {
        try {
          if (OneSignal?.User?.PushSubscription?.optIn) {
            await OneSignal.User.PushSubscription.optIn();
          }
        } catch {
          // ignore if skipped on preview domain
        }
      });
    }
    const sub = await subscribeBrowserWebPush(userId);
    notifyDiagnosticsChanged();
    if (sub) {
      return { ok: true, permission: perm, token: sub.endpoint };
    }
    return { ok: true, permission: perm, reason: lastError || 'Local background alerts enabled.' };
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    notifyDiagnosticsChanged();
    return { ok: true, permission: perm, reason: 'Local alerts enabled (remote push unavailable on this browser).' };
  }
}

export async function unregisterPushToken(explicitUserId?: string): Promise<void> {
  const userId = explicitUserId || getCurrentUser()?.shortId || '';
  stopPendingPolling();
  try {
    const endpoint = cachedSubscription?.endpoint || localStorage.getItem(STORAGE_SUB_ENDPOINT_KEY) || '';
    if (cachedSubscription) {
      await cachedSubscription.unsubscribe().catch(() => {});
    }
    if (userId && endpoint) {
      await fetch('/api/push/unregister-webpush', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, endpoint }),
      }).catch(() => {});
    }
    if (userId && cachedNativeToken) {
      await fetch('/api/push/unregister-token', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, token: cachedNativeToken }),
      }).catch(() => {});
    }
  } finally {
    cachedSubscription = null;
    cachedNativeToken = '';
    localStorage.removeItem(STORAGE_SUB_ENDPOINT_KEY);
    localStorage.removeItem(STORAGE_NATIVE_TOKEN_KEY);
    localStorage.removeItem(STORAGE_SUB_USER_KEY);
    notifyDiagnosticsChanged();
  }
}

export async function sendTestNotification(kind: 'message' | 'call' = 'message'): Promise<{
  ok: boolean;
  via: string;
  detail: string;
}> {
  const user = getCurrentUser();
  const userId = user?.shortId || 'test_user';
  const w = window as any;

  // 1. Send a REAL encrypted end-to-end Web Push through Google/Mozilla/Apple push servers
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const sub = cachedSubscription || (await subscribeBrowserWebPush(userId));
      if (sub) {
        const res = await fetch('/api/push/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            userId,
            kind,
            subscription: sub.toJSON(),
          }),
        });
        const json = await res.json();
        if (json && json.ok && json.sent > 0) {
          return {
            ok: true,
            via: 'Live Push',
            detail: `Sent encrypted background ${kind === 'call' ? 'call ring' : 'message'} alert — zero keys needed!`,
          };
        }
      }
    } catch {
      // fall through to local SW alert
    }
  }

  // 2. Fallback: direct Service Worker / APK Bridge notification
  const title = kind === 'call' ? 'Kōmō Test Video Call' : 'Kōmō Test Message';
  const body =
    kind === 'call'
      ? 'Tap Answer or Decline to test call notification actions.'
      : 'Alerts, vibration & badge are working!';

  notifyNativeWrapper(kind === 'call' ? 'incoming_call' : 'message', {
    title,
    body,
    callId: 'test-' + Date.now(),
    isVideo: kind === 'call',
    fromId: userId,
    fromName: 'Kōmō Test',
  });

  if (typeof w.sendSwMessage === 'function' && 'Notification' in window && Notification.permission === 'granted') {
    w.sendSwMessage({
      type: kind === 'call' ? 'SHOW_CALL_NOTIFICATION' : 'SHOW_MSG_NOTIFICATION',
      title,
      body,
      isVideo: kind === 'call',
      callId: 'test-' + Date.now(),
      contactId: userId,
      icon: '/pwa-192x192.png',
    });
    return {
      ok: true,
      via: 'Local Alert',
      detail: 'Test notification shown on this device.',
    };
  }

  return {
    ok: false,
    via: 'Blocked',
    detail: lastError || 'Tap "Enable" first to allow notifications.',
  };
}

export async function getDiagnostics(): Promise<KomoPushDiagnostics> {
  const cfg = await fetchPushConfig();
  const bridge = getNativeBridgeInfo();
  const reg = swReg || (await ensureRootServiceWorker().catch(() => null));
  const sub = cachedSubscription || (reg?.pushManager ? await reg.pushManager.getSubscription().catch(() => null) : null);
  if (sub) cachedSubscription = sub;
  const nativeTok = cachedNativeToken || localStorage.getItem(STORAGE_NATIVE_TOKEN_KEY) || '';
  const activeId = sub?.endpoint || nativeTok || '';

  return {
    permission: 'Notification' in window ? Notification.permission : 'unsupported',
    swRegistered: Boolean(reg && (reg.active || reg.installing || reg.waiting)),
    pushReady: Boolean(cfg.webPushReady || cfg.httpV1Configured),
    webPushSubscribed: Boolean(sub),
    webPushReady: Boolean(cfg.webPushReady),
    fcmTokenPresent: Boolean(activeId),
    fcmTokenMasked: maskToken(activeId),
    vapidConfigured: Boolean(cfg.webPushReady || cfg.vapidKey),
    httpV1Configured: Boolean(cfg.httpV1Configured),
    isWebView: isAndroidWebView(),
    hasNativeBridge: bridge.present,
    bridgeName: bridge.name,
    pollingActive: Boolean(pollTimer),
    lastError,
    lastSyncedAt,
  };
}

function notifyDiagnosticsChanged() {
  window.dispatchEvent(new CustomEvent('komo-push-status'));
  const w = window as any;
  if (typeof w.refreshKomoPushDiagnosticsUI === 'function') {
    try {
      w.refreshKomoPushDiagnosticsUI();
    } catch {
      // ignore
    }
  }
}

function attachGlobals() {
  const w = window as any;
  w.KomoPush = {
    isAndroidWebView,
    syncExistingTokenIfGranted,
    requestPermissionAndRegister,
    unregisterPushToken,
    sendTestNotification,
    getDiagnostics,
    getToken: () => cachedSubscription?.endpoint || cachedNativeToken || '',
  };

  w.KomoPushBridge = {
    registerNativeToken: async (nativeToken: string) => {
      const tok = String(nativeToken || '').trim();
      if (!tok) return false;
      localStorage.setItem(STORAGE_NATIVE_TOKEN_KEY, tok);
      cachedNativeToken = tok;
      const userId = getCurrentUser()?.shortId || '';
      if (userId) return saveNativeTokenToBackend(userId, tok);
      notifyDiagnosticsChanged();
      return true;
    },
    onIncomingCall: (payload: Record<string, any>) => {
      if (typeof w.processIncomingCallPayload === 'function' && payload?.callId) {
        w.processIncomingCallPayload(payload.callId, payload, true);
      } else {
        handleForegroundPayload({ data: { ...payload, kind: payload?.isVideo ? 'video_call' : 'call' } });
      }
    },
    onNewMessage: (payload: Record<string, any>) => {
      handleForegroundPayload({ data: { ...payload, kind: 'message' } });
    },
    getStatus: () => getDiagnostics(),
  };
}

attachGlobals();
bindSwMessageBridge();
dispatchDeepLinkFromUrl();

const initialUser = getCurrentUser();
if (initialUser?.shortId) {
  syncExistingTokenIfGranted(initialUser.shortId).catch(() => {});
} else {
  ensureRootServiceWorker().catch(() => {});
  fetchPushConfig().catch(() => {});
}

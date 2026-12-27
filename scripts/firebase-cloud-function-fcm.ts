/**
 * Reference Firebase Cloud Function (Gen 2 / Modular v11+) using FCM HTTP v1 API.
 * Deploy this ONLY if you want a separate Cloud Function trigger (e.g. on Firestore/RTDB writes).
 * Note: Kōmō's Express server (server.ts) already sends these exact HTTP v1 payloads directly
 * via OAuth2 Service Account JWT — zero legacy Server Key APIs.
 *
 * Setup:
 *   npm install firebase-admin firebase-functions
 *   firebase deploy --only functions
 */

// @ts-nocheck — standalone reference file (not compiled by the Vite SPA build)
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { initializeApp } from 'firebase-admin/app';
import { getMessaging, type Message } from 'firebase-admin/messaging';
import { getFirestore } from 'firebase-admin/firestore';

initializeApp();

const db = getFirestore();
const messaging = getMessaging();

export const sendIncomingCallPushV1 = onDocumentCreated('call_invites/{callId}', async (event) => {
  const invite = event.data?.data();
  if (!invite || !invite.toId) return;

  const isVideo = invite.callType === 'video';
  const callId = event.params.callId;
  const fromName = String(invite.fromName || 'Contact');

  // Look up all registered FCM tokens for the callee
  const snap = await db.collection('users').doc(invite.toId).collection('fcmTokens').get();
  const tokens = snap.docs.map((d) => String(d.data()?.token || '')).filter(Boolean);
  if (!tokens.length) return;

  const basePayload: Omit<Message, 'token'> = {
    notification: {
      title: isVideo ? `${fromName} · Video Call` : `${fromName} · Voice Call`,
      body: isVideo ? 'Incoming HD video call on Kōmō' : 'Incoming HD voice call on Kōmō',
    },
    data: {
      kind: isVideo ? 'video_call' : 'call',
      callId,
      callType: isVideo ? 'video' : 'audio',
      isVideo: isVideo ? 'true' : 'false',
      fromId: String(invite.fromId || ''),
      fromName,
      clickUrl: `/?openCall=${encodeURIComponent(callId)}&isVideo=${isVideo ? '1' : '0'}`,
    },
    android: {
      priority: 'high', // Defeats Doze mode for instant call ring wake-up
      ttl: 30_000, // Calls expire after 30s so dead rings never appear later
      notification: {
        channelId: 'komo_calls',
        sound: 'default',
        priority: 'max',
        visibility: 'public',
        defaultVibrateTimings: false,
        vibrateTimingsMillis: [500, 220, 500, 220, 500],
        tag: `komo-call-${callId}`,
      },
    },
    webpush: {
      headers: {
        Urgency: 'high',
        TTL: '30',
      },
      notification: {
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        requireInteraction: true,
        renotify: true,
        tag: `komo-call-${callId}`,
        vibrate: [500, 220, 500, 220, 500, 220, 500],
        actions: [
          { action: 'accept', title: isVideo ? 'Answer Video' : 'Answer' },
          { action: 'decline', title: 'Decline' },
        ],
      },
      fcmOptions: {
        link: `/?openCall=${encodeURIComponent(callId)}&isVideo=${isVideo ? '1' : '0'}`,
      },
    },
  };

  const results = await Promise.allSettled(
    tokens.map((token) => messaging.send({ ...basePayload, token }))
  );

  // Prune stale/unregistered tokens automatically
  const batch = db.batch();
  results.forEach((res, idx) => {
    if (res.status === 'rejected') {
      const code = String(res.reason?.code || '');
      if (code.includes('registration-token-not-registered') || code.includes('invalid-argument')) {
        batch.delete(snap.docs[idx].ref);
      }
    }
  });
  await batch.commit();
});

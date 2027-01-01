import { Device, types as msTypes } from "mediasoup-client";

export interface SfuServerStatus {
  enabled: boolean;
  mode: "mediasoup-sfu" | "p2p-fallback";
  announcedIp: string | null;
  listenIp: string;
  portRange: string;
  workerPid: number | null;
  activeRooms: number;
  loadError: string | null;
}

export interface SfuStatsSnapshot {
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  packetsLost: number;
  codec: string;
  rttMs: number;
}

export interface SfuCallHooks {
  onRemoteTrack?: (track: MediaStreamTrack, kind: "audio" | "video", peerId: string) => void;
  onProducerClosed?: (producerId: string, peerId: string) => void;
  onPeerLeft?: (peerId: string) => void;
  onStateChange?: (state: string) => void;
  userId?: string;
}

interface RemoteProducerMeta {
  producerId: string;
  peerId: string;
  userId?: string;
  kind: "audio" | "video";
  appData?: Record<string, any>;
}

type ProtocolFlavor = "standard" | "sfu-prefixed";

interface ProtocolEvents {
  createTransport: string;
  connectTransport: string;
  produce: string;
  consume: string;
  resumeConsumer: string;
  pauseProducer: string;
  resumeProducer: string;
  setPreferredLayers: string;
  leave: string;
  newProducer: string[];
  producerClosed: string[];
  peerLeft: string[];
}

const STANDARD_EVENTS: ProtocolEvents = {
  createTransport: "createWebRtcTransport",
  connectTransport: "connectTransport",
  produce: "produce",
  consume: "consume",
  resumeConsumer: "resumeConsumer",
  pauseProducer: "pauseProducer",
  resumeProducer: "resumeProducer",
  setPreferredLayers: "setPreferredLayers",
  leave: "leaveRoom",
  newProducer: ["newProducer", "sfu:new-producer"],
  producerClosed: ["producerClosed", "sfu:producer-closed"],
  peerLeft: ["peerLeft", "sfu:peer-left"],
};

const PREFIXED_EVENTS: ProtocolEvents = {
  createTransport: "sfu:create-transport",
  connectTransport: "sfu:connect-transport",
  produce: "sfu:produce",
  consume: "sfu:consume",
  resumeConsumer: "sfu:resume-consumer",
  pauseProducer: "sfu:pause-producer",
  resumeProducer: "sfu:resume-producer",
  setPreferredLayers: "sfu:set-preferred-layers",
  leave: "sfu:leave",
  newProducer: ["sfu:new-producer", "newProducer"],
  producerClosed: ["sfu:producer-closed", "producerClosed"],
  peerLeft: ["sfu:peer-left", "peerLeft"],
};

const REQUEST_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 2_500;
const STATUS_CACHE_TTL_MS = 10_000;

let cachedStatus: SfuServerStatus | null = null;
let cachedStatusAt = 0;

function getSocket(): any | null {
  const w = window as any;
  if (typeof w.getKomoSocket === "function") {
    return w.getKomoSocket();
  }
  return null;
}

function requestAck<T = any>(
  socket: any,
  event: string,
  payload?: Record<string, any>,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!socket) {
      reject(new Error("Socket is not initialized"));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`SFU signaling timeout on ${event}`));
    }, timeoutMs);

    socket.emit(event, payload || {}, (res: any) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (res && res.error) {
        reject(new Error(String(res.error)));
      } else if (res && res.ok === false) {
        reject(new Error(`SFU request failed on ${event}`));
      } else {
        resolve(res as T);
      }
    });
  });
}

async function waitForSocketConnected(socket: any, timeoutMs = 6000): Promise<void> {
  if (socket.connected) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Signaling socket connection timed out"));
    }, timeoutMs);
    const onConnect = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off?.("connect", onConnect);
    };
    socket.on?.("connect", onConnect);
  });
}

// 3-layer VP8 simulcast encodings tuned for crisp 480p @ 30fps (avoids 240p blur while staying smooth on mobile networks)
const VP8_SIMULCAST_ENCODINGS: msTypes.RtpEncodingParameters[] = [
  {
    rid: "r0",
    maxBitrate: 260_000,
    scaleResolutionDownBy: 2,
    maxFramerate: 30,
  },
  {
    rid: "r1",
    maxBitrate: 600_000,
    scaleResolutionDownBy: 1.33,
    maxFramerate: 30,
  },
  {
    rid: "r2",
    maxBitrate: 1_250_000,
    scaleResolutionDownBy: 1,
    maxFramerate: 30,
  },
];

function extractRtpCapabilities(res: any): msTypes.RtpCapabilities | null {
  if (!res || typeof res !== "object") return null;
  if (res.rtpCapabilities && Array.isArray(res.rtpCapabilities.codecs)) {
    return res.rtpCapabilities as msTypes.RtpCapabilities;
  }
  if (res.routerRtpCapabilities && Array.isArray(res.routerRtpCapabilities.codecs)) {
    return res.routerRtpCapabilities as msTypes.RtpCapabilities;
  }
  if (Array.isArray(res.codecs)) {
    return res as msTypes.RtpCapabilities;
  }
  return null;
}

function extractTransportParams(res: any) {
  const src = res?.params && typeof res.params === "object" ? res.params : res;
  if (!src?.id || !src?.iceParameters || !src?.iceCandidates || !src?.dtlsParameters) {
    throw new Error("Invalid WebRtcTransport parameters returned by server");
  }
  return src as {
    id: string;
    iceParameters: msTypes.IceParameters;
    iceCandidates: msTypes.IceCandidate[];
    dtlsParameters: msTypes.DtlsParameters;
    sctpParameters?: msTypes.SctpParameters;
  };
}

function normalizeRemoteProducer(raw: any): RemoteProducerMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const producerId = String(raw.producerId || raw.id || "").trim();
  if (!producerId) return null;
  return {
    producerId,
    peerId: String(raw.peerId || raw.socketId || ""),
    userId: raw.userId ? String(raw.userId) : undefined,
    kind: raw.kind === "video" ? "video" : "audio",
    appData: raw.appData && typeof raw.appData === "object" ? raw.appData : undefined,
  };
}

class KomoMediasoupClient {
  private device: Device | null = null;
  private sendTransport: msTypes.Transport | null = null;
  private recvTransport: msTypes.Transport | null = null;
  private audioProducer: msTypes.Producer | null = null;
  private videoProducer: msTypes.Producer | null = null;
  private consumers = new Map<string, msTypes.Consumer>();
  private consumedProducerIds = new Set<string>();
  private pendingSocketListeners: Array<{ event: string; handler: (...args: any[]) => void }> = [];
  private socket: any | null = null;
  private roomId: string | null = null;
  private hooks: SfuCallHooks = {};
  private events: ProtocolEvents = STANDARD_EVENTS;
  private flavor: ProtocolFlavor = "standard";
  private active = false;
  private lastBytesReceived = 0;
  private lastStatsAt = 0;

  async checkStatus(force = false): Promise<SfuServerStatus | null> {
    if (!force && cachedStatus && cachedStatus.enabled && Date.now() - cachedStatusAt < STATUS_CACHE_TTL_MS) {
      return cachedStatus;
    }
    try {
      const res = await fetch("/api/sfu-status", { cache: "no-store" });
      if (!res.ok) return null;
      const data = (await res.json()) as SfuServerStatus;
      cachedStatus = data;
      cachedStatusAt = Date.now();
      return data;
    } catch {
      return null;
    }
  }

  async isAvailable(force = true): Promise<boolean> {
    const status = await this.checkStatus(force);
    if (status) {
      return Boolean(status.enabled && status.mode === "mediasoup-sfu");
    }
    // Only if /api/sfu-status is absent (external custom server.ts + sfu.ts)
    const socket = getSocket();
    return Boolean(socket && socket.connected);
  }

  getStatus(): SfuServerStatus | null {
    return cachedStatus;
  }

  getProtocol(): ProtocolFlavor {
    return this.flavor;
  }

  isActive(): boolean {
    return this.active;
  }

  private async negotiateJoin(
    socket: any,
    roomId: string,
    userId: string
  ): Promise<{ rtpCapabilities: msTypes.RtpCapabilities; producers: RemoteProducerMeta[] }> {
    // Fast path: when our /api/sfu-status confirms the built-in sfu:* server (0ms overhead)
    const status = await this.checkStatus(false);
    if (status && status.enabled && status.mode === "mediasoup-sfu") {
      try {
        const sfuJoin = await requestAck<any>(socket, "sfu:join", { roomId, userId }, REQUEST_TIMEOUT_MS);
        const sfuCaps = extractRtpCapabilities(sfuJoin);
        if (sfuCaps) {
          this.flavor = "sfu-prefixed";
          this.events = PREFIXED_EVENTS;
          const producers = Array.isArray(sfuJoin?.producers)
            ? (sfuJoin.producers.map(normalizeRemoteProducer).filter(Boolean) as RemoteProducerMeta[])
            : [];
          return { rtpCapabilities: sfuCaps, producers };
        }
      } catch {
        // Fall through to standard event names if server uses custom sfu.ts events
      }
    }

    // 1. Standard protocol: joinRoom / getRouterRtpCapabilities
    try {
      const joinAttempt = await requestAck<any>(
        socket,
        "joinRoom",
        { roomId, userId },
        PROBE_TIMEOUT_MS
      ).catch(() => null);

      const capsFromJoin = extractRtpCapabilities(joinAttempt);
      if (capsFromJoin) {
        this.flavor = "standard";
        this.events = STANDARD_EVENTS;
        const producers = Array.isArray(joinAttempt?.producers)
          ? (joinAttempt.producers.map(normalizeRemoteProducer).filter(Boolean) as RemoteProducerMeta[])
          : [];
        return { rtpCapabilities: capsFromJoin, producers };
      }

      const capsRes = await requestAck<any>(
        socket,
        "getRouterRtpCapabilities",
        { roomId, userId },
        PROBE_TIMEOUT_MS
      );
      const rtpCapabilities = extractRtpCapabilities(capsRes);
      if (rtpCapabilities) {
        this.flavor = "standard";
        this.events = STANDARD_EVENTS;
        const producers = Array.isArray(capsRes?.producers)
          ? (capsRes.producers.map(normalizeRemoteProducer).filter(Boolean) as RemoteProducerMeta[])
          : Array.isArray(joinAttempt?.producers)
          ? (joinAttempt.producers.map(normalizeRemoteProducer).filter(Boolean) as RemoteProducerMeta[])
          : [];
        return { rtpCapabilities, producers };
      }
    } catch {
      // Fall through to sfu:join protocol
    }

    // 2. Fallback protocol: sfu:join
    const sfuJoin = await requestAck<any>(socket, "sfu:join", { roomId, userId }, REQUEST_TIMEOUT_MS);
    const sfuCaps = extractRtpCapabilities(sfuJoin);
    if (!sfuCaps) {
      throw new Error("Server did not return routerRtpCapabilities");
    }
    this.flavor = "sfu-prefixed";
    this.events = PREFIXED_EVENTS;
    const producers = Array.isArray(sfuJoin?.producers)
      ? (sfuJoin.producers.map(normalizeRemoteProducer).filter(Boolean) as RemoteProducerMeta[])
      : [];
    return { rtpCapabilities: sfuCaps, producers };
  }

  async joinCall(roomId: string, localStream: MediaStream, hooks: SfuCallHooks = {}): Promise<boolean> {
    if (this.active) {
      this.leaveCall();
    }

    const socket = getSocket();
    if (!socket) {
      throw new Error("Socket.IO client is not ready");
    }

    await waitForSocketConnected(socket);

    this.socket = socket;
    this.roomId = roomId;
    this.hooks = hooks;
    this.active = true;
    this.lastBytesReceived = 0;
    this.lastStatsAt = 0;

    try {
      this.attachSocketListeners(socket);

      const { rtpCapabilities, producers } = await this.negotiateJoin(
        socket,
        roomId,
        hooks.userId || ""
      );

      const device = new Device();
      await device.load({ routerRtpCapabilities: rtpCapabilities });
      this.device = device;

      await this.createSendTransport(socket, device, roomId);
      await this.createRecvTransport(socket, device, roomId);

      // Produce raw camera/mic tracks directly — zero rgbaToI420 pixel loops
      const audioTrack = localStream.getAudioTracks()[0] || null;
      const videoTrack = localStream.getVideoTracks()[0] || null;

      if (audioTrack && this.sendTransport) {
        this.audioProducer = await this.sendTransport.produce({
          track: audioTrack,
          codecOptions: {
            opusStereo: false,
            opusDtx: true,
            opusFec: true,
            opusMaxAverageBitrate: 64_000,
          },
          appData: { source: "mic", roomId },
        });
      }

      if (videoTrack && this.sendTransport) {
        const vp8Codec = device.rtpCapabilities.codecs?.find(
          (c) => c.mimeType.toLowerCase() === "video/vp8"
        );
        this.videoProducer = await this.sendTransport.produce({
          track: videoTrack,
          codec: vp8Codec,
          encodings: VP8_SIMULCAST_ENCODINGS,
          codecOptions: {
            videoGoogleStartBitrate: 500,
          },
          appData: { source: "camera", roomId },
        });

        // Favor consistent 30fps on weak mobile networks
        try {
          const sender = (this.videoProducer as any)?.rtpSender as RTCRtpSender | undefined;
          if (sender && typeof sender.getParameters === "function" && typeof sender.setParameters === "function") {
            const params = sender.getParameters();
            (params as any).degradationPreference = "maintain-framerate";
            await sender.setParameters(params);
          }
        } catch {}
      }

      for (const remote of producers) {
        void this.consumeProducer(remote.producerId, remote.peerId);
      }

      this.hooks.onStateChange?.("joined");
      return true;
    } catch (err) {
      this.leaveCall();
      throw err;
    }
  }

  private attachSocketListeners(socket: any): void {
    const bind = (event: string, handler: (...args: any[]) => void) => {
      socket.on(event, handler);
      this.pendingSocketListeners.push({ event, handler });
    };

    const onNewProducer = (raw: any) => {
      if (!this.active || !raw) return;
      if (raw.roomId && raw.roomId !== this.roomId) return;
      const meta = normalizeRemoteProducer(raw);
      if (!meta) return;
      void this.consumeProducer(meta.producerId, meta.peerId);
    };

    const onProducerClosed = (data: any) => {
      if (!this.active || !data) return;
      if (data.roomId && data.roomId !== this.roomId) return;
      const producerId = String(data.producerId || "");
      const consumerId = String(data.consumerId || "");
      if (producerId) this.consumedProducerIds.delete(producerId);
      if (consumerId) {
        const c = this.consumers.get(consumerId);
        if (c) {
          try { c.close(); } catch {}
          this.consumers.delete(consumerId);
        }
      } else if (producerId) {
        for (const [cid, c] of this.consumers.entries()) {
          if (c.producerId === producerId) {
            try { c.close(); } catch {}
            this.consumers.delete(cid);
          }
        }
      }
      if (producerId) {
        this.hooks.onProducerClosed?.(producerId, String(data.peerId || ""));
      }
    };

    const onPeerLeft = (data: any) => {
      if (!this.active || !data) return;
      if (data.roomId && data.roomId !== this.roomId) return;
      if (data.peerId || data.socketId) {
        this.hooks.onPeerLeft?.(String(data.peerId || data.socketId));
      }
    };

    bind("newProducer", onNewProducer);
    bind("sfu:new-producer", onNewProducer);
    bind("producerClosed", onProducerClosed);
    bind("sfu:producer-closed", onProducerClosed);
    bind("peerLeft", onPeerLeft);
    bind("sfu:peer-left", onPeerLeft);
  }

  private detachSocketListeners(): void {
    if (!this.socket) {
      this.pendingSocketListeners = [];
      return;
    }
    for (const { event, handler } of this.pendingSocketListeners) {
      try {
        this.socket.off(event, handler);
      } catch {}
    }
    this.pendingSocketListeners = [];
  }

  private async createSendTransport(socket: any, device: Device, roomId: string): Promise<void> {
    const raw = await requestAck<any>(socket, this.events.createTransport, {
      roomId,
      direction: "send",
    });
    const params = extractTransportParams(raw);

    const transport = device.createSendTransport({
      id: params.id,
      iceParameters: params.iceParameters,
      iceCandidates: params.iceCandidates,
      dtlsParameters: params.dtlsParameters,
      sctpParameters: params.sctpParameters,
    });

    transport.on("connect", ({ dtlsParameters }, callback, errback) => {
      requestAck(socket, this.events.connectTransport, {
        roomId,
        transportId: transport.id,
        dtlsParameters,
      })
        .then(() => callback())
        .catch((err) => errback(err));
    });

    transport.on("produce", ({ kind, rtpParameters, appData }, callback, errback) => {
      requestAck<any>(socket, this.events.produce, {
        roomId,
        transportId: transport.id,
        kind,
        rtpParameters,
        appData,
      })
        .then((res) => callback({ id: String(res?.id || res?.producerId || "") }))
        .catch((err) => errback(err));
    });

    transport.on("connectionstatechange", (state) => {
      this.hooks.onStateChange?.(`send:${state}`);
    });

    this.sendTransport = transport;
  }

  private async createRecvTransport(socket: any, device: Device, roomId: string): Promise<void> {
    const raw = await requestAck<any>(socket, this.events.createTransport, {
      roomId,
      direction: "recv",
    });
    const params = extractTransportParams(raw);

    const transport = device.createRecvTransport({
      id: params.id,
      iceParameters: params.iceParameters,
      iceCandidates: params.iceCandidates,
      dtlsParameters: params.dtlsParameters,
      sctpParameters: params.sctpParameters,
    });

    transport.on("connect", ({ dtlsParameters }, callback, errback) => {
      requestAck(socket, this.events.connectTransport, {
        roomId,
        transportId: transport.id,
        dtlsParameters,
      })
        .then(() => callback())
        .catch((err) => errback(err));
    });

    transport.on("connectionstatechange", (state) => {
      this.hooks.onStateChange?.(`recv:${state}`);
    });

    this.recvTransport = transport;
  }

  private async consumeProducer(producerId: string, peerId: string): Promise<void> {
    if (
      !this.active ||
      !this.socket ||
      !this.device ||
      !this.recvTransport ||
      this.consumedProducerIds.has(producerId)
    ) {
      return;
    }

    this.consumedProducerIds.add(producerId);

    try {
      const raw = await requestAck<any>(this.socket, this.events.consume, {
        roomId: this.roomId,
        transportId: this.recvTransport.id,
        producerId,
        rtpCapabilities: this.device.rtpCapabilities,
      });

      const data = raw?.params && typeof raw.params === "object" ? raw.params : raw;
      if (!this.active || !this.recvTransport || !data?.id || !data?.rtpParameters) {
        this.consumedProducerIds.delete(producerId);
        return;
      }

      const consumer = await this.recvTransport.consume({
        id: data.id,
        producerId: data.producerId || producerId,
        kind: data.kind === "video" ? "video" : "audio",
        rtpParameters: data.rtpParameters,
      });

      this.consumers.set(consumer.id, consumer);

      // Low-latency receiver jitter target
      try {
        const receiver = (consumer as any)?.rtpReceiver as RTCRtpReceiver | undefined;
        if (receiver && "playoutDelayHint" in receiver) {
          (receiver as any).playoutDelayHint = data.kind === "video" ? 0.06 : 0.02;
        }
      } catch {}

      this.hooks.onRemoteTrack?.(
        consumer.track,
        data.kind === "video" ? "video" : "audio",
        String(data.peerId || peerId || "")
      );

      await requestAck(this.socket, this.events.resumeConsumer, {
        roomId: this.roomId,
        consumerId: consumer.id,
      });

      if (data.kind === "video") {
        // Default straight to highest crisp layer (640x480 @ 30fps) instead of starting down at 240p
        void requestAck(this.socket, this.events.setPreferredLayers, {
          roomId: this.roomId,
          consumerId: consumer.id,
          spatialLayer: 2,
          temporalLayer: 2,
        }).catch(() => {});
      }
    } catch {
      this.consumedProducerIds.delete(producerId);
    }
  }

  async switchVideoTrack(newTrack: MediaStreamTrack): Promise<boolean> {
    if (!this.active) return false;
    if (this.videoProducer && !this.videoProducer.closed) {
      await this.videoProducer.replaceTrack({ track: newTrack });
      return true;
    }
    return this.publishVideoTrack(newTrack);
  }

  async publishVideoTrack(track: MediaStreamTrack): Promise<boolean> {
    if (!this.active || !this.sendTransport || !this.device) return false;
    if (this.videoProducer && !this.videoProducer.closed) {
      await this.videoProducer.replaceTrack({ track });
      this.videoProducer.resume();
      if (this.socket) {
        await requestAck(this.socket, this.events.resumeProducer, {
          roomId: this.roomId,
          producerId: this.videoProducer.id,
        }).catch(() => {});
      }
      return true;
    }
    const vp8Codec = this.device.rtpCapabilities.codecs?.find(
      (c) => c.mimeType.toLowerCase() === "video/vp8"
    );
    this.videoProducer = await this.sendTransport.produce({
      track,
      codec: vp8Codec,
      encodings: VP8_SIMULCAST_ENCODINGS,
      codecOptions: {
        videoGoogleStartBitrate: 500,
      },
      appData: { source: "camera", roomId: this.roomId },
    });
    try {
      const sender = (this.videoProducer as any)?.rtpSender as RTCRtpSender | undefined;
      if (sender && typeof sender.getParameters === "function" && typeof sender.setParameters === "function") {
        const params = sender.getParameters();
        (params as any).degradationPreference = "maintain-framerate";
        await sender.setParameters(params);
      }
    } catch {}
    return true;
  }

  async stopVideoProducer(): Promise<void> {
    if (!this.videoProducer) return;
    const p = this.videoProducer;
    this.videoProducer = null;
    try {
      if (!p.closed) {
        if (this.socket) {
          await requestAck(this.socket, this.events.pauseProducer, {
            roomId: this.roomId,
            producerId: p.id,
          }).catch(() => {});
        }
        p.close();
      }
    } catch {}
  }

  async setAudioMuted(muted: boolean): Promise<void> {
    if (!this.audioProducer || this.audioProducer.closed || !this.socket) return;
    if (muted) {
      this.audioProducer.pause();
      await requestAck(this.socket, this.events.pauseProducer, {
        roomId: this.roomId,
        producerId: this.audioProducer.id,
      }).catch(() => {});
    } else {
      this.audioProducer.resume();
      await requestAck(this.socket, this.events.resumeProducer, {
        roomId: this.roomId,
        producerId: this.audioProducer.id,
      }).catch(() => {});
    }
  }

  async setVideoOff(off: boolean): Promise<void> {
    if (!this.videoProducer || this.videoProducer.closed || !this.socket) return;
    if (off) {
      this.videoProducer.pause();
      await requestAck(this.socket, this.events.pauseProducer, {
        roomId: this.roomId,
        producerId: this.videoProducer.id,
      }).catch(() => {});
    } else {
      this.videoProducer.resume();
      await requestAck(this.socket, this.events.resumeProducer, {
        roomId: this.roomId,
        producerId: this.videoProducer.id,
      }).catch(() => {});
    }
  }

  async setPreferredLayers(spatialLayer: number, temporalLayer = 2): Promise<void> {
    if (!this.socket || !this.active) return;
    for (const consumer of this.consumers.values()) {
      if (consumer.kind !== "video" || consumer.closed) continue;
      await requestAck(this.socket, this.events.setPreferredLayers, {
        roomId: this.roomId,
        consumerId: consumer.id,
        spatialLayer,
        temporalLayer,
      }).catch(() => {});
    }
  }

  async getStats(): Promise<SfuStatsSnapshot | null> {
    if (!this.active) return null;
    const videoConsumer = Array.from(this.consumers.values()).find(
      (c) => c.kind === "video" && !c.closed
    );
    if (!videoConsumer) return null;

    try {
      const report = await videoConsumer.getStats();
      let width = 0;
      let height = 0;
      let fps = 0;
      let bytesReceived = 0;
      let packetsLost = 0;
      let codec = "VP8";
      let rttMs = 0;

      report.forEach((stat: any) => {
        if (stat.type === "inbound-rtp" && stat.kind === "video") {
          width = Number(stat.frameWidth || 0);
          height = Number(stat.frameHeight || 0);
          fps = Number(stat.framesPerSecond || 0);
          bytesReceived = Number(stat.bytesReceived || 0);
          packetsLost = Number(stat.packetsLost || 0);
        } else if (stat.type === "codec" && String(stat.mimeType || "").startsWith("video/")) {
          codec = String(stat.mimeType).replace("video/", "");
        } else if (stat.type === "candidate-pair" && stat.state === "succeeded") {
          rttMs = Math.round(Number(stat.currentRoundTripTime || 0) * 1000);
        }
      });

      const now = Date.now();
      let bitrateKbps = 0;
      if (this.lastStatsAt > 0 && bytesReceived >= this.lastBytesReceived) {
        const dtSec = Math.max(0.1, (now - this.lastStatsAt) / 1000);
        bitrateKbps = Math.round(((bytesReceived - this.lastBytesReceived) * 8) / dtSec / 1000);
      }
      this.lastBytesReceived = bytesReceived;
      this.lastStatsAt = now;

      return { width, height, fps, bitrateKbps, packetsLost, codec, rttMs };
    } catch {
      return null;
    }
  }

  leaveCall(): void {
    const wasActive = this.active;
    const roomId = this.roomId;
    this.active = false;
    this.detachSocketListeners();

    for (const c of this.consumers.values()) {
      try { c.close(); } catch {}
    }
    this.consumers.clear();
    this.consumedProducerIds.clear();

    try { this.audioProducer?.close(); } catch {}
    try { this.videoProducer?.close(); } catch {}
    this.audioProducer = null;
    this.videoProducer = null;

    try { this.sendTransport?.close(); } catch {}
    try { this.recvTransport?.close(); } catch {}
    this.sendTransport = null;
    this.recvTransport = null;
    this.device = null;

    if (wasActive && this.socket && this.socket.connected) {
      try {
        this.socket.emit(this.events.leave, { roomId: roomId || "" });
      } catch {}
    }

    this.roomId = null;
    this.socket = null;
    this.hooks = {};
  }
}

export const komoSfuClient = new KomoMediasoupClient();

(window as any).KomoSFU = komoSfuClient;
(window as any).createKomoSFUClient = () => new KomoMediasoupClient();
void komoSfuClient.checkStatus(true);

import os from "node:os";
import type { Server as SocketIOServer, Socket } from "socket.io";

type MediasoupWorker = any;
type MediasoupRouter = any;
type MediasoupTransport = any;
type MediasoupProducer = any;
type MediasoupConsumer = any;

interface SfuPeerState {
  socketId: string;
  userId: string;
  transports: Map<string, MediasoupTransport>;
  producers: Map<string, MediasoupProducer>;
  consumers: Map<string, MediasoupConsumer>;
}

interface SfuRoomState {
  roomId: string;
  router: MediasoupRouter;
  peers: Map<string, SfuPeerState>;
  createdAt: number;
}

export interface SfuStatusSnapshot {
  enabled: boolean;
  mode: "mediasoup-sfu" | "p2p-fallback";
  announcedIp: string | null;
  listenIp: string;
  portRange: string;
  workerPid: number | null;
  activeRooms: number;
  loadError: string | null;
}

const DEFAULT_MIN_PORT = 40000;
const DEFAULT_MAX_PORT = 49999;

// Opus + VP8 only: eliminates Android OEM H.264 chroma/stride rainbow corruption through the SFU
const ROUTER_MEDIA_CODECS = [
  {
    kind: "audio",
    mimeType: "audio/opus",
    clockRate: 48000,
    channels: 2,
    parameters: {
      useinbandfec: 1,
      minptime: 10,
    },
  },
  {
    kind: "video",
    mimeType: "video/VP8",
    clockRate: 90000,
    parameters: {
      "x-google-start-bitrate": 600,
    },
  },
];

let mediasoupMod: any | null | undefined = undefined;
let worker: MediasoupWorker | null = null;
let workerInitPromise: Promise<MediasoupWorker | null> | null = null;
let respawnTimer: NodeJS.Timeout | null = null;
let loadError: string | null = null;

const rooms = new Map<string, SfuRoomState>();
const socketToRoom = new Map<string, string>();
const roomCreationLocks = new Map<string, Promise<SfuRoomState>>();

function isPublicIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 10 || a === 127 || a === 0) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}

function detectPublicIpv4(): string {
  try {
    const nets = os.networkInterfaces();
    for (const ifaces of Object.values(nets)) {
      if (!ifaces) continue;
      for (const iface of ifaces) {
        if (iface && iface.family === "IPv4" && !iface.internal && isPublicIpv4(iface.address)) {
          return iface.address;
        }
      }
    }
  } catch {}
  return "";
}

function getSfuConfig() {
  const envIp = String(
    process.env.ANNOUNCED_IP ||
      process.env.MEDIASOUP_ANNOUNCED_IP ||
      process.env.PUBLIC_IP ||
      ""
  ).trim();
  const announcedIp = envIp || detectPublicIpv4();
  const listenIp = String(process.env.MEDIASOUP_LISTEN_IP || "0.0.0.0").trim() || "0.0.0.0";
  const parsedMin = Number(process.env.MEDIASOUP_MIN_PORT || process.env.RTC_MIN_PORT);
  const parsedMax = Number(process.env.MEDIASOUP_MAX_PORT || process.env.RTC_MAX_PORT);
  const rtcMinPort = Number.isFinite(parsedMin) && parsedMin >= 1024 ? parsedMin : DEFAULT_MIN_PORT;
  const rtcMaxPort =
    Number.isFinite(parsedMax) && parsedMax > rtcMinPort ? parsedMax : DEFAULT_MAX_PORT;

  return { announcedIp, listenIp, rtcMinPort, rtcMaxPort };
}

function sanitizeRoomId(raw: unknown): string {
  return String(raw || "")
    .trim()
    .slice(0, 128)
    .replace(/[^a-zA-Z0-9_:\-]/g, "_");
}

function ackSafe(ack: unknown, payload: Record<string, any>): void {
  if (typeof ack === "function") {
    try {
      (ack as (res: any) => void)(payload);
    } catch {}
  }
}

async function loadMediasoup(): Promise<any | null> {
  if (mediasoupMod !== undefined) return mediasoupMod;
  try {
    // Dynamic specifier prevents build failures when native mediasoup binary is absent (e.g., preview)
    const moduleName: string = "mediasoup";
    const mod = await import(/* @vite-ignore */ moduleName);
    const resolved =
      mod?.default && typeof mod.default.createWorker === "function" ? mod.default : mod;
    if (typeof resolved?.createWorker !== "function") {
      loadError = "mediasoup module loaded without createWorker()";
      mediasoupMod = null;
      return null;
    }
    mediasoupMod = resolved;
    loadError = null;
    return mediasoupMod;
  } catch (err: any) {
    loadError = err?.message || "mediasoup is not installed in this environment";
    mediasoupMod = null;
    return null;
  }
}

async function createWorkerInternal(): Promise<MediasoupWorker | null> {
  const { announcedIp, rtcMinPort, rtcMaxPort } = getSfuConfig();
  const ms = await loadMediasoup();
  if (!ms) {
    console.warn(`[Mediasoup SFU] Disabled (${loadError}) — P2P WebRTC signaling stays active.`);
    return null;
  }
  if (!announcedIp) {
    loadError = "ANNOUNCED_IP environment variable is not set";
    console.warn(
      "[Mediasoup SFU] ANNOUNCED_IP is missing — set ANNOUNCED_IP=<public-ipv4> to enable SFU. Falling back to P2P."
    );
    return null;
  }

  try {
    const w = await ms.createWorker({
      logLevel: "warn",
      logTags: ["info", "ice", "dtls", "rtp", "srtp", "rtcp"],
      rtcMinPort,
      rtcMaxPort,
    });

    worker = w;
    loadError = null;
    console.log(
      `[Mediasoup SFU] Worker ready (pid=${w.pid}, announcedIp=${announcedIp}, ports=${rtcMinPort}-${rtcMaxPort}, codecs=opus+VP8)`
    );

    w.on("died", (err: any) => {
      console.error("[Mediasoup SFU] Worker died unexpectedly:", err?.message || err);
      if (worker === w) {
        worker = null;
        workerInitPromise = null;
      }
      for (const room of rooms.values()) {
        try {
          room.router?.close();
        } catch {}
      }
      rooms.clear();
      socketToRoom.clear();

      if (!respawnTimer) {
        respawnTimer = setTimeout(() => {
          respawnTimer = null;
          void initMediasoupSfu();
        }, 2000);
      }
    });

    return w;
  } catch (err: any) {
    loadError = err?.message || "Failed to spawn mediasoup worker";
    console.error("[Mediasoup SFU] Worker startup failed:", loadError);
    return null;
  }
}

export async function initMediasoupSfu(): Promise<boolean> {
  if (worker && !worker.closed) return true;
  if (!workerInitPromise) {
    workerInitPromise = createWorkerInternal().finally(() => {
      if (!worker) workerInitPromise = null;
    });
  }
  const w = await workerInitPromise;
  return Boolean(w && !w.closed);
}

export function getSfuStatus(): SfuStatusSnapshot {
  const { announcedIp, listenIp, rtcMinPort, rtcMaxPort } = getSfuConfig();
  const enabled = Boolean(worker && !worker.closed && announcedIp);
  return {
    enabled,
    mode: enabled ? "mediasoup-sfu" : "p2p-fallback",
    announcedIp: announcedIp || null,
    listenIp,
    portRange: `${rtcMinPort}-${rtcMaxPort}`,
    workerPid: worker && !worker.closed ? worker.pid : null,
    activeRooms: rooms.size,
    loadError: enabled ? null : loadError,
  };
}

async function getOrCreateRoom(roomId: string): Promise<SfuRoomState> {
  const existing = rooms.get(roomId);
  if (existing && !existing.router.closed) return existing;

  const inflight = roomCreationLocks.get(roomId);
  if (inflight) return inflight;

  const p = (async () => {
    const ready = await initMediasoupSfu();
    if (!ready || !worker || worker.closed) {
      throw new Error(loadError || "Mediasoup worker unavailable");
    }
    const router = await worker.createRouter({ mediaCodecs: ROUTER_MEDIA_CODECS });
    const state: SfuRoomState = {
      roomId,
      router,
      peers: new Map(),
      createdAt: Date.now(),
    };
    rooms.set(roomId, state);
    return state;
  })();

  roomCreationLocks.set(roomId, p);
  try {
    return await p;
  } finally {
    roomCreationLocks.delete(roomId);
  }
}

function getPeerState(socketId: string): { room: SfuRoomState; peer: SfuPeerState } | null {
  const roomId = socketToRoom.get(socketId);
  if (!roomId) return null;
  const room = rooms.get(roomId);
  if (!room) return null;
  const peer = room.peers.get(socketId);
  if (!peer) return null;
  return { room, peer };
}

function listOtherProducers(room: SfuRoomState, excludeSocketId: string) {
  const items: Array<{
    producerId: string;
    peerId: string;
    userId: string;
    kind: string;
    appData: Record<string, any>;
  }> = [];
  for (const [sid, p] of room.peers.entries()) {
    if (sid === excludeSocketId) continue;
    for (const producer of p.producers.values()) {
      if (producer.closed) continue;
      items.push({
        producerId: producer.id,
        peerId: sid,
        userId: p.userId,
        kind: producer.kind,
        appData: producer.appData || {},
      });
    }
  }
  return items;
}

export function cleanupSfuSocket(socketId: string, io?: SocketIOServer): void {
  const roomId = socketToRoom.get(socketId);
  if (!roomId) return;
  socketToRoom.delete(socketId);

  const room = rooms.get(roomId);
  if (!room) return;
  const peer = room.peers.get(socketId);
  if (!peer) return;

  room.peers.delete(socketId);

  for (const consumer of peer.consumers.values()) {
    try {
      consumer.close();
    } catch {}
  }
  peer.consumers.clear();

  const closedProducerIds: string[] = [];
  for (const producer of peer.producers.values()) {
    closedProducerIds.push(producer.id);
    try {
      producer.close();
    } catch {}
  }
  peer.producers.clear();

  for (const transport of peer.transports.values()) {
    try {
      transport.close();
    } catch {}
  }
  peer.transports.clear();

  if (io) {
    for (const producerId of closedProducerIds) {
      io.to(`sfu:${roomId}`).emit("sfu:producer-closed", {
        roomId,
        peerId: socketId,
        producerId,
      });
    }
    io.to(`sfu:${roomId}`).emit("sfu:peer-left", {
      roomId,
      peerId: socketId,
      userId: peer.userId,
    });
  }

  if (room.peers.size === 0) {
    try {
      room.router.close();
    } catch {}
    rooms.delete(roomId);
  }
}

export function registerSfuSocketHandlers(io: SocketIOServer, socket: Socket): void {
  socket.on("sfu:join", async (payload: { roomId?: string; userId?: string }, ack?: unknown) => {
    try {
      const roomId = sanitizeRoomId(payload?.roomId);
      if (!roomId) {
        return ackSafe(ack, { ok: false, error: "Invalid roomId" });
      }

      const prevRoomId = socketToRoom.get(socket.id);
      if (prevRoomId && prevRoomId !== roomId) {
        socket.leave(`sfu:${prevRoomId}`);
        cleanupSfuSocket(socket.id, io);
      }

      const room = await getOrCreateRoom(roomId);
      const userId = String(payload?.userId || "").trim().slice(0, 64);

      if (!room.peers.has(socket.id)) {
        room.peers.set(socket.id, {
          socketId: socket.id,
          userId,
          transports: new Map(),
          producers: new Map(),
          consumers: new Map(),
        });
      }

      socketToRoom.set(socket.id, roomId);
      socket.join(`sfu:${roomId}`);

      const producers = listOtherProducers(room, socket.id);
      socket.to(`sfu:${roomId}`).emit("sfu:peer-joined", {
        roomId,
        peerId: socket.id,
        userId,
      });

      return ackSafe(ack, {
        ok: true,
        roomId,
        rtpCapabilities: room.router.rtpCapabilities,
        producers,
      });
    } catch (err: any) {
      return ackSafe(ack, { ok: false, error: err?.message || "SFU join failed" });
    }
  });

  socket.on(
    "sfu:create-transport",
    async (payload: { direction?: "send" | "recv" }, ack?: unknown) => {
      try {
        const ctx = getPeerState(socket.id);
        if (!ctx) return ackSafe(ack, { ok: false, error: "Join an SFU room first" });

        const { announcedIp, listenIp } = getSfuConfig();
        if (!announcedIp) {
          return ackSafe(ack, { ok: false, error: "ANNOUNCED_IP is not configured" });
        }

        const direction = payload?.direction === "recv" ? "recv" : "send";

        const transport = await ctx.room.router.createWebRtcTransport({
          listenInfos: [
            {
              protocol: "udp",
              ip: listenIp,
              announcedAddress: announcedIp,
            },
            {
              protocol: "tcp",
              ip: listenIp,
              announcedAddress: announcedIp,
            },
          ],
          enableUdp: true,
          enableTcp: true,
          preferUdp: true,
          initialAvailableOutgoingBitrate: 2_000_000,
          appData: { direction, socketId: socket.id },
        });

        try {
          if (typeof transport.setMaxIncomingBitrate === "function") {
            await transport.setMaxIncomingBitrate(2_500_000);
          }
        } catch {}

        transport.on("dtlsstatechange", (dtlsState: string) => {
          if (dtlsState === "closed") {
            try {
              transport.close();
            } catch {}
            ctx.peer.transports.delete(transport.id);
          }
        });

        transport.on("@close", () => {
          ctx.peer.transports.delete(transport.id);
        });

        ctx.peer.transports.set(transport.id, transport);

        return ackSafe(ack, {
          ok: true,
          id: transport.id,
          iceParameters: transport.iceParameters,
          iceCandidates: transport.iceCandidates,
          dtlsParameters: transport.dtlsParameters,
          sctpParameters: transport.sctpParameters,
        });
      } catch (err: any) {
        return ackSafe(ack, { ok: false, error: err?.message || "Transport creation failed" });
      }
    }
  );

  socket.on(
    "sfu:connect-transport",
    async (payload: { transportId?: string; dtlsParameters?: any }, ack?: unknown) => {
      try {
        const ctx = getPeerState(socket.id);
        if (!ctx) return ackSafe(ack, { ok: false, error: "Not in an SFU room" });
        const transport = ctx.peer.transports.get(String(payload?.transportId || ""));
        if (!transport) return ackSafe(ack, { ok: false, error: "Transport not found" });

        await transport.connect({ dtlsParameters: payload?.dtlsParameters });
        return ackSafe(ack, { ok: true });
      } catch (err: any) {
        return ackSafe(ack, { ok: false, error: err?.message || "Transport connect failed" });
      }
    }
  );

  socket.on(
    "sfu:produce",
    async (
      payload: {
        transportId?: string;
        kind?: "audio" | "video";
        rtpParameters?: any;
        appData?: Record<string, any>;
      },
      ack?: unknown
    ) => {
      try {
        const ctx = getPeerState(socket.id);
        if (!ctx) return ackSafe(ack, { ok: false, error: "Not in an SFU room" });
        const transport = ctx.peer.transports.get(String(payload?.transportId || ""));
        if (!transport) return ackSafe(ack, { ok: false, error: "Send transport not found" });

        const kind = payload?.kind === "video" ? "video" : "audio";
        const appData = {
          ...(payload?.appData && typeof payload.appData === "object" ? payload.appData : {}),
          socketId: socket.id,
          userId: ctx.peer.userId,
        };

        const producer = await transport.produce({
          kind,
          rtpParameters: payload?.rtpParameters,
          appData,
        });

        ctx.peer.producers.set(producer.id, producer);

        producer.on("transportclose", () => {
          ctx.peer.producers.delete(producer.id);
          try {
            producer.close();
          } catch {}
        });

        producer.on("@close", () => {
          ctx.peer.producers.delete(producer.id);
          socket.to(`sfu:${ctx.room.roomId}`).emit("sfu:producer-closed", {
            roomId: ctx.room.roomId,
            peerId: socket.id,
            producerId: producer.id,
          });
        });

        socket.to(`sfu:${ctx.room.roomId}`).emit("sfu:new-producer", {
          roomId: ctx.room.roomId,
          peerId: socket.id,
          userId: ctx.peer.userId,
          producerId: producer.id,
          kind: producer.kind,
          appData: producer.appData,
        });

        return ackSafe(ack, { ok: true, id: producer.id });
      } catch (err: any) {
        return ackSafe(ack, { ok: false, error: err?.message || "Produce failed" });
      }
    }
  );

  socket.on(
    "sfu:consume",
    async (
      payload: {
        transportId?: string;
        producerId?: string;
        rtpCapabilities?: any;
      },
      ack?: unknown
    ) => {
      try {
        const ctx = getPeerState(socket.id);
        if (!ctx) return ackSafe(ack, { ok: false, error: "Not in an SFU room" });

        const transport = ctx.peer.transports.get(String(payload?.transportId || ""));
        if (!transport) return ackSafe(ack, { ok: false, error: "Recv transport not found" });

        const producerId = String(payload?.producerId || "");
        if (!producerId) return ackSafe(ack, { ok: false, error: "Missing producerId" });

        if (
          !ctx.room.router.canConsume({
            producerId,
            rtpCapabilities: payload?.rtpCapabilities,
          })
        ) {
          return ackSafe(ack, { ok: false, error: "Router cannot consume this producer" });
        }

        let ownerPeerId = "";
        let ownerAppData: Record<string, any> = {};
        for (const [sid, p] of ctx.room.peers.entries()) {
          const found = p.producers.get(producerId);
          if (found) {
            ownerPeerId = sid;
            ownerAppData = found.appData || {};
            break;
          }
        }

        // Start paused to prevent keyframe loss while client attaches track
        const consumer = await transport.consume({
          producerId,
          rtpCapabilities: payload?.rtpCapabilities,
          paused: true,
        });

        ctx.peer.consumers.set(consumer.id, consumer);

        consumer.on("transportclose", () => {
          ctx.peer.consumers.delete(consumer.id);
          try {
            consumer.close();
          } catch {}
        });

        consumer.on("producerclose", () => {
          ctx.peer.consumers.delete(consumer.id);
          socket.emit("sfu:producer-closed", {
            roomId: ctx.room.roomId,
            peerId: ownerPeerId,
            producerId,
            consumerId: consumer.id,
          });
          try {
            consumer.close();
          } catch {}
        });

        return ackSafe(ack, {
          ok: true,
          id: consumer.id,
          producerId,
          kind: consumer.kind,
          rtpParameters: consumer.rtpParameters,
          peerId: ownerPeerId,
          appData: ownerAppData,
        });
      } catch (err: any) {
        return ackSafe(ack, { ok: false, error: err?.message || "Consume failed" });
      }
    }
  );

  socket.on("sfu:resume-consumer", async (payload: { consumerId?: string }, ack?: unknown) => {
    try {
      const ctx = getPeerState(socket.id);
      if (!ctx) return ackSafe(ack, { ok: false, error: "Not in an SFU room" });
      const consumer = ctx.peer.consumers.get(String(payload?.consumerId || ""));
      if (!consumer) return ackSafe(ack, { ok: false, error: "Consumer not found" });

      await consumer.resume();
      if (consumer.kind === "video") {
        try {
          if (typeof consumer.setPreferredLayers === "function") {
            await consumer.setPreferredLayers({ spatialLayer: 2, temporalLayer: 2 });
          }
        } catch {}
        if (typeof consumer.requestKeyFrame === "function") {
          consumer.requestKeyFrame().catch(() => {});
        }
      }
      return ackSafe(ack, { ok: true });
    } catch (err: any) {
      return ackSafe(ack, { ok: false, error: err?.message || "Resume failed" });
    }
  });

  socket.on("sfu:pause-producer", async (payload: { producerId?: string }, ack?: unknown) => {
    try {
      const ctx = getPeerState(socket.id);
      if (!ctx) return ackSafe(ack, { ok: false, error: "Not in an SFU room" });
      const producer = ctx.peer.producers.get(String(payload?.producerId || ""));
      if (!producer) return ackSafe(ack, { ok: false, error: "Producer not found" });
      await producer.pause();
      return ackSafe(ack, { ok: true });
    } catch (err: any) {
      return ackSafe(ack, { ok: false, error: err?.message || "Pause failed" });
    }
  });

  socket.on("sfu:resume-producer", async (payload: { producerId?: string }, ack?: unknown) => {
    try {
      const ctx = getPeerState(socket.id);
      if (!ctx) return ackSafe(ack, { ok: false, error: "Not in an SFU room" });
      const producer = ctx.peer.producers.get(String(payload?.producerId || ""));
      if (!producer) return ackSafe(ack, { ok: false, error: "Producer not found" });
      await producer.resume();
      return ackSafe(ack, { ok: true });
    } catch (err: any) {
      return ackSafe(ack, { ok: false, error: err?.message || "Resume failed" });
    }
  });

  socket.on(
    "sfu:set-preferred-layers",
    async (
      payload: { consumerId?: string; spatialLayer?: number; temporalLayer?: number },
      ack?: unknown
    ) => {
      try {
        const ctx = getPeerState(socket.id);
        if (!ctx) return ackSafe(ack, { ok: false, error: "Not in an SFU room" });
        const consumer = ctx.peer.consumers.get(String(payload?.consumerId || ""));
        if (!consumer || consumer.kind !== "video") {
          return ackSafe(ack, { ok: false, error: "Video consumer not found" });
        }
        const spatialLayer = Math.max(0, Math.min(2, Number(payload?.spatialLayer ?? 2)));
        const temporalLayer = Math.max(0, Math.min(2, Number(payload?.temporalLayer ?? 2)));
        await consumer.setPreferredLayers({ spatialLayer, temporalLayer });
        return ackSafe(ack, { ok: true });
      } catch (err: any) {
        return ackSafe(ack, { ok: false, error: err?.message || "Layer update failed" });
      }
    }
  );

  socket.on("sfu:leave", (_payload?: any, ack?: unknown) => {
    const roomId = socketToRoom.get(socket.id);
    if (roomId) socket.leave(`sfu:${roomId}`);
    cleanupSfuSocket(socket.id, io);
    return ackSafe(ack, { ok: true });
  });
}

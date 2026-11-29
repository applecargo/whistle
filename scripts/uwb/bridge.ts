import { createSocket } from "node:dgram";
import { createServer as createHttpsServer } from "node:https";
import { WebSocketServer, WebSocket } from "ws";
import { HEARTBEAT_FRAME, HEARTBEAT_INTERVAL_MS, MAX_PACKET_BYTES, TRACKING_TIMEOUT_MS, parseBridgeMessage, parseRanges, type BridgeMessage, type PositionMessage, type RangePacket } from "../../lib/uwb/protocol.ts";
import { parseMakerfabs } from "./input.ts";
import { solvePosition, type BridgeConfig } from "../../lib/uwb/solver.ts";
import { MAX_WORLD_BYTES, WORLD_PATH, parseWorldLink } from "../../lib/uwb/world-link.ts";
import { SHARED_CHECK_MS, SHARED_PATH, parseSharedClient, type SharedServerMessage } from "../../lib/shared-world.ts";
import type { World } from "../../lib/world.ts";
import { createSharedRoom } from "./shared-room.ts";
import { mapRoomPosition } from "../../lib/uwb-position.ts";

/** 공유 맵에 매핑이 있으면: 매핑 사각형 밖 위치는 버리고, 안쪽 위치는 태그마다 최근 POSITION_AVERAGE개를 평균한다 */
const POSITION_AVERAGE = 10, POSITION_STALE_MS = 1000;

export function createProcessor(config: BridgeConfig, publish: (message: BridgeMessage) => void, rangesOnly = false) {
  const states = new Map<string, { inputSeq: number; lastInput: number; point: PositionMessage | null }>();
  let seq = 0;
  return (packet: RangePacket, orderedSerial = false, now = Date.now()) => {
    if (!config.tags.includes(packet.tagId)) return;
    const previous = states.get(packet.tagId);
    const fresh = previous && now - previous.lastInput < TRACKING_TIMEOUT_MS;
    if (fresh && (orderedSerial ? packet.seq === previous.inputSeq : packet.seq <= previous.inputSeq)) {
      previous.lastInput = now;
      return;
    }
    const state = { inputSeq: packet.seq, lastInput: now,
      point: previous?.point && now - previous.point.receivedAt < TRACKING_TIMEOUT_MS ? previous.point : null };
    states.set(packet.tagId, state);
    if (rangesOnly) {
      publish({ type: "ranges", tagId: packet.tagId, seq: ++seq, receivedAt: now, ranges: packet.ranges });
      return;
    }
    try {
      const point = solvePosition(packet.ranges, config);
      const alpha = state.point && config.smoothingMs ? 1 - Math.exp(-(now - state.point.receivedAt) / config.smoothingMs) : 1;
      const message: PositionMessage = { type: "position", tagId: packet.tagId, seq: ++seq, receivedAt: now,
        ...point, heightSource: config.mode === "2d" ? "fixed" : "uwb" };
      if (state.point) for (const axis of ["x", "z", "boardHeight"] as const) message[axis] = state.point[axis] + alpha * (point[axis] - state.point[axis]);
      state.point = message;
      publish(message);
    } catch (error) {
      state.point = null;
      publish({ type: "invalid", tagId: packet.tagId, seq: ++seq, error: (error as Error).message, ranges: packet.ranges });
    }
  };
}

export async function startBridge(config: BridgeConfig, options: {
  wsPort?: number; wsHost?: string; udpPort?: number; udpHost?: string; log?: (message: string) => void; rangesOnly?: boolean;
  /** 공유 맵(gathering, SHARED_PATH)을 연다: 처음 맵과 바뀔 때마다 부를 저장 */
  shared?: { world: World; save?: (world: World) => void };
  /** 인증서를 주면 wss://로 연다(모임 페이지를 https로 열 때. 폰 브라우저는 https 페이지에서 ws://에 붙지 못한다) */
  tls?: { cert: string | Buffer; key: string | Buffer };
  /** 다른 수신기(ws://IP:5194)의 위치를 읽기만 해서 그대로 내보낸다(그쪽 태그·앵커 설정으로 계산된 위치). 설정의 tags에 있는 태그만 */
  relay?: string;
} = {}) {
  const log = options.log ?? console.log;
  // wsHost: 기본은 이 PC만(127.0.0.1). 0.0.0.0이면 공유기의 다른 PC(플레이어)도 붙는다.
  // 페이지 출처는 이 PC(localhost) 또는 수신기에 접속한 주소와 같은 호스트(키오스크 PC의 개발 서버)만 받는다.
  const secure = options.tls ? createHttpsServer({ cert: options.tls.cert, key: options.tls.key }) : undefined;
  const server = new WebSocketServer({ ...(secure ? { server: secure } : { host: options.wsHost ?? "127.0.0.1", port: options.wsPort ?? 5194 }), maxPayload: MAX_WORLD_BYTES,
    verifyClient: ({ origin, req }: { origin: string; req: { headers: { host?: string } } }) => {
      if (!origin) return true;
      try {
        const from = new URL(origin).hostname, host = new URL(`http://${req.headers.host ?? ""}`).hostname;
        return ["127.0.0.1", "localhost", "[::1]"].includes(from) || from === host;
      } catch { return false; }
    },
  });
  // 맵 길(WORLD_PATH, lib/uwb/world-link.ts): 키오스크가 보낸 마지막 맵을 들고 있다가 다른 접속에 돌린다
  const worldClients = new Set<WebSocket>();
  type Subscriber = {
    pending: Map<string, { text: string; at: number }>;
    tag: string | null;
    peer: string;
    peakBytes: number;
    replaced: number;
    nextHeartbeat: number;
  };
  const subscribers = new Map<WebSocket, Subscriber>();
  const maxBuffered = MAX_PACKET_BYTES * 4;
  let deliveryTimer: ReturnType<typeof setInterval> | undefined;
  let lastWorld: string | undefined;
  // 공유 맵 길(SHARED_PATH, lib/shared-world.ts): 여러 사람이 맵 하나를 고친다. 서버 순서로 모두에게 돌린다
  const room = options.shared ? createSharedRoom(options.shared.world, options.shared.save) : null;
  const sharedClients = new Set<WebSocket>();
  const sendShared = (client: WebSocket, message: SharedServerMessage) => {
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify(message));
  };
  let checkTimer: ReturnType<typeof setInterval> | undefined;
  const udp = createSocket("udp4");
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(deliveryTimer);
    clearInterval(checkTimer);
    clearTimeout(relayTimer);
    relaySocket?.terminate();
    for (const client of server.clients) client.terminate();
    secure?.close();
    await Promise.all([new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => { try { udp.close(() => resolve()); } catch { resolve(); } })]);
  };
  try {
    await new Promise<void>((resolve, reject) => {
      if (secure) { secure.once("listening", resolve); secure.once("error", reject); secure.listen(options.wsPort ?? 5194, options.wsHost ?? "127.0.0.1"); }
      else { server.once("listening", resolve); server.once("error", reject); }
    });
    await new Promise<void>((resolve, reject) => {
      udp.once("error", reject);
      udp.bind(options.udpPort ?? 5195, options.udpHost ?? "127.0.0.1", resolve);
    });
  } catch (error) { await close(); throw error; }
  server.on("connection", (client, req) => {
    client.on("error", () => client.terminate());
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === SHARED_PATH) {
      if (!room) { client.close(1008, "공유 맵이 꺼져 있습니다."); return; }
      // 붙은 사람이 hello(어디까지 받았는지)를 보내면 놓친 조각만, 아니면 전체 맵을 준다. 그 전에는 조각을 돌리지 않는다
      client.on("close", () => sharedClients.delete(client));
      client.on("message", (data, binary) => {
        try {
          if (binary) throw new Error("글자 메시지만 받습니다.");
          const message = parseSharedClient(data.toString());
          if (message.type === "hello") {
            sharedClients.add(client);
            for (const item of room.resume(message) ?? [room.snapshot()]) sendShared(client, item);
            return;
          }
          if (message.type === "sync") { sharedClients.add(client); sendShared(client, room.snapshot()); return; }
          if (message.type === "mapping") { const change = room.setMapping(message.mapping); for (const other of sharedClients) sendShared(other, change); return; }
          const result = room.apply(message.op);
          if (!result.ok) { sendShared(client, result.message); log(`공유 맵 조각 거절: ${(result.message as { message: string }).message}`); return; }
          for (const other of sharedClients) for (const item of result.messages) sendShared(other, item);
        } catch (error) { log(`공유 맵 메시지 무시: ${(error as Error).message}`); sharedClients.add(client); sendShared(client, room.snapshot()); }
      });
      return;
    }
    if (url.pathname !== WORLD_PATH) {
      const id = url.searchParams.get("player");
      const tag = id !== null && config.tags.includes(id) ? id : null;
      const peer = req.socket.remoteAddress + ":" + req.socket.remotePort;
      const sub: Subscriber = { tag, peer, pending: new Map(), peakBytes: 0, replaced: 0,
        nextHeartbeat: url.searchParams.get("heartbeat") === "1" ? Date.now() + HEARTBEAT_INTERVAL_MS : Infinity };
      subscribers.set(client, sub);
      log(`${new Date().toISOString()} 위치 연결 ${peer} T${tag ?? "*"}`);
      client.once("close", (code) => {
        subscribers.delete(client);
        log(`${new Date().toISOString()} 위치 종료 ${peer} T${tag ?? "*"} code=${code} peakBufferedBytes=${sub.peakBytes} replaced=${sub.replaced}`);
      });
      // 위치 길: 받는 것만 한다(작은 패킷만)
      client.on("message", () => client.terminate());
      return;
    }
    worldClients.add(client);
    client.on("close", () => worldClients.delete(client));
    if (lastWorld) client.send(lastWorld);
    client.on("message", (data, binary) => {
      try {
        const text = data.toString();
        if (binary) throw new Error("글자 메시지만 받습니다.");
        parseWorldLink(text);
        lastWorld = text;
        for (const other of worldClients) if (other !== client && other.readyState === WebSocket.OPEN) other.send(text);
      } catch (error) { log(`맵 무시: ${(error as Error).message}`); }
    });
  });
  server.on("error", (error) => log(`WebSocket 오류: ${error.message}`));
  udp.on("error", (error) => log(`UDP 오류: ${error.message}`));
  function flush(client: WebSocket, sub: Subscriber, now: number) {
    for (const [tag, frame] of sub.pending) {
      if (client.readyState !== WebSocket.OPEN || client.bufferedAmount >= maxBuffered) break;
      sub.pending.delete(tag);
      if (now - frame.at < TRACKING_TIMEOUT_MS) client.send(frame.text);
    }
  }
  if (room) checkTimer = setInterval(() => {
    const check = room.check();
    for (const client of sharedClients) sendShared(client, check);
  }, SHARED_CHECK_MS);
  deliveryTimer = setInterval(() => {
    const now = Date.now();
    for (const [client, sub] of subscribers) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (sub.pending.size) flush(client, sub, now);
      if (now >= sub.nextHeartbeat && client.bufferedAmount < maxBuffered) {
        client.send(HEARTBEAT_FRAME);
        sub.nextHeartbeat = now + HEARTBEAT_INTERVAL_MS;
      }
    }
  }, 100);
  const recent = new Map<string, { x: number; z: number; at: number }[]>();
  const smooth = (message: BridgeMessage): BridgeMessage | null => {
    const mapping = room?.mapping();
    if (message.type !== "position" || !mapping) return message;
    try { if (!mapRoomPosition(message, mapping, 1)) return null; } catch { return message; }
    const now = Date.now();
    const list = (recent.get(message.tagId) ?? []).filter((p) => now - p.at < POSITION_STALE_MS);
    list.push({ x: message.x, z: message.z, at: now });
    if (list.length > POSITION_AVERAGE) list.shift();
    recent.set(message.tagId, list);
    return { ...message, x: list.reduce((s, p) => s + p.x, 0) / list.length, z: list.reduce((s, p) => s + p.z, 0) / list.length };
  };
  const deliver = (raw: BridgeMessage) => {
    const message = smooth(raw);
    if (!message) return;
    const text = JSON.stringify(message);
    const now = Date.now();
    for (const [client, sub] of subscribers) {
      if (client.readyState !== WebSocket.OPEN || (sub.tag !== null && sub.tag !== message.tagId)) continue;
      const bytes = client.bufferedAmount;
      sub.peakBytes = Math.max(sub.peakBytes, bytes);
      if (bytes < maxBuffered && !sub.pending.size) {
        client.send(text);
      } else {
        if (sub.pending.has(message.tagId)) sub.replaced++;
        sub.pending.set(message.tagId, { text, at: now });
        if (bytes < maxBuffered) flush(client, sub, now);
      }
    }
  };
  const receive = createProcessor(config, deliver, options.rangesOnly);
  // 중계: 다른 수신기에 구독자로 붙어 읽기만 한다. 받은 시각은 이 PC 시계로 다시 찍는다(두 PC 시계가 다를 수 있다)
  let relaySocket: WebSocket | undefined, relaySeq = 0, relayTimer: ReturnType<typeof setTimeout> | undefined;
  const connectRelay = (url: string) => {
    const socket = relaySocket = new WebSocket(url);
    socket.on("open", () => log(`중계 연결: ${url}`));
    socket.on("message", (data) => {
      try {
        const message = parseBridgeMessage(data.toString());
        if ((message.type !== "position" && message.type !== "invalid") || !config.tags.includes(message.tagId)) return;
        deliver(message.type === "position" ? { ...message, seq: ++relaySeq, receivedAt: Date.now() } : { ...message, seq: ++relaySeq });
      } catch { /* 다른 메시지 */ }
    });
    socket.on("error", () => {});
    socket.on("close", () => { if (!closed) { log(`중계 끊김: ${url} · 2초 뒤 다시 연결`); relayTimer = setTimeout(() => connectRelay(url), 2000); } });
  };
  if (options.relay) connectRelay(options.relay);
  const lastRaw = new Map<string, { seq: number; time: number }>();
  let lastWarning = -Infinity;
  udp.on("message", (buffer) => {
    try {
      if (buffer.length > MAX_PACKET_BYTES) throw new Error("UDP 패킷이 너무 큽니다.");
      const text = buffer.toString().trimEnd();
      if (!text.startsWith("AT+RANGE=")) {
        receive(parseRanges(text));
        return;
      }
      if (/[\r\n]/.test(text)) throw new Error("한 UDP 패킷에는 거리 보고 한 줄만 허용합니다.");
      const packet = parseMakerfabs(text);
      if (!packet || !config.tags.includes(packet.tagId)) return;
      if (packet.seq > 255) throw new Error("Makerfabs seq 범위 오류");
      const now = Date.now();
      const last = lastRaw.get(packet.tagId);
      if (last && now - last.time < TRACKING_TIMEOUT_MS) {
        const delta = (packet.seq - last.seq + 256) % 256;
        if (delta === 0 || delta >= 128) return;
      }
      lastRaw.set(packet.tagId, { seq: packet.seq, time: now });
      receive(packet, true, now);
    } catch (error) {
      if (Date.now() - lastWarning > 1000) { log(`입력 무시: ${(error as Error).message}`); lastWarning = Date.now(); }
    }
  });
  return { wsPort: ((secure ?? server).address() as { port: number }).port, udpPort: udp.address().port, receive, close };
}

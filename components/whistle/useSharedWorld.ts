// 공유 맵(gathering) 연결: UWB 수신기의 SHARED_PATH(lib/shared-world.ts, scripts/uwb/shared-room.ts).
//   내 편집 → 바뀐 조각만 보낸다. 서버가 돌린 조각을 차례대로 적용한다.
//   다른 사람의 조각은 onRemote(맵, 조각)로 편집기에 넣는다(편집기는 되돌리기 기록에도 같은 조각을 적용한다).
//   조각 = null 이면 맵 전체를 바꾼 것(처음·다시 붙음·거절·지문 불일치).
import { useEffect, useRef, useState } from "react";
import { uid, type World } from "@/lib/world";
import { createSharedWorld, SHARED_PATH, type SharedServerMessage, type WorldPatch } from "@/lib/shared-world";
import type { RoomMapping } from "@/lib/uwb-position";
import { useSocket } from "./useSocket";

/** 수신기 주소: ?bridge=ws://…:5194 이 없으면 이 페이지를 연 호스트의 5194 */
export function sharedBridge(page: Location = location) {
  return new URLSearchParams(page.search).get("bridge")
    || `${page.protocol === "https:" ? "wss:" : "ws:"}//${page.hostname}:5194`;
}
export function sharedWorldURL(bridge = sharedBridge()): URL | null {
  try {
    const url = new URL(SHARED_PATH, bridge);
    return ["ws:", "wss:"].includes(url.protocol) ? url : null;
  } catch { return null; }
}

/** bridge: 수신기 주소(없으면 sharedBridge()) */
export function useSharedWorld(enabled: boolean, world: World, onRemote: (world: World, patch: WorldPatch | null) => void, bridge?: string) {
  const doc = useRef<ReturnType<typeof createSharedWorld> | null>(null);
  const shown = useRef<World | null>(null);
  /** 내가 만든 조각 id(서버에서 돌아오면 화면은 이미 그 상태다) */
  const mine = useRef(new Set<string>());
  /** 받은 서버 실행(epoch). 다시 붙을 때 hello로 알려 놓친 조각만 받는다 */
  const epoch = useRef<string | undefined>(undefined);
  const [ready, setReady] = useState(false);
  const [mapping, setMapping] = useState<RoomMapping | null>(null);
  const handlers = useRef({ onRemote });
  handlers.current = { onRemote };
  const show = (patch: WorldPatch | null) => {
    shown.current = doc.current!.world;
    handlers.current.onRemote(doc.current!.world, patch);
  };
  const send = (message: object) => {
    const ws = link.socket.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };
  const link = useSocket(enabled ? sharedWorldURL(bridge ?? sharedBridge()) : undefined, (ws) => {
    ws.send(JSON.stringify(doc.current && epoch.current ? { type: "hello", epoch: epoch.current, revision: doc.current.revision } : { type: "hello" }));
  }, (data) => {
    let message: SharedServerMessage;
    try { message = JSON.parse(String(data)); } catch { return; }
    if (message.type === "snapshot") {
      doc.current ??= createSharedWorld(message.world, uid);
      epoch.current = message.epoch;
      for (const op of doc.current.reset(message.world, message.revision)) send({ type: "op", op });
      show(null);
      setMapping(message.mapping);
      setReady(true);
    } else if (message.type === "mapping") setMapping(message.mapping);
    else if (!doc.current) return;
    else if (message.type === "resumed") { for (const op of doc.current.unsent()) send({ type: "op", op }); }
    else if (message.type === "op") {
      if (!doc.current.receive(message.op, message.revision)) { send({ type: "sync" }); return; }
      if (!mine.current.delete(message.op.id)) show(message.op.patch);
    } else if (message.type === "reject") {
      mine.current.delete(message.id);
      doc.current.reject(message.id);
      show(null);
    } else if (message.type === "check" && !doc.current.check(message.revision, message.hash)) send({ type: "sync" });
  });
  // 내 편집: 화면의 맵이 내가 마지막으로 보여 준 것과 다르면 조각을 만들어 보낸다.
  // 끊겨 있으면 대기 조각으로 남았다가 다시 붙을 때(snapshot) 보낸다
  useEffect(() => {
    if (!enabled || !ready || !doc.current || world === shown.current) return;
    const op = doc.current.edit(world);
    shown.current = world;
    if (op) { mine.current.add(op.id); send({ type: "op", op }); }
  }, [enabled, ready, world]);
  /** 키오스크: 전시장 매핑을 알린다(붙어 있을 때만. 다시 붙으면 부르는 쪽이 다시 부른다) */
  const sendMapping = (next: RoomMapping) => send({ type: "mapping", mapping: next });
  return { ready, state: link.state, mapping, sendMapping };
}

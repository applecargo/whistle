// 모임 플레이어(/gathering/player/): 수신기의 공유 맵(lib/shared-world.ts)을 읽기만 한다.
//   처음에는 맵 전체와 전시장 매핑, 그 뒤로는 조각을 차례대로 받는다. 다시 붙으면 놓친 조각만 이어 받는다(useWorldLink의 공유 맵판).
import { useRef, useState } from "react";
import { uid, type World } from "../lib/world";
import { upgradeTerrain } from "../lib/terrain";
import { createSharedWorld, type SharedServerMessage } from "../lib/shared-world";
import type { RoomMapping } from "../lib/uwb-position";
import { useSocket } from "../components/whistle/useSocket";
import { sharedWorldURL } from "../components/whistle/useSharedWorld";

export function useSharedWorldLink(bridge: string | undefined, receive: (world: World) => void) {
  const doc = useRef<ReturnType<typeof createSharedWorld> | null>(null);
  const epoch = useRef<string | undefined>(undefined);
  const [mapping, setMapping] = useState<RoomMapping | null>(null);
  const [error, setError] = useState("");
  const show = () => { receive(upgradeTerrain(doc.current!.world)); setError(""); };
  const link = useSocket(bridge === undefined ? undefined : sharedWorldURL(bridge), (ws) => {
    ws.send(JSON.stringify(doc.current && epoch.current ? { type: "hello", epoch: epoch.current, revision: doc.current.revision } : { type: "hello" }));
  }, (data) => {
    let message: SharedServerMessage;
    try { message = JSON.parse(String(data)); } catch { setError("공유 맵 메시지를 읽을 수 없습니다."); return; }
    const sync = () => link.socket.current?.send(JSON.stringify({ type: "sync" }));
    if (message.type === "snapshot") {
      doc.current ??= createSharedWorld(message.world, uid);
      epoch.current = message.epoch;
      doc.current.reset(message.world, message.revision);
      setMapping(message.mapping);
      show();
    } else if (message.type === "mapping") setMapping(message.mapping);
    else if (!doc.current) return;
    else if (message.type === "op") { if (doc.current.receive(message.op, message.revision)) show(); else sync(); }
    else if (message.type === "check" && !doc.current.check(message.revision, message.hash)) sync();
  });
  // 맵은 있어도 매핑이 없으면(키오스크가 아직 안 붙음) 받은 것으로 치지 않는다
  return { state: link.state, mapping, error: error || (doc.current && !mapping ? "키오스크의 전시장 매핑을 기다리는 중" : ""), received: !!doc.current && !!mapping };
}

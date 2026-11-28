// 공유 맵 방(gathering, lib/shared-world.ts): 서버의 맵이 원본이다.
//   받은 조각을 적용하고 차례 번호를 붙인다. 맵으로 맞지 않으면(validateWorld) 거절한다.
//   지운 재료를 가리키는 사물·규칙이 남으면 서버가 정리 조각을 하나 더 만든다(모두 같은 순서로 받는다).
//   save: 바뀔 때마다 부른다(파일 저장은 부르는 쪽이 모아서 한다)
import { validateWorld, type World } from "../../lib/world.ts";
import { applyPatch, worldHash, type SharedOp, type SharedServerMessage, type WorldPatch } from "../../lib/shared-world.ts";
import type { RoomMapping } from "../../lib/uwb-position.ts";

/** 없는 재료를 가리키는 사물·규칙을 지우는 조각(없으면 null) */
function cleanup(world: World): WorldPatch | null {
  const ids = new Set(world.assets.map(asset => asset.id));
  const objects = Object.fromEntries(world.objects.filter(o => !ids.has(o.asset)).map(o => [o.id, null]));
  const rules = Object.fromEntries(world.rules.filter(r => (!ids.has(r.subject) && r.subject !== "*") ||
    (!ids.has(r.source) && r.source !== "*") || (r.action === "change" && !ids.has(r.replacement))).map(r => [r.id, null]));
  const patch: WorldPatch = {};
  if (Object.keys(objects).length) patch.objects = objects;
  if (Object.keys(rules).length) patch.rules = rules;
  return Object.keys(patch).length ? patch : null;
}

export function createSharedRoom(initial: World, save: (world: World) => void = () => {}) {
  let world = validateWorld(initial), revision = 0, cleanups = 0, mapping: RoomMapping | null = null;
  return {
    get world() { return world; },
    get revision() { return revision; },
    snapshot: (): SharedServerMessage => ({ type: "snapshot", world, revision, mapping }),
    /** 키오스크가 정한 전시장 매핑(메모리에만: 키오스크가 붙을 때마다 다시 알린다) */
    setMapping(next: RoomMapping): SharedServerMessage { mapping = next; return { type: "mapping", mapping }; },
    check: (): SharedServerMessage => ({ type: "check", revision, hash: worldHash(world) }),
    /** 적용했으면 모두에게 돌릴 메시지들, 거절했으면 보낸 사람에게 줄 거절 */
    apply(op: SharedOp): { ok: true; messages: SharedServerMessage[] } | { ok: false; message: SharedServerMessage } {
      try {
        let next = applyPatch(world, op.patch);
        const ops = [op];
        const tidy = cleanup(next);
        if (tidy) { ops.push({ id: `server-cleanup-${++cleanups}`, patch: tidy }); next = applyPatch(next, tidy); }
        validateWorld(next);
        world = next;
        const messages = ops.map((item): SharedServerMessage => ({ type: "op", op: item, revision: ++revision }));
        save(world);
        return { ok: true, messages };
      } catch (error) {
        return { ok: false, message: { type: "reject", id: op.id, message: (error as Error).message } };
      }
    },
  };
}

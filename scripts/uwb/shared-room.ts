// 공유 맵 방(gathering, lib/shared-world.ts): 서버의 맵이 원본이다.
//   받은 조각을 적용하고 차례 번호를 붙인다. 맵으로 맞지 않으면(validateWorld) 거절한다.
//   지운 재료를 가리키는 사물·규칙이 남으면 서버가 정리 조각을 하나 더 만든다(모두 같은 순서로 받는다).
//   save: 바뀔 때마다 부른다(파일 저장은 부르는 쪽이 모아서 한다)
//   최근 조각(SHARED_LOG개)을 들고 있다가 다시 붙은 사람에게 놓친 것만 준다(resume). 같은 id가 다시 오면 무시한다
import { validateWorld, type World } from "../../lib/world.ts";
import { randomUUID } from "node:crypto";
import { applyPatch, worldHash, SHARED_LOG, type SharedOp, type SharedServerMessage, type WorldPatch } from "../../lib/shared-world.ts";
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
  const epoch = randomUUID();
  const log: Extract<SharedServerMessage, { type: "op" }>[] = [];
  return {
    get world() { return world; },
    get revision() { return revision; },
    snapshot: (): SharedServerMessage => ({ type: "snapshot", world, revision, mapping, epoch }),
    /** (epoch, 받은 차례) 다음부터 놓친 조각 + 매핑 + 끝 표시. 이어 줄 수 없으면 null(전체 맵을 준다) */
    resume(from: { epoch?: string; revision?: number }): SharedServerMessage[] | null {
      const at = from.revision;
      if (from.epoch !== epoch || at === undefined || at > revision || at < revision - log.length) return null;
      return [...log.filter(item => item.revision > at), ...(mapping ? [{ type: "mapping" as const, mapping }] : []),
        { type: "resumed", revision }];
    },
    /** 키오스크가 정한 전시장 매핑(메모리에만: 키오스크가 붙을 때마다 다시 알린다) */
    setMapping(next: RoomMapping): SharedServerMessage { mapping = next; return { type: "mapping", mapping }; },
    /** 키오스크가 정한 전시장 매핑(아직 없으면 null) */
    mapping: () => mapping,
    check: (): SharedServerMessage => ({ type: "check", revision, hash: worldHash(world) }),
    /** 적용했으면 모두에게 돌릴 메시지들, 거절했으면 보낸 사람에게 줄 거절 */
    apply(op: SharedOp): { ok: true; messages: SharedServerMessage[] } | { ok: false; message: SharedServerMessage } {
      if (log.some(item => item.op.id === op.id)) return { ok: true, messages: [] }; // 다시 보낸 것: 이미 적용했다
      try {
        let next = applyPatch(world, op.patch);
        const ops = [op];
        const tidy = cleanup(next);
        if (tidy) { ops.push({ id: `server-cleanup-${++cleanups}`, patch: tidy }); next = applyPatch(next, tidy); }
        validateWorld(next);
        world = next;
        const messages = ops.map(item => ({ type: "op" as const, op: item, revision: ++revision }));
        log.push(...messages);
        if (log.length > SHARED_LOG) log.splice(0, log.length - SHARED_LOG);
        save(world);
        return { ok: true, messages };
      } catch (error) {
        return { ok: false, message: { type: "reject", id: op.id, message: (error as Error).message } };
      }
    },
  };
}

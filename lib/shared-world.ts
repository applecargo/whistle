// 공유 맵(gathering): 여러 사람이 맵 하나를 동시에 고친다. 맵 전체 대신 바뀐 조각(WorldPatch)만 주고받는다.
//
//   조각: 지형 칸(번호별) · 재료·사물·규칙(id별, null = 지움) · 그 밖의 맵 값(통째로). 크기가 바뀌면 맵 전체(world).
//   서버가 원본이다. 받은 조각에 차례 번호(revision)를 붙여 적용한 순서대로 모두에게(보낸 사람 포함) 돌린다.
//   화면의 맵 = 서버가 확정한 맵 + 아직 돌아오지 않은 내 조각. 그래서 엇갈려도 모두 서버 순서로 모인다.
//   다시 붙으면 "어디까지 받았는지"(hello)를 알리고 놓친 조각만 이어 받는다(같은 서버 실행이고 최근 기록 안일 때).
//   처음이거나, 서버를 다시 켰거나, 너무 오래 끊겼거나, 지문(worldHash)이 다르면 전체 맵을 받는다.
import type { Asset, Placed, Rule, World } from "./world.ts";
import type { Terrain, Tile } from "./terrain.ts";
import type { RoomMapping } from "./uwb-position.ts";
import { validMapping } from "./uwb/world-link.ts";

type Keyed<T> = Record<string, T | null>;
type Fields = Omit<World, "assets" | "objects" | "rules" | "terrain">;
export type WorldPatch = {
  /** 맵 전체를 바꾼다(크기·지형 유무가 바뀔 때) */
  world?: World;
  fields?: Partial<Fields>;
  /** 지형에서 칸 말고 나머지(seed, patterns …) */
  terrain?: Omit<Terrain, "tiles">;
  tiles?: Record<number, Tile>;
  assets?: Keyed<Asset>;
  objects?: Keyed<Placed>;
  rules?: Keyed<Rule>;
};
export type SharedOp = { id: string; patch: WorldPatch };

/** UWB 수신기(scripts/uwb/bridge.ts)의 공유 맵 길 */
export const SHARED_PATH = "/shared";
/** 몇 초마다 서버가 차례 번호와 지문을 보낸다 */
export const SHARED_CHECK_MS = 3000;
/** 서버가 이어 주기 위해 들고 있는 최근 조각 수 */
export const SHARED_LOG = 1000;
/** 서버 → 사람: 전체 맵(+ 전시장 매핑) · 이어 받기 끝 · 차례대로 적용할 조각 · 거절(내 조각을 버린다) · 점검 · 매핑 바뀜
 *  epoch: 서버 실행마다 다른 값(다시 켜면 차례 번호가 새로 시작하니 이어 받을 수 없다)
 *  전시장 매핑(현실 m → 격자)은 키오스크(/gathering/kiosk/)가 정해 알리고, 플레이어(/gathering/player/)가 쓴다 */
export type SharedServerMessage =
  | { type: "snapshot"; world: World; revision: number; mapping: RoomMapping | null; epoch: string }
  | { type: "resumed"; revision: number }
  | { type: "mapping"; mapping: RoomMapping }
  | { type: "op"; op: SharedOp; revision: number }
  | { type: "reject"; id: string; message: string }
  | { type: "check"; revision: number; hash: string };
/** 사람 → 서버: 붙자마자 어디까지 받았는지(처음이면 빈 hello) · 내 조각 · 전체 맵 다시 달라 · 전시장 매핑(키오스크) */
export type SharedClientMessage = { type: "hello"; epoch?: string; revision?: number } | { type: "op"; op: SharedOp } | { type: "sync" }
  | { type: "mapping"; mapping: RoomMapping };

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** 사람이 보낸 메시지의 모양만 본다. 내용(맵으로서 맞는지)은 서버가 적용한 뒤 validateWorld로 본다 */
export function parseSharedClient(text: string): SharedClientMessage {
  const value: unknown = JSON.parse(text);
  if (record(value) && value.type === "sync") return { type: "sync" };
  if (record(value) && value.type === "hello") {
    const { epoch, revision } = value;
    if (typeof epoch === "string" && epoch.length <= 80 && Number.isInteger(revision) && (revision as number) >= 0)
      return { type: "hello", epoch, revision: revision as number };
    return { type: "hello" };
  }
  if (record(value) && value.type === "mapping") {
    if (!validMapping(value.mapping)) throw new Error("전시장 매핑 형식 오류");
    return { type: "mapping", mapping: value.mapping };
  }
  if (!record(value) || value.type !== "op" || !record(value.op)) throw new Error("공유 맵 메시지 형식 오류");
  const { id, patch } = value.op;
  if (typeof id !== "string" || !id || id.length > 80 || !record(patch)) throw new Error("공유 맵 조각 형식 오류");
  const keyed = (key: string) => patch[key] === undefined || (record(patch[key]) &&
    Object.values(patch[key] as object).every(item => item === null || record(item)));
  if (!["assets", "objects", "rules", "tiles"].every(keyed) || (patch.world !== undefined && !record(patch.world)) ||
    (patch.fields !== undefined && !record(patch.fields)) || (patch.terrain !== undefined && !record(patch.terrain)) ||
    Object.keys(patch).some(key => !["world", "fields", "terrain", "tiles", "assets", "objects", "rules"].includes(key)))
    throw new Error("공유 맵 조각 형식 오류");
  return { type: "op", op: { id, patch: patch as WorldPatch } };
}

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const isEmpty = (patch: WorldPatch) => Object.keys(patch).length === 0;

function diffKeyed<T extends { id: string }>(before: T[], after: T[]): Keyed<T> | undefined {
  const out: Keyed<T> = {}, old = new Map(before.map(item => [item.id, item]));
  for (const item of after) if (!same(old.get(item.id), item)) out[item.id] = item;
  for (const id of old.keys()) if (!after.some(item => item.id === id)) out[id] = null;
  return Object.keys(out).length ? out : undefined;
}

/** before → after 로 가는 조각. 같으면 null */
export function diffWorld(before: World, after: World): WorldPatch | null {
  if (before.size !== after.size || !before.terrain !== !after.terrain ||
    before.terrain?.tiles.length !== after.terrain?.tiles.length) return { world: after };
  const patch: WorldPatch = {};
  const { assets: _a, objects: _o, rules: _r, terrain: _t, ...afterFields } = after;
  const { assets: _b, objects: _p, rules: _q, terrain: _u, ...beforeFields } = before;
  const fields: Partial<Fields> = {};
  for (const key of new Set([...Object.keys(beforeFields), ...Object.keys(afterFields)]) as Set<keyof Fields>)
    if (!same(beforeFields[key], afterFields[key])) (fields as Record<string, unknown>)[key] = afterFields[key] ?? null;
  if (Object.keys(fields).length) patch.fields = fields;
  if (before.terrain && after.terrain) {
    const { tiles: beforeTiles, ...beforeRest } = before.terrain, { tiles: afterTiles, ...afterRest } = after.terrain;
    if (!same(beforeRest, afterRest)) patch.terrain = afterRest;
    const tiles: Record<number, Tile> = {};
    afterTiles.forEach((tile, i) => { if (!same(beforeTiles[i], tile)) tiles[i] = tile; });
    if (Object.keys(tiles).length) patch.tiles = tiles;
  }
  const assets = diffKeyed(before.assets, after.assets), objects = diffKeyed(before.objects, after.objects),
    rules = diffKeyed(before.rules, after.rules);
  if (assets) patch.assets = assets;
  if (objects) patch.objects = objects;
  if (rules) patch.rules = rules;
  return isEmpty(patch) ? null : patch;
}

/** 있는 것은 제자리에서 바꾸고, 새것은 끝에 붙이고, null은 뺀다 */
function applyKeyed<T extends { id: string }>(list: T[], changes?: Keyed<T>): T[] {
  if (!changes) return list;
  const out = list.filter(item => changes[item.id] !== null).map(item => changes[item.id] ?? item);
  for (const [id, item] of Object.entries(changes)) if (item && !list.some(old => old.id === id)) out.push(item);
  return out;
}

/** 조각을 적용한 새 맵(입력은 바꾸지 않는다). 칸 번호가 맵 밖이면 버린다 */
export function applyPatch(world: World, patch: WorldPatch): World {
  if (patch.world) return patch.world;
  const next: World = { ...world };
  for (const [key, value] of Object.entries(patch.fields ?? {}))
    if (value === null) delete (next as Record<string, unknown>)[key];
    else (next as Record<string, unknown>)[key] = value;
  if (next.terrain && (patch.terrain || patch.tiles)) {
    const tiles = patch.tiles ? [...next.terrain.tiles] : next.terrain.tiles;
    for (const [index, tile] of Object.entries(patch.tiles ?? {}))
      if (Number(index) >= 0 && Number(index) < tiles.length) tiles[Number(index)] = tile;
    next.terrain = { ...(patch.terrain ?? next.terrain), tiles };
  }
  next.assets = applyKeyed(world.assets, patch.assets);
  next.objects = applyKeyed(world.objects, patch.objects);
  next.rules = applyKeyed(world.rules, patch.rules);
  return next;
}

/** 키 순서와 상관없는 맵 지문. 소리·이미지 데이터는 길이와 끝부분만 넣는다(가볍게) */
export function worldHash(world: World): string {
  let hash = 0x811c9dc5;
  const add = (text: string) => {
    for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193); }
  };
  const walk = (value: unknown): void => {
    if (typeof value === "string") add(value.startsWith("data:") ? `data:${value.length}:${value.slice(-32)}` : JSON.stringify(value));
    else if (Array.isArray(value)) { add("["); value.forEach(item => { walk(item); add(","); }); add("]"); }
    else if (value && typeof value === "object") {
      add("{");
      for (const key of Object.keys(value).sort()) {
        const item = (value as Record<string, unknown>)[key];
        if (item !== undefined) { add(JSON.stringify(key)); add(":"); walk(item); add(","); }
      }
      add("}");
    } else add(String(value));
  };
  walk(world);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/**
 * 한 사람(브라우저)의 공유 맵 상태. 화면에는 world(확정 + 내 대기 조각)를 쓴다.
 *   edit(next): 내가 고친 맵 → 보낼 조각(없으면 null)
 *   receive(op, revision): 서버가 돌린 조각. 차례가 비면 false(전체 맵을 다시 받아야 한다)
 *   reset(world, revision): 전체 맵을 받았다. 아직 돌아오지 않은 내 조각을 돌려준다(다시 보낸다)
 *   reject(id): 서버가 거절한 내 조각을 버린다
 *   check(revision, hash): 서버 지문과 비교. 다르면 false
 */
export function createSharedWorld(initial: World, createId: () => string) {
  let confirmed = initial, revision = 0, pending: SharedOp[] = [], view = initial;
  const refresh = () => { view = pending.reduce((world, op) => applyPatch(world, op.patch), confirmed); };
  return {
    get world() { return view; },
    get revision() { return revision; },
    get pending() { return pending.length; },
    /** 아직 서버에서 돌아오지 않은 내 조각(이어 받은 뒤 다시 보낸다) */
    unsent: () => [...pending],
    edit(next: World): SharedOp | null {
      const patch = diffWorld(view, next);
      if (!patch) return null;
      const op = { id: createId(), patch };
      pending.push(op);
      view = applyPatch(view, patch);
      return op;
    },
    receive(op: SharedOp, at: number) {
      if (at !== revision + 1) return false;
      confirmed = applyPatch(confirmed, op.patch);
      revision = at;
      pending = pending.filter(mine => mine.id !== op.id);
      refresh();
      return true;
    },
    reject(id: string) {
      pending = pending.filter(mine => mine.id !== id);
      refresh();
    },
    reset(world: World, at: number) {
      confirmed = world; revision = at;
      refresh();
      return [...pending];
    },
    check(at: number, hash: string) {
      return at !== revision || worldHash(confirmed) === hash;
    },
  };
}

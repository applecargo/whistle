import test from "node:test";
import assert from "node:assert/strict";
import { createTerrainWorld } from "../lib/create-world.ts";
import { validateWorld, type World } from "../lib/world.ts";
import { applyPatch, createSharedWorld, diffWorld, worldHash, type SharedOp } from "../lib/shared-world.ts";

const clone = (world: World): World => structuredClone(world);
let next = 0;
const ids = () => `op${next++}`;

/** 서버 흉내: 받은 순서대로 적용하고 차례 번호를 붙여 모두에게 돌린다 */
function server(initial: World) {
  let world = initial, revision = 0;
  const log: { op: SharedOp; at: number }[] = [];
  return {
    get world() { return world; },
    get revision() { return revision; },
    log,
    send(op: SharedOp) { world = applyPatch(world, op.patch); log.push({ op, at: ++revision }); },
  };
}

function edited(world: World) {
  const after = clone(world);
  after.terrain!.tiles[3] = { ...after.terrain!.tiles[3], height: after.terrain!.tiles[3].height + 1, surface: "rough" };
  after.objects.push({ id: "new-object", asset: after.assets[0].id, x: 2, z: 3, rotation: 0, scale: 1 });
  after.assets[0] = { ...after.assets[0], name: "바뀐 이름" }; // 앱은 재료를 제자리에서 고친다
  after.weather = "rain";
  delete after.timeOfDay;
  after.terrain!.patterns = { ...after.terrain!.patterns, bridge: !after.terrain!.patterns.bridge };
  return after;
}

test("a patch carries only what changed and rebuilds the same world", () => {
  const before = createTerrainWorld(7), after = edited(before);
  const patch = diffWorld(before, after)!;
  assert.deepEqual(Object.keys(patch.tiles!), ["3"]);
  assert.equal(patch.world, undefined);
  assert.equal(Object.keys(patch.objects!).length, 1);
  assert.equal(worldHash(applyPatch(before, patch)), worldHash(after));
  assert.equal(diffWorld(after, clone(after)), null);
  assert.doesNotThrow(() => validateWorld(applyPatch(before, patch)));
});

test("removing a thing and changing the map size", () => {
  const before = createTerrainWorld(8);
  before.objects.push({ id: "gone", asset: before.assets[0].id, x: 1, z: 1, rotation: 0, scale: 1 });
  const after = clone(before), gone = after.objects.pop()!;
  assert.equal(diffWorld(before, after)!.objects![gone.id], null);
  assert.equal(applyPatch(before, diffWorld(before, after)!).objects.some(o => o.id === gone.id), false);
  const bigger = createTerrainWorld(9);
  bigger.size = before.size + 2;
  assert.equal(diffWorld(before, bigger)!.world, bigger, "크기가 바뀌면 맵 전체");
});

test("the hash ignores key order and media bodies, but sees every edit", () => {
  const world = createTerrainWorld(10);
  const reordered = Object.fromEntries(Object.entries(world).reverse()) as World;
  assert.equal(worldHash(reordered), worldHash(world));
  assert.notEqual(worldHash(edited(world)), worldHash(world));
  const sound = clone(world);
  sound.assets[0] = { ...sound.assets[0], sound: { data: "data:audio/wav;base64," + "A".repeat(4000), duration: 1, volume: 1, mode: "loop" } };
  const other = clone(sound);
  other.assets[0].sound!.data = "data:audio/wav;base64," + "B".repeat(4000);
  assert.notEqual(worldHash(other), worldHash(sound), "데이터 끝이 다르면 다르다");
});

test("people editing at once end up with the same map, in the server's order", () => {
  const initial = createTerrainWorld(11), hub = server(initial);
  const a = createSharedWorld(clone(initial), ids), b = createSharedWorld(clone(initial), ids);
  // 서로 다른 칸과 같은 칸을 거의 동시에(서로의 조각을 받기 전에) 고친다
  const editA = clone(a.world); editA.terrain!.tiles[0].surface = "rough"; editA.terrain!.tiles[5].surface = "soft"; editA.weather = "snow";
  const editB = clone(b.world); editB.terrain!.tiles[1].surface = "slick"; editB.terrain!.tiles[5].surface = "plain"; editB.weather = "rain";
  const opA = a.edit(editA)!, opB = b.edit(editB)!;
  assert.equal(a.world.weather, "snow", "내 수정은 바로 보인다");
  hub.send(opB); hub.send(opA); // 서버에는 B가 먼저 닿았다
  for (const client of [a, b]) for (const { op, at } of hub.log) assert.equal(client.receive(op, at), true);
  for (const client of [a, b]) {
    assert.equal(client.pending, 0);
    assert.equal(worldHash(client.world), worldHash(hub.world));
    assert.equal(client.check(hub.revision, worldHash(hub.world)), true);
  }
  assert.equal(a.world.terrain!.tiles[0].surface, "rough");
  assert.equal(a.world.terrain!.tiles[1].surface, "slick");
  assert.equal(a.world.terrain!.tiles[5].surface, "soft", "같은 칸은 서버에 나중에 닿은 것");
  assert.equal(a.world.weather, "snow");
});

test("a placed sound whose material was deleted meanwhile is still merged in server order", () => {
  const initial = createTerrainWorld(12), hub = server(initial);
  const a = createSharedWorld(clone(initial), ids), b = createSharedWorld(clone(initial), ids);
  const material = initial.assets[0].id;
  const remove = clone(a.world); remove.assets = remove.assets.filter(asset => asset.id !== material);
  remove.objects = remove.objects.filter(o => o.asset !== material);
  const place = clone(b.world); place.objects.push({ id: "late", asset: material, x: 1, z: 1, rotation: 0, scale: 1 });
  hub.send(a.edit(remove)!); hub.send(b.edit(place)!);
  for (const client of [a, b]) for (const { op, at } of hub.log) client.receive(op, at);
  assert.equal(worldHash(a.world), worldHash(b.world));
  // 남은 사물이 없는 재료를 가리키는 것은 서버가 검사하며 정리한다(2단계). 여기서는 모두 같은 결과인지만 본다
  assert.equal(a.world.objects.some(o => o.id === "late"), true);
});

test("a missed message is noticed, and a reconnect resends what the server never got", () => {
  const initial = createTerrainWorld(13), hub = server(initial);
  const a = createSharedWorld(clone(initial), ids), b = createSharedWorld(clone(initial), ids);
  const first = clone(b.world); first.title = "하나"; hub.send(b.edit(first)!);
  const second = clone(b.world); second.description = "둘"; hub.send(b.edit(second)!);
  assert.equal(a.receive(hub.log[1].op, hub.log[1].at), false, "1번을 놓치고 2번이 오면 차례가 빈다");
  // A가 끊긴 동안 고친 것: 서버에 닿지 않았다
  const offline = clone(a.world); offline.weather = "cloud";
  const lost = a.edit(offline)!;
  const resend = a.reset(clone(hub.world), hub.revision);
  assert.deepEqual(resend.map(op => op.id), [lost.id]);
  assert.equal(a.world.title, "하나");
  assert.equal(a.world.weather, "cloud", "다시 보낼 때까지 내 화면에는 남아 있다");
  for (const op of resend) hub.send(op);
  for (const { op, at } of hub.log.slice(a.revision)) assert.equal(a.receive(op, at), true);
  for (const { op, at } of hub.log) b.receive(op, at);
  assert.equal(worldHash(a.world), worldHash(hub.world));
  assert.equal(worldHash(b.world), worldHash(hub.world));
});

test("a client whose copy drifted is caught by the hash check", () => {
  const initial = createTerrainWorld(14), client = createSharedWorld(clone(initial), ids);
  const drifted = clone(initial); drifted.title = "다른 맵";
  client.reset(drifted, 0);
  assert.equal(client.check(0, worldHash(initial)), false);
  client.reset(clone(initial), 0);
  assert.equal(client.check(0, worldHash(initial)), true);
});

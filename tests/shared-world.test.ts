import test from "node:test";
import assert from "node:assert/strict";
import { createTerrainWorld } from "../lib/create-world.ts";
import { validateWorld, type World } from "../lib/world.ts";
import { readFile } from "node:fs/promises";
import { WebSocket } from "ws";
import { applyPatch, createSharedWorld, diffWorld, worldHash, SHARED_CHECK_MS, SHARED_LOG, SHARED_PATH, type SharedOp, type SharedServerMessage } from "../lib/shared-world.ts";
import { createSharedRoom } from "../scripts/uwb/shared-room.ts";
import { startBridge } from "../scripts/uwb/bridge.ts";
import { parseConfig } from "../lib/uwb/solver.ts";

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

// --- 서버: 공유 맵 방(scripts/uwb/shared-room.ts)과 수신기의 공유 맵 길 ---

test("the room numbers what it applies, refuses what is not a map, and tidies things left without their material", () => {
  const initial = createTerrainWorld(15);
  initial.objects.push({ id: "uses-first", asset: initial.assets[0].id, x: 1, z: 1, rotation: 0, scale: 1 });
  const saved: World[] = [], room = createSharedRoom(initial, world => saved.push(world));
  const titled = clone(room.world); titled.title = "모두의 맵";
  const ok = room.apply({ id: "a", patch: diffWorld(room.world, titled)! });
  assert.ok(ok.ok);
  assert.deepEqual(ok.messages.map(m => m.type === "op" && [m.op.id, m.revision]), [["a", 1]]);
  const broken = room.apply({ id: "b", patch: { tiles: { 0: { height: 0, surface: "lava" as never } } } });
  assert.equal(broken.ok, false);
  assert.deepEqual(!broken.ok && broken.message, { type: "reject", id: "b", message: (broken as { message: { message: string } }).message.message });
  assert.equal(room.revision, 1, "거절한 것은 차례를 쓰지 않는다");
  const removed = clone(room.world); removed.assets = removed.assets.filter(asset => asset.id !== initial.assets[0].id);
  const tidy = room.apply({ id: "c", patch: { assets: diffWorld(room.world, removed)!.assets } });
  assert.ok(tidy.ok);
  assert.deepEqual(tidy.messages.map(m => m.type === "op" && m.revision), [2, 3], "지운 조각 + 서버의 정리 조각");
  assert.equal(room.world.objects.some(o => o.id === "uses-first"), false);
  assert.doesNotThrow(() => validateWorld(room.world));
  assert.equal(saved.length, 2);
  assert.equal(saved.at(-1), room.world);
});

test("the bridge's shared path: snapshot on join, everyone gets ops in server order, refusals go back to the sender", async (t) => {
  const config = parseConfig(JSON.parse(await readFile(new URL("../config/uwb.example.json", import.meta.url), "utf8")));
  const saved: World[] = [];
  const bridge = await startBridge(config, { wsPort: 0, udpPort: 0, log: () => {}, shared: { world: createTerrainWorld(16), save: w => saved.push(w) } });
  t.after(() => bridge.close());
  const join = async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${bridge.wsPort}${SHARED_PATH}`);
    t.after(() => socket.terminate());
    socket.on("open", () => socket.send(JSON.stringify({ type: "hello" })));
    const inbox: SharedServerMessage[] = [];
    socket.on("message", data => inbox.push(JSON.parse(data.toString())));
    const until = async (find: (m: SharedServerMessage) => boolean, ms = 3000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { const hit = inbox.find(find); if (hit) return hit; await new Promise(r => setTimeout(r, 20)); }
      throw new Error("메시지가 오지 않았습니다");
    };
    const snapshot = await until(m => m.type === "snapshot") as Extract<SharedServerMessage, { type: "snapshot" }>;
    return { socket, inbox, until, doc: createSharedWorld(snapshot.world, ids), snapshot };
  };
  const a = await join(), b = await join();
  a.doc.reset(a.snapshot.world, a.snapshot.revision); b.doc.reset(b.snapshot.world, b.snapshot.revision);
  const edit = clone(a.doc.world); edit.title = "같이 만든 맵"; edit.terrain!.tiles[2].surface = "soft";
  const op = a.doc.edit(edit)!;
  a.socket.send(JSON.stringify({ type: "op", op }));
  for (const who of [a, b]) {
    const message = await who.until(m => m.type === "op" && m.op.id === op.id) as Extract<SharedServerMessage, { type: "op" }>;
    assert.equal(message.revision, 1);
    assert.equal(who.doc.receive(message.op, message.revision), true);
    assert.equal(who.doc.world.title, "같이 만든 맵");
  }
  assert.equal(a.doc.pending, 0);
  b.socket.send(JSON.stringify({ type: "op", op: { id: "bad", patch: { fields: { size: -1 } } } }));
  await b.until(m => m.type === "reject" && m.id === "bad");
  await new Promise(r => setTimeout(r, 50));
  assert.equal(a.inbox.some(m => m.type === "reject"), false, "거절은 보낸 사람에게만");
  b.socket.send("not json");
  assert.equal((await b.until(m => m.type === "snapshot" && m.revision === 1)).type, "snapshot", "읽지 못하면 전체 맵을 다시 준다");
  const late = await join();
  assert.equal(late.snapshot.revision, 1);
  assert.equal(late.snapshot.world.title, "같이 만든 맵");
  const check = await late.until(m => m.type === "check", SHARED_CHECK_MS + 1000) as Extract<SharedServerMessage, { type: "check" }>;
  assert.equal(check.hash, worldHash(a.doc.world));
  assert.equal(saved.at(-1)!.title, "같이 만든 맵");
});

test("the shared path is closed unless the bridge was started with a shared map", async (t) => {
  const config = parseConfig(JSON.parse(await readFile(new URL("../config/uwb.example.json", import.meta.url), "utf8")));
  const bridge = await startBridge(config, { wsPort: 0, udpPort: 0, log: () => {} });
  t.after(() => bridge.close());
  const socket = new WebSocket(`ws://127.0.0.1:${bridge.wsPort}${SHARED_PATH}`);
  const [code] = await new Promise<[number]>(resolve => socket.on("close", code => resolve([code])));
  assert.equal(code, 1008);
});

test("a reconnect with the same server run only gets the ops it missed; another run or a too-old revision gets the whole map", () => {
  const room = createSharedRoom(createTerrainWorld(17));
  const snap = room.snapshot() as Extract<SharedServerMessage, { type: "snapshot" }>;
  assert.equal(room.resume({ epoch: snap.epoch, revision: 0 })!.at(-1)!.type, "resumed", "기록은 비어 있게 시작해도 이어 줄 수 있다");
  const edit = (title: string) => { const next = clone(room.world); next.title = title; return { id: title, patch: diffWorld(room.world, next)! }; };
  for (const title of ["하나", "둘", "셋"]) assert.ok(room.apply(edit(title)).ok);
  const missed = room.resume({ epoch: snap.epoch, revision: 1 })!;
  assert.deepEqual(missed.map(m => m.type === "op" ? m.revision : m.type), [2, 3, "resumed"]);
  assert.equal(room.resume({ epoch: "다른 실행", revision: 1 }), null);
  assert.equal(room.resume({ revision: 1 }), null);
  assert.equal(room.resume({ epoch: snap.epoch, revision: 9 }), null, "서버보다 앞선 차례");
  const again = room.apply(edit("둘"));
  assert.ok(again.ok && again.messages.length === 0, "다시 보낸 같은 조각은 한 번만");
  assert.equal(room.revision, 3);
  // 기록 한도를 넘기면 오래된 차례에서는 이어 줄 수 없다
  for (let i = 0; i < SHARED_LOG; i++) room.apply(edit(`n${i}`));
  assert.equal(room.resume({ epoch: snap.epoch, revision: 1 }), null);
  assert.ok(room.resume({ epoch: snap.epoch, revision: room.revision - 5 }));
});

test("the bridge resumes a dropped client with only the missed ops, and its unsent edit goes through after that", async (t) => {
  const config = parseConfig(JSON.parse(await readFile(new URL("../config/uwb.example.json", import.meta.url), "utf8")));
  const bridge = await startBridge(config, { wsPort: 0, udpPort: 0, log: () => {}, shared: { world: createTerrainWorld(18) } });
  t.after(() => bridge.close());
  const connect = (hello: object) => {
    const socket = new WebSocket(`ws://127.0.0.1:${bridge.wsPort}${SHARED_PATH}`);
    t.after(() => socket.terminate());
    const inbox: SharedServerMessage[] = [];
    socket.on("open", () => socket.send(JSON.stringify(hello)));
    socket.on("message", data => inbox.push(JSON.parse(data.toString())));
    const until = async (find: (m: SharedServerMessage) => boolean) => {
      for (const end = Date.now() + 3000; Date.now() < end; await new Promise(r => setTimeout(r, 20))) { const hit = inbox.find(find); if (hit) return hit; }
      throw new Error("메시지가 오지 않았습니다");
    };
    return { socket, inbox, until };
  };
  const other = connect({ type: "hello" });
  const first = connect({ type: "hello" });
  const snap = await first.until(m => m.type === "snapshot") as Extract<SharedServerMessage, { type: "snapshot" }>;
  await other.until(m => m.type === "snapshot");
  const doc = createSharedWorld(snap.world, ids);
  doc.reset(snap.world, snap.revision);
  first.socket.terminate();
  // 끊긴 동안: 다른 사람이 고치고, 나도 고친다(내 것은 아직 못 보냈다)
  const theirs = clone(snap.world); theirs.description = "다른 사람";
  other.socket.send(JSON.stringify({ type: "op", op: { id: "theirs", patch: diffWorld(snap.world, theirs)! } }));
  await other.until(m => m.type === "op");
  const mine = clone(doc.world); mine.weather = "snow";
  doc.edit(mine);
  const back = connect({ type: "hello", epoch: snap.epoch, revision: doc.revision });
  await back.until(m => m.type === "resumed");
  assert.equal(back.inbox.some(m => m.type === "snapshot"), false, "맵 전체를 다시 받지 않는다");
  for (const m of back.inbox) if (m.type === "op") doc.receive(m.op, m.revision);
  for (const op of doc.unsent()) back.socket.send(JSON.stringify({ type: "op", op }));
  const confirmed = await back.until(m => m.type === "op" && m.revision === 2) as Extract<SharedServerMessage, { type: "op" }>;
  doc.receive(confirmed.op, confirmed.revision);
  assert.equal(doc.pending, 0);
  assert.equal(doc.world.description, "다른 사람");
  assert.equal(doc.world.weather, "snow");
  const check = await back.until(m => m.type === "check") as Extract<SharedServerMessage, { type: "check" }>;
  assert.equal(doc.check(check.revision, check.hash), true);
  const stale = connect({ type: "hello", epoch: "지난 실행", revision: 1 });
  await stale.until(m => m.type === "snapshot");
});

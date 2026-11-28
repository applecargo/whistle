// 모임(gathering): 두 사람이 수신기의 공유 맵 하나를 동시에 고친다. 한쪽의 칠하기가 다른 쪽에 보이고,
// 되돌려도 남의 칸은 남고, 올린 소리가 다른 쪽에 생기고, 다시 열어도 서버의 맵이 남는다. 멀티플레이 버튼은 없다.
import { test, expect, chromium, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

function wav(seconds = 0.5) {
  const rate = 44100, count = Math.floor(rate * seconds), bytes = Buffer.alloc(44 + count * 2);
  bytes.write("RIFF"); bytes.writeUInt32LE(36 + count * 2, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) bytes.writeInt16LE(Math.round(Math.sin(i / rate * Math.PI * 880) * 8000), 44 + i * 2);
  return bytes;
}
const WS_PORT = 5394, UDP_PORT = 5395;
const bridgeUrl = `ws://127.0.0.1:${WS_PORT}`;
test.setTimeout(180_000);

test("two people edit one shared map, see each other's edits at once, and the map survives a reload", async ({ browser, baseURL }) => {
  const file = join(await mkdtemp(join(tmpdir(), "whistle-gathering-")), "world.json");
  const bridge = spawn(process.execPath, ["--experimental-strip-types", "scripts/uwb-bridge.ts",
    "--ws-port", String(WS_PORT), "--udp-port", String(UDP_PORT), "--shared", file], { stdio: "pipe" });
  try {
    await new Promise<void>((resolve, reject) => {
      bridge.stdout.on("data", (d) => { if (String(d).includes("UWB →")) resolve(); });
      bridge.on("exit", (code) => reject(new Error(`bridge exited ${code}`)));
    });
    const open = async () => {
      const page = await (await browser.newContext()).newPage();
      await page.goto(`${baseURL}gathering/?bridge=${encodeURIComponent(bridgeUrl)}`);
      await expect(page.locator("main.studio")).toHaveAttribute("data-shared-world", "connected", { timeout: 60_000 });
      return page;
    };
    const a = await open(), b = await open();
    await expect(a.getByRole("button", { name: "사운드 만들기" })).toBeVisible();
    await expect(a.getByRole("button", { name: "멀티플레이" })).toHaveCount(0);
    for (const name of ["다시 시작", "불러오기"]) await expect(a.getByRole("button", { name, exact: true })).toHaveCount(0);

    const surfaceOf = (page: Page, cell: number) => page.locator(`[data-cell="${cell}"]`).getAttribute("class");
    const cells = [] as number[];
    for (let cell = 13; cells.length < 2 && cell < 130; cell++)
      if (!/surface-rough/.test(await surfaceOf(a, cell) ?? "") && /tile-ground/.test(await surfaceOf(a, cell) ?? "")) cells.push(cell);
    const [first, second] = cells;
    // 둘이 거의 동시에 다른 칸을 칠한다
    for (const page of [a, b]) await page.getByRole("button", { name: "거침", exact: true }).click();
    await Promise.all([a.locator(`[data-cell="${first}"]`).click(), b.locator(`[data-cell="${second}"]`).click()]);
    for (const page of [a, b]) for (const cell of [first, second])
      await expect(page.locator(`[data-cell="${cell}"]`)).toHaveClass(/surface-rough/, { timeout: 10_000 });

    // 한쪽이 되돌려도 다른 사람의 칸은 남는다
    await a.getByRole("button", { name: "되돌리기", exact: true }).click();
    await expect(a.locator(`[data-cell="${first}"]`)).not.toHaveClass(/surface-rough/);
    await expect(b.locator(`[data-cell="${first}"]`)).not.toHaveClass(/surface-rough/, { timeout: 10_000 });
    for (const page of [a, b]) await expect(page.locator(`[data-cell="${second}"]`)).toHaveClass(/surface-rough/);

    // 소리 업로드: 한쪽이 올린 소리가 다른 쪽 재료에 생긴다(들리는 거리도 같이)
    await a.getByRole("button", { name: "사운드 만들기" }).click();
    const chooser = a.waitForEvent("filechooser");
    await a.getByRole("button", { name: "사운드 불러오기", exact: true }).click();
    await (await chooser).setFiles({ name: "목소리.wav", mimeType: "audio/wav", buffer: wav(0.5) });
    await a.getByRole("slider", { name: "들리는 거리", exact: true }).fill("4");
    await expect(a.getByRole("button", { name: "저장", exact: true })).toBeEnabled({ timeout: 30_000 });
    await a.getByRole("button", { name: "저장", exact: true }).click();
    await expect(b.getByRole("button", { name: "배치: 1", exact: true })).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => JSON.parse(await readFile(file, "utf8")).assets.find((asset: { sound?: { radius: number } }) => asset.sound)?.sound.radius,
      { timeout: 5000 }).toBe(4);

    await b.reload();
    await expect(b.locator("main.studio")).toHaveAttribute("data-shared-world", "connected", { timeout: 60_000 });
    await expect(b.locator(`[data-cell="${second}"]`)).toHaveClass(/surface-rough/);
    await expect.poll(async () => JSON.parse(await readFile(file, "utf8")).terrain.tiles[second].surface, { timeout: 5000 }).toBe("rough");
  } finally { bridge.kill("SIGINT"); }
});

test("the gathering kiosk shows the tags and shares its room mapping; a gathering player gets map + mapping from the shared map and starts audio", async ({ baseURL }) => {
  const file = join(await mkdtemp(join(tmpdir(), "whistle-gathering-")), "world.json");
  const bridge = spawn(process.execPath, ["--experimental-strip-types", "scripts/uwb-bridge.ts", "--simulate",
    "--ws-port", String(WS_PORT), "--udp-port", String(UDP_PORT), "--shared", file], { stdio: "pipe" });
  const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required", "--mute-audio"] });
  try {
    await new Promise<void>((resolve, reject) => {
      bridge.stdout.on("data", (d) => { if (String(d).includes("UWB →")) resolve(); });
      bridge.on("exit", (code) => reject(new Error(`bridge exited ${code}`)));
    });
    const player = await browser.newPage();
    await player.goto(`${baseURL}gathering/player/?tag=1&bridge=${encodeURIComponent(bridgeUrl)}`);
    await expect(player.locator("#player-world")).toContainText("매핑을 기다리는 중", { timeout: 60_000 });

    const kiosk = await browser.newPage();
    await kiosk.addInitScript((bridge) => localStorage.setItem("whistle.kiosk.v1",
      JSON.stringify({ bridge, mapping: { originX: 0, originZ: 0, width: 6, depth: 6, rotation: 0 } })), bridgeUrl);
    await kiosk.goto(`${baseURL}gathering/kiosk/`);
    await expect(kiosk.locator("main.studio")).toHaveAttribute("data-shared-world", "connected", { timeout: 60_000 });
    await expect(kiosk.locator("[data-kiosk-world]")).toHaveAttribute("data-kiosk-world", "connected");
    await expect(kiosk.getByRole("button", { name: "사운드 만들기" })).toBeVisible();
    await expect(kiosk.getByRole("button", { name: "들어가기" })).toHaveCount(0);
    for (const name of ["다시 시작", "불러오기"]) await expect(kiosk.getByRole("button", { name, exact: true })).toBeVisible();
    for (const tag of ["0", "1", "2", "3"]) await expect(kiosk.locator(`[data-kiosk-player="${tag}"]`)).toBeVisible({ timeout: 10_000 });

    await expect(player.locator("#player-world")).toContainText("받음", { timeout: 10_000 });
    await expect(player.locator("#audio-status")).toHaveText("오디오 실행 중", { timeout: 120_000 });
    // 키오스크에서 고친 것이 모임 페이지에도 간다
    const visitor = await browser.newPage();
    await visitor.goto(`${baseURL}gathering/?bridge=${encodeURIComponent(bridgeUrl)}`);
    await expect(visitor.locator("main.studio")).toHaveAttribute("data-shared-world", "connected", { timeout: 60_000 });
    let cell = 13;
    while (/surface-rough|tile-empty|tile-void/.test(await kiosk.locator(`[data-cell="${cell}"]`).getAttribute("class") ?? "")) cell++;
    await kiosk.getByRole("button", { name: "거침", exact: true }).click();
    await kiosk.locator(`[data-cell="${cell}"]`).click();
    await expect(visitor.locator(`[data-cell="${cell}"]`)).toHaveClass(/surface-rough/, { timeout: 10_000 });
  } finally { await browser.close(); bridge.kill("SIGINT"); }
});

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { SerialPort } from "serialport";
import { parseConfig } from "../lib/uwb/solver.ts";
import { parseRanges } from "../lib/uwb/protocol.ts";
import { startBridge } from "./uwb/bridge.ts";
import { WORLD_PATH } from "../lib/uwb/world-link.ts";
import { attachLines, parseMakerfabs } from "./uwb/input.ts";
import { startSimulator } from "./uwb/simulator.ts";
import { SHARED_PATH } from "../lib/shared-world.ts";
import { validateWorld, type World } from "../lib/world.ts";
import { createTerrainWorld } from "../lib/create-world.ts";

/** 공유 맵 파일: 있으면 이어서 쓰고, 없으면 새 맵. 바뀌면 0.5초 모아서 저장(임시 파일 → 이름 바꾸기) */
async function sharedFile(path: string) {
  let world: World;
  try { world = validateWorld(JSON.parse(await readFile(path, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`공유 맵 파일을 읽을 수 없습니다: ${(error as Error).message}`);
    world = createTerrainWorld();
  }
  await mkdir(dirname(path), { recursive: true });
  let timer: ReturnType<typeof setTimeout> | undefined, latest: World | undefined, writing = Promise.resolve();
  const flush = () => {
    timer = undefined;
    const data = JSON.stringify(latest);
    writing = writing.then(async () => { await writeFile(path + ".tmp", data); await rename(path + ".tmp", path); })
      .catch((error) => console.error(`공유 맵 저장 실패: ${(error as Error).message}`));
  };
  return { world, save: (next: World) => { latest = next; timer ??= setTimeout(flush, 500); },
    close: async () => { if (timer) { clearTimeout(timer); flush(); } await writing; } };
}

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: "string", default: "config/uwb.example.json" }, simulate: { type: "boolean" },
    serial: { type: "string" }, baud: { type: "string", default: "115200" }, format: { type: "string", default: "makerfabs" },
    "list-ports": { type: "boolean" }, "ws-port": { type: "string", default: "5194" }, "ws-host": { type: "string", default: "127.0.0.1" },
    "udp-port": { type: "string", default: "5195" }, "udp-host": { type: "string", default: "127.0.0.1" },
    help: { type: "boolean" }, "ranges-only": { type: "boolean" }, shared: { type: "string" },
    "tls-cert": { type: "string" }, "tls-key": { type: "string" }, relay: { type: "string" },
  } });
  if (values.help) {
    console.log("npm run uwb:bridge -- [--simulate | --serial PATH] [--format makerfabs|json] [--config FILE] [--udp-host IP] [--udp-port 5195] [--ws-port 5194] [--ws-host 0.0.0.0] [--baud 115200] [--list-ports] [--ranges-only] [--shared FILE] [--tls-cert FILE --tls-key FILE] [--relay ws://다른수신기:5194]");
    return;
  }
  if (values["list-ports"]) { console.table(await SerialPort.list()); return; }
  if (values.simulate && values.serial) throw new Error("가상 장비와 USB 장비는 동시에 선택할 수 없습니다.");
  if (!["makerfabs", "json"].includes(values.format)) throw new Error("format은 makerfabs 또는 json이어야 합니다.");
  const portNumber = (value: string) => {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("포트 번호 오류");
    return port;
  };
  const baudRate = Number(values.baud);
  if (!Number.isInteger(baudRate) || baudRate <= 0 || baudRate > 4_000_000) throw new Error("baud 값 오류");
  const config = parseConfig(JSON.parse(await readFile(values.config, "utf8")));
  const shared = values.shared ? await sharedFile(values.shared) : undefined;
  if (!values["tls-cert"] !== !values["tls-key"]) throw new Error("--tls-cert와 --tls-key는 함께 주어야 합니다.");
  const tls = values["tls-cert"] ? { cert: await readFile(values["tls-cert"]), key: await readFile(values["tls-key"]!) } : undefined;
  const bridge = await startBridge(config, { wsPort: portNumber(values["ws-port"]), wsHost: values["ws-host"], udpPort: portNumber(values["udp-port"]), udpHost: values["udp-host"], rangesOnly: values["ranges-only"], shared, tls, relay: values.relay });
  let port: SerialPort | undefined;
  let detach: (() => void) | undefined;
  let stopSimulator: (() => void) | undefined;
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    stopSimulator?.(); detach?.();
    if (port?.isOpen) await new Promise<void>((resolve) => port!.close(() => resolve()));
    await bridge.close();
    await shared?.close();
  };
  process.once("SIGINT", () => { void stop(); });
  process.once("SIGTERM", () => { void stop(); });
  try {
    if (values.serial) {
      port = new SerialPort({ path: values.serial, baudRate, autoOpen: false });
      port.on("error", (error) => console.error(`USB 오류: ${error.message}`));
      port.on("close", () => { if (!stopping) console.error("USB 연결이 끊겼습니다. 장비 확인 후 프로그램을 다시 실행하세요."); });
      detach = attachLines(port, (line) => {
        try {
          const packet = values.format === "makerfabs" ? parseMakerfabs(line) : parseRanges(line);
          if (packet) bridge.receive(packet, values.format === "makerfabs");
        } catch (error) { console.error(`USB 입력 무시: ${(error as Error).message}`); }
      }, console.error);
      await new Promise<void>((resolve, reject) => port!.open((error) => error ? reject(error) : resolve()));
    }
    if (values.simulate) stopSimulator = startSimulator(config, bridge.udpPort,
      values["udp-host"] === "0.0.0.0" ? "127.0.0.1" : values["udp-host"]);
    console.log(`UWB → ${tls ? "wss" : "ws"}://${values["ws-host"]}:${bridge.wsPort} (맵: ${WORLD_PATH}${shared ? `, 공유 맵: ${SHARED_PATH} → ${values.shared}` : ""}) | UDP ${values["udp-host"]}:${bridge.udpPort}`);
    console.log(`${values.simulate ? "가상 거리 장비 10Hz" : values.serial ? `USB ${values.serial}` : "UDP 거리 수신 대기"} | 태그 ${config.tags.join(", ")} | ${values["ranges-only"] ? "거리 수신만 확인 · 좌표 계산 안 함" : config.mode === "2d" ? `높이 고정 ${config.fixedHeight}m` : "높이 UWB 계산"}`);
  } catch (error) { await stop(); throw error; }
}

main().catch((error) => { console.error((error as Error).message); process.exitCode = 1; });

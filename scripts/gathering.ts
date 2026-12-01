// 모임(gathering) 서버 한 번에 띄우기(docs/gathering.md). 리눅스·윈도우 같은 명령:
//   npm run gathering                         가상 태그 4개로 시험
//   npm run gathering -- --config config/uwb.local.json   실제 태그(앵커 배치)
//   ... --relay ws://172.30.1.91:5194   전시 수신기의 위치를 읽기만 해서 그대로 쓴다(설정의 tags에 있는 태그만)
// UWB 수신기(태그 수신·전파 + 공유 맵, wss://…:5194)와 페이지 서버(vite, https://…:5174)를 함께 띄운다. Ctrl+C로 둘 다 끈다.
// 띄우기 전에 인증서(cert/)와, 도메인이 이 PC의 IP를 가리키는지 확인한다.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  config: { type: "string" }, domain: { type: "string", default: "whistle.ururu.cloud" },
  cert: { type: "string", default: "cert" }, shared: { type: "string", default: ".whistle-data/gathering.json" },
  "page-port": { type: "string", default: "5174" }, "ws-port": { type: "string", default: "5194" },
  relay: { type: "string" },
} });
const cert = `${values.cert}/fullchain.pem`, key = `${values.cert}/privkey.pem`;
for (const file of [cert, key]) if (!existsSync(file)) throw new Error(`인증서가 없습니다: ${file} (docs/gathering.md)`);

const mine = Object.values(networkInterfaces()).flat().filter(i => i && i.family === "IPv4" && !i.internal).map(i => i!.address);
try {
  const { address } = await lookup(values.domain, { family: 4 });
  console.log(mine.includes(address) ? `${values.domain} → ${address} (이 PC)`
    : `주의: ${values.domain} → ${address}, 이 PC는 ${mine.join(", ") || "IP 없음"}. Namecheap A 기록을 이 PC의 IP로 바꾸세요.`);
} catch { console.log(`주의: ${values.domain}의 IP를 찾을 수 없습니다(인터넷·DNS 확인).`); }

const children: ChildProcess[] = [];
const run = (name: string, command: string, args: string[], env: Record<string, string> = {}) => {
  // npx는 윈도우에서 .cmd라 셸로 띄운다
  const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, ...env }, shell: command === "npx" && process.platform === "win32" });
  child.on("exit", (code) => { if (!stopping) { console.error(`${name} 종료(${code}). 모두 끕니다.`); stop(); } });
  children.push(child);
};
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGINT");
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);

run("수신기", process.execPath, ["--experimental-strip-types", "scripts/uwb-bridge.ts",
  ...(values.config ? ["--config", values.config] : ["--simulate"]),
  "--ws-host", "0.0.0.0", "--udp-host", "0.0.0.0", "--ws-port", values["ws-port"],
  "--shared", values.shared, "--tls-cert", cert, "--tls-key", key, ...(values.relay ? ["--relay", values.relay] : [])]);
// NODE_ENV=production: 개발 서버(Pd 패치 라이브 갱신은 그대로)에서 React만 프로덕션판을 쓴다.
// 개발판 React는 다시 그릴 때마다 성능 기록(performance.measure)을 남기고 Chrome은 지우지 않아, 오래 켜 둔 키오스크가 시간당 ~0.8GB씩 커졌다(docs/kiosk-memory-leak.md)
run("페이지 서버", "npx", ["vite", "--host", "0.0.0.0", "--port", values["page-port"], "--strictPort"], { WHISTLE_TLS_CERT: cert, WHISTLE_TLS_KEY: key, WHISTLE_HOST: values.domain, NODE_ENV: "production" });

const base = `https://${values.domain}:${values["page-port"]}/whistle/gathering`;
console.log(`\n관람객(QR):  ${base}/\n키오스크:    ${base}/kiosk/   (수신기 주소 wss://${values.domain}:${values["ws-port"]})\n사운드 서버: ${base}/player/?tag=N`);
console.log(values.config ? `태그: ${values.config}` : "태그: 가상 태그 4개(--simulate). 실제 태그는 --config config/uwb.local.json");

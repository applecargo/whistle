// 모임 플레이어(사운드 서버): 공유 맵 + 키오스크가 정한 전시장 매핑 + 태그 하나의 위치로 소리만 낸다.
//   ?tag=0~63(태그 STM32에 설정한 번호)  ?bridge=ws://키오스크IP:5194 (없으면 이 페이지를 연 호스트의 5194)
// 전시 플레이어(/player/)와 따로다: 그쪽은 맵을 /world에서 통째로 받는다.
import { createRoot } from "react-dom/client";
import Lab from "../../uwb-lab/Lab";
import { sharedBridge } from "../../components/whistle/useSharedWorld";
import "../../uwb-lab/style.css";

const params = new URLSearchParams(location.search);
const tag = /^([0-9]|[1-5][0-9]|6[0-3])$/.test(params.get("tag") ?? "") ? params.get("tag")! : "0";
const bridge = params.get("bridge") || sharedBridge().replace("//localhost:", "//127.0.0.1:");
document.title = `Whistle · 모임 플레이어 T${tag}`;
const root = createRoot(document.getElementById("root")!);
root.render(<Lab player={{ tag, bridge, shared: true }} />);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());

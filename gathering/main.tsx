// 모임(gathering): 여러 사람이 공유 맵 하나를 동시에 고치고(소리·그림 업로드 포함), 각자 PC에서 플레이한다.
// 맵은 UWB 수신기의 공유 맵(--shared, lib/shared-world.ts)에 있다. 키오스크와 플레이어 페이지는 그대로 쓴다.
import { createRoot } from "react-dom/client";
import ConnectedWorld from "../components/whistle/ConnectedWorld";
import { LanguageProvider } from "../components/whistle/Language";
import "../app/globals.css";

void document.fonts.load('400 16px "Pretendard"').catch(() => undefined).then(() => {
  createRoot(document.getElementById("root")!).render(<LanguageProvider><ConnectedWorld gathering /></LanguageProvider>);
});

// 모임 키오스크: 전시장에 설치하는 편집기. 공유 맵(lib/shared-world.ts)을 같이 고치고, 태그 위치를 보이고,
// 전시장 매핑을 정해 공유 맵 서버에 알린다. 이 PC가 UWB 수신기(태그 수신·전파 + 공유 맵, --shared)를 돌린다.
// 전시 키오스크(/kiosk/)와 따로다: 그쪽은 맵을 /world로 통째로 보낸다.
import { createRoot } from "react-dom/client";
import ConnectedWorld from "../../components/whistle/ConnectedWorld";
import { LanguageProvider } from "../../components/whistle/Language";
import "../../app/globals.css";

void document.fonts.load('400 16px "Pretendard"').catch(() => undefined).then(() => {
  createRoot(document.getElementById("root")!).render(<LanguageProvider><ConnectedWorld kiosk gathering /></LanguageProvider>);
});

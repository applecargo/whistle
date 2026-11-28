import Home from "@/app/page";
import { useMeetingRoom } from "./useMeetingRoom";
import "./meeting.css";

export type MeetingSession = ReturnType<typeof useMeetingRoom>;
/** kiosk: UWB 다중 플레이어 전시의 키오스크(kiosk/index.html). 만들기만 하고(플레이 없음), 혼자 쓰는 세계로 시작한다
 *  gathering: 공유 맵(gathering/index.html). 모두가 수신기의 맵 하나를 고치고, 각자 플레이한다. 멀티플레이(meeting)는 끈다 */
export default function ConnectedWorld({ kiosk = false, exhibitionEditor = false, gathering = false }: { kiosk?: boolean; exhibitionEditor?: boolean; gathering?: boolean }) {
  const key = new URLSearchParams(location.search).get("meeting")?.slice(0,100) || (kiosk ? "kiosk" : gathering ? "gathering" : "local");
  const room = useMeetingRoom(key, !kiosk && !gathering);
  return <Home meeting={room} kiosk={kiosk} exhibitionEditor={exhibitionEditor} gathering={gathering} />;
}

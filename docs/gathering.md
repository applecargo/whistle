# 모임(gathering): 공유 맵을 같이 만들고, 태그로 듣기

여러 사람이 맵 하나를 동시에 고칩니다(타일, 소리·그림 업로드). 각자 PC나 폰에서는 그 맵을 FPS로 걸어 다니고, 전시장의 태그는 같은 맵을 소리로 듣습니다.

| 주소 | 누가 | 하는 일 |
|---|---|---|
| `/whistle/gathering/` | 관람객(폰·PC) | 공유 맵 편집, 업로드, 플레이 |
| `/whistle/gathering/kiosk/` | 전시장 키오스크 PC | 공유 맵 편집, 태그 위치 표시, 전시장 매핑 정하기 |
| `/whistle/gathering/player/?tag=N` | 사운드 서버 PC(태그마다) | 공유 맵 + 매핑 + 태그 N 위치로 소리 |

전시 모드(`/kiosk/`, `/player/`, [uwb-multiplayer.md](uwb-multiplayer.md))와는 따로입니다.

## 구조

- 맵은 **키오스크 PC의 UWB 수신기**가 들고 있습니다(`--shared 파일`). 껐다 켜도 그 파일에서 이어집니다.
- 바뀐 부분(칸·사물·재료·날씨)만 오가고, 서버가 정한 순서로 모두에게 돌아갑니다. 같은 칸을 동시에 고치면 서버에 나중에 닿은 것이 남습니다. 다시 붙으면 놓친 조각만 이어 받습니다(서버가 최근 조각을 1,000개까지 들고 있습니다). 처음 들어올 때, 서버를 다시 켠 뒤, 너무 오래 끊겼을 때는 맵 전체(올라온 소리 포함)를 받습니다. 3초마다 지문을 비교해 어긋나면 맵 전체를 다시 받아 스스로 맞춥니다([lib/shared-world.ts](../lib/shared-world.ts)).
- 되돌리기는 **자기 편집만** 되돌리고, 그 결과는 모두에게 보입니다.
- 전시장 매핑(현실 m → 격자)은 모임 키오스크가 정해 서버에 알리고, 사운드 서버가 받아 씁니다.
- 재료 수 제한은 맵 전체 기준입니다(소리·그림·텍스트 각각 20개).

## 키오스크 PC에서 띄우기

폰 브라우저는 https 페이지에서만 오디오 엔진이 돕니다. 그래서 `whistle.ururu.cloud`가 키오스크 PC의 공유기 안 주소(사설 IP)를 가리키게 하고, 그 이름의 인증서를 씁니다. 관람객은 **전시장 와이파이에 붙어야** 합니다.

1. 공유기에서 키오스크 PC에 고정 IP를 줍니다(예: `172.30.1.91`).
2. Namecheap → `ururu.cloud` → Advanced DNS에서 A 기록을 넣습니다. Host `whistle`, Value 키오스크 PC의 IP.
3. 인증서를 사용자 폴더로 복사합니다(`/etc/letsencrypt`의 키는 root만 읽습니다).
   ```sh
   mkdir -p ~/whistle-cert
   sudo cp /etc/letsencrypt/live/whistle.ururu.cloud/{fullchain,privkey}.pem ~/whistle-cert/
   sudo chown $USER ~/whistle-cert/*.pem && chmod 600 ~/whistle-cert/privkey.pem
   ```
4. 수신기(태그 수신·전파 + 공유 맵):
   ```sh
   npm run uwb:bridge -- --config config/uwb.local.json --ws-host 0.0.0.0 --udp-host 0.0.0.0 \
     --shared .whistle-data/gathering.json \
     --tls-cert ~/whistle-cert/fullchain.pem --tls-key ~/whistle-cert/privkey.pem
   ```
5. 페이지:
   ```sh
   npm run build
   WHISTLE_TLS_CERT=~/whistle-cert/fullchain.pem WHISTLE_TLS_KEY=~/whistle-cert/privkey.pem npm start
   ```
   개발 중에는 같은 환경 변수로 `npx vite --host 0.0.0.0`를 띄워도 https가 됩니다.
6. 주소(기본 포트 5173):
   - 관람객: `https://whistle.ururu.cloud:5173/whistle/gathering/`
   - 키오스크: 이 PC의 Chrome에서 `https://whistle.ururu.cloud:5173/whistle/gathering/kiosk/`. 전시장 칸의 수신기 주소가 `wss://whistle.ururu.cloud:5194`인지 보고(https로 열면 처음부터 그렇게 채워집니다. 예전에 `ws://`로 저장했다면 고칩니다) 매핑을 정합니다.
   - 사운드 서버 PC:
     ```sh
     google-chrome --autoplay-policy=no-user-gesture-required --user-data-dir=/tmp/whistle-player-1 --no-first-run \
       --app="https://whistle.ururu.cloud:5173/whistle/gathering/player/?tag=1"
     ```
     https라서 `--unsafely-treat-insecure-origin-as-secure`는 필요 없습니다.

태그 펌웨어의 수신 IP는 키오스크 PC의 IP입니다(`scripts/uwb-setup-tag.ts --host`).

## 알아 둘 점

- 인증서는 90일 동안 쓸 수 있습니다. 손으로 받은 인증서는 만료 전에 다시 받아 3번부터 반복합니다.
- 공유기나 DNS가 "공용 이름 → 사설 IP" 답을 막으면 폰에서 이름을 찾지 못합니다. 그때는 키오스크 PC에서 그 이름만 답하는 DNS(dnsmasq)를 띄우고 공유기의 DNS를 그쪽으로 지정합니다.
- 인터넷이 끊기면 새로 오는 기기는 이름을 찾지 못합니다(이미 붙은 기기는 대개 계속 됩니다). 위의 키오스크 DNS를 쓰면 인터넷 없이도 됩니다.

## 시험

```sh
npm run test:gathering
```

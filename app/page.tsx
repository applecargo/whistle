"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useMemo } from "react";
import { lazy, Suspense, type ComponentProps } from "react";
import { useLanguage, SceneLoading } from "@/components/whistle/Language";

import {
  createSimulation,
  stepSimulation,
  SIMULATION_INTERVAL_MS,
  type World,
  type Asset,
  type Player,
  type Event,
  type Simulation,
} from "@/lib/world";
import type { TerrainTool } from "@/lib/tile";
import { downloadWorld } from "@/lib/sharing";
import { useWorldDocument } from "@/components/whistle/useWorldDocument";
import { SoundMaker } from "@/components/whistle/SoundMaker";
import { contentKind, contentLimitMessage, MAX_CONTENT_COUNT, MAX_LIBRARY_SIZE, validateContentCounts } from "@/lib/content-limits";
import { useGameAudio } from "@/components/whistle/useGameAudio";
import { editSound } from "@/lib/audio/game-parameters";
import { useWorldPersistence } from "@/components/whistle/useWorldPersistence";
import { browserWorldStore } from "@/lib/browser-world";
import { useLiveWorldPublisher } from "@/components/whistle/useLiveWorldPublisher";
import { KioskLog, KioskPanel, KioskPlayers, useKioskLink } from "@/components/whistle/Kiosk";
import { EditorPreview } from "@/components/whistle/EditorPreview";
import { usePublishEditorPreview } from "@/kiosk/useEditorPreview";
import { EditorToolbar } from "@/components/whistle/EditorToolbar";
import { useSharedWorld } from "@/components/whistle/useSharedWorld";
import type { WorldPatch } from "@/lib/shared-world";
import { EditorPalette } from "@/components/whistle/EditorPalette";
import { EditorBoard } from "@/components/whistle/EditorBoard";
import { PlayControls } from "@/components/whistle/PlayControls";
import { DebugOverlay } from "@/components/whistle/DebugOverlay";
import type { MeetingSession } from "@/components/whistle/ConnectedWorld";
import { MeetingOverlay, meetingVisuals } from "@/components/whistle/MeetingTools";
import { createMeetingWorld, fixMeetingStart, withLocalMeetingWorld, withLocalMeetingFootings, meetingGlobal, meetingLocal, meetingOwner, meetingReturnPosition, authoredMaterialCount, MEETING_MATERIAL_LIMIT, MEETING_MATERIAL_MESSAGE } from "@/lib/meeting";
import { useMeetingWhistle } from "@/components/whistle/useMeetingWhistle";
import { portalWorld } from "@/lib/portal-protocol";
import {
  floorHeight,
  type Surface,
} from "@/lib/terrain";
import {
  Dialog,
  AssetMaker,
} from "@/components/whistle/Dialogs";
const LazyScene = lazy(() => import("@/components/whistle/Scene"));
function Scene(props: ComponentProps<typeof LazyScene>) {
  return <Suspense fallback={<SceneLoading />}><LazyScene {...props} /></Suspense>;
}
export default function Home({meeting,kiosk=false,exhibitionEditor=false,gathering=false}:{meeting:MeetingSession;kiosk?:boolean;exhibitionEditor?:boolean;gathering?:boolean}) {
  const { t } = useLanguage();
  const initialWorld = useMemo(() => meeting.view.ownWorld, []);
  const initialPlayer = useMemo(() => ({...meetingGlobal(0,initialWorld.start),yaw:0}), []);
  const receivedMaterials = useRef(new Set(meeting.view.received ?? []));
  const sharedWorld = useRef<World | null>(null);
  const browserStorage = useMemo(() => browserWorldStore(meeting.key,meeting.documentId),[meeting.key,meeting.documentId]);
  const [selected, setSelected] = useState<string | null>(null),
    [placingAsset, setPlacingAsset] = useState<string | null>(null),
    [contentType, setContentType] = useState<"image" | "text" | "sound">("image"),
    [placingStart, setPlacingStart] = useState(false);
  const [simulation, setSimulation] = useState<Simulation>(() =>
      createSimulation(initialWorld),
    ),
    [playing, setPlaying] = useState(false),
    [log, setLog] = useState<Event[]>([]),
    [toast, setToast] = useState(""),
    [showMaker, setShowMaker] = useState(false),
    [editingAsset, setEditingAsset] = useState<Asset | undefined>(),
    [newDialog, setNewDialog] = useState(false),
    [playKey, setPlayKey] = useState(0);
  const makeButton = useRef<HTMLButtonElement>(null);
  const hasPlayed = useRef(false);
  useLayoutEffect(() => {
    if (!playing && !hasPlayed.current) return;
    hasPlayed.current = true;
    const overflow = document.body.style.overflow;
    if (playing) document.body.style.overflow = "hidden";
    window.scrollTo({top: 0, left: 0, behavior: "instant"});
    if (!playing) makeButton.current?.focus({preventScroll: true});
    const frame = requestAnimationFrame(() => window.scrollTo({top: 0, left: 0, behavior: "instant"}));
    return () => {
      cancelAnimationFrame(frame);
      if (playing) document.body.style.overflow = overflow;
    };
  }, [playing]);
  const [movementMode, setMovementMode] = useState<"walk" | "crouch">("walk");
  const [spawn, setSpawn] = useState<Player>(initialPlayer);
  const [surface, setSurface] = useState<Surface>("soft"),
    [terrainTool, setTerrainTool] = useState<TerrainTool>("surface");
  const simulationRef = useRef(simulation),
    player = useRef<Player>(initialPlayer),
    controls = useRef(new Set<string>()),
    stick = useRef({ x: 0, y: 0 }),
    file = useRef<HTMLInputElement>(null),
    toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  simulationRef.current = simulation;
  const notify = useCallback((message: string) => {
    setToast(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 4200);
  }, []);
  const audio = useGameAudio(notify, gathering);
  const whistle = useMeetingWhistle(meeting, playing, player);
  const meetingReset = useRef(meeting.view.reset.id);
  useLayoutEffect(() => {
    const reset=meeting.view.reset;
    if(reset.id!==meetingReset.current){
      meetingReset.current=reset.id;player.current={...reset.player};setSpawn({...reset.player});
      controls.current.clear();setMovementMode("walk");setPlayKey(k=>k+1);
    }else if(meeting.status!=="online"){
      const owner=meetingOwner(Math.round(player.current.x),Math.round(player.current.z));
      const gate=meeting.view.connections.find(c=>!c.retired&&c.x===(owner===1?12:owner===2?25:-1));
      if(gate){const next=meetingReturnPosition(gate,player.current.yaw,"disconnect");player.current=next;setSpawn(next);controls.current.clear();setPlayKey(k=>k+1);}
    }
  },[meeting.view.reset,meeting.status]);
  const resetSimulation = useCallback((w: World) => {
    audio.reset();
    const next = createSimulation(w);
    simulationRef.current = next;
    setSimulation(next);
    setLog([]);

  }, [audio]);
  const {
    world, getWorld, deriveWorld, feedback, canUndo, canRedo,
    commit: updateWorld, edit: change, load: loadDocument,
    undo: undoDocument, redo: redoDocument, paint: paintDocument, endStroke, cancelStroke, receiveAssets, syncConnectionFootings,
    receive: receiveDocument,
  } = useWorldDocument(initialWorld, resetSimulation);
  // 공유 맵(gathering): 맵은 수신기에 있다. 다른 사람의 수정은 오디오를 끊지 않고 맵과 사물만 새로 만든다
  const receiveShared = useCallback((next: World, patch: WorldPatch | null) => {
    receiveDocument(next, patch);
    const simulation = createSimulation(next);
    simulationRef.current = simulation;
    setSimulation(simulation);
  }, [receiveDocument]);
  const sharedIds = useMemo(() => new Set([
    ...(meeting.view.materials.map(a => a.id) ?? []),...world.assets.filter(a=>a.received).map(a=>a.id),
  ]), [meeting.view.materials,world.assets]);
  const ownActors = simulation.actors;
  const editorView = useMemo(() => withLocalMeetingFootings(meeting.view, world), [meeting.view, world]);
  const visibleMeeting = { ...meeting, view: editorView };
  const previewMeeting = useMemo(() => kiosk ? undefined : meetingVisuals({ view: editorView, presence: meeting.presence, status: meeting.status }, true),
    [kiosk, editorView, meeting.presence, meeting.status]);
  const derivation = useMemo(
    () => deriveWorld(world, ownActors),
    [deriveWorld, world, ownActors],
  );
  const activeWorld = useMemo(()=>withLocalMeetingWorld(meeting.view,world,meeting.status==="online"),[meeting.view,world,meeting.status]);
  const baseSimulation = useMemo(() => createSimulation(activeWorld), [activeWorld]);
  const [playState,setPlayState]=useState<{world:World;simulation:Simulation}|null>(null);
  const activeSimulation=playState?.world===activeWorld?playState.simulation:baseSimulation;
  const playingState=useRef({world:activeWorld,simulation:activeSimulation});
  playingState.current={world:activeWorld,simulation:activeSimulation};
  const activeDerivation = useMemo(() => playing?deriveWorld(activeWorld, activeSimulation.actors):derivation,
    [playing,deriveWorld, activeWorld, activeSimulation.actors,derivation]);
  useEffect(()=>{
    if(!playing)return;
    const timer=setInterval(()=>{
      const current=playingState.current;
      if(player.current.falling||!current.world.rules.some(rule=>rule.enabled))return;
      const next=stepSimulation(current.world,current.simulation,player.current);
      playingState.current={world:current.world,simulation:next};setPlayState(playingState.current);
      if(next.events.length)setLog(previous=>[...next.events,...previous].slice(0,12));
    },SIMULATION_INTERVAL_MS);
    return()=>clearInterval(timer);
  },[playing]);
  const symbols = world.assets.filter(asset => asset.image || asset.text?.trim() || asset.sound);
  const nextSoundName = String(Math.max(0, ...world.assets.filter(a => a.sound && /^[1-9]\d{0,5}$/.test(a.name)).map(a => Number(a.name))) + 1);
  const activeAsset = symbols.find(asset => asset.id === placingAsset)?.id ?? null;
  // 높이기·낮추기가 켜져 있으면 기호가 놓인 칸을 눌러도 편집 창 대신 지형을 바꾼다
  const heightTool = (terrainTool === "raise" || terrainTool === "lower") && !activeAsset && !placingStart;
  const createSymbol = (type: "image" | "text" | "sound") => {
    if (world.assets.length >= MAX_LIBRARY_SIZE) { notify("재료 목록이 가득 찼습니다. 사용하지 않는 재료를 삭제해 주세요."); return; }
    if (!gathering && authoredMaterialCount(world, sharedIds) >= MEETING_MATERIAL_LIMIT) {
      notify(MEETING_MATERIAL_MESSAGE); return;
    }
    setPlacingStart(false); setSelected(null); setEditingAsset(undefined);
    setContentType(type); setShowMaker(true);
  };
  const editSymbol = (asset: Asset, objectId: string | null = null) => {
    setPlacingStart(false); setSelected(objectId);
    setEditingAsset({ ...asset });
    setContentType(asset.sound ? "sound" : asset.text !== undefined ? "text" : "image");
    setShowMaker(true);
  };
  const openSymbolAt = (i: number, objectId?: string) => {
    const object = world.objects.filter(object => object.x === i % world.size && object.z === Math.floor(i / world.size) && (!objectId || object.id === objectId)).at(-1);
    const asset = world.assets.find(asset => asset.id === object?.asset);
    if (object && asset && (asset.image || asset.text?.trim() || asset.sound)) editSymbol(asset, object.id);
  };
  const handleLoad = useCallback((incoming: World, beforeUpgrade: World) => {
    audio.stop();
    if(incoming.size===12){fixMeetingStart(incoming);fixMeetingStart(beforeUpgrade);}
    receivedMaterials.current=new Set([...(incoming.receivedMaterialIds??[]),...incoming.assets.filter(a=>a.received).map(a=>a.id)]);
    loadDocument(incoming, beforeUpgrade);
    setSelected(null); setPlacingAsset(null); setShowMaker(false);
    setPlaying(false);
  }, [audio, loadDocument]);
  const handleImport = useCallback((imported: World) => {
    if(imported.size!==12){notify("12×12 맵을 사용합니다.");return;}
    if (!gathering && authoredMaterialCount(imported, sharedIds) > MEETING_MATERIAL_LIMIT) { notify(MEETING_MATERIAL_MESSAGE); return; }
    receivedMaterials.current=new Set([...(imported.receivedMaterialIds??[]),...imported.assets.filter(a=>a.received).map(a=>a.id)]);
    updateWorld(fixMeetingStart(imported));
    setSelected(null); setPlacingAsset(null); setShowMaker(false);
  }, [updateWorld, notify, sharedIds]);
  const { ready, loading, saveStatus, resumeAutosave, importFile: loadFile } = useWorldPersistence({
    world, onLoad: handleLoad, onImport: handleImport, notify, libraryLimit: MAX_LIBRARY_SIZE,
    storage:browserStorage,fallbackWorld:initialWorld, enabled: !gathering,
  });
  const preview = useMemo(() => ({ world, simulation, derivation, feedback, meeting: previewMeeting }),
    [world, simulation, derivation, feedback, previewMeeting]);
  usePublishEditorPreview(exhibitionEditor && ready ? preview : null);
  const recordTrail = useLiveWorldPublisher(world, ready, simulation.actors, playKey);
  const link = useKioskLink(kiosk, world, ready, !gathering, gathering ? [] : undefined);
  // 모임 키오스크(/gathering/kiosk/)는 키오스크에 적힌 수신기 주소로, 모임 페이지는 페이지 호스트의 수신기로 붙는다
  const shared = useSharedWorld(gathering, world, receiveShared, kiosk ? link.settings.bridge : undefined);
  useEffect(() => {
    if (gathering && kiosk && shared.ready && shared.state === "connected" && link.mappingValid) shared.sendMapping(link.settings.mapping);
  }, [gathering, kiosk, shared.ready, shared.state, link.mappingValid, link.settings.mapping]);
  const kioskView = gathering ? { ...link, world: shared.state } : link;
  useEffect(()=>{
    if(ready&&meeting.status==="online"&&meeting.view.documentReady)
      syncConnectionFootings(meeting.view.ownWorld.connectionFootings);
  },[ready,meeting.status,meeting.view.documentReady,meeting.view.ownWorld.connectionFootings,syncConnectionFootings]);
  useEffect(() => {
    if(!ready)return;
    const incoming = meeting.view.materials.filter(a => !receivedMaterials.current.has(a.id)) ?? [];
    if (!incoming.length) return;
    for (const asset of receiveAssets(incoming)) receivedMaterials.current.add(asset.id);
  }, [meeting.view.materials, receiveAssets, ready]);
  useEffect(() => {
    if(!ready || meeting.status!=="online" || !sharedWorld.current)return;
    meeting.send({type:"publish",world:portalWorld({...sharedWorld.current,connectionFootings:getWorld().connectionFootings}),share:true,received:[...receivedMaterials.current]});
  },[ready,meeting.status,meeting.send,getWorld]);
  useEffect(() => {
    if(!ready || meeting.status!=="online")return;
    const send=()=>meeting.send({type:"publish",world:portalWorld(getWorld()),received:[...receivedMaterials.current]});
    const timer=setTimeout(send,100);
    window.addEventListener("pagehide",send);
    return()=>{clearTimeout(timer);window.removeEventListener("pagehide",send);};
  },[world,ready,meeting.send,meeting.status,getWorld]);
  const undo = () => {
    if (undoDocument()) setSelected(null);
  };
  const redo = () => {
    if (redoDocument()) setSelected(null);
  };
  const enter = () => {
    setPlayState(null);
    sharedWorld.current=getWorld();
    meeting.send({type:"publish",world:portalWorld(sharedWorld.current),share:true,received:[...receivedMaterials.current]});
    const p=player.current;
    const next=floorHeight(activeWorld,p.x,p.z,deriveWorld(activeWorld).structures)!==null?{...p,falling:false}:{...activeWorld.start,yaw:0};
    setSpawn(next);player.current=next;audio.play();setPlaying(true);setPlayKey(k=>k+1);
    controls.current.clear();setMovementMode("walk");
    meeting.position({...next,grounded:true},true);
  };
  const exit = () => {
    meeting.position({...player.current,grounded:!!player.current.grounded},false);
    audio.stop();setPlaying(false);controls.current.clear();setMovementMode("walk");
  };
  useEffect(() => {
    if (!playing) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") exit();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [playing]);
  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    },
    [],
  );
  const paint = (cells: number[], erase: boolean) => {
    const before = getWorld();
    const kind = contentKind(before.assets.find(a => a.id === activeAsset));
    if (!erase && kind) {
      const count = before.objects.filter(o => contentKind(before.assets.find(a => a.id === o.asset)) === kind).length;
      const added = cells.filter(i => !before.objects.some(o => o.asset === activeAsset && o.x === i % before.size && o.z === Math.floor(i / before.size))).length;
      if (count + added > MAX_CONTENT_COUNT) notify(contentLimitMessage[kind]);
    }
    paintDocument(cells, erase, { layer: activeAsset ? "symbols" : "tiles", assetId: activeAsset ?? undefined, surface, terrainTool });
    const after = getWorld();
    if (before !== after) {
      const sound = editSound(before, after, cells, deriveWorld(after));
      if (sound && !kiosk) audio.edit(sound);
    }
  };
  const saveAsset = (asset: Asset) => {
    if (!world.assets.some(a=>a.id===asset.id) && world.assets.length >= MAX_LIBRARY_SIZE) { notify("재료 목록이 가득 찼습니다. 사용하지 않는 재료를 삭제해 주세요."); return; }
    if (!gathering && !world.assets.some(a => a.id === asset.id) && authoredMaterialCount(world, sharedIds) >= MEETING_MATERIAL_LIMIT) {
      notify(MEETING_MATERIAL_MESSAGE); return;
    }
    if ((!asset.image && !asset.sound) || (contentType === "text" && !asset.text?.trim())) return;
    if (asset.sound) {
      asset = { ...asset, name: asset.name.trim().slice(0, 12) || nextSoundName };
    }
    change(w => {
      const index = w.assets.findIndex(a => a.id === asset.id);
      if (index >= 0) w.assets[index] = { ...asset, glyphColor: w.assets[index].glyphColor, ...(w.assets[index].received?{received:true}:{}) };
      else w.assets.push({ ...asset, glyphColor: undefined });
      const object = w.objects.find(o => o.id === selected);
      if (object) { object.asset = asset.id; object.scale = asset.defaultScale ?? 1; }
      else if (editingAsset) {
        for (const placed of w.objects) if (placed.asset === asset.id) placed.scale = asset.defaultScale ?? 1;
      }
      validateContentCounts(w, MAX_LIBRARY_SIZE);
    });
    setShowMaker(false); setEditingAsset(undefined); setSelected(null); setPlacingAsset(asset.id);
  };
  const saveFile = () => {
    try { downloadWorld(world); }
    catch { notify("저장할 수 없습니다."); }
  };
  const deleteSymbol = () => {
    if (!editingAsset) return;
    change(w => {
      if (selected) w.objects = w.objects.filter(o => o.id !== selected);
      else {
        w.objects = w.objects.filter(o => o.asset !== editingAsset.id);
        w.assets = w.assets.filter(a => a.id !== editingAsset.id);
        w.rules = w.rules.filter(r => ![r.subject, r.source, r.replacement].includes(editingAsset.id));
      }
    });
    setShowMaker(false); setEditingAsset(undefined); setSelected(null); setPlacingAsset(null);
  };
  const importFile = async (f?: File) => {
    if (!f) return;
    try {
      await loadFile(f);
    } finally {
      if (file.current) file.current.value = "";
    }
  };
  const newWorld = () => {
    const next = createMeetingWorld();
    sharedWorld.current=null;
    receivedMaterials.current.clear();
    loadDocument(next,next);
    player.current={...meetingGlobal(0,next.start),yaw:0};setSpawn(player.current);
    meetingReset.current=0;
    meeting.restart(next);
    resumeAutosave();
    setSelected(null); setPlacingAsset(null); setPlacingStart(false);
    setNewDialog(false);
  };
  if(loading)return <SceneLoading />;
  return (
    <main className={`studio ${playing ? "playing" : ""}`}
      data-kiosk-editor={exhibitionEditor || undefined} data-shared-world={gathering ? (shared.ready ? shared.state : "loading") : undefined} data-meeting-id={meeting.view.id} data-meeting-slot={meeting.view.slot} data-meeting-status={meeting.status} data-meeting-joined={meeting.view.joined.length}>
      {!exhibitionEditor && <EditorToolbar
        playing={playing}
        saveStatus={gathering ? (shared.state === "connected" && shared.ready ? "공유 맵에 연결됨" : "공유 맵 연결 중") : saveStatus}
        shared={gathering}
        replaceMap={!gathering || kiosk}
        onlineCount={meeting.status==="online" ? meeting.presence.onlineCount ?? meeting.presence.peers.filter(p=>p.online).length : null}
        multiplayerEnabled={meeting.enabled}
        onToggleMultiplayer={() => meeting.setMultiplayer(!meeting.enabled,getWorld())}
        connectionStatus={meeting.status}
        makeButton={makeButton}
        editOnly={kiosk}
        displayBridge={kiosk ? link.settings.bridge : undefined}
        onEnter={enter}
        onExit={exit}
        onNew={() => setNewDialog(true)}
        onImport={() => file.current?.click()}
        onSave={saveFile}
      />}
      {playing && (
        <section className="play-shell">
          <Scene
            key={playKey}
            world={activeWorld}
            simulation={activeSimulation}
            derivation={activeDerivation}
            mode="play"
            onPlayer={(p) => {player.current = p;meeting.position({...p,grounded:!!p.grounded},true);}}
            onAudioFrame={frame => {
              const local = meetingLocal(0, frame);
              const inOwnWorld = meetingOwner(Math.round(frame.x), Math.round(frame.z)) === 0;
              recordTrail(local.x, local.z, inOwnWorld && frame.grounded);
              audio.movement(frame, activeWorld, activeSimulation.actors, activeDerivation);
            }}
            controls={controls}
            stick={stick}
            onControlsReset={() => setMovementMode("walk")}
            initialPlayer={spawn}
            meeting={meetingVisuals(visibleMeeting)}
          />
          <button className="play-return" aria-label={t("만들기로 돌아가기")} onClick={exit}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle className="return-outline" cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="8" /></svg>
          </button>
          <button className="meeting-whistle" aria-label="휘슬" disabled={!whistle.enabled}
            onKeyDown={event => { if (event.repeat) event.preventDefault(); }} onClick={whistle.blow}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" /></svg>
          </button>
          <div className="crosshair" />
          <DebugOverlay audio={audio} getWorld={() => activeWorld} derivation={activeDerivation} />
          <PlayControls
            key={`controls-${playKey}`}
            controls={controls}
            stick={stick}
            player={player}
            movementMode={movementMode}
            onMovementModeChange={setMovementMode}
          />
          <span className="sr-only" aria-live="polite">
            {log[0]?.message}
          </span>
        </section>
      )}
        <div className="workspace" hidden={playing}>
          <EditorPalette
            weather={world.weather} timeOfDay={world.timeOfDay} surface={surface} terrainTool={terrainTool} placingStart={placingStart}
            symbols={symbols} selectedSymbol={activeAsset ?? undefined}
            sharedSymbolIds={sharedIds}
            materialCount={authoredMaterialCount(world, sharedIds)}
            materialLimit={gathering ? undefined : MEETING_MATERIAL_LIMIT}
            startLocked
            media={gathering}
            extraTools={meeting.view.pendingMaterials > 0 ? <small role="status">보관 공간이 부족해 재료 {meeting.view.pendingMaterials}개가 대기 중입니다.</small> : undefined}
            onSelectSurface={next => { setPlacingStart(false); setPlacingAsset(null); setSurface(next); setTerrainTool("surface"); }}
            onSelectTerrainTool={next => { setPlacingStart(false); setPlacingAsset(null); setTerrainTool(heightTool && next === terrainTool ? "surface" : next); }}
            onTimeOfDayChange={timeOfDay => change(w => { w.timeOfDay = timeOfDay; })}
            onWeatherChange={weather => change(w => { w.weather = weather; })}
            onCreateSymbol={createSymbol}
            onSelectSymbol={id => { setPlacingStart(false); setPlacingAsset(activeAsset === id ? null : id); }}
            onEditSymbol={id => { const asset = world.assets.find(asset => asset.id === id); if (asset) editSymbol(asset); }}
            onToggleStart={() => { setPlacingAsset(null); setPlacingStart(!placingStart); }}
          />
          <EditorBoard
            world={world}
            actors={ownActors}
            showSymbols={!kiosk || gathering}
            derivation={derivation}
            feedback={feedback}
            placingAsset={activeAsset}
            onOpenSymbol={openSymbolAt}
            placingStart={placingStart}
            canHold={!placingStart && !heightTool}
            heightTool={heightTool}
            canUndo={canUndo}
            canRedo={canRedo}
            onPaint={paint}
            onEnd={endStroke}
            onCancel={cancelStroke}
            onUndo={undo}
            onRedo={redo}
            overlay={kiosk ? <KioskPlayers players={link.players} size={world.size} /> : <MeetingOverlay meeting={visibleMeeting} />}
          />
          <aside className="preview-panel" aria-label={t("배치 결과")}>
            {!exhibitionEditor && <div className="live-preview">
              {!playing && <EditorPreview {...preview} exhibition={kiosk} />}
              {!kiosk && <button onClick={enter} aria-label={t("들어가기")}>
                <span aria-hidden="true">↗</span>
              </button>}
            </div>}
            {kiosk && (exhibitionEditor ? <KioskLog link={kioskView} /> : <KioskPanel link={kioskView} />)}
          </aside>
        </div>
      <input
        ref={file}
        type="file"
        accept=".json,.whistle.json,application/json"
        hidden
        onChange={(e) => void importFile(e.target.files?.[0])}
      />
      {showMaker && contentType === "sound" && <SoundMaker
        asset={editingAsset} defaultName={nextSoundName} onSave={saveAsset}
        placement={!!selected}
        onDelete={editingAsset ? deleteSymbol : undefined}
        onClose={() => { setShowMaker(false); setEditingAsset(undefined); setSelected(null); }}
      />}
      {showMaker && contentType !== "sound" && (
        <AssetMaker
          asset={editingAsset}
          contentType={contentType}
          onSave={saveAsset}
          placement={!!selected}
          onDelete={editingAsset ? deleteSymbol : undefined}
          onClose={() => {
            setShowMaker(false);
            setEditingAsset(undefined); setSelected(null);
          }}
        />
      )}
      {newDialog && (
        <Dialog title={t("다시 시작")} onClose={() => setNewDialog(false)}>
          <p>{t("현재 작업이 삭제됩니다.")}</p>
          <div className="new-actions">
            <button onClick={saveFile}>
              {t("현재 파일 저장")}
            </button>
            <button className="primary" onClick={newWorld}>
              {t("다시 시작")}
            </button>
          </div>
        </Dialog>
      )}
      {saveStatus.includes("부족") && (
        <div className="save-error" role="alert">
          {t("저장 공간이 부족합니다.")}{" "}
          <button onClick={saveFile}>{t("파일 저장")}</button>
        </div>
      )}
      {toast && (
        <div className="toast" role="status">
          {t(toast)}
        </div>
      )}
      {meeting?.error && <div className="toast" role="status">{meeting.error}</div>}
    </main>
  );
}

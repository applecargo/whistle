// 사운드 기호: 사운드 id로 정해지는 16×16 픽셀 그림(좌우 대칭). 저장하지 않아도 누가 열든 같은 사운드는 같은 그림이다.
const SIZE = 16;

function pixels(seed: string) {
  let value = 2166136261;
  for (let i = 0; i < seed.length; i++) value = Math.imul(value ^ seed.charCodeAt(i), 16777619);
  const random = () => (value = (Math.imul(value, 1664525) + 1013904223) >>> 0) / 4294967296;
  const cells: [number, number][] = [];
  for (let y = 0; y < SIZE; y++)
    for (let x = 0; x < SIZE / 2; x++)
      if (random() < .45) cells.push([x, y], [SIZE - 1 - x, y]);
  return cells;
}

const cache = new Map<string, [number, number][]>();

export function SoundGlyph({ color = "currentColor", seed = "" }: { color?: string; seed?: string }) {
  if (!cache.has(seed)) cache.set(seed, pixels(seed));
  return <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="site-glyph" aria-hidden="true" style={{ color }} shapeRendering="crispEdges">
    <path d={cache.get(seed)!.map(([x, y]) => `M${x} ${y}h1v1h-1z`).join("")} fill="currentColor" />
  </svg>;
}

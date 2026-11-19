/**
 * The pixel koi: two fish drifting through the start screen, a small one that swims while Riff
 * works, and the placeholder mark (a pixel yin-yang). Drawn on low-resolution canvases scaled up
 * with `image-rendering: pixelated`, so every pixel stays crisp. Motion stops for reduced motion.
 */
import { useEffect, useRef } from "react";

const KOI_LIGHT = [
  "...........FF.....",
  "...........FFF....",
  "FF.....WWWWWWWW...",
  ".FFWWWWWOOWWWOOW..",
  "..FFWWOOOOWWOOOWWW",
  ".FFWWWWWOOWWWOOW..",
  "FF.....WWWWWWWW...",
  "...........FFF....",
  "...........FF.....",
];
const KOI_DARK = [
  "...........FF.....",
  "...........FFF....",
  "FF.....OOOOKKOO...",
  ".FFOOKKOOOOWWOOO..",
  "..FFOKKOOWWWOOKOOO",
  ".FFOOOOOOWWOOKKO..",
  "FF.....OOKKOOOO...",
  "...........FFF....",
  "...........FF.....",
];
const PAL_LIGHT: Record<string, string> = { W: "#F2ECE3", O: "#E9552F", F: "#F2ECE3" };
const PAL_DARK: Record<string, string> = { O: "#EE7A34", K: "#0C1116", W: "#F2ECE3", F: "#EE7A34" };

/** Sample the sprite through a rotation and a tail wave, one canvas pixel at a time. */
function drawFish(ctx: CanvasRenderingContext2D, sprite: string[], pal: Record<string, string>, cx: number, cy: number, angle: number, phase: number, alpha = 1): void {
  const ca = Math.cos(angle);
  const sa = Math.sin(angle);
  const X = Math.round(cx);
  const Y = Math.round(cy);
  for (let dy = -10; dy <= 10; dy++) {
    for (let dx = -10; dx <= 10; dx++) {
      const u = dx * ca + dy * sa;
      const v = -dx * sa + dy * ca;
      const col = Math.round(u) + 9;
      if (col < 0 || col > 17) continue;
      const bend = Math.sin(phase - col * 0.45) * 1.15 * (1 - col / 17);
      const row = Math.round(v - bend) + 4;
      if (row < 0 || row > 8) continue;
      const ch = sprite[row]![col]!;
      if (ch === ".") continue;
      ctx.globalAlpha = (ch === "F" ? 0.42 : 1) * alpha;
      ctx.fillStyle = pal[ch]!;
      ctx.fillRect(X + dx, Y + dy, 1, 1);
    }
  }
  ctx.globalAlpha = 1;
}

const reducedMotion = () => {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
};

/** Run `frame(t)` every animation frame, or once when motion is reduced. */
function useFrames(frame: (t: number) => void, deps: unknown[]): void {
  useEffect(() => {
    if (reducedMotion()) {
      frame(22);
      return;
    }
    let raf = 0;
    const tick = (now: number) => {
      frame(now / 1000);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, deps);
}

const SCALE = 4;

/**
 * Two koi on slow looping paths across the whole container; the dark one trails the light one.
 * A fish fades while it swims beneath text (anything marked `.calm`), so words stay readable.
 */
export function Pond({ dim = false }: { dim?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const zones = useRef<{ x0: number; y0: number; x1: number; y1: number }[]>([]);
  const fade = useRef([1, 1]);
  useEffect(() => {
    const measure = () => {
      const canvas = ref.current;
      const box = canvas?.getBoundingClientRect();
      if (!canvas || !box) return;
      zones.current = [...(canvas.parentElement?.querySelectorAll(".calm") ?? [])].map((el) => {
        const r = el.getBoundingClientRect();
        return { x0: (r.left - box.left) / SCALE, y0: (r.top - box.top) / SCALE, x1: (r.right - box.left) / SCALE, y1: (r.bottom - box.top) / SCALE };
      });
    };
    measure();
    const t = setInterval(measure, 300);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    const canvas = ref.current;
    const parent = canvas?.parentElement;
    if (!canvas || !parent) return;
    const fit = () => {
      const w = Math.max(40, Math.floor(parent.clientWidth / SCALE));
      const h = Math.max(40, Math.floor(parent.clientHeight / SCALE));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        canvas.style.width = `${w * SCALE}px`;
        canvas.style.height = `${h * SCALE}px`;
      }
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);
  useFrames((t) => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    const path = (tt: number, rx: number, ry: number) => ({ x: W / 2 + rx * Math.sin(tt * 0.12), y: H / 2 + ry * Math.sin(tt * 0.07 + 0.7) });
    const at = (tt: number, rx: number, ry: number) => {
      const p = path(tt, rx, ry);
      const q = path(tt + 0.05, rx, ry);
      return { ...p, a: Math.atan2(q.y - p.y, q.x - p.x) };
    };
    const dark = at(t - 6.5, W / 2 - 16, H / 2 - 20);
    const light = at(t, W / 2 - 12, H / 2 - 12);
    // Ease each fish toward faint while any part of it is under text, and back when it's clear.
    const under = (p: { x: number; y: number }) => zones.current.some((z) => p.x + 9 > z.x0 && p.x - 9 < z.x1 && p.y + 5 > z.y0 && p.y - 5 < z.y1);
    [dark, light].forEach((p, i) => (fade.current[i] = fade.current[i]! + ((under(p) ? 0.12 : 1) - fade.current[i]!) * 0.08));
    drawFish(ctx, KOI_DARK, PAL_DARK, dark.x, dark.y, dark.a, t * 3.6 + 1.3, fade.current[0]);
    drawFish(ctx, KOI_LIGHT, PAL_LIGHT, light.x, light.y, light.a, t * 3.6, fade.current[1]);
  }, []);
  return <canvas ref={ref} className={`pond${dim ? " dim" : ""}`} aria-hidden="true" />;
}

/** The small koi beside "Riff is working". It holds still while Riff waits for an answer. */
export function MiniKoi({ paused = false }: { paused?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useFrames((t) => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, 20, 10);
    drawFish(ctx, KOI_LIGHT, PAL_LIGHT, 10, 5, 0, paused ? 0 : t * 7);
  }, [paused]);
  return <canvas ref={ref} className="minikoi" width={20} height={10} aria-hidden="true" />;
}

/** Placeholder mark: a 12×12 pixel yin-yang in koi white and orange (the logo is not decided yet). */
const MARK_CELLS = (() => {
  const N = 12;
  const R = 6;
  const out: { x: number; y: number; light: boolean }[] = [];
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const x = i + 0.5 - R;
      const y = j + 0.5 - R;
      if (Math.hypot(x, y) > R) continue;
      let light = x < 0;
      const top = Math.hypot(x, y + R / 2);
      const bottom = Math.hypot(x, y - R / 2);
      if (top < R / 2) light = true;
      if (bottom < R / 2) light = false;
      if (top < R / 6 + 0.35) light = false;
      if (bottom < R / 6 + 0.35) light = true;
      out.push({ x: i, y: j, light });
    }
  }
  return out;
})();

export function Mark({ size = 20 }: { size?: number }) {
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 12 12" shapeRendering="crispEdges" aria-hidden="true">
      {MARK_CELLS.map((c) => (
        <rect key={`${c.x}-${c.y}`} x={c.x} y={c.y} width={1} height={1} fill={c.light ? "#F2ECE3" : "#EE6E32"} />
      ))}
    </svg>
  );
}

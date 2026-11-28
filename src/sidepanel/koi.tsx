/**
 * The koi: two fish drifting through the start screen, a small one that swims while Riff works,
 * and the placeholder mark (two koi curled into each other, yin-yang style). Each fish is a bending
 * spine with a width profile: a white kohaku with red patches and a dark showa (charcoal, red and
 * a little white), both with long, see-through fins that fade toward their tips and trail the
 * body's wave. Motion stops for reduced motion.
 */
import { useEffect, useId, useRef } from "react";

type Variant = "light" | "dark";
/** How much of the fish to draw: everything, fins without rays, or bodies and tails only. */
type Detail = "full" | "medium" | "small";
type XY = [number, number];
type Pt = { x: number; y: number; a: number; nx: number; ny: number };
/** A see-through fin: its outline, its rays, and the line its fade runs along (root to tip). `root` blends it out of the body's colour. */
type Fin = { d: string; rays: string; from: XY; to: XY; a0: number; a1: number; ray: number; root?: string };
type Ellipse = { cx: number; cy: number; rx: number; ry: number; deg: number; fill: string };
type Shape = { body: string; under: Fin[]; over: Fin[]; patches: Ellipse[] };
/** Where a swimming fish is and how it bends. `a` is the heading; `curl` bends the body along a turn. */
type Pose = { x: number; y: number; a: number; len: number; phase: number; curl?: number; amp?: number };

const INK = "#F2ECE3";
const RED = "#E9552F";
const SUMI = "#313841"; // the dark koi's charcoal, a step lighter than the panel so it still holds its shape
const FIN = "236, 240, 244"; // a cool, watery white
const WATER = "#3E566C"; // the mark's disc: light enough for the dark koi, dark enough for the white one
const BASE: Record<Variant, string> = { light: INK, dark: SUMI };

/**
 * Patches in body coordinates: [along the body 0–1, across it −1–1, rx, ry (× length, for a fish
 * 0.13 lengths wide), colour, kept on small marks]. Overlaps merge. The light koi is a kohaku
 * (white with red); the dark one is a showa (charcoal with red and a little white).
 */
const PATCHES: Record<Variant, [number, number, number, number, string, boolean?][]> = {
  light: [
    [0.1, 0.05, 0.11, 0.1, RED],
    [0.2, 0.35, 0.08, 0.07, RED],
    [0.48, -0.25, 0.13, 0.1, RED],
    [0.58, 0.3, 0.09, 0.07, RED],
    [0.83, 0, 0.06, 0.05, RED],
  ],
  dark: [
    [0.12, 0.1, 0.12, 0.1, RED, true],
    [0.02, 0, 0.03, 0.05, INK],
    [0.42, 0.3, 0.13, 0.09, RED, true],
    [0.56, -0.4, 0.1, 0.07, RED],
    [0.3, -0.75, 0.09, 0.04, INK],
    [0.76, 0.25, 0.06, 0.045, INK],
  ],
};

const N = 22; // body spine points
const M = 15; // tail spine points past the body
const SPINE = 0.74; // body share of a swimming fish's length; the tail adds about 0.53 more
const DEG = 180 / Math.PI;
const n2 = (v: number) => v.toFixed(2);
const fmt = (p: XY) => `${n2(p[0])} ${n2(p[1])}`;
const mid = (p: XY, q: XY): XY => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
const off = (p: Pt, d: number): XY => [p.x + p.nx * d, p.y + p.ny * d];

/** Body half-width at s (0 nose, 1 base of the tail), as a share of the widest point. */
const width = (s: number) => (s < 0.3 ? Math.sin(((s / 0.3) * Math.PI) / 2) ** 0.55 : 1 - 0.88 * ((s - 0.3) / 0.7) ** 1.25);

/** Heading and normal at each point of a centreline that runs nose (or root) first. */
function along(c: XY[]): Pt[] {
  return c.map(([x, y], i) => {
    const [x0, y0] = c[Math.max(0, i - 1)]!;
    const [x1, y1] = c[Math.min(c.length - 1, i + 1)]!;
    const a = Math.atan2(y0 - y1, x0 - x1);
    return { x, y, a, nx: -Math.sin(a), ny: Math.cos(a) };
  });
}

/** A smooth closed curve through the midpoints, using each point as a control point. */
function closed(pts: XY[]): string {
  let d = `M${fmt(mid(pts[pts.length - 1]!, pts[0]!))}`;
  pts.forEach((p, i) => (d += `Q${fmt(p)} ${fmt(mid(p, pts[(i + 1) % pts.length]!))}`));
  return `${d}Z`;
}

function open(pts: XY[]): string {
  if (pts.length < 2) return "";
  let d = `M${fmt(pts[0]!)}`;
  for (let i = 1; i < pts.length - 1; i++) d += `Q${fmt(pts[i]!)} ${fmt(mid(pts[i]!, pts[i + 1]!))}`;
  return `${d}L${fmt(pts[pts.length - 1]!)}`;
}

/** Outline of a strip around a centreline with the given half-widths. */
const strip = (C: Pt[], h: number[]): XY[] => [...C.map((p, j) => off(p, h[j]!)), ...C.map((p, j) => off(p, -h[j]!)).reverse()];

/** A long pectoral or pelvic fin: it sweeps back from the body, curls toward the tail and ripples. */
function limb(P: Pt[], W: number[], s: number, side: 1 | -1, Lf: number, b0: number, phase: number, rayed: boolean, a0: number): Fin {
  const k = P[Math.round(s * (N - 1))]!;
  const w = W[Math.round(s * (N - 1))]!;
  const K = 9;
  const step = Lf / (K - 1);
  const tx = Math.cos(k.a);
  const ty = Math.sin(k.a);
  let [x, y] = off(k, w * side * 0.75);
  const c: XY[] = [];
  for (let j = 0; j < K; j++) {
    const u = j / (K - 1);
    const b = b0 - 0.35 * u + 0.22 * Math.sin(phase * 0.45 + (side > 0 ? 0 : 0.8) - u * 2.4);
    if (j > 0) {
      x += (-tx * Math.cos(b) + k.nx * side * Math.sin(b)) * step;
      y += (-ty * Math.cos(b) + k.ny * side * Math.sin(b)) * step;
    }
    c.push([x, y]);
  }
  const C = along(c);
  const h = C.map((_, j) => {
    const u = j / (K - 1);
    return Math.max(Lf * 0.03, Lf * 0.3 * (u < 0.7 ? (u / 0.7) ** 0.6 : Math.sqrt(Math.max(0, 1 - ((u - 0.7) / 0.3) ** 2))));
  });
  const rays = rayed ? [-0.6, -0.2, 0.2, 0.6].map((f) => open(C.slice(1, -1).map((p, j) => off(p, h[j + 1]! * f)))).join("") : "";
  return { d: closed(strip(C, h)), rays, from: c[0]!, to: c[K - 1]!, a0, a1: 0.06, ray: Lf * 0.018 };
}

/** The long forked tail: it fans out from the base of the body and keeps the body's wave going. */
function tailFin(T: Pt[], wEnd: number, spread: number, rayed: boolean, a0: number, a1: number, root: string): Fin {
  // It widens from the body, then the lobes draw in a little toward their soft tips.
  const h = T.map((_, j) => wEnd + spread * (j / M) ** 0.75 * (1 - 0.3 * Math.max(0, (j / M - 0.7) / 0.3) ** 2));
  const J0 = Math.round(0.62 * M);
  const fork = (j: number) => (j <= J0 ? 0 : (0.3 * (j - J0)) / (M - J0));
  const up = T.map((p, j) => off(p, h[j]!));
  const inUp = T.slice(J0).map((p, i) => off(p, h[J0 + i]! * fork(J0 + i))).reverse();
  const inLow = T.slice(J0 + 1).map((p, i) => off(p, -h[J0 + 1 + i]! * fork(J0 + 1 + i)));
  const low = T.map((p, j) => off(p, -h[j]!)).reverse();
  const rays = rayed
    ? [-0.85, -0.6, -0.35, 0.35, 0.6, 0.85]
        .map((f) => open(T.filter((_, j) => Math.abs(f) > fork(j) + 0.05).map((p) => off(p, h[T.indexOf(p)]! * f))))
        .join("")
    : "";
  return { d: closed([...up, ...inUp, ...inLow, ...low]), rays, from: [T[0]!.x, T[0]!.y], to: [T[M]!.x, T[M]!.y], a0, a1, ray: spread * 0.03, root };
}

/** A thin dorsal fin along the back, seen from above. */
function dorsal(P: Pt[], len: number): Fin {
  const i0 = Math.round(0.3 * (N - 1));
  const i1 = Math.round(0.64 * (N - 1));
  const C = P.slice(i0, i1 + 1);
  const h = C.map((_, j) => len * 0.014 * Math.sin((Math.PI * j) / (C.length - 1)) + 0.01);
  return { d: closed(strip(C, h)), rays: "", from: [C[0]!.x, C[0]!.y], to: [C[C.length - 1]!.x, C[C.length - 1]!.y], a0: 0.3, a1: 0.1, ray: 0 };
}

type Build = { len: number; wide: number; phase: number; detail: Detail; fin?: number; spread?: number };

/** The fish as SVG path data, so the canvas (via Path2D) and the SVG mark share one drawing. */
function koiShape(body: XY[], tail: XY[], v: Variant, o: Build): Shape {
  const P = along(body);
  const W = P.map((_, i) => o.len * o.wide * width(i / (N - 1)));
  // The head rounds off within the first spine step, so sample that step more finely for the outline.
  const nose = [0.04, 0.15, 0.35, 0.6].map((f) => {
    const [p, q] = [P[0]!, P[1]!];
    return { pt: { ...p, x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f }, w: o.len * o.wide * width(f / (N - 1)) };
  });
  const outline = strip([P[0]!, ...nose.map((n) => n.pt), ...P.slice(1)], [0, ...nose.map((n) => n.w), ...W.slice(1)]);
  const T = along(tail);
  const fin = o.fin ?? 1;
  const spread = o.len * 0.24 * (o.spread ?? 1);
  const under: Fin[] = [];
  const over: Fin[] = [];
  if (o.detail === "small") {
    under.push(tailFin(T, W[N - 1]!, spread, false, 0.85, 0.45, BASE[v]));
  } else {
    const full = o.detail === "full";
    under.push(tailFin(T, W[N - 1]!, spread, full, 0.6, 0.06, BASE[v]));
    if (full) for (const side of [1, -1] as const) under.push(limb(P, W, 0.55, side, o.len * 0.15 * fin, 0.55, o.phase + 1.4, false, 0.45));
    for (const side of [1, -1] as const) under.push(limb(P, W, 0.2, side, o.len * 0.36 * fin, 0.95, o.phase, full, 0.6));
    if (full) over.push(dorsal(P, o.len));
  }
  const patches = PATCHES[v]
    .filter((q) => o.detail !== "small" || q[5])
    .map(([s, t, rx, ry, fill]) => {
      const i = Math.round(s * (N - 1));
      const p = P[i]!;
      const [cx, cy] = off(p, W[i]! * t);
      return { cx, cy, rx: o.len * rx, ry: (ry / 0.13) * o.len * o.wide, deg: p.a * DEG, fill };
    });
  return { body: closed(outline), under, over, patches };
}

/** Walk back from the nose, turning by `curl` and a wave that grows toward the tail and keeps going through it. */
function swim(p: Pose): { body: XY[]; tail: XY[] } {
  const ds = (p.len * SPINE) / (N - 1);
  const amp = p.amp ?? 0.3;
  const pts: XY[] = [];
  let x = p.x;
  let y = p.y;
  for (let i = 0; i < N + M; i++) {
    const s = i / (N - 1);
    const grow = s <= 1 ? s ** 1.6 : 1 + 1.3 * (s - 1);
    const a = p.a + (p.curl ?? 0) * s + amp * grow * Math.sin(p.phase - s * 4.2);
    if (i > 0) {
      x -= ds * Math.cos(a);
      y -= ds * Math.sin(a);
    }
    pts.push([x, y]);
  }
  return { body: pts.slice(0, N), tail: pts.slice(N - 1) };
}

/** Colour stops for a fin's fade: from the body's colour (when it has a root), through the fin's start, to its tip. */
function stops(f: Fin, a0: number, a1: number, alpha = 1): [number, string, number][] {
  const s: [number, string, number][] = [
    [0, FIN, a0 * alpha],
    [1, FIN, a1 * alpha],
  ];
  if (f.root) s.splice(0, 1, [0, f.root, alpha], [0.14, FIN, a0 * alpha]);
  return s;
}

const hex = (c: string) => (c.startsWith("#") ? [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16)).join(", ") : c);

function fadeFill(ctx: CanvasRenderingContext2D, f: Fin, s: [number, string, number][]): CanvasGradient {
  const g = ctx.createLinearGradient(f.from[0], f.from[1], f.to[0], f.to[1]);
  for (const [at, c, a] of s) g.addColorStop(at, `rgba(${hex(c)}, ${a})`);
  return g;
}

function paintFin(ctx: CanvasRenderingContext2D, f: Fin, alpha: number): void {
  ctx.fillStyle = fadeFill(ctx, f, stops(f, f.a0, f.a1, alpha));
  ctx.fill(new Path2D(f.d));
  if (!f.rays) return;
  ctx.strokeStyle = fadeFill(ctx, f, stops({ ...f, root: undefined }, 0.32, 0.04, alpha));
  ctx.lineWidth = f.ray;
  ctx.lineCap = "round";
  ctx.stroke(new Path2D(f.rays));
}

/** Fins and tail under the body, then the body, its patches clipped to it, and the dorsal fin on top. */
function paintFish(ctx: CanvasRenderingContext2D, p: Pose, v: Variant, detail: Detail, alpha = 1, fin = 1): void {
  const { body, tail } = swim(p);
  const shape = koiShape(body, tail, v, { len: p.len, wide: 0.13, phase: p.phase, detail, fin });
  shape.under.forEach((f) => paintFin(ctx, f, alpha));
  const outline = new Path2D(shape.body);
  ctx.globalAlpha = alpha;
  ctx.fillStyle = BASE[v];
  ctx.fill(outline);
  ctx.save();
  ctx.clip(outline);
  for (const e of shape.patches) {
    ctx.fillStyle = e.fill;
    ctx.beginPath();
    ctx.ellipse(e.cx, e.cy, e.rx, e.ry, e.deg / DEG, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
  ctx.globalAlpha = 1;
  shape.over.forEach((f) => paintFin(ctx, f, alpha));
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

/** Size a canvas's backing store to its CSS size at the screen's pixel density. */
function sharp(canvas: HTMLCanvasElement, w: number, h: number): CanvasRenderingContext2D | null {
  const dpr = window.devicePixelRatio || 1;
  const bw = Math.round(w * dpr);
  const bh = Math.round(h * dpr);
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw;
    canvas.height = bh;
  }
  const ctx = canvas.getContext("2d");
  ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

const POND_LEN = 80;

/**
 * Two koi on slow looping paths across the whole container; the dark one trails the white one.
 * Each body bends along its own turn. A fish fades while it swims beneath text (anything marked
 * `.calm`), so words stay readable.
 */
export function Pond({ dim = false }: { dim?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const size = useRef({ w: 0, h: 0 });
  const zones = useRef<{ x0: number; y0: number; x1: number; y1: number }[]>([]);
  const fade = useRef([1, 1]);
  const last = useRef(22);
  const frame = useRef<(t: number) => void>(() => {});

  frame.current = (t: number) => {
    last.current = t;
    const canvas = ref.current;
    const { w: W, h: H } = size.current;
    const ctx = canvas && W > 0 ? sharp(canvas, W, H) : null;
    if (!ctx) return;
    ctx.clearRect(0, 0, W, H);
    const path = (tt: number, rx: number, ry: number) => ({ x: W / 2 + rx * Math.sin(tt * 0.12), y: H / 2 + ry * Math.sin(tt * 0.07 + 0.7) });
    const dt = 0.05;
    const heading = (tt: number, rx: number, ry: number) => {
      const p = path(tt, rx, ry);
      const q = path(tt + dt, rx, ry);
      return { ...p, a: Math.atan2(q.y - p.y, q.x - p.x), speed: Math.hypot(q.x - p.x, q.y - p.y) / dt };
    };
    // The body trails the head along the path: it bends by how far the heading turns while the fish swims its own length.
    const pose = (tt: number, rx: number, ry: number, phase: number): Pose => {
      const now = heading(tt, rx, ry);
      let turn = now.a - heading(tt - dt, rx, ry).a;
      turn -= Math.round(turn / (2 * Math.PI)) * 2 * Math.PI;
      const curl = (-turn / dt) * ((POND_LEN * SPINE) / Math.max(now.speed, 1e-3));
      return { x: now.x, y: now.y, a: now.a, len: POND_LEN, phase, curl: Math.max(-1.6, Math.min(1.6, curl)) };
    };
    const dark = pose(t - 6.5, Math.max(0, W / 2 - 64), Math.max(0, H / 2 - 80), t * 3.2 + 1.3);
    const light = pose(t, Math.max(0, W / 2 - 48), Math.max(0, H / 2 - 48), t * 3.2);
    // Ease each fish toward faint while any part of it is under text, and back when it's clear.
    const rx = POND_LEN * 0.65;
    const ry = POND_LEN * 0.4;
    const under = (p: Pose) => zones.current.some((z) => p.x + rx > z.x0 && p.x - rx < z.x1 && p.y + ry > z.y0 && p.y - ry < z.y1);
    [dark, light].forEach((p, i) => (fade.current[i] = fade.current[i]! + ((under(p) ? 0.12 : 1) - fade.current[i]!) * 0.08));
    paintFish(ctx, dark, "dark", "full", fade.current[0]);
    paintFish(ctx, light, "light", "full", fade.current[1]);
  };

  useEffect(() => {
    const measure = () => {
      const box = ref.current?.getBoundingClientRect();
      if (!box) return;
      zones.current = [...(ref.current?.parentElement?.querySelectorAll(".calm") ?? [])].map((el) => {
        const r = el.getBoundingClientRect();
        return { x0: r.left - box.left, y0: r.top - box.top, x1: r.right - box.left, y1: r.bottom - box.top };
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
      const w = Math.max(160, parent.clientWidth);
      const h = Math.max(160, parent.clientHeight);
      size.current = { w, h };
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      frame.current(last.current); // redraw now, so a still pond (reduced motion) survives a resize
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  useFrames((t) => frame.current(t), []);
  return <canvas ref={ref} className={`pond${dim ? " dim" : ""}`} aria-hidden="true" />;
}

const MINI = { w: 40, h: 20, len: 30 };

/** The small koi beside "Riff is working". It holds still while Riff waits for an answer. */
export function MiniKoi({ paused = false }: { paused?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useFrames((t) => {
    const ctx = ref.current ? sharp(ref.current, MINI.w, MINI.h) : null;
    if (!ctx) return;
    ctx.clearRect(0, 0, MINI.w, MINI.h);
    // Centre the whole fish, nose to tail tip (about 1.27 lengths), in the box.
    const pose = { x: MINI.w / 2 + MINI.len * 0.635, y: MINI.h / 2, a: 0, len: MINI.len, phase: paused ? 0 : t * 6, amp: 0.34 };
    paintFish(ctx, pose, "light", "medium", 1, 0.55);
  }, [paused]);
  return <canvas ref={ref} className="minikoi" aria-hidden="true" />;
}

/**
 * Two slender koi in a 100-unit box, spiralling into each other like a yin-yang: heads near the
 * middle, each nestled in the other's curl, bodies winding out to the rim, tails streaming on round it.
 */
function markShapes(detail: Detail) {
  const small = detail === "small";
  const R = 47;
  const turn = 1.2 * Math.PI; // how far round each body winds
  const tailTurn = (small ? 0.2 : 0.28) * Math.PI;
  const rHead = small ? 0.2 : 0.18;
  const rTail = small ? 0.84 : 0.78;
  return (
    [
      [-Math.PI / 2, "light"],
      [Math.PI / 2, "dark"],
    ] as const
  ).map(([phi, v]) => {
    const at = (a: number, r: number): XY => [50 + R * r * Math.cos(a), 50 + R * r * Math.sin(a)];
    const body = Array.from({ length: N }, (_, i) => {
      const s = i / (N - 1);
      return at(phi - s * turn, rHead + (rTail - rHead) * s);
    });
    const tail = Array.from({ length: M + 1 }, (_, j) => at(phi - turn - (j / M) * tailTurn, rTail + (j / M) * 0.04));
    let arc = 0;
    for (let i = 1; i < N; i++) arc += Math.hypot(body[i]![0] - body[i - 1]![0], body[i]![1] - body[i - 1]![1]);
    const len = arc / SPINE;
    // Small marks get plumper bodies so the two fish still read at toolbar size.
    const half = (small ? 0.3 : 0.16) * R;
    return { v, shape: koiShape(body, tail, v, { len, wide: half / len, phase: 0, detail, fin: 0.42, spread: 0.32 }) };
  });
}
const MARK: Record<Detail, ReturnType<typeof markShapes>> = { full: markShapes("full"), medium: markShapes("medium"), small: markShapes("small") };

function FinSvg({ f, id }: { f: Fin; id: string }) {
  const grad = (gid: string, s: [number, string, number][]) => (
    <linearGradient id={gid} gradientUnits="userSpaceOnUse" x1={n2(f.from[0])} y1={n2(f.from[1])} x2={n2(f.to[0])} y2={n2(f.to[1])}>
      {s.map(([at, c, a]) => (
        <stop key={at} offset={at} stopColor={`rgb(${hex(c)})`} stopOpacity={n2(a)} />
      ))}
    </linearGradient>
  );
  return (
    <>
      {grad(id, stops(f, f.a0, f.a1))}
      <path d={f.d} fill={`url(#${id})`} />
      {f.rays && (
        <>
          {grad(`${id}r`, stops({ ...f, root: undefined }, 0.32, 0.04))}
          <path d={f.rays} fill="none" stroke={`url(#${id}r)`} strokeWidth={n2(f.ray)} strokeLinecap="round" />
        </>
      )}
    </>
  );
}

/**
 * Placeholder mark: two koi curled into each other (the logo is not decided yet); the white one
 * swims over the dark one, so its fins lie across it. Fins get rays from 48px; below 40px it keeps
 * plumper bodies, tails and the dark koi's red. It sits on a disc of water blue (or `ground`), which
 * the dark koi needs to show; the extension icon is this same mark.
 */
export function Mark({ size = 20, ground = WATER }: { size?: number; ground?: string }) {
  const id = useId().replace(/[^\w-]/g, "");
  const detail: Detail = size >= 48 ? "full" : size >= 40 ? "medium" : "small";
  const fish = MARK[detail];
  return (
    <svg className="mark" xmlns="http://www.w3.org/2000/svg" width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
      <clipPath id={`${id}disc`}>
        <circle cx="50" cy="50" r="50" />
      </clipPath>
      <circle cx="50" cy="50" r="50" fill={ground} />
      {/* The detailed fish sit a little loose in their box; scale them up so they fill the disc. */}
      <g clipPath={`url(#${id}disc)`}>
        <g transform={detail === "small" ? undefined : "translate(50 50) scale(1.12) translate(-50 -50)"}>
          {[...fish].reverse().map(({ v, shape }) => (
            <g key={v}>
              {shape.under.map((f, i) => (
                <FinSvg key={i} f={f} id={`${id}${v}u${i}`} />
              ))}
              <clipPath id={`${id}${v}c`}>
                <path d={shape.body} />
              </clipPath>
              <path d={shape.body} fill={BASE[v]} />
              {shape.patches.length > 0 && (
                <g clipPath={`url(#${id}${v}c)`}>
                  {shape.patches.map((e, i) => (
                    <ellipse key={i} fill={e.fill} cx={n2(e.cx)} cy={n2(e.cy)} rx={n2(e.rx)} ry={n2(e.ry)} transform={`rotate(${n2(e.deg)} ${n2(e.cx)} ${n2(e.cy)})`} />
                  ))}
                </g>
              )}
              {shape.over.map((f, i) => (
                <FinSvg key={i} f={f} id={`${id}${v}o${i}`} />
              ))}
            </g>
          ))}
        </g>
      </g>
    </svg>
  );
}

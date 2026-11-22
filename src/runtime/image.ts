/**
 * image (§4.8): load, draw and compose images into data: URLs. Sources outside the page go through
 * the service worker (fetch + favicon permission), so the world never makes requests itself.
 */
import type { Transport } from "./client.ts";

export interface Layer {
  circle?: { x: number; y: number; r: number; color: string; stroke?: string; strokeWidth?: number };
  rect?: { x: number; y: number; w: number; h: number; color: string; radius?: number };
  text?: { x: number; y: number; text: string; color?: string; size?: number; weight?: string; align?: CanvasTextAlign };
  image?: { src: string; x?: number; y?: number; w?: number; h?: number };
}

const images = new WeakMap<object, HTMLImageElement>();
const COLOR_RE = /^(#[0-9a-f]{3,8}|[a-z]+|rgba?\([\d\s.,%]+\)|hsla?\([\d\s.,%deg]+\))$/i;
const color = (c: unknown, fallback = "#000") => (typeof c === "string" && COLOR_RE.test(c.trim()) ? c.trim() : fallback);

async function decode(dataUrl: string): Promise<HTMLImageElement> {
  const img = new Image();
  img.decoding = "async";
  img.src = dataUrl;
  await img.decode();
  return img;
}

export function makeImage(transport: Transport) {
  const toData = async (src: string): Promise<string> => {
    const s = String(src);
    if (s.startsWith("data:image/")) return s;
    // Is this the page's own favicon? Then the service worker may use Chrome's favicon cache.
    let favicon = false;
    try {
      const abs = new URL(s, location.href).href;
      const icons = [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon" i]')].map((l) => l.href);
      favicon = icons.includes(abs) || abs === `${location.origin}/favicon.ico`;
    } catch {}
    return (await transport.call("image.fetch", { src: s, favicon })) as string;
  };
  const load = async (src: string) => {
    const img = await decode(await toData(src));
    const out = Object.freeze({ width: img.naturalWidth, height: img.naturalHeight });
    images.set(out, img);
    return out;
  };
  const canvas = (w: number, h: number) => {
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.min(4096, Math.round(Number(w) || 1)));
    c.height = Math.max(1, Math.min(4096, Math.round(Number(h) || 1)));
    const g = c.getContext("2d")!;
    const api = {
      width: c.width,
      height: c.height,
      set(props: { fill?: string; stroke?: string; lineWidth?: number; font?: string; alpha?: number; align?: CanvasTextAlign; baseline?: CanvasTextBaseline }) {
        if (props.fill) g.fillStyle = color(props.fill);
        if (props.stroke) g.strokeStyle = color(props.stroke);
        if (props.lineWidth !== undefined) g.lineWidth = Number(props.lineWidth);
        if (props.font) g.font = String(props.font).slice(0, 100);
        if (props.alpha !== undefined) g.globalAlpha = Number(props.alpha);
        if (props.align) g.textAlign = props.align;
        if (props.baseline) g.textBaseline = props.baseline;
        return api;
      },
      clear: () => (g.clearRect(0, 0, c.width, c.height), api),
      fillRect: (x: number, y: number, w2: number, h2: number) => (g.fillRect(+x, +y, +w2, +h2), api),
      strokeRect: (x: number, y: number, w2: number, h2: number) => (g.strokeRect(+x, +y, +w2, +h2), api),
      circle(x: number, y: number, r: number, fill = true) {
        g.beginPath();
        g.arc(+x, +y, Math.max(0, +r), 0, Math.PI * 2);
        fill ? g.fill() : g.stroke();
        return api;
      },
      line(x1: number, y1: number, x2: number, y2: number) {
        g.beginPath();
        g.moveTo(+x1, +y1);
        g.lineTo(+x2, +y2);
        g.stroke();
        return api;
      },
      path(points: [number, number][], close = true, fill = true) {
        g.beginPath();
        points.forEach(([x, y], i) => (i ? g.lineTo(+x, +y) : g.moveTo(+x, +y)));
        if (close) g.closePath();
        fill ? g.fill() : g.stroke();
        return api;
      },
      text: (t: string, x: number, y: number) => (g.fillText(String(t), +x, +y), api),
      draw(img: object, x = 0, y = 0, w2?: number, h2?: number) {
        const el = images.get(img);
        if (!el) throw new Error("draw(): pass an image from image.load()");
        g.drawImage(el, +x, +y, w2 ?? el.naturalWidth, h2 ?? el.naturalHeight);
        return api;
      },
      toDataURL: (type = "image/png") => c.toDataURL(/^image\/(png|jpeg|webp)$/.test(type) ? type : "image/png"),
    };
    return Object.freeze(api);
  };
  /** Draw `src` at size×size and paint layers on top. Layer coordinates are 0–1 (fractions of size). */
  const compose = async (src: string | null, layers: Layer[] = [], size = 32) => {
    const s = Math.max(8, Math.min(512, Math.round(size)));
    const cv = canvas(s, s);
    if (src) {
      try {
        cv.draw(await load(src), 0, 0, s, s);
      } catch {
        // No base image (e.g. the site has no favicon): layers alone.
      }
    }
    for (const l of layers ?? []) {
      if (l.circle) {
        const { x, y, r } = l.circle;
        if (l.circle.stroke) cv.set({ fill: color(l.circle.stroke, "#fff") }).circle(x * s, y * s, r * s + (l.circle.strokeWidth ?? 0.06) * s);
        cv.set({ fill: color(l.circle.color) }).circle(x * s, y * s, r * s);
      }
      if (l.rect) cv.set({ fill: color(l.rect.color) }).fillRect(l.rect.x * s, l.rect.y * s, l.rect.w * s, l.rect.h * s);
      if (l.text) cv.set({ fill: color(l.text.color), font: `${l.text.weight ?? "700"} ${Math.round((l.text.size ?? 0.6) * s)}px system-ui, sans-serif`, align: l.text.align ?? "center", baseline: "middle" }).text(l.text.text, l.text.x * s, l.text.y * s);
      if (l.image) cv.draw(await load(l.image.src), (l.image.x ?? 0) * s, (l.image.y ?? 0) * s, (l.image.w ?? 1) * s, (l.image.h ?? 1) * s);
    }
    return cv.toDataURL();
  };
  return Object.freeze({ load, canvas, compose });
}

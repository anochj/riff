/** Stroke icons, one weight throughout. Decorative: buttons carry their own labels. */
import type { ReactNode } from "react";

function Svg({ size = 20, width = 1.7, children }: { size?: number; width?: number; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={width} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

export const Icon = {
  back: () => <Svg><path d="m15 6-6 6 6 6" /></Svg>,
  chevron: ({ open = false }: { open?: boolean }) => (
    <svg className={`chev${open ? " open" : ""}`} width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="m9 6 6 6-6 6" />
    </svg>
  ),
  settings: () => (
    <Svg width={1.6}>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </Svg>
  ),
  more: () => (
    <svg width={20} height={20} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5.5" cy="12" r="1.4" />
      <circle cx="12" cy="12" r="1.4" />
      <circle cx="18.5" cy="12" r="1.4" />
    </svg>
  ),
  out: () => <Svg size={16} width={2}><path d="M9 6h9v9M18 6 6 18" /></Svg>,
  forward: () => <Svg size={16} width={2}><path d="m9 6 6 6-6 6" /></Svg>,
  down: () => <Svg size={12} width={2.2}><path d="m6 9 6 6 6-6" /></Svg>,
  check: () => <Svg size={16} width={2.2}><path d="m5 12.5 4.5 4.5L19 7.5" /></Svg>,
  plus: () => <Svg><path d="M12 5v14M5 12h14" /></Svg>,
  send: () => <Svg size={16} width={2.4}><path d="M12 19V5M6 11l6-6 6 6" /></Svg>,
  stop: () => (
    <svg width={12} height={12} viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <rect x="1" y="1" width="10" height="10" rx="2.5" />
    </svg>
  ),
  close: () => <Svg size={12} width={2}><path d="M6 6l12 12M18 6 6 18" /></Svg>,
  camera: () => (
    <Svg size={18}>
      <path d="M4 8.5A1.5 1.5 0 0 1 5.5 7H8l1.6-2h4.8L16 7h2.5A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5z" />
      <circle cx="12" cy="12.5" r="3.2" />
    </Svg>
  ),
  photo: () => (
    <Svg size={18}>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <circle cx="9" cy="10" r="1.6" />
      <path d="m20.5 15.5-4.5-4.5-8.5 8.5" />
    </Svg>
  ),
  pick: ({ size = 18 }: { size?: number }) => (
    <Svg size={size}>
      <path d="M5 5l5.5 14 2.2-5.8L18.5 11z" />
      <path d="m13 13 5 5" />
    </Svg>
  ),
  power: () => (
    <Svg size={18}>
      <path d="M12 4v7" />
      <path d="M7.5 7.2a7 7 0 1 0 9 0" />
    </Svg>
  ),
  history: () => (
    <Svg size={18}>
      <path d="M4 12a8 8 0 1 0 2.3-5.7L4 8.5" />
      <path d="M4 4v4.5h4.5" />
      <path d="M12 8v4l3 2" />
    </Svg>
  ),
  download: () => (
    <Svg size={18}>
      <path d="M12 4v11" />
      <path d="m7.5 10.5 4.5 4.5 4.5-4.5" />
      <path d="M5 19.5h14" />
    </Svg>
  ),
  trash: () => (
    <Svg size={18}>
      <path d="M4.5 7h15" />
      <path d="M9.5 7V4.5h5V7" />
      <path d="M6.5 7l.9 12.5h9.2l.9-12.5" />
    </Svg>
  ),
};

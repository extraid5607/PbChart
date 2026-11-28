// Small shared UI primitives: popover menus, dialogs, feed badge.

import type { ComponentChildren, JSX } from 'preact';
import { createPortal } from 'preact/compat';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { X } from 'lucide-preact';
import type { FeedStatus } from '../types';
import { STATE_LABEL } from './store';

export function usePopover() {
  const [rect, setRect] = useState<DOMRect | null>(null);
  return {
    open: rect !== null,
    rect,
    toggle: (e: Event) => {
      const el = e.currentTarget as HTMLElement;
      setRect((r) => (r ? null : el.getBoundingClientRect()));
    },
    close: () => setRect(null),
  };
}

export function Popover({ rect, onClose, children, align = 'left', width }: { rect: DOMRect | null; onClose: () => void; children: ComponentChildren; align?: 'left' | 'right'; width?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!rect || !ref.current) {
      setPos(null);
      return;
    }
    const w = ref.current.offsetWidth;
    const h = ref.current.offsetHeight;
    let left = align === 'right' ? rect.right - w : rect.left;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    let top = rect.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - 6);
    setPos({ left, top });
  }, [rect, align]);

  useEffect(() => {
    if (!rect) return;
    const down = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    // defer so the click that opened the popover doesn't immediately close it
    const id = setTimeout(() => document.addEventListener('pointerdown', down, true), 0);
    document.addEventListener('keydown', key);
    return () => {
      clearTimeout(id);
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('keydown', key);
    };
  }, [rect, onClose]);

  if (!rect) return null;
  const node = (
    <div ref={ref} class="popover" style={{ left: pos ? `${pos.left}px` : '-9999px', top: pos ? `${pos.top}px` : '-9999px', width: width ? `${width}px` : undefined, visibility: pos ? 'visible' : 'hidden' }}>
      {children}
    </div>
  );
  return typeof document !== 'undefined' ? createPortal(node, document.body) : node;
}

export function MenuItem(props: { icon?: JSX.Element; on?: boolean; k?: string; onClick: () => void; children: ComponentChildren }) {
  return (
    <button class={`menu-item${props.on ? ' on' : ''}`} onClick={props.onClick}>
      {props.icon}
      <span>{props.children}</span>
      {props.k ? <span class="k">{props.k}</span> : null}
    </button>
  );
}

export function Dialog({ title, onClose, wide, children }: { title: string; onClose: () => void; wide?: boolean; children: ComponentChildren }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [onClose]);
  return (
    <div class="scrim" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div class={`dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div class="dialog-head">
          <h2>{title}</h2>
          <button class="ibtn" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function PbLogo({ size = 20 }: { size?: number }) {
  const gid = useRef(`pb-${Math.random().toString(36).slice(2, 7)}`).current;
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={gid} x1="4" y1="3" x2="28" y2="29" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#06b6d4" />
          <stop offset="100%" stop-color="#22d3a5" />
        </linearGradient>
      </defs>
      <path d="M16 2.5L26.5 6.3V15.2C26.5 21.8 22 27.1 16 29.2C10 27.1 5.5 21.8 5.5 15.2V6.3L16 2.5Z" stroke={`url(#${gid})`} stroke-width="2.1" stroke-linejoin="round" fill="rgba(11,14,20,0.65)" />
      <line x1="10.5" y1="13" x2="10.5" y2="22" stroke="#22d3a5" stroke-width="1.3" stroke-linecap="round" />
      <rect x="9.1" y="15.2" width="2.8" height="4.8" rx="0.6" fill="#22d3a5" />
      <line x1="16" y1="10" x2="16" y2="22.5" stroke="#22d3a5" stroke-width="1.3" stroke-linecap="round" />
      <rect x="14.6" y="12.5" width="2.8" height="7.5" rx="0.6" fill="#22d3a5" />
      <line x1="21.5" y1="7.5" x2="21.5" y2="21.5" stroke="#06b6d4" stroke-width="1.3" stroke-linecap="round" />
      <rect x="20.1" y="9.8" width="2.8" height="9.2" rx="0.6" fill="#06b6d4" />
      <path d="M6.5 20.5Q16.2 18.2 25.2 10.2" stroke={`url(#${gid})`} stroke-width="2" stroke-linecap="round" />
    </svg>
  );
}

export function FeedBadge({ status, onClick }: { status: FeedStatus | undefined; onClick?: () => void }) {
  if (!status) return null;
  const el = (
    <span class={`badge ${status.state}`} title={status.warning ? `${status.detail} — ${status.warning}` : status.detail}>
      {STATE_LABEL[status.state]}
    </span>
  );
  return onClick ? (
    <button onClick={onClick} aria-label={`${STATE_LABEL[status.state]}: ${status.detail}`}>
      {el}
    </button>
  ) : (
    el
  );
}

"use client";

import { useEffect, useRef } from 'react';

const WIDTH = 240;
const HEIGHT = 44;

/** A right-click menu with one entry, at the pointer but always inside the window. */
export function ContextMenu({ x, y, label, onChoose, onClose }: { x: number; y: number; label: string; onChoose: () => void; onClose: () => void }) {
  const menu = useRef<HTMLDivElement>(null);
  const item = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const before = document.activeElement;
    item.current?.focus({ preventScroll: true });
    return () => { if (before instanceof HTMLElement) before.focus({ preventScroll: true }); };
  }, []);

  useEffect(() => {
    const outside = (event: Event) => { if (!menu.current?.contains(event.target as Node)) onClose(); };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('wheel', outside);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('wheel', outside);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);

  return (
    <div ref={menu} role="menu" onContextMenu={(event) => event.preventDefault()}
      // Keys belong to the menu while it is open, not to the editor's shortcuts.
      onKeyDown={(event) => { event.stopPropagation(); if (event.key === 'Escape' || event.key === 'Tab') { event.preventDefault(); onClose(); } }}
      style={{ left: Math.max(0, Math.min(x, window.innerWidth - WIDTH - 8)), top: Math.max(0, Math.min(y, window.innerHeight - HEIGHT - 8)), width: WIDTH }}
      className="fixed z-50 rounded-lg border border-border bg-card p-1 shadow-lg">
      <button ref={item} type="button" role="menuitem" onClick={() => { onClose(); onChoose(); }} className="w-full rounded px-3 py-1.5 text-left text-sm hover:bg-accent focus:bg-accent focus:outline-none">{label}</button>
    </div>
  );
}

// A small context menu for terminal tabs, sidebar rows and projects.
import type React from "react";
import { useEffect } from "react";
import { create } from "zustand";

export interface MenuItem {
  label: string;
  run: () => void;
  disabled?: boolean;
}

const useMenu = create<{ menu: { x: number; y: number; items: MenuItem[] } | null }>(() => ({ menu: null }));

const close = () => useMenu.setState({ menu: null });

/** Opens the menu at the mouse position; no menu without items (the native one stays off too). */
export function openMenu(e: React.MouseEvent, items: MenuItem[]) {
  e.preventDefault();
  e.stopPropagation();
  if (items.length) useMenu.setState({ menu: { x: e.clientX, y: e.clientY, items } });
}

export function ContextMenu() {
  const menu = useMenu((s) => s.menu);
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);
  if (!menu) return null;
  return (
    <div className="context-menu" style={{ left: menu.x, top: menu.y }} onMouseDown={(e) => e.stopPropagation()}>
      {menu.items.map((i) => (
        <button
          key={i.label}
          disabled={i.disabled}
          onClick={() => {
            close();
            i.run();
          }}
        >
          {i.label}
        </button>
      ))}
    </div>
  );
}

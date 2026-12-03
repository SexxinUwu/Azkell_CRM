import { useEffect, useRef } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import type { LucideIcon } from 'lucide-react';
import { springSnappy } from '../lib/motion';
import { haptic } from '../lib/haptics';

export interface DockItem {
  key: string;
  label: string;
  icon: LucideIcon;
  active: boolean;
  /** Color del módulo: el icono va suave en reposo y fuerte cuando está elegido. Sin color, gris. */
  color?: string;
  onSelect: () => void;
}

/**
 * Barra inferior del celular: un botón por módulo, con su nombre, y "Ajustes" al final.
 * Se desliza en horizontal cuando los módulos no caben; el activo se centra solo.
 * Tocar un módulo abre su lista de pantallas (la decide quien usa la barra).
 */
export function ModuleDock({ items }: { items: DockItem[] }) {
  const reduce = useReducedMotion();
  const riel = useRef<HTMLDivElement>(null);
  const activo = items.find(i => i.active)?.key;

  // Mantiene visible el módulo activo (al abrir la app o al navegar)
  useEffect(() => {
    // Espera a que la barra tenga su ancho final (al cargar la app todavía se está armando)
    const t = window.setTimeout(() => {
      const r = riel.current, el = r?.querySelector<HTMLElement>('[data-activo="true"]');
      if (!r || !el) return;
      const a = r.getBoundingClientRect(), b = el.getBoundingClientRect();
      r.scrollTo({ left: r.scrollLeft + (b.left - a.left) - (a.width - b.width) / 2, behavior: reduce ? 'auto' : 'smooth' });
    }, 250);
    return () => window.clearTimeout(t);
  }, [activo, reduce]);

  return (
    <nav className="dock" aria-label="Módulos">
      <div className="dock__riel" ref={riel}>
        {items.map(it => (
          <button key={it.key} type="button" className="dock__item" data-activo={it.active}
            style={it.color ? { '--dock-color': it.color } as React.CSSProperties : undefined}
            aria-current={it.active ? 'page' : undefined}
            onClick={() => { haptic('selection'); it.onSelect(); }}>
            {it.active && (
              <motion.span layoutId="dock-pill" className="dock__pill" transition={reduce ? { duration: 0 } : springSnappy} aria-hidden />
            )}
            <it.icon size={21} strokeWidth={it.active ? 2.1 : 1.8} />
            <span>{it.label}</span>
          </button>
        ))}
      </div>
    </nav>
  );
}

import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { MoreHorizontal } from 'lucide-react';
import { haptic } from '../../core/lib/haptics';

/**
 * Menú de acciones de una orden (rediseño 2026-12).
 * Escritorio: tarjeta flotante que nace del botón, con el resumen de la orden arriba,
 * y un resaltado que se desliza entre opciones.
 * Teléfono: panel que sube desde abajo y se cierra arrastrándolo.
 */

export interface AccionOrden {
  label: string;
  icon: ReactNode;
  /** Color del icono: azul, violeta, rojo, naranja, verde */
  tono: 'azul' | 'violeta' | 'rojo' | 'naranja' | 'verde';
  destructiva?: boolean;
  onSelect: () => void;
}

interface Props {
  acciones: Array<AccionOrden | false | null | undefined>;
  /** Resumen de la orden que encabeza el menú */
  resumen: ReactNode;
  label?: string;
}

const ANCHO = 320;

function esTelefono() {
  try { return window.matchMedia('(max-width: 767px)').matches; } catch { return false; }
}

export function AccionesOrden({ acciones: lista, resumen, label = 'Acciones' }: Props) {
  const acciones = lista.filter(Boolean) as AccionOrden[];
  const [abierto, setAbierto] = useState(false);
  const [activo, setActivo] = useState(0);
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; arriba: boolean } | null>(null);
  const [telefono, setTelefono] = useState(false);
  const boton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const idMenu = useId();
  const reducido = useReducedMotion();

  const normales = acciones.filter(a => !a.destructiva);
  const peligrosas = acciones.filter(a => a.destructiva);
  const ordenadas = [...normales, ...peligrosas];

  function abrir() {
    const tel = esTelefono();
    setTelefono(tel);
    if (!tel) {
      const r = boton.current?.getBoundingClientRect();
      if (r) {
        const altoEstimado = 150 + ordenadas.length * 46;
        const arriba = r.bottom + altoEstimado + 12 > window.innerHeight && r.top > altoEstimado;
        const left = Math.min(window.innerWidth - ANCHO - 12, Math.max(12, r.left));
        setPos(arriba ? { bottom: window.innerHeight - r.top + 8, left, arriba } : { top: r.bottom + 8, left, arriba });
      }
    }
    setActivo(0);
    setAbierto(true);
    haptic('selection');
  }
  const cerrar = (devolverFoco = true) => {
    setAbierto(false);
    if (devolverFoco) boton.current?.focus();
  };
  function elegir(a: AccionOrden) {
    haptic(a.destructiva ? 'warning' : 'selection');
    cerrar(false);
    // Deja terminar la animación de salida antes de abrir otra hoja
    window.setTimeout(() => a.onSelect(), 90);
  }

  // Teclado: flechas, Enter y Escape
  useEffect(() => {
    if (!abierto) return;
    const tecla = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { ev.preventDefault(); cerrar(); return; }
      if (ev.key === 'ArrowDown') { ev.preventDefault(); setActivo(i => (i + 1) % ordenadas.length); return; }
      if (ev.key === 'ArrowUp') { ev.preventDefault(); setActivo(i => (i - 1 + ordenadas.length) % ordenadas.length); return; }
      if (ev.key === 'Enter') { ev.preventDefault(); const a = ordenadas[activo]; if (a) elegir(a); return; }
    };
    const fuera = (ev: PointerEvent) => {
      if (!panel.current?.contains(ev.target as Node) && !boton.current?.contains(ev.target as Node)) cerrar(false);
    };
    const mover = () => cerrar(false);
    document.addEventListener('keydown', tecla);
    document.addEventListener('pointerdown', fuera);
    if (!telefono) window.addEventListener('scroll', mover, true);
    return () => {
      document.removeEventListener('keydown', tecla);
      document.removeEventListener('pointerdown', fuera);
      window.removeEventListener('scroll', mover, true);
    };
  });

  // Al abrir, el foco pasa al menú (lectores de pantalla y teclado)
  useLayoutEffect(() => { if (abierto) panel.current?.focus(); }, [abierto]);

  const lista_ = (
    <div className="aco-lista" role="menu" aria-label={label}>
      {ordenadas.map((a, i) => (
        <div key={a.label}>
          {a.destructiva && i === normales.length && normales.length > 0 && <div className="aco-sep" role="separator" />}
          <motion.button
            type="button"
            role="menuitem"
            className={`aco-item${a.destructiva ? ' aco-item--peligro' : ''}`}
            onClick={() => elegir(a)}
            onPointerEnter={() => setActivo(i)}
            initial={reducido ? false : { opacity: 0, x: telefono ? 0 : -10, y: telefono ? 8 : 0 }}
            animate={{ opacity: 1, x: 0, y: 0 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.35, delay: reducido ? 0 : 0.04 + i * 0.035 }}
          >
            {activo === i && (
              <motion.span layoutId={`aco-resalte-${idMenu}`} className="aco-resalte" transition={{ type: 'spring', bounce: 0.15, duration: 0.3 }} />
            )}
            <span className={`aco-icono aco-icono--${a.tono}`}>{a.icon}</span>
            <span className="aco-texto">{a.label}</span>
          </motion.button>
        </div>
      ))}
    </div>
  );

  return (
    <>
      <button
        ref={boton}
        type="button"
        className={`aco-boton${abierto ? ' aco-boton--abierto' : ''}`}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={abierto}
        aria-controls={abierto ? idMenu : undefined}
        onClick={ev => { ev.stopPropagation(); if (abierto) cerrar(); else abrir(); }}
      >
        <motion.span animate={{ rotate: abierto ? 90 : 0 }} transition={{ type: 'spring', bounce: 0, duration: 0.3 }} style={{ display: 'grid' }}>
          <MoreHorizontal size={18} />
        </motion.span>
      </button>
      {createPortal(
        <AnimatePresence>
          {abierto && (telefono ? (
            <div className="aco-capa" key="tel" onClick={ev => ev.stopPropagation()}>
              <motion.div className="aco-velo" onClick={() => cerrar(false)}
                initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }} />
              <motion.div
                ref={panel}
                id={idMenu}
                tabIndex={-1}
                className="aco-panel aco-panel--tel"
                initial={{ y: '100%' }}
                animate={{ y: 0 }}
                exit={{ y: '100%' }}
                transition={{ type: 'spring', bounce: 0, duration: 0.38 }}
                drag="y"
                dragConstraints={{ top: 0, bottom: 0 }}
                dragElastic={{ top: 0, bottom: 0.6 }}
                onDragEnd={(_, info) => { if (info.offset.y > 90 || info.velocity.y > 600) cerrar(false); }}
              >
                <span className="aco-asa" aria-hidden="true" />
                <div className="aco-resumen">{resumen}</div>
                {lista_}
              </motion.div>
            </div>
          ) : pos && (
            <motion.div
              key="esc"
              ref={panel}
              id={idMenu}
              tabIndex={-1}
              className="aco-panel"
              onClick={ev => ev.stopPropagation()}
              style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: ANCHO, transformOrigin: pos.arriba ? 'bottom left' : 'top left' }}
              initial={reducido ? { opacity: 0 } : { opacity: 0, scale: 0.55, filter: 'blur(8px)' }}
              animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
              exit={reducido ? { opacity: 0 } : { opacity: 0, scale: 0.8, filter: 'blur(4px)', transition: { duration: 0.14 } }}
              transition={{ type: 'spring', bounce: 0.22, duration: 0.42 }}
            >
              <div className="aco-resumen">{resumen}</div>
              {lista_}
            </motion.div>
          ))}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}

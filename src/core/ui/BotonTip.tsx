import './botonesIcono.css';
import { useRef, useState, type ButtonHTMLAttributes } from 'react';
import { createPortal } from 'react-dom';

/**
 * Botón con su nombre al pasar el mouse o al enfocarlo con el teclado.
 * En pantallas táctiles (sin mouse), mantener presionado muestra el nombre sin ejecutar la acción.
 * El rótulo se dibuja fuera de la tabla o tarjeta (portal), así que nunca lo recorta un contenedor con scroll u overflow.
 */
export function BotonTip({ tip, className = '', children, onClick, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { tip: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const presion = useRef<{ timer?: number; mostrado: boolean }>({ mostrado: false });
  const mostrar = () => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    // Centrado bajo el botón, sin salirse de la pantalla
    setPos({ x: Math.min(window.innerWidth - 70, Math.max(70, r.left + r.width / 2)), y: r.bottom + 8 });
  };
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={className}
        aria-label={rest['aria-label'] ?? tip}
        onMouseEnter={mostrar}
        onFocus={mostrar}
        onMouseLeave={() => setPos(null)}
        onBlur={() => setPos(null)}
        onTouchStart={() => {
          presion.current.mostrado = false;
          presion.current.timer = window.setTimeout(() => {
            presion.current.mostrado = true;
            mostrar();
            window.setTimeout(() => setPos(null), 1600);
          }, 450);
        }}
        onTouchEnd={() => window.clearTimeout(presion.current.timer)}
        onTouchMove={() => window.clearTimeout(presion.current.timer)}
        onContextMenu={e => { if (presion.current.mostrado) e.preventDefault(); }}
        onClick={e => {
          // Tras mantener presionado solo se mostró el nombre: no se ejecuta la acción
          if (presion.current.mostrado) { presion.current.mostrado = false; e.preventDefault(); return; }
          setPos(null); onClick?.(e);
        }}
        {...rest}
      >
        {children}
      </button>
      {pos && createPortal(<span role="tooltip" className="tip-flotante" style={{ left: pos.x, top: pos.y }}>{tip}</span>, document.body)}
    </>
  );
}

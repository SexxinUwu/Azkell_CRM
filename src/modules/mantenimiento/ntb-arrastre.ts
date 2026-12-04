// Arrastre con punteros para el tablero de neumáticos (mouse y lápiz; en celular se usa tocar y luego tocar el destino).
// Un gesto sin desplazamiento es un toque. El destino se busca con elementFromPoint: las zonas y las posiciones
// se marcan con data-ntb-zona / data-ntb-pos, y las posiciones del diagrama (NeumaticosEsquema) con su aria-label.
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

export type OrigenLlanta = 'bodega' | 'unidad' | 'reforma' | 'descarte';
export interface ItemArrastre { codigo: string; origen: OrigenLlanta }
export type Destino = { tipo: 'posicion'; posicion: string } | { tipo: 'zona'; zona: 'reforma' | 'descarte' } | { tipo: 'bodega' };

const UMBRAL_PX = 6;
/** Tiempo que hay que mantener presionada una llanta con el dedo para levantarla */
const ESPERA_TACTIL_MS = 220;
const PREFIJO_LABEL = 'Llanta ';

/** Código de posición de un nodo del diagrama o de un chip (o null) */
export function posicionDelNodo(nodo: EventTarget | null): string | null {
  if (!(nodo instanceof Element)) return null;
  const chip = nodo.closest<HTMLElement>('[data-ntb-pos]');
  if (chip?.dataset.ntbPos) return chip.dataset.ntbPos;
  const g = nodo.closest('g[aria-label^="Llanta "]');
  const etiqueta = g?.getAttribute('aria-label') ?? '';
  const pos = etiqueta.slice(PREFIJO_LABEL.length).split(':')[0]?.trim();
  return pos || null;
}

/** Dice qué posición hay bajo un punto de la pantalla (lo usa el lienzo 3D, que no tiene nodos DOM por llanta) */
export type SondaPosicion = (x: number, y: number) => string | null;

/** Posición de un toque o clic: primero por nodo DOM (SVG) y, si no, con la sonda del lienzo 3D */
export function posicionDeEvento(e: { target: EventTarget | null; clientX: number; clientY: number }, sonda: SondaPosicion | null | undefined): string | null {
  return posicionDelNodo(e.target) ?? (sonda ? sonda(e.clientX, e.clientY) : null);
}

/** Destino bajo un punto de la pantalla (o null). Dentro del lienzo 3D (data-nv3) se pregunta a la sonda. */
export function destinoBajo(x: number, y: number, sonda?: SondaPosicion | null): Destino | null {
  // Lo primero bajo el puntero que no sea la llanta que se está llevando (por si algún trazo suyo todavía recibe el puntero)
  const el = document.elementsFromPoint(x, y).find(n => !n.closest('[data-ntb-llevada]')) ?? null;
  if (!el) return null;
  const zona = el.closest<HTMLElement>('[data-ntb-zona]');
  if (zona?.dataset.ntbZona === 'bodega') return { tipo: 'bodega' };
  if (zona?.dataset.ntbZona === 'reforma' || zona?.dataset.ntbZona === 'descarte') {
    return { tipo: 'zona', zona: zona.dataset.ntbZona };
  }
  const pos = posicionDelNodo(el) ?? (sonda && el.closest('[data-nv3]') ? sonda(x, y) : null);
  return pos ? { tipo: 'posicion', posicion: pos } : null;
}

interface Opciones {
  /** Toque sin desplazamiento */
  onTap: (item: ItemArrastre) => void;
  /** Se soltó sobre un destino válido */
  onSoltar: (item: ItemArrastre, destino: Destino) => void;
  /** Sonda del lienzo 3D, si la vista de la unidad es 3D */
  sondaRef?: { current: SondaPosicion | null };
  // Opcionales (la hoja de inspección los usa para levantar la llanta y soltarla en el aire)
  /** Al pasar el umbral: empieza el arrastre */
  onInicio?: (item: ItemArrastre) => void;
  /** En cada movimiento del arrastre, con las coordenadas de pantalla */
  onMover?: (item: ItemArrastre, x: number, y: number) => void;
  /** Se soltó después de arrastrar, fuera de cualquier destino */
  onSoltarAire?: (item: ItemArrastre, x: number, y: number) => void;
  /** El gesto se canceló a mitad del arrastre (el navegador lo interrumpió) */
  onCancelar?: (item: ItemArrastre) => void;
}

/** Dónde se agarró la llanta dentro de su ficha (y el tamaño de la ficha): el neumático que se arrastra la reemplaza justo ahí */
export interface Ancla { dx: number; dy: number; w: number; h: number }
export interface Fantasma extends ItemArrastre { x: number; y: number; ancla?: Ancla }

export function useArrastre(opciones: Opciones) {
  const [fantasma, setFantasma] = useState<Fantasma | null>(null);
  const [sobre, setSobre] = useState<Destino | null>(null);
  // Siempre las últimas funciones, sin reiniciar el gesto cuando la pantalla vuelve a pintar
  const opcionesRef = useRef(opciones);
  opcionesRef.current = opciones;
  const gestoRef = useRef<{ limpiar: () => void } | null>(null);

  useEffect(() => () => gestoRef.current?.limpiar(), []);

  const iniciar = useCallback((e: ReactPointerEvent, item: ItemArrastre) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType === 'mouse') {
      // Sin esto el navegador empieza una selección o un arrastre nativo del texto, cancela el puntero y el gesto se pierde
      e.preventDefault();
      window.getSelection?.()?.removeAllRanges();
    }
    gestoRef.current?.limpiar();
    // Si se agarra una ficha de llanta (bodega, reforma o descarte), se recuerda dónde para levantarla desde ese punto
    let ancla: Ancla | undefined;
    const ficha = e.currentTarget instanceof HTMLElement && e.currentTarget.classList.contains('ntb-tile') ? e.currentTarget : null;
    if (ficha) {
      const r = ficha.getBoundingClientRect();
      ancla = { dx: e.clientX - r.left, dy: e.clientY - r.top, w: r.width, h: r.height };
    }
    const x0 = e.clientX;
    const y0 = e.clientY;
    let movido = false;
    // En pantalla táctil, la llanta se levanta manteniéndola presionada un instante (así el dedo sigue pudiendo desplazar la página).
    // Una vez levantada, se bloquea el desplazamiento para que el gesto no se cancele.
    const tactil = e.pointerType === 'touch';
    let armado = !tactil;
    const temporizador = tactil ? window.setTimeout(() => { armado = true; navigator.vibrate?.(12); }, ESPERA_TACTIL_MS) : 0;
    const bloquearScroll = (te: TouchEvent) => { if (armado && te.cancelable) te.preventDefault(); };
    if (tactil) window.addEventListener('touchmove', bloquearScroll, { passive: false });

    const cortar = () => {
      window.clearTimeout(temporizador);
      window.removeEventListener('touchmove', bloquearScroll);
      window.removeEventListener('pointermove', mover);
      window.removeEventListener('pointerup', soltar);
      window.removeEventListener('pointercancel', cancelar);
      gestoRef.current = null;
      setFantasma(null);
      setSobre(null);
    };

    function mover(ev: PointerEvent) {
      if (!movido) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < UMBRAL_PX) return;
        // Con el dedo, moverse antes de que la llanta se levante es desplazar la página: no se arrastra
        if (!armado) { cortar(); return; }
        movido = true;
        opcionesRef.current.onInicio?.(item);
      }
      setFantasma({ ...item, x: ev.clientX, y: ev.clientY, ancla });
      setSobre(destinoBajo(ev.clientX, ev.clientY, opcionesRef.current.sondaRef?.current));
      opcionesRef.current.onMover?.(item, ev.clientX, ev.clientY);
    }

    function soltar(ev: PointerEvent) {
      cortar();
      if (!movido) {
        opcionesRef.current.onTap(item);
        return;
      }
      const destino = destinoBajo(ev.clientX, ev.clientY, opcionesRef.current.sondaRef?.current);
      if (destino) opcionesRef.current.onSoltar(item, destino);
      else opcionesRef.current.onSoltarAire?.(item, ev.clientX, ev.clientY);
    }

    function cancelar() {
      const habiaArrastre = movido;
      cortar();
      if (habiaArrastre) opcionesRef.current.onCancelar?.(item);
    }

    window.addEventListener('pointermove', mover);
    window.addEventListener('pointerup', soltar);
    window.addEventListener('pointercancel', cancelar);
    gestoRef.current = { limpiar: cortar };
  }, []);

  return { iniciar, fantasma, sobre };
}

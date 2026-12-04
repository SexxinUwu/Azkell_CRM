// Encabezado del listado de neumáticos como el camino de la llanta: cada paso es un almacén o situación con su conteo,
// y al tocarlo se filtra la lista. A la izquierda el camino hasta la unidad; desde «En actividad» salen dos ramas con líneas:
// arriba reforma (reencauche) y abajo descarte. En el teléfono los pasos quedan en dos columnas, sin líneas.
import { ChevronRight } from 'lucide-react';

export type ClaveFlujo = 'activo' | 'disponible' | 'en_actividad' | 'enviar_reforma' | 'en_evaluacion' | 'en_reformadora' | 'esperando_descarte' | 'desactivacion' | 'sin_codigo' | 'provisional';
export type FiltroFlujo = 'TODOS' | ClaveFlujo;

type Tono = 'gris' | 'verde' | 'ambar' | 'rojo' | 'violeta';
interface Paso { clave: ClaveFlujo; etiqueta: string; tono: Tono }

// Camino hasta la unidad (columnas 1, 3 y 5) y rama de reforma (columnas 7, 9 y 11): evaluación antes de la orden
const CAMINO: Paso[] = [
  { clave: 'sin_codigo', etiqueta: 'Sin código', tono: 'violeta' },
  { clave: 'disponible', etiqueta: 'Disponible', tono: 'verde' },
  { clave: 'en_actividad', etiqueta: 'En actividad', tono: 'verde' },
  { clave: 'enviar_reforma', etiqueta: 'Enviar a reforma', tono: 'ambar' },
  { clave: 'en_evaluacion', etiqueta: 'En evaluación', tono: 'ambar' },
  { clave: 'en_reformadora', etiqueta: 'En la reformadora', tono: 'ambar' },
];
const RAMA: Paso[] = [
  { clave: 'esperando_descarte', etiqueta: 'Esperando descarte', tono: 'rojo' },
  { clave: 'desactivacion', etiqueta: 'Desactivadas', tono: 'gris' },
];
const VISTAS: { clave: FiltroFlujo; etiqueta: string }[] = [
  { clave: 'TODOS', etiqueta: 'Todas' },
  { clave: 'activo', etiqueta: 'Activas' },
  { clave: 'provisional', etiqueta: 'Código provisional' },
];

const n = (v: number | undefined) => (v == null ? '—' : v.toLocaleString('es-PE'));

function BotonPaso({ paso, valor, activo, onClick }: { paso: Paso; valor: number | undefined; activo: boolean; onClick: () => void }) {
  return (
    <button type="button" className={`nlf-paso nlf-paso--${paso.tono}${activo ? ' is-activo' : ''}`} aria-pressed={activo} onClick={onClick}>
      <span className="nlf-paso__nombre">{paso.etiqueta}</span>
      <span className="nlf-paso__n">{n(valor)}</span>
    </button>
  );
}

export function FlujoNeumaticos({ conteos, filtro, onFiltro }: {
  conteos: Record<ClaveFlujo, number> | undefined; filtro: FiltroFlujo; onFiltro: (f: FiltroFlujo) => void;
}) {
  // Tocar el paso que ya está elegido vuelve a «Todas»
  const elegir = (c: ClaveFlujo) => onFiltro(filtro === c ? 'TODOS' : c);
  return (
    <div className="nlf" role="group" aria-label="Situación de las llantas">
      <div className="nlf-rejilla">
        {CAMINO.map((p, i) => (
          <div key={p.clave} className="nlf-celda" style={{ gridColumn: i * 2 + 1 }}>
            <BotonPaso paso={p} valor={conteos?.[p.clave]} activo={filtro === p.clave} onClick={() => elegir(p.clave)} />
          </div>
        ))}
        {CAMINO.slice(1).map((p, i) => i === 2 ? null : (
          <ChevronRight key={`f${p.clave}`} className="nlf-flecha" size={16} aria-hidden style={{ gridColumn: i * 2 + 2, gridRow: 1 }} />
        ))}
        {/* Bifurcación desde «En actividad»: recta a reforma y curva hacia el descarte */}
        <svg className="nlf-flecha nlf-rama" viewBox="0 0 40 100" preserveAspectRatio="none" aria-hidden style={{ gridColumn: 6, gridRow: '1 / 3' }}>
          <path d="M0 23 H40" className="nlf-rama__reforma" />
          <path d="M0 23 H6 C24 23 18 77 40 77" className="nlf-rama__descarte" />
        </svg>
        <div className="nlf-celda" style={{ gridColumn: 7, gridRow: 2 }}>
          <BotonPaso paso={RAMA[0]} valor={conteos?.esperando_descarte} activo={filtro === 'esperando_descarte'} onClick={() => elegir('esperando_descarte')} />
        </div>
        <ChevronRight className="nlf-flecha" size={16} aria-hidden style={{ gridColumn: 8, gridRow: 2 }} />
        <div className="nlf-celda" style={{ gridColumn: 9, gridRow: 2 }}>
          <BotonPaso paso={RAMA[1]} valor={conteos?.desactivacion} activo={filtro === 'desactivacion'} onClick={() => elegir('desactivacion')} />
        </div>
        {/* Vistas generales: en el hueco libre bajo el inicio del camino */}
        <div className="nlf-vistas" style={{ gridColumn: '1 / 6', gridRow: 2 }}>
          {VISTAS.map(v => (
            <button key={v.clave} type="button" className="nlf-vista" aria-pressed={filtro === v.clave} onClick={() => onFiltro(v.clave)}>
              {v.etiqueta}
              {v.clave !== 'TODOS' && <span className="nlf-vista__n">{n(conteos?.[v.clave as ClaveFlujo])}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

// Llantas de una orden de reencauche: debajo de cada línea, las llantas que cubre.
//   GET /almacen/entradas/:id/llantas-reencauche
// Con la serie y el DOT se cruza cada llanta con la guía de la reformadora; el estado dice en qué quedó.
import { useQuery } from '@tanstack/react-query';
import { api } from '../../core/api/client';
import { formatMoneda } from '../../core/lib/format';
import './llantas-orden.css';

export interface LlantaOrdenReenc {
  inventario_id: string; id_neumatico: string; estado: string; costo: number | string | null; guia: string | null;
  codigo_llanta: string | null; serie: string | null; codigo_dot: string | null; marca: string | null; modelo: string | null;
  medida: string | null; vida: string | null;
}

const ESTADO: Record<string, { texto: string; tono: string }> = {
  pendiente: { texto: 'Por despachar', tono: 'gris' },
  en_reformadora: { texto: 'En la reformadora', tono: 'ambar' },
  aprobada: { texto: 'Reencauchada', tono: 'verde' },
  rechazada: { texto: 'Rechazada', tono: 'rojo' },
  anulada: { texto: 'Anulada', tono: 'gris' },
};

/** Llantas enlazadas a la orden (solo se pide si tiene líneas de servicio) */
export function useLlantasReencauche(ocId: string, activo: boolean) {
  return useQuery<LlantaOrdenReenc[]>({
    queryKey: ['almacen', 'oc-llantas-reencauche', ocId],
    queryFn: async () => (await api<{ data?: LlantaOrdenReenc[] }>(`/almacen/entradas/${encodeURIComponent(ocId)}/llantas-reencauche`)).data ?? [],
    enabled: activo,
    staleTime: 60_000,
  });
}

/** Las llantas de una línea, con su serie y DOT; avisa si no cuadran con la cantidad de la línea */
export function LlantasDeLinea({ llantas, cantidad, moneda }: { llantas: LlantaOrdenReenc[]; cantidad: number; moneda: 'PEN' | 'USD' }) {
  if (!llantas.length) return null;
  const cuadra = !cantidad || cantidad === llantas.length;
  return (
    <div className="ocl">
      <div className="ocl__cab">
        <span>Llantas de esta línea</span>
        <span className={cuadra ? '' : 'is-mal'}>{llantas.length} de {cantidad || '—'}{cuadra ? '' : ' · no cuadra con la cantidad'}</span>
      </div>
      <ul className="ocl-lista">
        {llantas.map((l, i) => {
          const e = ESTADO[l.estado] ?? { texto: l.estado, tono: 'gris' };
          return (
            <li key={l.id_neumatico} className="ocl-llanta">
              <span className="ocl-n">{i + 1}</span>
              <span className="ocl-codigo">{l.codigo_llanta || l.id_neumatico}</span>
              <span className="ocl-dato"><small>Serie</small>{l.serie || '—'}</span>
              <span className="ocl-dato"><small>DOT</small>{l.codigo_dot || '—'}</span>
              <span className="ocl-dato ocl-dato--ancho"><small>Carcasa</small>{[l.marca, l.modelo].filter(Boolean).join(' ') || '—'} · {l.vida || 'R0'}</span>
              <span className="ocl-dato"><small>Costo</small>{l.costo != null ? formatMoneda(Number(l.costo), moneda) : '—'}</span>
              <span className={`ocl-estado ocl-estado--${e.tono}`}>{e.texto}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

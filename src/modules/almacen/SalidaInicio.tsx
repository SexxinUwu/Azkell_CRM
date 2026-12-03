import { useMemo, useState } from 'react';
import { ChevronRight, ScanLine, Wrench } from 'lucide-react';
import { Sheet } from '../../core/ui/Sheet';
import { Combobox } from '../../core/ui/Combobox';
import { haptic } from '../../core/lib/haptics';
import { useOrdenesTrabajoData } from '../mantenimiento/api';
import { estadoSalida, type SalidaInv } from './api';
import { duracion } from './ControlSalidasSheet';
import './salidas.css';

/**
 * Primer paso de una salida nueva: ¿cómo sale el material?
 * - Desde una OT: lo que pidió el taller se recoge con la lista de recogida (picking) y se despacha.
 *   Si la OT no tiene pedidos, se abre una salida libre ya con la OT y su placa.
 * - Salida libre: se escanea y la lista se arma sola.
 */
export function SalidaInicio({ open, onClose, salidas, puedeDespachar, onLibre, onRecoger }: {
  open: boolean;
  onClose: () => void;
  salidas: SalidaInv[];
  puedeDespachar: boolean;
  onLibre: (preset?: { ticket_ot: string; placa: string; tipo_destino: string }) => void;
  onRecoger: (salida: SalidaInv) => void;
}) {
  const { data: ordenes } = useOrdenesTrabajoData();
  const [conOt, setConOt] = useState(false);

  // Pedidos del taller por recoger: los que más esperan, primero
  const pedidos = useMemo(() => (puedeDespachar ? salidas : [])
    .filter(s => estadoSalida(s) === 'Pendiente' && (s.items ?? []).some(i => i.id != null))
    .sort((a, b) => (Date.parse(a.created_at) || 0) - (Date.parse(b.created_at) || 0)), [salidas, puedeDespachar]);

  const otOpciones = useMemo(() => (ordenes ?? [])
    .filter(o => o.id_ot && !/cerrad|anulad|finaliz/i.test(String(o.estado ?? '')))
    .map(o => ({ value: String(o.id_ot).toUpperCase(), label: String(o.id_ot), description: o.placa ? String(o.placa).toUpperCase() : undefined })), [ordenes]);

  function elegirOt(id: string | null) {
    if (!id) return;
    haptic('selection');
    const pedido = pedidos.find(s => String(s.ticket_ot ?? '').toUpperCase() === id.toUpperCase());
    if (pedido) { onRecoger(pedido); return; }
    const placa = String((ordenes ?? []).find(o => String(o.id_ot).toUpperCase() === id.toUpperCase())?.placa ?? '').toUpperCase();
    onLibre({ ticket_ot: id, placa, tipo_destino: 'Vehiculo' });
  }

  const espera = (s: SalidaInv) => { const t = Date.parse(s.created_at); return Number.isFinite(t) ? duracion(Math.max(0, Math.round((Date.now() - t) / 60000))) : ''; };

  return (
    <Sheet open={open} onClose={() => { setConOt(false); onClose(); }} title="Nueva salida">
      <p className="sal-ini__pregunta">¿Cómo sale el material?</p>
      <div className="sal-ini__grupo">
        <button type="button" className="sal-ini__opcion" aria-expanded={conOt} onClick={() => { haptic('selection'); setConOt(v => !v); }}>
          <Wrench size={24} style={{ color: '#ff9500' }} aria-hidden="true" />
          <span className="sal-ini__texto">
            <strong>Desde una OT</strong>
            <small>Recoges lo que pidió el taller con la lista de recogida</small>
          </span>
          {pedidos.length > 0 && <span className="sal-ini__n">{pedidos.length}</span>}
          <ChevronRight size={18} className="sal-ini__flecha" style={{ transform: conOt ? 'rotate(90deg)' : undefined }} />
        </button>
        {conOt && (
          <div className="sal-ini__ot">
            <Combobox id="sal-ini-ot" options={otOpciones} value={null} onChange={elegirOt} placeholder="Buscar N° OT o placa…" limit={40} />
            <small>Si la OT tiene pedidos, se abre su lista de recogida. Si no, una salida libre con la OT y la placa ya puestas.</small>
          </div>
        )}
        <button type="button" className="sal-ini__opcion" onClick={() => { haptic('selection'); onLibre(); }}>
          <ScanLine size={24} style={{ color: '#af52de' }} aria-hidden="true" />
          <span className="sal-ini__texto">
            <strong>Salida libre</strong>
            <small>Escaneas y la lista se arma sola</small>
          </span>
          <ChevronRight size={18} className="sal-ini__flecha" />
        </button>
      </div>

      {pedidos.length > 0 && (
        <>
          <p className="sal-ini__titulo">Pedidos del taller por recoger</p>
          <div className="sal-ini__grupo">
            {pedidos.slice(0, 12).map(s => {
              const n = (s.items ?? []).length;
              return (
                <button key={s.id} type="button" className="sal-ini__pedido" onClick={() => { haptic('selection'); onRecoger(s); }}>
                  <span className="sal-ini__texto">
                    <strong>{s.ticket_ot || `Salida ${s.id}`}{s.placa ? ` · ${s.placa}` : ''}</strong>
                    <small>{n} {n === 1 ? 'repuesto' : 'repuestos'}{s.responsable ? ` · ${s.responsable}` : ''}</small>
                  </span>
                  <span className="sal-ini__espera">{espera(s)}</span>
                  <ChevronRight size={18} className="sal-ini__flecha" />
                </button>
              );
            })}
          </div>
        </>
      )}
    </Sheet>
  );
}

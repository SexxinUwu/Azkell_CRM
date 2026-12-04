// Gerencia › Aprobación de compras: solo las órdenes por aprobar (pendientes y devueltas), en la bandeja de decisión.
// Celular: lista y hoja que sube; tablet y computadora: lista y orden lado a lado (BandejaAprobacionMovil).
// «Ver todo el detalle» abre la hoja completa de la orden, que también deja aprobar, observar o rechazar.
import '../mantenimiento/mant.css';
import './gerencia.css';
import './gerencia-oc.css';
import { useMemo, useState } from 'react';
import { ClipboardCheck, RefreshCw } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Button, PageLoader } from '../../core/ui/Button';
import { EmptyState, Notice, Page } from '../../core/ui/Display';
import { errorMessage } from '../../core/api/client';
import { useAuth } from '../../core/auth/AuthProvider';
import { haptic } from '../../core/lib/haptics';
import { CLAVE_OC, decidirOrden, useOrdenesCompra, type DecisionOc, type OrdenCompra } from './api';
import { BandejaAprobacionMovil } from './BandejaAprobacionMovil';
import { ConfirmarDecisionSheet } from './ConfirmarDecisionSheet';
import { DetalleOcSheet, type AccionOc } from './DetalleOcSheet';

const DECISION: Record<AccionOc, DecisionOc> = { aprobar: 'Aprobado', rechazar: 'Rechazado', observar: 'Observado' };
const PASADO: Record<AccionOc, string> = { aprobar: 'aprobada', rechazar: 'rechazada', observar: 'observada' };

export function AprobacionesOCPage() {
  const qc = useQueryClient();
  const { can } = useAuth();
  // Sin este permiso se ve la bandeja, pero no hay botones de decisión
  const puedeAccionar = can('gerencia_aprobaciones_oc.aprobar');

  const [detalleId, setDetalleId] = useState<string | null>(null);
  const [accion, setAccion] = useState<{ tipo: AccionOc; orden: OrdenCompra } | null>(null);
  const [comentario, setComentario] = useState('');
  const [confirmado, setConfirmado] = useState(false);
  const [errCampo, setErrCampo] = useState<string | undefined>();
  const [errAccion, setErrAccion] = useState<string | null>(null);
  const [procesando, setProcesando] = useState(false);
  const [msg, setMsg] = useState<{ tipo: 'ok' | 'error'; texto: string } | null>(null);

  const { data, isLoading, isError, error, isFetching } = useOrdenesCompra();
  const lista = useMemo(() => data ?? [], [data]);
  const detalle = detalleId ? lista.find(o => o.id === detalleId) ?? null : null;

  function abrirAccion(tipo: AccionOc, orden: OrdenCompra) {
    if (!puedeAccionar) return;
    haptic('selection');
    setMsg(null); setErrAccion(null); setErrCampo(undefined); setComentario(''); setConfirmado(false);
    setAccion({ tipo, orden });
  }

  function cerrarAccion() {
    setAccion(null); setComentario(''); setConfirmado(false); setErrCampo(undefined); setErrAccion(null);
  }

  async function confirmarAccion() {
    if (!accion || procesando) return;
    const { tipo, orden } = accion;
    const texto = comentario.trim();
    if (tipo === 'aprobar' && !confirmado) return;
    if (tipo !== 'aprobar' && !texto) {
      setErrCampo(tipo === 'rechazar' ? 'Escribe el motivo del rechazo.' : 'Escribe qué sustento técnico o cotización alternativa necesitas del solicitante.');
      haptic('warning');
      return;
    }
    setProcesando(true); setErrAccion(null);
    try {
      const r = await decidirOrden(orden.id, DECISION[tipo], texto);
      // Orden de servicio con OT: al aprobarse se asigna sola a la OT (o se avisa por qué no)
      const a = r.asignacion;
      const extra = !a ? '' : a.asignada ? ` Se asignó automáticamente a la OT ${a.ot}${a.otCerrada ? ' (que ya estaba cerrada)' : ''}.` : ` ${a.motivo ?? ''}`;
      setMsg({ tipo: 'ok', texto: `Orden ${orden.id} ${PASADO[tipo]}.${extra}` });
      haptic(tipo === 'aprobar' ? 'success' : 'warning');
      setDetalleId(null);
      cerrarAccion();
      await qc.invalidateQueries({ queryKey: CLAVE_OC });
      // Una orden aprobada pasa a Tesorería › Pago de requerimientos
      qc.invalidateQueries({ queryKey: ['tesoreria', 'pago-req'] });
    } catch (e) {
      setErrAccion(errorMessage(e)); haptic('warning');
    } finally {
      setProcesando(false);
    }
  }

  return (
    <Page>
      <div className="ga-page">
        <header className="ga-cab bam-pagina-cab">
          <h1 className="ga-titulo bam-titulo">Aprobación de compras</h1>
          <Button variant="secondary" icon={<RefreshCw size={15} />} loading={isFetching && !isLoading}
            onClick={() => { void qc.invalidateQueries({ queryKey: CLAVE_OC }); }}>
            Actualizar
          </Button>
        </header>

        {msg && (
          <div style={{ cursor: 'pointer' }} onClick={() => setMsg(null)}>
            <Notice tone={msg.tipo === 'ok' ? 'success' : 'error'}>{msg.texto}</Notice>
          </div>
        )}
        {isError && <Notice tone="error">{errorMessage(error)}</Notice>}

        {isLoading ? <PageLoader /> : lista.length === 0 && !isError ? (
          <EmptyState icon={<ClipboardCheck size={28} />} title="Sin órdenes de compra">No hay registros disponibles.</EmptyState>
        ) : (
          <BandejaAprobacionMovil ordenes={lista} puedeAccionar={puedeAccionar} onVerDetalle={setDetalleId} />
        )}
      </div>

      <DetalleOcSheet orden={detalle} onClose={() => setDetalleId(null)} puedeAccionar={puedeAccionar} onAccion={abrirAccion} />

      {accion && (
        <ConfirmarDecisionSheet
          open={!!accion}
          tipo={accion.tipo}
          orden={accion.orden}
          comentario={comentario}
          onComentario={v => { setComentario(v); setErrCampo(undefined); }}
          confirmado={confirmado}
          onConfirmado={setConfirmado}
          procesando={procesando}
          errAccion={errAccion}
          errCampo={errCampo}
          onCerrar={cerrarAccion}
          onConfirmar={confirmarAccion}
        />
      )}
    </Page>
  );
}

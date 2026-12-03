import { formatFechaPe, formatSoles } from '../../core/lib/format';
import './mant.css';
import '../almacen/almacen.css'; // estilos de tabla (.inv-kardex) que usa la lista de OT
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BookOpen, CheckCircle2, Columns3, Eye, Lock, Pause, Play, Plus, ScrollText, SearchX, XCircle } from 'lucide-react';
import { Button, PageLoader } from '../../core/ui/Button';
import { Badge, EmptyState, Notice, Page, PageHeader } from '../../core/ui/Display';
import { TextInput } from '../../core/ui/Field';
import { BarraFiltros, GrupoFiltro, HojaFiltros, ListaEleccion } from '../../core/ui/FiltrosListado';
import { ListaMultiple } from '../../core/ui/ListaMultiple';
import { Celda, TablaRedimensionable, type ColumnaTabla } from '../../core/ui/TablaRedimensionable';
import '../../core/ui/listado.css';
import { PlacaPicker } from '../../core/ui/PlacaPicker';
import { Combobox } from '../../core/ui/Combobox';
import { LicensePlate } from '../../core/ui/LicensePlate';
import './otLista.css';
import { ConfirmSheet, Sheet } from '../../core/ui/Sheet';
import { useToast } from '../../core/ui/Toast';
import { api, errorMessage } from '../../core/api/client';
import { useAuth } from '../../core/auth/AuthProvider';
import { MOBILE_QUERY, useMediaQuery } from '../../core/lib/useMediaQuery';
import { CerrarOTSheet, PausarOTSheet } from './OTAcciones';
import { haptic } from '../../core/lib/haptics';
import { ejecutarAccionOT, eliminarOT, fechaHoraOT, otDeConsumibles, otDetalles, otFecha, otId, otTipo, useOrdenesTrabajoData, type AccionOT, type DetallesOT, type OrdenTrabajo } from './api';
import { ETIQUETA_ACCION, OTDetalle } from './OTDetalle';
import { exportarReportesOT } from './exportarOT';
import { abrirPdfReportesOT } from './exportarPDFOT';
import { LogoArchivo } from './NeumaticosRequerimiento';

// ─── Tabla de OT: columnas que se pueden ocultar y tamaño de la tabla (se recuerdan en este dispositivo) ───
/** Las OT anteriores a este control quedaron con "Sistema" o vacío: se dice claro, no se inventa un nombre.
 *  Solo lo que hace el sistema de verdad (la OT de consumibles automática) muestra "Sistema". */
const usuarioCreacion = (v: string | null | undefined, delSistema = false) => {
  const t = String(v ?? '').trim();
  if (delSistema && t.toLowerCase() === 'sistema') return 'Sistema';
  return !t || t.toLowerCase() === 'sistema' ? <span style={{ color: 'var(--label-2)' }}>Sin registro</span> : t;
};

/** Una OT tiene fecha y usuario de cierre solo cuando ya está cerrada */
const cerrada = (o: { estado: string }) => ['Finalizado', 'Cerrada'].includes(o.estado);

const COLUMNAS_OT: Array<ColumnaTabla & { fija?: boolean }> = [
  { id: 'acciones', titulo: 'Acciones', ancho: 196, minimo: 196, alinear: 'center', fija: true },
  { id: 'ot', titulo: 'N° OT', ancho: 112, minimo: 90, fija: true },
  { id: 'fecha', titulo: 'Fecha de creación', ancho: 140, minimo: 120 },
  { id: 'creador', titulo: 'Usuario de creación', ancho: 200, minimo: 120 },
  { id: 'placa', titulo: 'Placa', ancho: 112, minimo: 104 },
  { id: 'km', titulo: 'Kilometraje', ancho: 104, minimo: 84, alinear: 'right' },
  { id: 'tipo', titulo: 'Tipo / Sub tipo', ancho: 190, minimo: 100 },
  { id: 'supervisor', titulo: 'Supervisor', ancho: 190, minimo: 100 },
  { id: 'rampa', titulo: 'Estado de rampa', ancho: 150, minimo: 100 },
  { id: 'motivo', titulo: 'Motivo de ingreso', ancho: 260, minimo: 120 },
  { id: 'costo', titulo: 'Costo total', ancho: 104, minimo: 84, alinear: 'right' },
  { id: 'cierre', titulo: 'Fecha de cierre', ancho: 140, minimo: 120 },
  { id: 'cierrepor', titulo: 'Usuario de cierre', ancho: 200, minimo: 120 },
  { id: 'ver', titulo: 'Ver', ancho: 48, minimo: 44, alinear: 'center', fija: true },
];
const CLAVE_COLS_OT = 'fleet_ot_columnas_ocultas';
function leerOcultasOT(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(CLAVE_COLS_OT) || '[]') as string[]); } catch { return new Set(); }
}

// ─── Tipos adicionales ────────────────────────────────────────────────────────

/** Kilometraje o horas de motor de la OT, igual que la pantalla clásica: si tiene horas de motor, se muestran en hrs */
function kmOHoras(det: DetallesOT): string {
  if (det.horas_motor) {
    const h = Number(det.horas_motor);
    return `${isNaN(h) ? String(det.horas_motor) : h.toLocaleString('es-PE')} hrs`;
  }
  const km = Number(det.km_ingreso ?? det.km ?? 0);
  return km > 0 ? `${km.toLocaleString('es-PE')} km` : '—';
}

interface BacklogItem {
  id: number;
  backlog_id: string;
  placa: string;
  km: number | null;
  tema: string | null;
  tarea: string;
  reportado_por: string | null;
  fecha_reporte: string | null;
  estado: string;
  ticket_ot: string | null;
}

// ─── Hooks ────────────────────────────────────────────────────────────────────

function usePlacasLista() {
  return useQuery<string[]>({
    queryKey: ['placas-lista'],
    queryFn: () => api<{ data?: string[] }>('/placas-lista').then(r => r.data ?? []),
    staleTime: 300_000,
  });
}

function useBacklog(placa?: string) {
  return useQuery<BacklogItem[]>({
    queryKey: ['mant', 'ot-backlog', placa],
    queryFn: () => {
      const params = placa ? `?placa=${encodeURIComponent(placa)}` : '';
      return api<BacklogItem[]>(`/ot-backlog${params}`);
    },
    staleTime: 30_000,
  });
}

// ─── Constantes ───────────────────────────────────────────────────────────────


// Pestañas de estado (igual que el clásico). 'Todas' no filtra por estado.
const ESTADOS_PESTANA: Record<string, readonly string[]> = {
  Abiertas: ['Pendiente', 'En Proceso', 'Pausada'],
  Pendientes: ['Pendiente'],
  'En Proceso': ['En Proceso', 'Pausada'],
  Finalizadas: ['Finalizado', 'Cerrada'],
};
const PESTANAS_OT: Array<{ clave: string; etiqueta: string }> = [
  { clave: 'Todas', etiqueta: 'Todos' },
  { clave: 'Abiertas', etiqueta: 'Abiertas' },
  { clave: 'Pendientes', etiqueta: 'Pendientes' },
  { clave: 'En Proceso', etiqueta: 'En Proceso' },
  { clave: 'Finalizadas', etiqueta: 'Finalizadas' },
];

/** Hoy en Lima (AAAA-MM-DD) */
const hoyLima = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Lima' });
/** Último día del mes AAAA-MM */
const finDeMes = (mes: string) => { const [a, m] = mes.split('-').map(Number); return new Date(Date.UTC(a, m, 0)).toISOString().slice(0, 10); };

// ─── Componente principal ─────────────────────────────────────────────────────

/** Acciones de la fila según el estado, como rotBotonesAccion del clásico. Finalizada muestra Reactivar junto a la píldora. */
function AccionesFila({ estado, onAccion, disabled }: { estado: string; onAccion: (a: AccionOT) => void; disabled: boolean }) {
  const boton = (accion: AccionOT, Icono: typeof Play, texto: string) => (
    <button type="button" disabled={disabled} onClick={() => onAccion(accion)}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 36, padding: '0 12px', marginRight: 6, borderRadius: 999, border: '1px solid var(--separator)', background: 'var(--surface)', color: 'var(--label)', fontSize: '0.8125rem', fontWeight: 600, cursor: 'pointer' }}>
      <Icono size={14} />{texto}
    </button>
  );
  const pildora = (Icono: typeof Play, texto: string, color: string) => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', marginRight: 6, borderRadius: 999, background: color, color: '#fff', fontSize: '0.75rem', fontWeight: 700 }}>
      <Icono size={13} />{texto}
    </span>
  );
  if (estado === 'En Proceso') return <>{boton('pausar', Pause, 'Pausar')}{boton('cerrar', Lock, 'Cerrar')}</>;
  if (estado === 'Pausada') return <>{boton('reanudar', Play, 'Reanudar')}{boton('cerrar', Lock, 'Cerrar')}</>;
  if (estado === 'Finalizado' || estado === 'Cerrada') return pildora(CheckCircle2, 'Finalizado', 'var(--green-ink)');
  if (estado === 'Anulado') return pildora(XCircle, 'Anulado', 'var(--label-3)');
  return boton('iniciar', Play, 'Iniciar');
}

export function OrdenesTrabajoPage() {
  const location = useLocation();
  const { data, isLoading, isError, error } = useOrdenesTrabajoData();
  const { can, user } = useAuth();
  const esMovil = useMediaQuery(MOBILE_QUERY);
  const qc    = useQueryClient();
  const toast = useToast();

  const { data: placas }    = usePlacasLista();

  // ?tab=backlog abre directamente la pestaña de Backlog (enlace desde el menú)
  const [tab, setTab]           = useState<'OTs' | 'Backlog'>(() => (location.search.includes('tab=backlog') ? 'Backlog' : 'OTs'));
  useEffect(() => { if (location.search.includes('tab=backlog')) setTab('Backlog'); }, [location.search]);
  const [busqueda, setBusqueda] = useState('');
  // ?estado=abiertas (desde la isla del menú) abre las OT abiertas: pendientes, en proceso y pausadas
  const [filtroEstado, setFiltroEstado] = useState<string>(() => (location.search.includes('estado=abiertas') ? 'Abiertas' : 'Todas'));
  useEffect(() => { if (location.search.includes('estado=abiertas')) { setTab('OTs'); setFiltroEstado('Abiertas'); } }, [location.search]);
  const [fOT, setFOT]           = useState('');
  const [fPlaca, setFPlaca]     = useState('');
  const [fMes, setFMes]         = useState('');
  const [fDesde, setFDesde]     = useState('');
  const [fHasta, setFHasta]     = useState('');
  const [panelFiltros, setPanelFiltros] = useState(false);
  const [seleccionada, setSeleccionada] = useState<OrdenTrabajo | null>(null);
  const [confirmando, setConfirmando]   = useState<{ accion: AccionOT; ot: OrdenTrabajo } | null>(null);
  // Pausar y Cerrar usan sus modales (motivo y checklist), como el clásico
  const [accionSheet, setAccionSheet] = useState<{ accion: 'pausar' | 'cerrar'; ot: OrdenTrabajo } | null>(null);
  const abrirAccion = (accion: AccionOT, ot: OrdenTrabajo) => {
    if (accion === 'pausar' || accion === 'cerrar') setAccionSheet({ accion, ot });
    else setConfirmando({ accion, ot });
  };
  const [eliminando, setEliminando]     = useState<OrdenTrabajo | null>(null);
  const [ejecutando, setEjecutando]     = useState(false);


  // Modal crear backlog
  const [modalBK, setModalBK]   = useState(false);
  const [guardandoBK, setGuardandoBK] = useState(false);
  const [bkPlaca, setBkPlaca]   = useState('');
  const [bkTarea, setBkTarea]   = useState('');
  const [bkTema, setBkTema]     = useState('');
  const [bkKm, setBkKm]         = useState('');
  const [bkReportado, setBkReportado] = useState('');

  const ots = data ?? [];

  // Desde el dashboard: [N] abre la hoja de nueva OT y "Ver OT" abre esa OT. El estado de navegación
  // se limpia con replace para que la acción no se repita al recargar o volver atrás.
  const navegar = useNavigate();
  const [otPorAbrir, setOtPorAbrir] = useState<string | null>(null);
  useEffect(() => {
    const st = location.state as { abrirOT?: string } | null;
    if (!st?.abrirOT) return;
    setOtPorAbrir(st.abrirOT);
    navegar(location.pathname, { replace: true, state: null });
  }, [location.state, location.pathname, navegar]);
  useEffect(() => {
    if (!otPorAbrir || !data) return;
    const ot = data.find(o => otId(o) === otPorAbrir);
    if (ot) setSeleccionada(ot);
    setOtPorAbrir(null);
  }, [otPorAbrir, data]);

  const estadosFiltro: readonly string[] | null = ESTADOS_PESTANA[filtroEstado] ?? null;

  // Rango de fechas: con mes o rango elegido, ese manda. Si no hay: 'Todos' (clave 'Todas') muestra desde el 1 del mes hasta hoy;
  // 'Finalizadas' solo hoy; 'Pendientes' y 'En Proceso' desde la fecha del más antiguo de su estado hasta hoy.
  const rango = useMemo(() => {
    const hoy = hoyLima();
    if (fDesde || fHasta || fMes) {
      return { desde: fDesde || (fMes ? fMes + '-01' : ''), hasta: fHasta || (fMes ? finDeMes(fMes) : hoy) };
    }
    const est = filtroEstado === 'Pendientes' || filtroEstado === 'En Proceso' || filtroEstado === 'Abiertas' ? ESTADOS_PESTANA[filtroEstado] : undefined;
    if (est) {
      const fechas = ots.filter(o => est.includes(o.estado)).map(otFecha).filter(f => f !== '—').sort();
      return { desde: fechas[0] ?? hoy, hasta: hoy };
    }
    if (filtroEstado === 'Todas') return { desde: hoy.slice(0, 7) + '-01', hasta: hoy };
    return { desde: hoy, hasta: hoy };
  }, [fDesde, fHasta, fMes, filtroEstado, ots]);

  const visibles = useMemo(() => ots.filter(o => {
    const passEstado = !estadosFiltro || estadosFiltro.includes(o.estado);
    if (!passEstado) return false;
    const fecha = otFecha(o);
    if (fecha === '—' || fecha < rango.desde || fecha > rango.hasta) return false;
    if (fOT && !otId(o).toUpperCase().includes(fOT.toUpperCase())) return false;
    if (fPlaca && !(o.placa ?? '').toUpperCase().includes(fPlaca.toUpperCase())) return false;
    if (!busqueda) return true;
    const q = busqueda.toUpperCase();
    return (
      otId(o).toUpperCase().includes(q) ||
      (o.placa ?? '').toUpperCase().includes(q) ||
      (o.tecnico ?? '').toUpperCase().includes(q) ||
      (o.supervisor ?? '').toUpperCase().includes(q) ||
      otTipo(o).toUpperCase().includes(q)
    );
  }), [ots, filtroEstado, busqueda, rango, fOT, fPlaca, estadosFiltro]);

  const textoFiltros = (): string[] => {
    const t: string[] = [];
    if (busqueda) t.push('Búsqueda: ' + busqueda);
    if (fOT) t.push('N° OT: ' + fOT);
    if (fPlaca) t.push('Placa: ' + fPlaca);
    t.push('Estado: ' + (PESTANAS_OT.find(p => p.clave === filtroEstado)?.etiqueta ?? 'Todos'));
    t.push('Desde: ' + rango.desde + '  Hasta: ' + rango.hasta);
    return t;
  };


  async function ejecutar(accion: AccionOT, ot: OrdenTrabajo) {
    setEjecutando(true);
    try {
      await ejecutarAccionOT(otId(ot), accion);
      toast('OT actualizada');
      haptic('success');
      setSeleccionada(null);
      setConfirmando(null);
      await qc.invalidateQueries({ queryKey: ['mant', 'ots'] });
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setEjecutando(false);
    }
  }

  async function confirmarEliminar() {
    if (!eliminando) return;
    setEjecutando(true);
    try {
      await eliminarOT(otId(eliminando));
      toast('OT eliminada');
      haptic('success');
      if (seleccionada && otId(seleccionada) === otId(eliminando)) setSeleccionada(null);
      setEliminando(null);
      await qc.invalidateQueries({ queryKey: ['mant', 'ots'] });
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setEjecutando(false);
    }
  }

  async function crearBacklog() {
    if (!bkPlaca || !bkTarea) { toast('Placa y tarea son requeridos', 'error'); return; }
    setGuardandoBK(true);
    try {
      await api('/ot-backlog', {
        method: 'POST',
        body: {
          placa:        bkPlaca.toUpperCase(),
          tarea:        bkTarea,
          tema:         bkTema || undefined,
          km:           bkKm ? Number(bkKm) : undefined,
          reportado_por: bkReportado || undefined,
          estado:       'Pendiente',
        },
      });
      toast('Ítem de backlog creado');
      setModalBK(false);
      setBkPlaca(''); setBkTarea(''); setBkTema(''); setBkKm(''); setBkReportado('');
      qc.invalidateQueries({ queryKey: ['mant', 'ot-backlog'] });
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setGuardandoBK(false);
    }
  }

  const filtrosActivosOT = (filtroEstado !== 'Todas' ? 1 : 0) + (fOT ? 1 : 0) + (fPlaca ? 1 : 0) + (fMes ? 1 : 0) + (fDesde ? 1 : 0) + (fHasta ? 1 : 0);
  const limpiarFiltrosOT = () => { setFiltroEstado('Todas'); setFOT(''); setFPlaca(''); setFMes(''); setFDesde(''); setFHasta(''); };
  const [ocultasOT, setOcultasOT] = useState<Set<string>>(leerOcultasOT);
  const [eligiendoCols, setEligiendoCols] = useState(false);
  const columnasOT = useMemo(() => COLUMNAS_OT.filter(c => !ocultasOT.has(c.id)), [ocultasOT]);
  const alternarColOT = (id: string) => setOcultasOT(prev => {
    const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id);
    try { localStorage.setItem(CLAVE_COLS_OT, JSON.stringify([...n])); } catch { /* sin almacenamiento */ }
    return n;
  });
  const puedeEditar  = can('ot.editar');
  const puedeEliminar = can('ot.eliminar');
  // Se busca la OT en los datos actuales: el detalle refleja pausas y cierres tras cada acción
  const otActual = seleccionada ? (ots.find(o => otId(o) === otId(seleccionada)) ?? seleccionada) : null;
  const soloDetalle  = !!otActual;

  // ─── Render ───────────────────────────────────────────────────────────────

  return (
    <Page fill={soloDetalle || (!esMovil && tab === 'OTs')}>
      {!soloDetalle && (
        <PageHeader
          eyebrow="Mantenimiento"
          title={tab === 'Backlog' ? 'Backlog pendientes' : 'Órdenes de trabajo'}
          subtitle={tab === 'Backlog' ? 'Averías reportadas que aún no tienen OT' : 'Órdenes de trabajo, seguimiento técnico y registro de mantenimiento'}
          actions={
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              {tab === 'Backlog' && (
                <Button variant="primary" size="sm" icon={<Plus size={15} />} onClick={() => setModalBK(true)}>
                  Agregar tarea
                </Button>
              )}
              {tab === 'OTs' && !esMovil && (
                <>
                  <Button variant="secondary" iconOnly icon={<Columns3 size={18} />} aria-label="Elegir columnas" title="Elegir columnas" style={{ minHeight: 44, minWidth: 44 }} onClick={() => setEligiendoCols(true)} />
                </>
              )}
              <Button variant="secondary" iconOnly icon={<LogoArchivo tipo="excel" />} disabled={visibles.length === 0}
                aria-label="Exportar a Excel" title="Exportar a Excel" style={{ minHeight: 44, minWidth: 44 }}
                onClick={async () => { try { await exportarReportesOT(visibles); haptic('success'); } catch (err) { toast(errorMessage(err), 'error'); } }} />
              <Button variant="secondary" iconOnly icon={<LogoArchivo tipo="pdf" />} disabled={visibles.length === 0}
                aria-label="Abrir PDF" title="Abrir PDF" style={{ minHeight: 44, minWidth: 44 }}
                onClick={() => abrirPdfReportesOT(visibles, textoFiltros()).catch(err => toast(errorMessage(err), 'error'))} />
            </div>
          }
        />
      )}

      {isLoading ? <PageLoader /> : isError ? (
        <Notice tone="error">{errorMessage(error)}</Notice>
      ) : otActual ? (
        <OTDetalle
          ot={otActual}
          onVolver={() => setSeleccionada(null)}
          puedeEditar={puedeEditar}
          puedeEliminar={puedeEliminar}
          onAccion={(accion) => abrirAccion(accion, otActual)}
          onEliminar={() => setEliminando(otActual)}
        />
      ) : (
        <div className="otl-cuerpo" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s-3)' }}>
          {/* Resumen del listado (como el clásico): total, correctivos, preventivos y costo */}
          {tab === 'OTs' && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))', gap: 'var(--s-2)' }}>
              {[
                { t: 'Total órdenes', v: String(visibles.length), c: 'var(--label)' },
                { t: 'Correctivos', v: String(visibles.filter(o => String(otDetalles(o).tipo_ot ?? '').toLowerCase() === 'correctivo').length), c: 'var(--red-ink)' },
                { t: 'Preventivos', v: String(visibles.filter(o => String(otDetalles(o).tipo_ot ?? '').toLowerCase() === 'preventivo').length), c: 'var(--green-ink)' },
                { t: 'Costo total', v: formatSoles(visibles.reduce((sum, o) => sum + (Number(o.costo_total_pen ?? o.costo_total ?? 0) || 0), 0)), c: 'var(--accent)' },
              ].map(k => (
                <div key={k.t} className="card" style={{ padding: 'var(--s-3)' }}>
                  <div style={{ fontSize: '0.75rem', color: 'var(--label-2)', fontWeight: 600 }}>{k.t}</div>
                  <div style={{ fontSize: '1.375rem', fontWeight: 700, color: k.c, fontFamily: 'var(--font-mono)' }}>{k.v}</div>
                </div>
              ))}
            </div>
          )}

          {tab === 'OTs' ? (
            <>
              {/* Buscador corto con su botón Filtros al lado; todos los filtros van dentro de la hoja */}
              <div className="otl-barra">
                <BarraFiltros busqueda={busqueda} onBusqueda={setBusqueda} placeholder="OT, placa, técnico…" activos={filtrosActivosOT} onAbrirFiltros={() => setPanelFiltros(true)} />
              </div>
              <HojaFiltros open={panelFiltros} onClose={() => setPanelFiltros(false)} activos={filtrosActivosOT} onLimpiar={limpiarFiltrosOT} resultado={visibles.length} unidad="orden">
                <GrupoFiltro titulo="Estado">
                  <Combobox enHoja compacta tituloHoja="Estado de la OT" placeholder="Elegir estado" value={filtroEstado} onChange={v => setFiltroEstado(v ?? 'Todas')}
                    options={PESTANAS_OT.map(x => ({ value: x.clave, label: x.etiqueta }))} />
                </GrupoFiltro>
                <GrupoFiltro titulo="N° de orden">
                  <TextInput value={fOT} onChange={e => setFOT(e.target.value)} placeholder="Ej. OT-2026-0001" />
                </GrupoFiltro>
                <GrupoFiltro titulo="Placa">
                  <Combobox enHoja compacta tituloHoja="Placa" placeholder="Elegir placa" value={fPlaca || null} onChange={v => setFPlaca((v ?? '').toUpperCase())}
                    options={(placas ?? []).map(x => ({ value: x, label: x }))} />
                </GrupoFiltro>
                <GrupoFiltro titulo="Mes">
                  <TextInput type="month" value={fMes} onChange={e => { setFMes(e.target.value); setFDesde(''); setFHasta(''); }} />
                </GrupoFiltro>
                <GrupoFiltro titulo="Rango de fechas">
                  <div className="otl-rango">
                    <label><span>Desde</span><TextInput type="date" value={fDesde || rango.desde} onChange={e => { setFDesde(e.target.value); setFMes(''); }} /></label>
                    <label><span>Hasta</span><TextInput type="date" value={fHasta || rango.hasta} onChange={e => { setFHasta(e.target.value); setFMes(''); }} /></label>
                  </div>
                </GrupoFiltro>
              </HojaFiltros>

              {visibles.length === 0 ? (
                <EmptyState icon={busqueda || filtroEstado !== 'Todas' ? <SearchX size={22} /> : <ScrollText size={22} />}
                  title={busqueda || filtroEstado !== 'Todas' ? 'Sin coincidencias' : 'Sin órdenes de trabajo'}>
                  {(busqueda || filtroEstado !== 'Todas')
                    ? <button type="button" className="placas-limpiar" onClick={() => { setBusqueda(''); setFiltroEstado('Todas'); }}>Quitar filtros</button>
                    : null}
                </EmptyState>
              ) : (
                <>
                {esMovil ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {visibles.map(o => {
                      const det = otDetalles(o);
                      const obs = String(det.motivo ?? o.observaciones ?? '')
                        .replace(/\[[^\]]*\]\s*/g, '')
                        .replace(/•\s*/g, '')
                        .replace(/(falla manual|manual)\s*:\s*/gi, '')
                        .trim();
                      return (
                        <div key={otId(o)} onClick={() => { haptic('selection'); setSeleccionada(o); }}
                          style={{ background: 'var(--surface)', border: '1px solid var(--separator)', borderRadius: 16, padding: 14, display: 'flex', flexDirection: 'column', gap: 8, cursor: 'pointer', boxShadow: '0 1px 2px rgba(0,0,0,0.04)' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                            <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: 'var(--accent)' }}>{otId(o)}</span>
                            <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--label-2)' }}>{otFecha(o)}</span>
                          </div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                            <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '1rem' }}>{o.placa}</span>
                            <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: 'var(--green-ink)' }}>{formatSoles(Number(o.costo_total_pen ?? o.costo_total ?? 0) || 0)}</span>
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--label-2)' }}>
                            {otTipo(o)}{kmOHoras(det) !== '—' ? ` · ${kmOHoras(det)}` : ''}
                          </div>
                          {obs && <div style={{ fontSize: 13, color: 'var(--label)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{obs}</div>}
                          <div onClick={e => e.stopPropagation()} style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                            <AccionesFila estado={o.estado} disabled={ejecutando} onAccion={a => abrirAccion(a, o)} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                <TablaRedimensionable id="ot-lista-v2" columnas={columnasOT} ariaLabel="Órdenes de trabajo" altoMax="70vh" className={`tabla-redim--compacta otl-tabla otl-tabla--t1`}>
                  {visibles.map(o => {
                    const det = otDetalles(o);
                    const obs = String(det.motivo ?? o.observaciones ?? '')
                      .replace(/\[[^\]]*\]\s*/g, '')
                      .replace(/•\s*/g, '')
                      .replace(/(falla manual|manual)\s*:\s*/gi, '')
                      .trim();
                    const celdas: Record<string, React.ReactNode> = {
                      acciones: <Celda key="acciones" alinear="center"><span className="otl-acciones" onClick={e => e.stopPropagation()}><AccionesFila estado={o.estado} disabled={ejecutando} onAccion={a => abrirAccion(a, o)} /></span></Celda>,
                      ot: <Celda key="ot" mono className="otl-celda-ot">{otId(o)}{o.reporte_desvinculado && <> <Badge tone="amber">Reporte desvinculado</Badge></>}</Celda>,
                      fecha: <Celda key="fecha" mono className="otl-celda-fecha">{fechaHoraOT(o.fecha_ingreso || o.creado_en || o.created_at)}</Celda>,
                      placa: <Celda key="placa">{o.placa ? <LicensePlate plate={o.placa} size="sm" /> : '—'}</Celda>,
                      km: <Celda key="km" mono alinear="right">{kmOHoras(det)}</Celda>,
                      tipo: <Celda key="tipo" className="otl-celda-tipo">{otTipo(o)}</Celda>,
                      supervisor: <Celda key="supervisor">{String(det.supervisor ?? o.supervisor ?? '—')}</Celda>,
                      rampa: <Celda key="rampa">{o.id_rampa == null || String(o.id_rampa).trim() === '' ? <span style={{ color: 'var(--label-2)' }}>Sin rampa asignada</span> : String(o.situacion || 'Sin estado')}</Celda>,
                      motivo: <Celda key="motivo" className="otl-celda-motivo">{obs || '—'}</Celda>,
                      costo: <Celda key="costo" mono alinear="right" className="otl-celda-costo">{formatSoles(Number(o.costo_total_pen ?? o.costo_total ?? 0) || 0)}</Celda>,
                      creador: <Celda key="creador">{usuarioCreacion(o.creado_por, otDeConsumibles(det))}</Celda>,
                      cierre: <Celda key="cierre" mono className="otl-celda-fecha">{cerrada(o) ? fechaHoraOT(o.fecha_hora_salida) : '—'}</Celda>,
                      cierrepor: <Celda key="cierrepor">{cerrada(o) ? usuarioCreacion(o.cerrado_por, otDeConsumibles(det)) : '—'}</Celda>,
                      ver: <Celda key="ver" alinear="center"><button type="button" className="otl-ver" aria-label={`Ver ${otId(o)}`} title="Ver OT" onClick={e => { e.stopPropagation(); haptic('selection'); setSeleccionada(o); }}><Eye size={16} /></button></Celda>,
                    };
                    return (
                      <tr key={otId(o)} className="otl-fila" onClick={() => { haptic('selection'); setSeleccionada(o); }}>
                        {columnasOT.map(c => celdas[c.id])}
                      </tr>
                    );
                  })}
                </TablaRedimensionable>
                )}
                </>
              )}
            </>
          ) : (
            <BacklogTab onCrear={() => setModalBK(true)} qc={qc} toast={toast} />
          )}
        </div>
      )}


      <Sheet open={eligiendoCols} onClose={() => setEligiendoCols(false)} title="Columnas de la tabla"
        footer={<><Button variant="secondary" onClick={() => { setOcultasOT(new Set()); try { localStorage.removeItem(CLAVE_COLS_OT); } catch { /* sin almacenamiento */ } }}>Mostrar todas</Button>
          <Button variant="primary" onClick={() => setEligiendoCols(false)}>Listo</Button></>}>
        <div className="otl-cols">
          {COLUMNAS_OT.map(c => (
            <label key={c.id} className={`otl-cols__fila${c.fija ? ' otl-cols__fila--fija' : ''}`}>
              <input type="checkbox" checked={!ocultasOT.has(c.id)} disabled={c.fija} onChange={() => alternarColOT(c.id)} />
              <span>{c.titulo}</span>
              {c.fija && <small>Siempre visible</small>}
            </label>
          ))}
        </div>
      </Sheet>

      {/* ── Modal Crear Backlog ── */}
      <Sheet
        open={modalBK}
        onClose={() => setModalBK(false)}
        title="Agregar tarea al backlog"
        footer={
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <Button variant="secondary" onClick={() => setModalBK(false)} disabled={guardandoBK}>Cancelar</Button>
            <Button variant="primary" onClick={crearBacklog} loading={guardandoBK}>Agregar</Button>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <SimpleLabel label="Placa *">
            <PlacaPicker value={bkPlaca} onChange={setBkPlaca} opciones={(placas ?? []).map(p => ({ placa: p }))} />
          </SimpleLabel>
          <SimpleLabel label="Tarea / Descripción *">
            <TextInput value={bkTarea} onChange={e => setBkTarea(e.target.value)} placeholder="Describe el trabajo pendiente…" />
          </SimpleLabel>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <SimpleLabel label="Tema / Categoría">
              <TextInput value={bkTema} onChange={e => setBkTema(e.target.value)} placeholder="Motor, frenos, etc." />
            </SimpleLabel>
            <SimpleLabel label="KM al reportar">
              <TextInput type="number" value={bkKm} onChange={e => setBkKm(e.target.value)} placeholder="0" min="0" />
            </SimpleLabel>
          </div>
          <SimpleLabel label="Reportado por">
            <TextInput value={bkReportado} onChange={e => setBkReportado(e.target.value)} placeholder="Nombre del conductor / supervisor" />
          </SimpleLabel>
        </div>
      </Sheet>

      {accionSheet?.accion === 'pausar' && (
        <PausarOTSheet ot={accionSheet.ot} open onClose={() => setAccionSheet(null)} usuario={user?.name ?? ''} />
      )}
      {accionSheet?.accion === 'cerrar' && (
        <CerrarOTSheet ot={accionSheet.ot} open onClose={() => setAccionSheet(null)} usuario={user?.name ?? ''} />
      )}

      {/* Confirmación acción */}
      <ConfirmSheet
        open={!!confirmando}
        onClose={() => !ejecutando && setConfirmando(null)}
        onConfirm={() => confirmando && ejecutar(confirmando.accion, confirmando.ot)}
        loading={ejecutando}
        title={confirmando ? `${ETIQUETA_ACCION[confirmando.accion]} — ${otId(confirmando.ot)}` : ''}
        message={confirmando ? `¿Confirmas "${ETIQUETA_ACCION[confirmando.accion]}" en la OT ${otId(confirmando.ot)} (placa: ${confirmando.ot.placa})?` : ''}
        confirmLabel={confirmando ? ETIQUETA_ACCION[confirmando.accion] : 'Confirmar'}
      />

      <ConfirmSheet
        open={!!eliminando}
        onClose={() => !ejecutando && setEliminando(null)}
        onConfirm={confirmarEliminar}
        loading={ejecutando}
        title={`¿Eliminar OT "${eliminando ? otId(eliminando) : ''}"?`}
        message="Esta acción no se puede deshacer."
        confirmLabel="Eliminar"
      />
    </Page>
  );
}

// ─── Label helper simple ─────────────────────────────────────────────────────

function SimpleLabel({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, marginBottom: 4, color: 'var(--label-2)' }}>
        {label}
      </label>
      {children}
    </div>
  );
}

// ─── Tab Backlog ─────────────────────────────────────────────────────────────

const COLUMNAS_BACKLOG: ColumnaTabla[] = [
  { id: 'fecha', titulo: 'Fecha', ancho: 90 },
  { id: 'placa', titulo: 'Placa', ancho: 90 },
  { id: 'tema', titulo: 'Tema', ancho: 130 },
  { id: 'tarea', titulo: 'Tarea', ancho: 380 },
  { id: 'km', titulo: 'Km', ancho: 90 },
  { id: 'reporta', titulo: 'Reportado por', ancho: 170 },
  { id: 'ot', titulo: 'OT', ancho: 110 },
  { id: 'estado', titulo: 'Estado', ancho: 130 },
];
// El backlog solo está Pendiente o Realizado, y cambia solo al registrar el trabajo de su motivo en la OT
const ESTADOS_BACKLOG = ['Pendiente', 'Realizado'];
const estadoVista = (e: string) => (e === 'Realizado' || e === 'Completado' ? 'Realizado' : e === 'Cancelado' || e === 'Anulado' ? 'Cancelado' : 'Pendiente');

function BacklogTab({ onCrear }: { onCrear: () => void; qc?: ReturnType<typeof useQueryClient>; toast?: (msg: string, tone?: 'error') => void }) {
  const { can } = useAuth();
  const [busqueda, setBusqueda] = useState('');
  const [filtroEstado, setFiltroEstado] = useState('Todos');
  const [filtrosAbiertos, setFiltrosAbiertos] = useState(false);
  const [temasF, setTemasF] = useState<string[]>([]);
  const [placasF, setPlacasF] = useState<string[]>([]);
  const [vinculo, setVinculo] = useState<'todos' | 'con' | 'sin'>('todos');
  const { data, isLoading } = useBacklog();
  const items = useMemo(() => [...(data ?? [])].sort((a, b) => String(b.fecha_reporte ?? '').localeCompare(String(a.fecha_reporte ?? '')) || b.id - a.id), [data]);

  const visibles = useMemo(() => {
    const q = busqueda.trim().toUpperCase();
    return items.filter(it => {
      if (filtroEstado !== 'Todos' && estadoVista(it.estado) !== filtroEstado) return false;
      if (temasF.length && !temasF.includes(it.tema ?? '')) return false;
      if (placasF.length && !placasF.includes(it.placa)) return false;
      if (vinculo === 'con' && !it.ticket_ot) return false;
      if (vinculo === 'sin' && it.ticket_ot) return false;
      if (!q) return true;
      return [it.placa, it.tarea, it.tema, it.reportado_por, it.ticket_ot, it.backlog_id].some(v => String(v ?? '').toUpperCase().includes(q));
    });
  }, [items, filtroEstado, busqueda, temasF, placasF, vinculo]);

  const activos = temasF.length + placasF.length + (vinculo !== 'todos' ? 1 : 0);
  const limpiar = () => { setTemasF([]); setPlacasF([]); setVinculo('todos'); };
  const cuenta = (e: string) => (e === 'Todos' ? items.length : items.filter(it => estadoVista(it.estado) === e).length);
  const temas = useMemo(() => [...new Set(items.map(it => it.tema ?? '').filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es')).map(v => ({ value: v, label: v })), [items]);
  const placas = useMemo(() => [...new Set(items.map(it => it.placa).filter(Boolean))].sort().map(v => ({ value: v, label: v })), [items]);

  const ESTADOS_BK = ['Todos', ...ESTADOS_BACKLOG];
  const hayFiltros = !!busqueda || activos > 0 || filtroEstado !== 'Todos';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s-3)' }}>
      <BarraFiltros busqueda={busqueda} onBusqueda={setBusqueda} placeholder="Placa, tarea, tema, OT…" activos={activos} onAbrirFiltros={() => setFiltrosAbiertos(true)} />

      <div style={{ display: 'flex', gap: 'var(--s-2)', flexWrap: 'wrap' }}>
        {ESTADOS_BK.map(e => (
          <button key={e} type="button" onClick={() => setFiltroEstado(e)}
            style={{
              padding: '0.25rem 0.75rem', borderRadius: 'var(--r-full)', fontSize: '0.8125rem',
              fontWeight: 600, border: 'none', cursor: 'pointer',
              background: filtroEstado === e ? 'var(--ink)' : 'var(--fill)',
              color: filtroEstado === e ? 'var(--label-inverse)' : 'var(--label-2)',
            }}>
            {e} <span className="t-numeric" style={{ opacity: 0.7, marginLeft: 4 }}>{cuenta(e)}</span>
          </button>
        ))}
      </div>

      {isLoading ? <PageLoader /> : visibles.length === 0 ? (
        <EmptyState icon={hayFiltros ? <SearchX size={22} /> : <BookOpen size={22} />}
          title={hayFiltros ? 'Sin coincidencias' : 'Backlog vacío'}>
          {!hayFiltros && can('ot.crear') && <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={onCrear}>Agregar tarea</Button>}
        </EmptyState>
      ) : (
        <TablaRedimensionable id="backlog-v2" columnas={COLUMNAS_BACKLOG} ariaLabel="Backlog de mantenimiento" altoMax="68vh" className="tabla-redim--compacta">
          {visibles.map(it => {
            const est = estadoVista(it.estado);
            return (
              <tr key={it.id}>
                <Celda mono>{formatFechaPe(it.fecha_reporte)}</Celda>
                <Celda mono><strong>{it.placa}</strong></Celda>
                <Celda>{it.tema || '—'}</Celda>
                <Celda>{it.tarea}</Celda>
                <Celda mono alinear="right">{it.km ? Number(it.km).toLocaleString('es-PE') : '—'}</Celda>
                <Celda>{it.reportado_por || '—'}</Celda>
                <Celda mono>{it.ticket_ot || 'Sin OT'}</Celda>
                <Celda><Badge tone={est === 'Realizado' ? 'green' : est === 'Cancelado' ? 'gray' : 'amber'}>{est}</Badge></Celda>
              </tr>
            );
          })}
        </TablaRedimensionable>
      )}

      <HojaFiltros open={filtrosAbiertos} onClose={() => setFiltrosAbiertos(false)} activos={activos} onLimpiar={limpiar} resultado={visibles.length} unidad="tarea">
        <GrupoFiltro titulo="Tema"><ListaMultiple etiqueta="Tema" valor={temasF} onChange={setTemasF} opciones={temas} /></GrupoFiltro>
        <GrupoFiltro titulo="Placa"><ListaMultiple etiqueta="Placa" valor={placasF} onChange={setPlacasF} opciones={placas} /></GrupoFiltro>
        <GrupoFiltro titulo="Vinculada a una OT">
          <ListaEleccion value={vinculo} onChange={setVinculo} opciones={[{ value: 'todos', label: 'Todas' }, { value: 'con', label: 'Con OT' }, { value: 'sin', label: 'Sin OT' }]} />
        </GrupoFiltro>
      </HojaFiltros>
    </div>
  );
}

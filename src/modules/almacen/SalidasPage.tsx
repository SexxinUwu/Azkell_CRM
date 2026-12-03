import { mantenerUrl } from '../../core/lib/blobUrl';
import { BotonTip } from '../../core/ui/BotonTip';
import { duracion } from './ControlSalidasSheet';
import '../../core/ui/acciones-iconos.css';
import { useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Eye, PackageMinus, Pencil, Plus, RefreshCw, ScanLine, Timer, SearchX, Trash2 } from 'lucide-react';
import { FileSpreadsheet, FilePdf } from '../../core/ui/IconosArchivo';
import { Button, PageLoader } from '../../core/ui/Button';
import { Badge, EmptyState, Notice, Page, PageHeader } from '../../core/ui/Display';
import { TextInput } from '../../core/ui/Field';
import { Combobox } from '../../core/ui/Combobox';
import { BarraFiltros, GrupoFiltro, HojaFiltros } from '../../core/ui/FiltrosListado';
import { LicensePlate } from '../../core/ui/LicensePlate';
import { Celda, TablaRedimensionable, type ColumnaTabla } from '../../core/ui/TablaRedimensionable';
import { ConfirmSheet } from '../../core/ui/Sheet';
import { AccionesOrden, type AccionOrden } from './AccionesOrden';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { useToast } from '../../core/ui/Toast';
import { MOBILE_QUERY, useMediaQuery } from '../../core/lib/useMediaQuery';
import { ApiError, errorMessage } from '../../core/api/client';
import { useAuth } from '../../core/auth/AuthProvider';
import { haptic } from '../../core/lib/haptics';
import { descargarArchivo } from '../../core/lib/pdf';
import { exportarExcel } from '../../core/lib/excel';
import { formatFechaPe, formatSoles } from '../../core/lib/format';
import { hoyLima } from './entradaReglas';
import {
  anularSalida, despacharSalida, eliminarSalida, estadoSalida, TIPO_ORDEN_AJUSTE,
  useInventario, useSalidas, type EstadoSalida, type ItemSalida, type SalidaInv,
} from './api';
import { SalidaFormulario } from './SalidaFormulario';
import { PickingSheet } from './PickingSheet';
import { SalidaInicio } from './SalidaInicio';
import { ControlSalidasSheet } from './ControlSalidasSheet';
import { SinStockDialogo, sinStockDe, type ArticuloSinStock } from './SinStockDialogo';
import { nombreSolicitante, SalidaDetalle, type SeleccionDespacho } from './SalidaDetalle';
import { AnularDialogo } from './SalidaDialogos';
import { pdfSalida } from './salidaPdf';
import './salidas.css';
import './entradas.css';
import './almacen.css';

// Órdenes de salida: pestañas Pendientes / Despachadas / Anuladas, búsqueda y filtros, detalle con
// despacho parcial, anulación, edición, comprobante PDF y exportación a Excel (mismo flujo que el clásico).

type Pestana = 'pend' | 'desp' | 'anulado';
type FiltroEstado = 'todas' | Pestana;
/** Por defecto una fila por salida (sin duplicados); «Por artículo» muestra cada artículo, igual que en Órdenes de compra */
type Vista = 'salidas' | 'articulos';
const POR_PAGINA = 20;
const ESTADO_DE_PESTANA: Record<Pestana, EstadoSalida> = { pend: 'Pendiente', desp: 'Despachado', anulado: 'Anulado' };

const COLUMNAS: ColumnaTabla[] = [
  { id: 'acciones', titulo: 'Acciones', ancho: 96, minimo: 92, alinear: 'center' },
  { id: 'fecha', titulo: 'Fecha', ancho: 110 },
  { id: 'tipo', titulo: 'Tipo de orden', ancho: 140 },
  { id: 'folio', titulo: 'N° de salida', ancho: 140 },
  { id: 'estado', titulo: 'Estado', ancho: 120, alinear: 'center' },
  { id: 'ot', titulo: 'N° OT', ancho: 130 },
  { id: 'placa', titulo: 'Placa', ancho: 118, minimo: 110 },
  { id: 'responsable', titulo: 'Responsable', ancho: 210 },
  { id: 'codigo', titulo: 'Cód. art.', ancho: 104 },
  { id: 'articulo', titulo: 'Artículo', ancho: 260 },
  { id: 'cant', titulo: 'Cant.', ancho: 76, alinear: 'right' },
  { id: 'costo', titulo: 'Costo unit.', ancho: 104, alinear: 'right' },
  { id: 'total', titulo: 'Total (S/)', ancho: 120, alinear: 'right' },
];

/** Mismo día del mes anterior (28/10 → 28/09); si el mes anterior es más corto, el último día de ese mes */
function mesAtras(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const anio = m === 1 ? y - 1 : y;
  const mes = m === 1 ? 12 : m - 1;
  const ultimo = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
  return `${anio}-${String(mes).padStart(2, '0')}-${String(Math.min(d, ultimo)).padStart(2, '0')}`;
}

/** Descripción sin el código del artículo al inicio (como el clásico) */
function descripcionLimpia(desc: string | null | undefined, invId: string | null | undefined): string {
  if (!desc) return '—';
  if (invId && desc.indexOf(`${invId} — `) === 0) return desc.slice(invId.length + 3);
  const m = desc.match(/^[A-Z0-9]+-\d+\s*—\s*(.*)/i);
  return m ? m[1] : desc;
}

const fechaCorta = (s: SalidaInv) => formatFechaPe(s.fecha);
const soloFecha = (s: SalidaInv) => (s.fecha ? String(s.fecha).split('T')[0] : '');
const cantidad = (n: number) => n.toLocaleString('es-PE', { maximumFractionDigits: 3 });

export function SalidasPage() {
  const { data, isLoading, isError, error, refetch } = useSalidas();
  const { data: inventario } = useInventario();
  const { can, user } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const movil = useMediaQuery(MOBILE_QUERY);

  const puedeCrear = can('sal_inv.crear');
  const puedeEditar = can('sal_inv.editar');
  const puedeEliminar = can('sal_inv.eliminar');

  const salidas = useMemo(() => data ?? [], [data]);
  const articulos = inventario ?? [];

  const [estadoFiltro, setEstadoFiltro] = useState<FiltroEstado>('todas');
  const [busqueda, setBusqueda] = useState('');
  const [desde, setDesde] = useState(() => mesAtras(hoyLima()));
  const [hasta, setHasta] = useState(() => hoyLima());
  const [vista, setVista] = useState<Vista>('salidas');
  const [pagina, setPagina] = useState(1);

  const [detalleId, setDetalleId] = useState<number | null>(null);
  const [detalleAbierto, setDetalleAbierto] = useState(false);
  const [formulario, setFormulario] = useState<{ salida: SalidaInv | null; preset?: { ticket_ot: string; placa: string; tipo_destino: string } } | null>(null);
  const [inicio, setInicio] = useState(false);
  const [picking, setPicking] = useState(false);
  const [tiempos, setTiempos] = useState(false);
  const [pickingSalida, setPickingSalida] = useState<SalidaInv | null>(null);
  const [sinStock, setSinStock] = useState<ArticuloSinStock[] | null>(null);
  const [anulandoId, setAnulandoId] = useState<number | null>(null);
  const [anulando, setAnulando] = useState(false);
  const [porEliminar, setPorEliminar] = useState<SalidaInv | null>(null);
  const [eliminando, setEliminando] = useState(false);

  const usuario = user?.name || 'Almacén';
  const refrescar = () => Promise.all([
    qc.invalidateQueries({ queryKey: ['almacen', 'salidas'] }),
    qc.invalidateQueries({ queryKey: ['almacen', 'inventario'] }),
  ]);

  /** Salidas del rango de fechas y la búsqueda (sin el filtro de estado: sirve para los conteos del selector) */
  const delRango = useMemo(() => {
    const q = busqueda.trim().toLowerCase();
    return salidas.filter(s => {
      const fecha = soloFecha(s);
      if (desde && fecha < desde) return false;
      if (hasta && fecha > hasta) return false;
      if (q) {
        const texto = [s.id, s.ticket_ot, s.placa, s.responsable, nombreSolicitante(s.creado_por), (s.items ?? []).map(i => `${i.inventario_id ?? ''} ${i.descripcion ?? ''}`).join(' ')].join(' ').toLowerCase();
        if (!texto.includes(q)) return false;
      }
      return true;
    });
  }, [salidas, busqueda, desde, hasta]);

  const conteoRango = useMemo(() => {
    const c = { todas: delRango.length, pend: 0, desp: 0, anulado: 0, esperaMax: 0, montoDesp: 0, montoAnul: 0, ots: 0 };
    const ots = new Set<string>();
    const ahora = Date.now();
    for (const s of delRango) {
      const e = estadoSalida(s);
      if (e === 'Pendiente') {
        c.pend++;
        const t = Date.parse(s.created_at);
        if (Number.isFinite(t)) c.esperaMax = Math.max(c.esperaMax, Math.round((ahora - t) / 60000));
      } else if (e === 'Despachado') { c.desp++; c.montoDesp += Number(s.total_pen) || 0; }
      else { c.anulado++; c.montoAnul += Number(s.total_pen) || 0; }
      if (e !== 'Anulado' && String(s.ticket_ot ?? '').trim()) ots.add(String(s.ticket_ot).trim());
    }
    c.ots = ots.size;
    return c;
  }, [delRango]);

  const filtradas = useMemo(
    () => (estadoFiltro === 'todas' ? delRango : delRango.filter(s => estadoSalida(s) === ESTADO_DE_PESTANA[estadoFiltro])),
    [delRango, estadoFiltro],
  );

  const kpis = useMemo(() => {
    const ots = new Set<string>();
    let monto = 0;
    for (const s of filtradas) {
      if (estadoSalida(s) === 'Anulado') continue;
      monto += Number(s.total_pen) || 0;
      const ot = String(s.ticket_ot ?? '').trim();
      if (ot) ots.add(ot);
    }
    return { total: filtradas.length, monto, ots: ots.size };
  }, [filtradas]);

  const totalPaginas = Math.max(1, Math.ceil(filtradas.length / POR_PAGINA));
  const pag = Math.min(pagina, totalPaginas);
  const visiblesPagina = filtradas.slice((pag - 1) * POR_PAGINA, pag * POR_PAGINA);

  const detalle = detalleId == null ? null : salidas.find(s => s.id === detalleId) ?? null;
  const salidaAnulando = anulandoId == null ? null : salidas.find(s => s.id === anulandoId) ?? null;

  /** Filas de artículos a mostrar: si la búsqueda coincide solo con artículos, se muestran esos (como el clásico) */
  function itemsVisibles(s: SalidaInv): ItemSalida[] {
    const items = s.items ?? [];
    const q = busqueda.trim().toLowerCase();
    if (!q) return items;
    const cabecera = [s.id, s.ticket_ot, s.placa, s.responsable].join(' ').toLowerCase();
    if (cabecera.includes(q)) return items;
    return items.filter(i => `${i.inventario_id ?? ''} ${i.descripcion ?? ''}`.toLowerCase().includes(q));
  }

  function abrirDetalle(s: SalidaInv) {
    haptic('selection');
    setDetalleId(s.id);
    setDetalleAbierto(true);
  }

  function cambiarEstado(e: FiltroEstado) {
    setEstadoFiltro(e);
    setPagina(1);
  }

  const [panelFiltros, setPanelFiltros] = useState(false);
  const filtrosActivos = (estadoFiltro !== 'todas' ? 1 : 0) + (desde ? 1 : 0) + (hasta ? 1 : 0);

  function limpiarFiltros() {
    setBusqueda(''); setDesde(''); setHasta(''); setEstadoFiltro('todas'); setPagina(1);
  }

  /** Opciones del menú de acciones de una fila */
  function menuDe(s: SalidaInv): Array<AccionOrden | false | null | undefined> {
    const pend = estadoSalida(s) === 'Pendiente';
    return [
      pend && puedeEditar && { label: 'Recoger', icon: <ScanLine size={16} />, tono: 'naranja', onSelect: () => recoger(s) },
      { label: 'Ver detalle', icon: <Eye size={16} />, tono: 'azul', onSelect: () => abrirDetalle(s) },
      { label: 'Imprimir PDF', icon: <FilePdf size={16} />, tono: 'rojo', onSelect: () => { void pdf(s, false); } },
      pend && puedeEditar && { label: 'Editar salida', icon: <Pencil size={16} />, tono: 'violeta', onSelect: () => setFormulario({ salida: s }) },
      pend && puedeEliminar && { label: 'Anular salida', icon: <Trash2 size={16} />, tono: 'rojo', destructiva: true, onSelect: () => setAnulandoId(s.id) },
    ];
  }

  // ─── Acciones ──────────────────────────────────────────────────────────────

  /** Despacho desde el detalle (el detalle muestra el ticket y espera la respuesta) */
  async function despachar(sel: SeleccionDespacho): Promise<boolean> {
    try {
      const r = await despacharSalida(sel.id, sel.itemIds, usuario, sel.lotes, sel.cantidades, sel.llantas, sel.verificacion);
      toast(r.parcial && r.nuevo_pendiente_id
        ? `Salida ${sel.id} despachada. Los ítems pendientes quedaron en la salida ${r.nuevo_pendiente_id}.`
        : `Salida ${sel.id} despachada con éxito — stock descontado.`);
      haptic('success');
      void refrescar();
      return true;
    } catch (err) {
      // Sin existencias: aviso con los artículos y las compras que faltan recepcionar
      const faltantes = err instanceof ApiError ? sinStockDe(err.data) : null;
      if (faltantes) { haptic('warning'); setDetalleAbierto(false); setSinStock(faltantes); } else toast(errorMessage(err), 'error');
      return false;
    }
  }

  async function confirmarAnulacion(motivo: string) {
    if (anulandoId == null) return;
    setAnulando(true);
    try {
      await anularSalida(anulandoId, motivo, usuario);
      toast(`Salida ${anulandoId} anulada correctamente.`);
      haptic('success');
      setAnulandoId(null);
      await refrescar();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setAnulando(false);
    }
  }

  async function confirmarEliminar() {
    if (!porEliminar) return;
    setEliminando(true);
    try {
      await eliminarSalida(porEliminar.id);
      toast('Salida eliminada');
      haptic('success');
      if (detalleId === porEliminar.id) setDetalleAbierto(false);
      setPorEliminar(null);
      await refrescar();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setEliminando(false);
    }
  }

  /** Comprobante: se descarga o se abre en otra pestaña (la pestaña se abre antes para que el navegador no la bloquee) */
  async function pdf(s: SalidaInv, vistaPrevia: boolean) {
    const ventana = vistaPrevia ? window.open('', '_blank') : null;
    try {
      const blob = await pdfSalida(s);
      if (vistaPrevia && ventana) {
        const url = URL.createObjectURL(blob);
        ventana.location.href = url;
        mantenerUrl(url);
      } else {
        ventana?.close();
        descargarArchivo(blob, `Salida_${s.id}.pdf`);
      }
    } catch (err) {
      ventana?.close();
      toast(errorMessage(err), 'error');
    }
  }

  function exportar() {
    const datos = filtradas.length > 0 ? filtradas : salidas;
    if (!datos.length) { toast('No hay datos para exportar', 'error'); return; }
    const filas: Array<Array<string | number | null>> = [];
    for (const s of datos) {
      const items = s.items ?? [];
      const estado = estadoSalida(s);
      if (!items.length) {
        filas.push([s.id, soloFecha(s), s.ticket_ot ?? '', s.placa ?? '', s.responsable ?? '', '', 'Sin artículos', null, null, estado]);
        continue;
      }
      for (const it of items) {
        filas.push([s.id, soloFecha(s), s.ticket_ot ?? '', s.placa ?? '', s.responsable ?? '', it.inventario_id ?? '',
          descripcionLimpia(it.descripcion, it.inventario_id), Number(it.cantidad) || 0, Number(Number(it.costo_unitario || 0).toFixed(2)), estado]);
      }
    }
    void exportarExcel('Almacen_Salidas', 'Salidas',
      ['ID Solicitud', 'Fecha', 'N° OT', 'Placa', 'Responsable', 'Código', 'Artículo', 'Cantidad', 'Costo Unit.', 'Estado'], filas)
      .catch(err => toast(errorMessage(err), 'error'));
  }

  const hayPendientes = puedeEditar && salidas.some(s => estadoSalida(s) === 'Pendiente');
  /** Recoger un pedido: abre su lista de recogida (picking) */
  function recoger(s: SalidaInv) { haptic('selection'); setPickingSalida(s); setPicking(true); }
  const esperaDe = (s: SalidaInv) => { const t = Date.parse(s.created_at); return Number.isFinite(t) ? duracion(Math.max(0, Math.round((Date.now() - t) / 60000))) : ''; };
  // Acciones de la cabecera: iconos con color; en teléfono y tablet, con su nombre debajo (igual que en compras)
  const accionesCab: Array<{ tip: string; corto: string; tono: string; icono: ReactNode; onClick: () => void } | false> = [
    { tip: 'Exportar a Excel', corto: 'Excel', tono: 'verde', icono: <FileSpreadsheet size={17} />, onClick: exportar },
    { tip: 'Tiempos de despacho', corto: 'Tiempos', tono: 'violeta', icono: <Timer size={17} />, onClick: () => setTiempos(true) },
    { tip: 'Actualizar la lista', corto: 'Actualizar', tono: 'celeste', icono: <RefreshCw size={17} />, onClick: () => { void refetch(); } },
    hayPendientes && { tip: 'Recoger pedidos pendientes', corto: 'Recoger', tono: 'naranja', icono: <ScanLine size={17} />, onClick: () => setPicking(true) },
  ];

  const subtitulo = isLoading ? 'Cargando…' : `${salidas.length} salidas registradas${conteoRango.pend ? ` · ${conteoRango.pend} pendientes` : ''}`;

  return (
    <Page fill={!movil}>
      <PageHeader
        eyebrow="Almacén"
        title="Salidas"
        subtitle={subtitulo}
        actions={
          <>
            <div className="oc-cab-acciones">
              {accionesCab.map(a => a && (
                <BotonTip key={a.tip} tip={a.tip} className={`btn btn--secondary btn--icon btn-tip btn-tip--${a.tono} oc-cab-btn`} onClick={a.onClick}>
                  {a.icono}<span className="oc-cab-btn__rotulo" aria-hidden="true">{a.corto}</span>
                </BotonTip>
              ))}
              {/* En teléfono y tablet, "Nueva salida" va como un botón más de la fila */}
              {puedeCrear && (
                <BotonTip tip="Nueva salida" className="btn btn--primary btn--icon oc-cab-btn oc-cab-btn--nueva" onClick={() => setInicio(true)}>
                  <Plus size={17} /><span className="oc-cab-btn__rotulo" aria-hidden="true">Nueva</span>
                </BotonTip>
              )}
            </div>
            {puedeCrear && (
              <Button variant="primary" icon={<Plus size={16} />} className="oc-cab-nueva" onClick={() => setInicio(true)}>
                Nueva salida
              </Button>
            )}
          </>
        }
      />

      {isLoading ? <PageLoader /> : isError ? (
        <Notice tone="error">{errorMessage(error)}</Notice>
      ) : salidas.length === 0 ? (
        <EmptyState icon={<PackageMinus size={22} />} title="Sin salidas registradas">
          {puedeCrear ? <>Registra la primera salida con <strong>Nueva salida</strong>.</> : 'Cuando se registren salidas, aparecerán aquí.'}
        </EmptyState>
      ) : (
        <div className="sal-cuerpo">
          {/* Casillas de seguimiento (como en compras): cuentan y, al tocarlas, filtran la lista */}
          <div className="oc-seguimiento sal-seguimiento" role="group" aria-label="Seguimiento de las salidas">
            {([
              { id: 'pend', titulo: 'Por despachar', numero: conteoRango.pend, sub: conteoRango.pend ? `la más antigua espera ${duracion(Math.max(0, conteoRango.esperaMax))}` : 'ninguna pendiente', tono: 'ambar' },
              { id: 'desp', titulo: 'Despachadas', numero: conteoRango.desp, sub: `${formatSoles(conteoRango.montoDesp)} entregado`, tono: 'verde', pct: conteoRango.desp + conteoRango.pend > 0 ? Math.round(conteoRango.desp * 100 / (conteoRango.desp + conteoRango.pend)) : 0 },
              { id: 'anulado', titulo: 'Anuladas', numero: conteoRango.anulado, sub: conteoRango.anulado ? 'no descuentan stock' : 'ninguna anulada', tono: 'rojo' },
            ] as Array<{ id: Pestana; titulo: string; numero: number; sub: string; tono: string; pct?: number }>).map(c => {
              const activa = estadoFiltro === c.id;
              return (
                <button key={c.id} type="button" className={`oc-seg oc-seg--${c.tono}${activa ? ' oc-seg--activa' : ''}`} aria-pressed={activa}
                  onClick={() => { haptic('selection'); cambiarEstado(activa ? 'todas' : c.id); }}>
                  <span className="oc-seg__titulo">{c.titulo}</span>
                  <span className="oc-seg__numero t-numeric">{c.numero}</span>
                  {c.pct !== undefined && c.numero > 0 && <span className="oc-seg__barra"><span style={{ width: `${c.pct}%` }} /></span>}
                  <span className="oc-seg__sub">{c.sub}</span>
                </button>
              );
            })}
            <div className="oc-seg oc-seg--azul sal-seg--info">
              <span className="oc-seg__titulo">OT atendidas</span>
              <span className="oc-seg__numero t-numeric">{conteoRango.ots}</span>
              <span className="oc-seg__sub">en el rango elegido</span>
            </div>
          </div>

          {/* Una sola fila: buscador corto + vista + botón Filtros (todo lo demás va en la hoja) */}
          <div style={{ marginBottom: 'var(--s-3)' }}>
            <BarraFiltros busqueda={busqueda} onBusqueda={v => { setBusqueda(v); setPagina(1); }} placeholder="Folio, placa, OT, responsable o artículo" activos={filtrosActivos} onAbrirFiltros={() => setPanelFiltros(true)}>
              <SegmentedControl<Vista> label="Ver por" value={vista} onChange={v => { setVista(v); setPagina(1); }}
                options={[{ value: 'salidas', label: 'Por salida' }, { value: 'articulos', label: 'Por artículo' }]} />
            </BarraFiltros>
          </div>
          <HojaFiltros open={panelFiltros} onClose={() => setPanelFiltros(false)} activos={filtrosActivos} onLimpiar={limpiarFiltros} resultado={filtradas.length} unidad="salida">
            <GrupoFiltro titulo="Estado">
              <Combobox enHoja compacta tituloHoja="Estado de la salida" placeholder="Elegir estado" value={estadoFiltro} onChange={v => cambiarEstado((v ?? 'todas') as FiltroEstado)}
                options={[
                  { value: 'todas', label: `Todas (${conteoRango.todas})` },
                  { value: 'pend', label: `Pendientes (${conteoRango.pend})` },
                  { value: 'desp', label: `Despachadas (${conteoRango.desp})` },
                  { value: 'anulado', label: `Anuladas (${conteoRango.anulado})` },
                ]} />
            </GrupoFiltro>
            <GrupoFiltro titulo="Rango de fechas">
              <div className="sal-rango">
                <label><span>Desde</span><TextInput type="date" value={desde} onChange={ev => { setDesde(ev.target.value); setPagina(1); }} /></label>
                <label><span>Hasta</span><TextInput type="date" value={hasta} onChange={ev => { setHasta(ev.target.value); setPagina(1); }} /></label>
              </div>
            </GrupoFiltro>
          </HojaFiltros>

          {filtradas.length === 0 ? (
            <EmptyState icon={<SearchX size={22} />} title="Ninguna salida coincide">
              <button type="button" className="placas-limpiar" onClick={limpiarFiltros}>Quitar filtros</button>
            </EmptyState>
          ) : movil ? (
            <div className="sal-tarjetas">
              {visiblesPagina.map(s => {
                const todos = s.items ?? [];
                const estado = estadoSalida(s);
                const cant = todos.reduce((a, i) => a + (Number(i.cantidad) || 0), 0);
                const primera = todos[0] ? descripcionLimpia(todos[0].descripcion, todos[0].inventario_id) : 'Sin artículos';
                const pendiente = estado === 'Pendiente';
                return (
                  <article key={s.id} className={`sal-t2 sal-t2--${estado.toLowerCase()}`}>
                    <button type="button" className="sal-t2__cuerpo" onClick={() => abrirDetalle(s)}>
                      <div className="sal-t2__cab">
                        <span className="sal-t2__folio">{s.id}</span>
                        <span className="sal-t2__fecha">{fechaCorta(s)}</span>
                        {pendiente ? <span className="sal-t2__espera">Espera {esperaDe(s)}</span> : <EstadoBadge estado={estado} />}
                      </div>
                      <div className="sal-t2__chips">
                        {s.placa && <LicensePlate plate={s.placa} size="sm" />}
                        {s.ticket_ot && <span className="sal-t2__ot">{s.ticket_ot}</span>}
                        {s.tipo_orden === TIPO_ORDEN_AJUSTE && <Badge tone="amber">Ajuste</Badge>}
                      </div>
                      <strong className="sal-t2__resp">{s.responsable || 'Sin responsable'}</strong>
                      <span className="sal-t2__art">{primera}{todos.length > 1 ? ` · +${todos.length - 1} más` : ''}</span>
                      <div className="sal-t2__pie">
                        <span>{todos.length} {todos.length === 1 ? 'artículo' : 'artículos'} · {cantidad(cant)} u.</span>
                        <strong>{formatSoles(s.total_pen ?? 0)}</strong>
                      </div>
                    </button>
                    <div className="sal-t2__acciones">
                      {pendiente && puedeEditar && (
                        <button type="button" className="sal-t2__recoger" onClick={() => recoger(s)}><ScanLine size={17} /> Recoger</button>
                      )}
                      <BotonTip tip="Descargar PDF" className="btn btn--secondary btn--icon btn-tip btn-tip--rojo" onClick={() => { void pdf(s, false); }}><FilePdf size={16} /></BotonTip>
                      {pendiente && puedeEliminar && (
                        <BotonTip tip="Anular" className="btn btn--secondary btn--icon btn-tip btn-tip--rojo" onClick={() => setAnulandoId(s.id)}><Trash2 size={16} /></BotonTip>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            <TablaRedimensionable id="almacen-salidas" columnas={COLUMNAS} ariaLabel="Salidas de almacén" altoMax="68vh" className="tabla-redim--compacta sal-lista">
              {visiblesPagina.flatMap(s => {
                const estado = estadoSalida(s);
                const items = itemsVisibles(s);
                const todos = s.items ?? [];
                const cantTotal = todos.reduce((a, i) => a + (Number(i.cantidad) || 0), 0);
                const cabecera = [
                  <Celda key="acc" alinear="center">
                    <span className="sal-acc">
                      {estado === 'Pendiente' && puedeEditar && (
                        <BotonTip tip="Recoger" className="btn btn--secondary btn--icon btn-tip btn-tip--naranja sal-acc__recoger" onClick={() => recoger(s)}><ScanLine size={15} /></BotonTip>
                      )}
                      <AccionesOrden acciones={menuDe(s)} resumen={<ResumenSalida salida={s} espera={estado === 'Pendiente' ? esperaDe(s) : ''} />} />
                    </span>
                  </Celda>,
                  <Celda key="fecha">{fechaCorta(s)}</Celda>,
                  <Celda key="tipo"><TipoOrdenBadge tipo={s.tipo_orden} /></Celda>,
                  <Celda key="folio"><button type="button" className="oc-codigo" onClick={() => abrirDetalle(s)} title="Ver detalle">{s.id}</button></Celda>,
                  <Celda key="estado" alinear="center">
                    <span className="sal-estado"><EstadoBadge estado={estado} />{estado === 'Pendiente' && <small>{esperaDe(s)}</small>}</span>
                  </Celda>,
                  <Celda key="ot" mono>{s.ticket_ot || '—'}</Celda>,
                  <Celda key="placa">{s.placa ? <LicensePlate plate={s.placa} size="sm" /> : '—'}</Celda>,
                  <Celda key="resp"><span className="sal-resp">{s.responsable || '—'}</span></Celda>,
                ];
                const total = <Celda key="total" alinear="right"><strong className="oc-importe">{formatSoles(s.total_pen ?? 0)}</strong></Celda>;

                if (vista === 'salidas') {
                  const primera = todos[0] ? descripcionLimpia(todos[0].descripcion, todos[0].inventario_id) : '';
                  const descripcion = todos.length === 0 ? 'Sin artículos' : todos.length === 1 ? primera : `${primera} · +${todos.length - 1} más`;
                  return [(
                    <tr key={s.id}>
                      {cabecera}
                      <Celda key="codigo">{todos.length} {todos.length === 1 ? 'ítem' : 'ítems'}</Celda>
                      <Celda key="articulo">{descripcion}</Celda>
                      <Celda key="cant" alinear="right">{cantidad(cantTotal)} u.</Celda>
                      <Celda key="costo" alinear="right">—</Celda>
                      {total}
                    </tr>
                  )];
                }

                // Por artículo: una fila por artículo de la salida (con la búsqueda aplicada a los artículos)
                if (!items.length) {
                  return [(
                    <tr key={`${s.id}-0`}>
                      {cabecera}
                      <Celda key="codigo" mono>—</Celda>
                      <Celda key="articulo">Sin artículos</Celda>
                      <Celda key="cant" alinear="right">—</Celda>
                      <Celda key="costo" alinear="right">—</Celda>
                      {total}
                    </tr>
                  )];
                }
                return items.map((it, i) => (
                  <tr key={`${s.id}-${it.id ?? i}-${i}`}>
                    {cabecera}
                    <Celda key="codigo" mono>{it.inventario_id || '—'}</Celda>
                    <Celda key="articulo">{descripcionLimpia(it.descripcion, it.inventario_id)}</Celda>
                    <Celda key="cant" alinear="right">{cantidad(Number(it.cantidad) || 0)}</Celda>
                    <Celda key="costo" alinear="right">{formatSoles(Number(it.costo_unitario) || 0)}</Celda>
                    {total}
                  </tr>
                ));
              })}
            </TablaRedimensionable>
          )}

          {/* Resumen de lo filtrado y paginación (como en compras) */}
          <div className="oc-pie-lista">
            <span className="oc-pie-lista__resumen">
              <strong className="t-numeric">{kpis.total}</strong> {kpis.total === 1 ? 'salida' : 'salidas'} · <strong className="t-numeric">{formatSoles(kpis.monto)}</strong> sin anuladas · <span className="t-numeric">{kpis.ots}</span> OT
            </span>
            {totalPaginas > 1 && (
              <nav className="oc-paginacion" aria-label="Paginación">
                <Button size="sm" variant="secondary" disabled={pag <= 1} onClick={() => setPagina(pag - 1)}>‹ Anterior</Button>
                <span className="t-footnote c-secondary t-numeric">Página {pag} de {totalPaginas}</span>
                <Button size="sm" variant="secondary" disabled={pag >= totalPaginas} onClick={() => setPagina(pag + 1)}>Siguiente ›</Button>
              </nav>
            )}
          </div>
        </div>
      )}

      {detalle && (
        <SalidaDetalle
          open={detalleAbierto}
          onClose={() => setDetalleAbierto(false)}
          salida={detalle}
          inventario={articulos}
          puedeEditar={puedeEditar}
          puedeEliminar={puedeEliminar}
          onDespachar={despachar}
          onPdf={() => pdf(detalle, false)}
          onVistaPrevia={() => pdf(detalle, true)}
          onEditar={() => { setDetalleAbierto(false); setFormulario({ salida: detalle }); }}
          onAnular={() => { setDetalleAbierto(false); setAnulandoId(detalle.id); }}
          onEliminar={() => setPorEliminar(detalle)}
        />
      )}

      <SalidaFormulario
        open={!!formulario}
        salida={formulario?.salida ?? null}
        preset={formulario?.preset}
        onClose={() => setFormulario(null)}
        onGuardado={() => {
          setFormulario(null);
          void refrescar();
        }}
      />

      <SalidaInicio open={inicio} onClose={() => setInicio(false)} salidas={salidas} puedeDespachar={puedeEditar}
        onLibre={preset => { setInicio(false); setFormulario({ salida: null, preset }); }}
        onRecoger={sal => { setInicio(false); setPickingSalida(sal); setPicking(true); }} />

      <ControlSalidasSheet open={tiempos} onClose={() => setTiempos(false)} />
      <PickingSheet open={picking} inicial={pickingSalida} onClose={() => { setPicking(false); setPickingSalida(null); }} salidas={salidas} inventario={inventario ?? []} usuario={usuario} onTerminado={() => { void refrescar(); }} />

      <SinStockDialogo articulos={sinStock} onClose={() => setSinStock(null)} alDespachar />

      <AnularDialogo
        open={anulandoId != null}
        folio={salidaAnulando ? String(salidaAnulando.id) : ''}
        cargando={anulando}
        onClose={() => !anulando && setAnulandoId(null)}
        onConfirmar={confirmarAnulacion}
      />

      <ConfirmSheet
        open={!!porEliminar}
        onClose={() => !eliminando && setPorEliminar(null)}
        onConfirm={confirmarEliminar}
        loading={eliminando}
        title={`¿Eliminar salida #${porEliminar?.id}?`}
        message="Se eliminará la salida y el stock volverá a su valor anterior."
        confirmLabel="Eliminar"
      />
    </Page>
  );
}

// ─── Piezas pequeñas ───────────────────────────────────────────────────────────

/** Encabezado del menú de acciones: la salida en una mirada (como en compras) */
function ResumenSalida({ salida: s, espera }: { salida: SalidaInv; espera: string }) {
  const n = (s.items ?? []).length;
  return (
    <>
      <div className="aco-resumen__fila">
        <span className="aco-resumen__codigo oc-mono">{s.id}</span>
        <EstadoBadge estado={estadoSalida(s)} />
      </div>
      <strong className="aco-resumen__prov">{s.placa ? `${s.placa} · ` : ''}{s.responsable || 'Sin responsable'}</strong>
      <div className="aco-resumen__fila">
        <span className="aco-resumen__total">{formatSoles(s.total_pen ?? 0)}</span>
        <span className="aco-resumen__recep">{n} {n === 1 ? 'artículo' : 'artículos'}{espera ? ` · espera ${espera}` : ''}</span>
      </div>
    </>
  );
}

function EstadoBadge({ estado }: { estado: EstadoSalida }) {
  if (estado === 'Despachado') return <Badge tone="green">Despachado</Badge>;
  if (estado === 'Anulado') return <Badge tone="red">Anulado</Badge>;
  return <Badge tone="amber">Pendiente</Badge>;
}

function TipoOrdenBadge({ tipo }: { tipo: string | null | undefined }) {
  return tipo === TIPO_ORDEN_AJUSTE
    ? <Badge tone="amber">Ajuste (resta)</Badge>
    : <Badge tone="accent">Orden de salida</Badge>;
}

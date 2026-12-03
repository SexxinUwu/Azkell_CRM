import { mantenerUrl } from '../../core/lib/blobUrl';
import '../../core/ui/acciones-iconos.css';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Columns3, Download, Eye, PackagePlus, Plus, Paperclip, RefreshCw, SearchX, Trash2, Upload, X } from 'lucide-react';
import { FileSpreadsheet, FilePdf, Pencil } from '../../core/ui/IconosArchivo';
import { exportarConsolidadoOC, exportarDetalleArticulosOC, descargarPlantillaEntradas } from './exportarEntradas';
import { Button, PageLoader } from '../../core/ui/Button';
import { EmptyState, Notice, Page, PageHeader } from '../../core/ui/Display';
import { TextInput } from '../../core/ui/Field';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { Combobox } from '../../core/ui/Combobox';
import { BarraFiltros, GrupoFiltro, HojaFiltros } from '../../core/ui/FiltrosListado';
import { ConfirmSheet, Sheet } from '../../core/ui/Sheet';
import { BotonTip } from '../../core/ui/BotonTip';
import { AccionesOrden, type AccionOrden } from './AccionesOrden';
import { TablaRedimensionable, Celda, type ColumnaTabla } from '../../core/ui/TablaRedimensionable';
import { LicensePlate } from '../../core/ui/LicensePlate';
import { useToast } from '../../core/ui/Toast';
import { errorMessage } from '../../core/api/client';
import { useAuth } from '../../core/auth/AuthProvider';
import { descargarArchivo } from '../../core/lib/pdf';
import { spring } from '../../core/lib/motion';
import { haptic } from '../../core/lib/haptics';
import { useMediaQuery } from '../../core/lib/useMediaQuery';
import { formatFechaPe, formatMoneda, formatSoles } from '../../core/lib/format';
import { anchoAjustado } from '../../core/lib/anchoColumnas';
import {
  anularEntrada, eliminarEntrada, useEmpresaDocumentos, useEntradas, useInventario, useRecepcionesOC,
  type EntradaInv, type ItemEntrada, type RecepcionOC,
} from './api';
import {
  codigoLimpio, descripcionArticulo, etiquetaEstadoOrden, recepcionDe, textoAvance, esServicio, filtrarOrdenes, hoyLima, itemsVisibles, kpisOrdenes,
  cabeceraCoincide, coincideTipo, situacionOt, categoriaOrden, type FiltroTipo, estadoEditable, estadoPagable, esCredito, type FiltroEstado, type TonoEstado,
} from './entradaReglas';
import {
  COLUMNAS_JUEGO, enSeguimiento, guardarColumnas, leerColumnas, recibidoPorLinea, resumenSeguimiento, sugerencias, tieneArticulo,
  type JuegoColumnas, type Seguimiento,
} from './ordenesSeguimiento';
import { ArticulosRecepcion, BarraRecepcion, MarcasDocumentos, Resaltar } from './ordenesUi';
import { EntradaFormulario } from './EntradaFormulario';
import { EntradaDetalle } from './EntradaDetalle';
import { AdjuntosEntradaSheet } from './AdjuntosEntradaSheet';
import { ImportarEntradasSheet } from './ImportarEntradasSheet';
import { generarPdfOrdenCompra, ordenDesdeEntrada } from './ordenCompraPdf';
import './entradas.css';
import './almacen.css';

const POR_PAGINA = 20;
/** Desde esta anchura se muestra la tabla; antes, tarjetas */
const TABLA_QUERY = '(min-width: 768px)';

type Vista = 'articulos' | 'ordenes';

/** Todas las columnas que puede mostrar la tabla (el juego elegido decide cuáles se ven) */
const COLUMNAS: ColumnaTabla[] = [
  { id: 'acciones', titulo: 'Acciones', ancho: 64, minimo: 56, alinear: 'center' },
  { id: 'orden', titulo: 'Orden de compra', ancho: 140 },
  { id: 'fecha', titulo: 'Fecha', ancho: 92 },
  { id: 'tipo', titulo: 'Tipo de orden', ancho: 140 },
  { id: 'proveedor', titulo: 'Proveedor', ancho: 190 },
  { id: 'articulo', titulo: 'Artículo', ancho: 190 },
  { id: 'codigo', titulo: 'Cód. art.', ancho: 104 },
  { id: 'placa', titulo: 'Placa / OT', ancho: 120 },
  { id: 'ot', titulo: 'OT asignada', ancho: 140 },
  { id: 'motivo', titulo: 'Motivo', ancho: 180 },
  { id: 'estado', titulo: 'Estado', ancho: 128, alinear: 'center' },
  { id: 'recepcion', titulo: 'Recepción', ancho: 140 },
  { id: 'docs', titulo: 'Docs.', ancho: 104, alinear: 'center' },
  { id: 'cant', titulo: 'Cant.', ancho: 76, alinear: 'right' },
  { id: 'recibido', titulo: 'Llegó', ancho: 84, alinear: 'right' },
  { id: 'costo', titulo: 'Costo unit.', ancho: 104, alinear: 'right' },
  { id: 'total_oc', titulo: 'Total O.C.', ancho: 120, alinear: 'right' },
  { id: 'total_soles', titulo: 'Total (S/)', ancho: 120, alinear: 'right' },
  { id: 'nc', titulo: 'Notas de crédito', ancho: 130, alinear: 'right' },
  { id: 'pagado', titulo: 'Se pagó (neto)', ancho: 130, alinear: 'right' },
  { id: 'cc', titulo: 'Centro de costo', ancho: 130 },
  { id: 'voucher', titulo: 'Voucher', ancho: 104, alinear: 'center' },
  { id: 'cotizacion', titulo: 'Cotización', ancho: 110, alinear: 'center' },
  { id: 'factura', titulo: 'Factura', ancho: 100, alinear: 'center' },
];

const NOMBRE_JUEGO: Record<JuegoColumnas, string> = { seguimiento: 'Seguimiento', contabilidad: 'Contabilidad', articulos: 'Por artículo' };

const TONO_CLASE: Record<TonoEstado, string> = { gray: 'oc-estado--gris', green: 'oc-estado--verde', sky: 'oc-estado--azul', teal: 'oc-estado--turquesa', amber: 'badge--amber', red: 'badge--red' };

/** Lo que falta pagar de una orden ya aprobada (aún sin pagar), descontadas las notas de crédito aplicadas */
function porPagarOrden(o: EntradaInv): number {
  if (!estadoPagable(o.estado)) return 0;
  return Math.max(0, Math.round((totalOrden(o) - (Number(o.nc_aplicado) || 0)) * 100) / 100);
}

/** Aviso bajo el estado cuando la orden es a crédito y todavía hay saldo */
function avisoPago(o: EntradaInv): string | null {
  const por = porPagarOrden(o);
  if (por <= 0 || !esCredito(o.condicion_pago)) return null;
  const moneda = o.moneda === 'USD' ? 'USD' : 'PEN';
  return `Por pagar ${formatMoneda(por, moneda)}`;
}

function EstadoBadge({ orden, conAviso = true }: { orden: EntradaInv; conAviso?: boolean }) {
  const e = etiquetaEstadoOrden(orden);
  const aviso = conAviso ? avisoPago(orden) : null;
  return (
    <span className="oc-estado-celda">
      <span className={`badge ${TONO_CLASE[e.tono]}`.trim()}>{e.texto}</span>
      {aviso && <small className="oc-estado-celda__aviso">{aviso}</small>}
    </span>
  );
}

function RecepcionOrden({ orden }: { orden: EntradaInv }) {
  const av = recepcionDe(orden);
  if (av.estado === 'SIN_ITEMS') return <span className="c-secondary" title="Solo servicios: no se recepciona">—</span>;
  return <BarraRecepcion recibido={av.recibido} pedido={av.pedido} />;
}

/** Mismo día del mes anterior; si el mes anterior es más corto, el último día de ese mes */
function mesAtras(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  const anio = m === 1 ? y - 1 : y;
  const mes = m === 1 ? 12 : m - 1;
  const ultimo = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
  return `${anio}-${String(mes).padStart(2, '0')}-${String(Math.min(d, ultimo)).padStart(2, '0')}`;
}

/** Importe en la moneda de la orden; si falta, se calcula desde el total en soles */
function totalOrden(o: EntradaInv): number {
  if (o.total_oc != null) return Number(o.total_oc) || 0;
  const tc = Number(o.tipo_cambio) || 0;
  return o.moneda === 'USD' && tc > 0 ? (Number(o.total_pen) || 0) / tc : (Number(o.total_pen) || 0);
}

/** Texto que muestra cada columna en una fila: sirve para medir cuánto ancho necesita */
function textoColumna(id: string, o: EntradaInv, item: ItemEntrada | null, vista: Vista): string {
  const items = o.items ?? [];
  const moneda = o.moneda === 'USD' ? 'USD' : 'PEN';
  const nc = Number(o.nc_aplicado) || 0;
  const toc = totalOrden(o);
  switch (id) {
    case 'fecha': return o.fecha ? formatFechaPe(String(o.fecha).split('T')[0]) : '—';
    case 'tipo': return esServicio(o.tipo_orden) ? 'ORDEN DE SERVICIO' : 'ORDEN DE COMPRA';
    case 'orden': return `${codigoLimpio(o.id)}   `;
    case 'motivo': return o.motivo_entrada || '—';
    case 'proveedor': return o.proveedor_nombre || '—';
    case 'codigo': return vista === 'ordenes' ? `${items.length} ítems` : (item?.inventario_id || '—');
    case 'articulo': {
      if (vista !== 'ordenes') return item ? (descripcionArticulo(item.descripcion, item.inventario_id) || '—') : 'Sin artículos';
      if (!items.length) return 'Sin artículos';
      const primera = descripcionArticulo(items[0].descripcion, items[0].inventario_id) || items[0].inventario_id || '—';
      return items.length === 1 ? primera : `${primera} · +${items.length - 1} más`;
    }
    case 'cant': return vista === 'ordenes' ? `${items.reduce((s, it) => s + (Number(it.cantidad) || 0), 0).toLocaleString('es-PE', { maximumFractionDigits: 2 })} u.` : (item ? String(Number(item.cantidad) || 0) : '—');
    case 'costo': return vista === 'ordenes' || !item ? '—' : formatMoneda(Number(item.costo_unitario) || 0, moneda);
    case 'total_oc': return formatMoneda(toc, moneda);
    case 'total_soles': return formatSoles(Number(o.total_pen) || 0);
    case 'nc': return nc > 0 ? `− ${formatMoneda(nc, moneda)}` : '—';
    case 'pagado': return nc > 0 ? formatMoneda(Math.max(0, toc - nc), moneda) : '—';
    case 'cc': return o.centro_costo || 'CC-100';
    default: return '';
  }
}

/** Cómo se dibuja cada columna y hasta dónde puede crecer */
const ESPEC_COLUMNA: Record<string, { mono?: boolean; bold?: boolean; px?: number; extra?: number; max?: number }> = {
  fecha: {}, tipo: { bold: true, px: 11, extra: 20, max: 190 }, orden: { mono: true, bold: true, px: 15, extra: 30, max: 190 },
  motivo: { max: 480 }, proveedor: { max: 360 },
  codigo: { mono: true, max: 160 }, articulo: { max: 420 }, cant: { max: 120 }, costo: { max: 150 },
  total_oc: { bold: true, max: 170 }, total_soles: { bold: true, max: 170 }, nc: { bold: true, max: 170 }, pagado: { bold: true, max: 170 },
  cc: { mono: true, px: 11, extra: 20, max: 150 },
};
const SIN_AJUSTE = ['acciones', 'voucher', 'cotizacion', 'factura', 'placa', 'ot', 'estado', 'recepcion', 'docs', 'recibido'];

/** Adjunto: enlace si existe; si no, "Subir" abre la hoja de adjuntos */
function CeldaAdjunto({ url, texto, tono, onSubir }: { url?: string | null; texto: string; tono: 'rojo' | 'azul' | 'verde'; onSubir?: () => void }) {
  return url
    ? <a href={url} target="_blank" rel="noreferrer" className={`oc-adj oc-adj--${tono}`}>{texto}</a>
    : onSubir ? <button type="button" className="oc-adj oc-adj--subir" onClick={onSubir}>Subir</button> : <span className="oc-adj">Sin archivo</span>;
}

interface AccionesFila {
  onVer: (o: EntradaInv) => void;
  onAdjuntos?: (o: EntradaInv) => void;
  onPdf: (o: EntradaInv) => void;
  onEditar?: (o: EntradaInv) => void;
  onEliminar?: (o: EntradaInv) => void;
}

function menuDe(o: EntradaInv, a: AccionesFila): Array<AccionOrden | false | null | undefined> {
  return [
    { label: 'Ver detalle', icon: <Eye size={16} />, tono: 'azul', onSelect: () => a.onVer(o) },
    a.onAdjuntos && { label: 'Adjuntar cotización o factura', icon: <Paperclip size={16} />, tono: 'violeta', onSelect: () => a.onAdjuntos?.(o) },
    { label: 'Imprimir PDF', icon: <FilePdf size={16} />, tono: 'rojo', onSelect: () => a.onPdf(o) },
    a.onEditar && estadoEditable(o.estado) && { label: 'Editar orden', icon: <Pencil size={16} />, tono: 'naranja', onSelect: () => a.onEditar?.(o) },
    a.onEliminar && estadoEditable(o.estado) && { label: 'Eliminar orden', icon: <Trash2 size={16} />, tono: 'rojo', destructiva: true, onSelect: () => a.onEliminar?.(o) },
  ];
}

/** Encabezado del menú de acciones: la orden en una mirada */
function ResumenMenu({ orden: o }: { orden: EntradaInv }) {
  const r = recepcionDe(o);
  return (
    <>
      <div className="aco-resumen__fila">
        <span className="aco-resumen__codigo oc-mono">{esServicio(o.tipo_orden) ? 'OS' : 'OC'} {codigoLimpio(o.id)}</span>
        <EstadoBadge orden={o} conAviso={false} />
      </div>
      <strong className="aco-resumen__prov">{o.proveedor_nombre || 'Sin proveedor'}</strong>
      <div className="aco-resumen__fila">
        <span className="aco-resumen__total">{formatMoneda(totalOrden(o), o.moneda === 'USD' ? 'USD' : 'PEN')}</span>
        {r.pedido > 0 && <span className="aco-resumen__recep"><BarraRecepcion recibido={r.recibido} pedido={r.pedido} compacta /></span>}
      </div>
    </>
  );
}

interface FilaProps extends AccionesFila {
  orden: EntradaInv;
  /** Artículo de la orden (vista «Por artículo»); null si la fila es la orden entera */
  item: ItemEntrada | null;
  /** Lo que llegó del artículo de esta fila (vista «Por artículo») */
  recibidoItem: number | null;
  vista: Vista;
  ids: string[];
  q: string;
  abierta: boolean;
  onAlternar: () => void;
  /** Lo que llegó de cada línea (al desplegar la fila) */
  recibidos: Array<number | null> | null;
  articuloFiltro: string | null;
}

/** Una fila de la tabla y, si está desplegada, el detalle de sus artículos con lo que llegó */
function FilaOC({ orden: o, item, recibidoItem, vista, ids, q, abierta, onAlternar, recibidos, articuloFiltro, ...acciones }: FilaProps) {
  const items = o.items ?? [];
  const moneda = o.moneda === 'USD' ? 'USD' : 'PEN';
  const totalCant = items.reduce((s, it) => s + (Number(it.cantidad) || 0), 0);
  const toc = totalOrden(o);
  const ncAplicado = Number(o.nc_aplicado) || 0;
  const codigo = codigoLimpio(o.id);
  const tipo = esServicio(o.tipo_orden) ? 'Orden de servicio' : 'Orden de compra';
  const fecha = o.fecha ? formatFechaPe(String(o.fecha).split('T')[0]) : '—';
  const subir = acciones.onAdjuntos ? () => acciones.onAdjuntos?.(o) : undefined;
  const ot = situacionOt(o);

  // Artículo que se muestra en la vista por orden: el que coincide con lo buscado o filtrado, si lo hay
  const buscado = articuloFiltro ?? q.trim().toLowerCase();
  const destacado = buscado ? items.find(it => `${it.inventario_id ?? ''} ${it.descripcion ?? ''}`.toLowerCase().includes(buscado.toLowerCase())) : undefined;
  const principal = destacado ?? items[0];
  const resumenArticulos = !principal ? 'Sin artículos' : (
    <>
      <Resaltar texto={descripcionArticulo(principal.descripcion, principal.inventario_id) || principal.inventario_id || '—'} q={q} />
      {destacado && principal.inventario_id && <> <mark className="oc-marcado oc-mono">{principal.inventario_id}</mark></>}
      {items.length > 1 && <span className="c-secondary"> · +{items.length - 1} más</span>}
    </>
  );

  const celdas: Record<string, ReactNode> = {
    acciones: <AccionesOrden acciones={menuDe(o, acciones)} resumen={<ResumenMenu orden={o} />} />,
    orden: (
      <span className="oc-celda-orden">
        {vista === 'ordenes' && items.length > 0 && (
          <button type="button" className={`oc-desplegar${abierta ? ' oc-desplegar--abierta' : ''}`} onClick={onAlternar}
            aria-expanded={abierta} aria-label={abierta ? 'Ocultar artículos' : 'Ver artículos y lo que llegó'}>
            <ChevronRight size={15} strokeWidth={2.6} />
          </button>
        )}
        <span className="oc-celda-orden__texto">
          <button type="button" className="oc-codigo" onClick={() => acciones.onVer(o)} title="Ver detalle"><Resaltar texto={codigo} q={q} /></button>
          <small>{tipo}</small>
        </span>
      </span>
    ),
    fecha,
    tipo: <span className="oc-chip">{tipo.toUpperCase()}</span>,
    proveedor: (
      <span className="oc-celda-doble">
        <strong><Resaltar texto={o.proveedor_nombre || '—'} q={q} /></strong>
        {o.proveedor_ruc && <small className="oc-mono">{o.proveedor_ruc}</small>}
      </span>
    ),
    articulo: vista === 'ordenes' ? <span className="oc-celda-articulo">{resumenArticulos}</span>
      : (item ? <Resaltar texto={descripcionArticulo(item.descripcion, item.inventario_id) || '—'} q={q} /> : 'Sin artículos'),
    codigo: vista === 'ordenes' ? `${items.length} ${items.length === 1 ? 'ítem' : 'ítems'}` : <span className="oc-mono"><Resaltar texto={item?.inventario_id || '—'} q={q} /></span>,
    placa: (
      <span className="oc-celda-doble">
        {o.placa ? <LicensePlate plate={o.placa} size="sm" /> : <span className="c-secondary">—</span>}
        {ot && o.ot_id && <small>{ot === 'asignada' ? o.ot_id : `${o.ot_id} · por asignar`}</small>}
      </span>
    ),
    ot: ot === 'asignada' ? <strong className="oc-codigo">{o.ot_id}</strong> : ot === 'vinculada' ? <span className="c-secondary">{o.ot_id} · por asignar</span> : <span className="c-secondary">—</span>,
    motivo: o.motivo_entrada || '—',
    estado: <EstadoBadge orden={o} />,
    recepcion: <RecepcionOrden orden={o} />,
    docs: <MarcasDocumentos orden={o} onSubir={subir} />,
    cant: vista === 'ordenes' ? `${totalCant.toLocaleString('es-PE', { maximumFractionDigits: 2 })} u.` : (item ? (Number(item.cantidad) || 0).toLocaleString('es-PE', { maximumFractionDigits: 3 }) : '—'),
    recibido: vista === 'ordenes' ? textoAvance(recepcionDe(o)) : (recibidoItem == null ? <span className="c-secondary">—</span> : <strong className={recibidoItem >= (Number(item?.cantidad) || 0) ? 'oc-ok' : recibidoItem > 0 ? 'oc-parcial' : 'c-secondary'}>{recibidoItem.toLocaleString('es-PE', { maximumFractionDigits: 3 })}</strong>),
    costo: vista === 'ordenes' || !item ? '—' : formatMoneda(Number(item.costo_unitario) || 0, moneda),
    total_oc: <strong className="oc-importe">{formatMoneda(toc, moneda)}</strong>,
    total_soles: <strong className="oc-importe">{formatSoles(Number(o.total_pen) || 0)}</strong>,
    nc: ncAplicado > 0 ? <span className="oc-nc" title={(o.nc_aplicadas ?? []).map(n => `${n.serie}-${n.numero}`).join(', ')}>− {formatMoneda(ncAplicado, moneda)}</span> : '—',
    pagado: ncAplicado > 0 ? <strong className="oc-importe">{formatMoneda(Math.max(0, Math.round((toc - ncAplicado) * 100) / 100), moneda)}</strong> : '—',
    cc: <span className="oc-chip oc-chip--mono">{o.centro_costo || 'CC-100'}</span>,
    voucher: <CeldaAdjunto url={o.url_voucher_presigned || o.url_voucher} texto="Ver voucher" tono="rojo" />,
    cotizacion: <CeldaAdjunto url={o.url_cotizacion_presigned || o.url_cotizacion} texto="Ver cotización" tono="azul" onSubir={subir} />,
    factura: <CeldaAdjunto url={o.url_factura_presigned || o.url_factura} texto="Ver factura" tono="verde" onSubir={subir} />,
  };
  const alinear = (id: string) => COLUMNAS.find(c => c.id === id)?.alinear;

  return (
    <>
      <tr className={`oc-fila-clic${abierta ? ' oc-fila--abierta' : ''}`}
        // Tocar la fila abre el detalle; los botones y enlaces de la fila hacen lo suyo
        onClick={ev => { if (!(ev.target as HTMLElement).closest('button, a, input, [role=menu]')) acciones.onVer(o); }}>
        {ids.map(id => <Celda key={id} alinear={alinear(id)}>{celdas[id]}</Celda>)}
      </tr>
      {abierta && (
        <tr className="oc-fila-detalle">
          <td colSpan={ids.length}>
            <ArticulosRecepcion orden={o} recibidos={recibidos} q={articuloFiltro ?? q} />
          </td>
        </tr>
      )}
    </>
  );
}

/** Casillas de seguimiento: cuentan las órdenes en cada situación y, al tocarlas, filtran la lista */
function CasillasSeguimiento({ valor, onCambiar, lista }: { valor: Seguimiento; onCambiar: (s: Seguimiento) => void; lista: EntradaInv[] }) {
  const r = useMemo(() => resumenSeguimiento(lista, hoyLima()), [lista]);
  const casillas: Array<{ id: Exclude<Seguimiento, 'todas'>; titulo: string; sub: string; tono: string; pct?: number }> = [
    { id: 'por_aprobar', titulo: 'Esperan aprobación', sub: r.conteo.por_aprobar ? `la más antigua hace ${r.esperaMax} ${r.esperaMax === 1 ? 'día' : 'días'}` : 'ninguna pendiente', tono: 'gris' },
    { id: 'sin_recibir', titulo: 'Aprobadas, sin recibir', sub: `${formatSoles(r.montoSinRecibir)} en camino`, tono: 'azul' },
    { id: 'parcial', titulo: 'Recepción parcial', sub: r.conteo.parcial ? `llegó el ${r.pctParcial} %` : 'ninguna a medias', tono: 'ambar', pct: r.pctParcial },
    { id: 'completas', titulo: 'Recibidas completas', sub: 'llegó todo', tono: 'verde', pct: 100 },
    { id: 'falta_doc', titulo: 'Les falta un documento', sub: [r.sinFactura && `${r.sinFactura} sin factura`, r.sinCotizacion && `${r.sinCotizacion} sin cotización`].filter(Boolean).join(' · ') || 'todo en orden', tono: 'rojo' },
  ];
  return (
    <div className="oc-seguimiento" role="group" aria-label="Seguimiento de las órdenes">
      {casillas.map(c => {
        const activa = valor === c.id;
        return (
          <button key={c.id} type="button" className={`oc-seg oc-seg--${c.tono}${activa ? ' oc-seg--activa' : ''}`} aria-pressed={activa}
            onClick={() => { haptic('selection'); onCambiar(activa ? 'todas' : c.id); }}>
            <span className="oc-seg__titulo">{c.titulo}</span>
            <span className="oc-seg__numero t-numeric">{r.conteo[c.id]}</span>
            {c.pct !== undefined && r.conteo[c.id] > 0
              ? <span className="oc-seg__barra"><span style={{ width: `${c.pct}%` }} /></span>
              : null}
            <span className="oc-seg__sub">{c.sub}</span>
          </button>
        );
      })}
    </div>
  );
}

/** Ficha de un filtro activo: se quita con la X */
function Ficha({ children, onQuitar }: { children: ReactNode; onQuitar: () => void }) {
  return (
    <span className="oc-filtro-ficha">
      <span>{children}</span>
      <button type="button" aria-label="Quitar filtro" onClick={onQuitar}><X size={13} strokeWidth={2.6} /></button>
    </span>
  );
}

export function EntradasPage() {
  const { data, isLoading, isError, error } = useEntradas();
  const inventarioQ = useInventario();
  const empresaQ = useEmpresaDocumentos();
  const { can } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const reduce = useReducedMotion();
  const esTabla = useMediaQuery(TABLA_QUERY);

  const entradas = useMemo(() => data ?? [], [data]);
  const inventario = inventarioQ.data ?? [];

  const [busqueda, setBusqueda] = useState('');
  const [sugAbierta, setSugAbierta] = useState(false);
  const [desde, setDesde] = useState(() => mesAtras(hoyLima()));
  const [hasta, setHasta] = useState(() => hoyLima());
  const [estado, setEstado] = useState<FiltroEstado>('todas');
  const [tipoFiltro, setTipoFiltro] = useState<FiltroTipo>('todas');
  const [seguimiento, setSeguimiento] = useState<Seguimiento>('todas');
  const [proveedorFiltro, setProveedorFiltro] = useState<string | null>(null);
  const [placaFiltro, setPlacaFiltro] = useState<string | null>(null);
  const [articuloFiltro, setArticuloFiltro] = useState<{ codigo: string; descripcion: string } | null>(null);
  const [filtrando, setFiltrando] = useState(false);
  const fechasCambiadas = desde !== mesAtras(hoyLima()) || hasta !== hoyLima();
  const filtrosActivos = (tipoFiltro !== 'todas' ? 1 : 0) + (estado !== 'todas' ? 1 : 0) + (fechasCambiadas ? 1 : 0)
    + (proveedorFiltro ? 1 : 0) + (placaFiltro ? 1 : 0) + (articuloFiltro ? 1 : 0);
  const [juego, setJuego] = useState<JuegoColumnas>(() => {
    try { const j = localStorage.getItem('fleet_oc_juego'); return j === 'contabilidad' || j === 'articulos' ? j : 'seguimiento'; } catch { return 'seguimiento'; }
  });
  const [columnasSel, setColumnasSel] = useState<string[]>(() => leerColumnas(juego));
  const [eligiendoColumnas, setEligiendoColumnas] = useState(false);
  const vista: Vista = juego === 'articulos' ? 'articulos' : 'ordenes';
  const [abiertas, setAbiertas] = useState<Set<string>>(new Set());
  const [pagina, setPagina] = useState(1);
  const [seleccionadaId, setSeleccionadaId] = useState<string | null>(null);
  const [formulario, setFormulario] = useState<{ entrada: EntradaInv | null } | null>(null);
  const [porEliminar, setPorEliminar] = useState<EntradaInv | null>(null);
  const [eliminando, setEliminando] = useState(false);
  const [anulando, setAnulando] = useState<EntradaInv | null>(null);
  const [motivoAnulacion, setMotivoAnulacion] = useState('');
  const [enviandoAnulacion, setEnviandoAnulacion] = useState(false);
  const [adjuntosId, setAdjuntosId] = useState<string | null>(null);
  const [importando, setImportando] = useState(false);
  const [generandoPdf, setGenerandoPdf] = useState(false);
  const zonaBusqueda = useRef<HTMLDivElement>(null);

  const puedeCrear = can('ent_inv.crear');
  const puedeEditar = can('ent_inv.editar');
  const puedeEliminar = can('ent_inv.eliminar');
  const puedeAnular = can('gerencia_aprobaciones_oc.aprobar');

  // Lo recibido por artículo sale de Recepciones: se pide solo cuando hace falta verlo
  const necesitaRecepcion = abiertas.size > 0 || !!seleccionadaId || juego === 'articulos';
  const recepcionesQ = useRecepcionesOC({ enabled: necesitaRecepcion });
  const recepciones = useMemo(() => new Map<string, RecepcionOC>((recepcionesQ.data ?? []).map(r => [String(r.id), r])), [recepcionesQ.data]);
  const recibidosDe = (o: EntradaInv): Array<number | null> | null => (recepcionesQ.isLoading ? null : recibidoPorLinea(o, recepciones.get(String(o.id))));

  useEffect(() => { setPagina(1); }, [busqueda, desde, hasta, estado, juego, seguimiento, proveedorFiltro, placaFiltro, articuloFiltro, tipoFiltro]);
  useEffect(() => { try { localStorage.setItem('fleet_oc_juego', juego); } catch { /* sin almacenamiento */ } setColumnasSel(leerColumnas(juego)); }, [juego]);

  // Cerrar las sugerencias al tocar fuera o con Escape
  useEffect(() => {
    if (!sugAbierta) return;
    const fuera = (ev: PointerEvent) => { if (!zonaBusqueda.current?.contains(ev.target as Node)) setSugAbierta(false); };
    const tecla = (ev: KeyboardEvent) => { if (ev.key === 'Escape') setSugAbierta(false); };
    document.addEventListener('pointerdown', fuera);
    document.addEventListener('keydown', tecla);
    return () => { document.removeEventListener('pointerdown', fuera); document.removeEventListener('keydown', tecla); };
  }, [sugAbierta]);

  /** Órdenes con todos los filtros menos el de seguimiento (para contar las casillas) */
  const base = useMemo(
    () => filtrarOrdenes(entradas, { busqueda, desde, hasta, estado })
      .filter(o => coincideTipo(o, tipoFiltro))
      .filter(o => !proveedorFiltro || (o.proveedor_nombre ?? '') === proveedorFiltro)
      .filter(o => !placaFiltro || (o.placa ?? '') === placaFiltro)
      .filter(o => !articuloFiltro || tieneArticulo(o, articuloFiltro.codigo)),
    [entradas, busqueda, desde, hasta, estado, tipoFiltro, proveedorFiltro, placaFiltro, articuloFiltro],
  );
  const visibles = useMemo(() => base.filter(o => enSeguimiento(o, seguimiento)), [base, seguimiento]);
  const kpis = useMemo(() => kpisOrdenes(visibles), [visibles]);
  const recepTotal = useMemo(() => visibles.reduce((s, o) => { const r = recepcionDe(o); return { pedido: s.pedido + r.pedido, recibido: s.recibido + r.recibido }; }, { pedido: 0, recibido: 0 }), [visibles]);
  // Las sugerencias cuentan dentro de las fechas y filtros activos (sin el texto buscado), así el número coincide con lo que se verá
  const paraSugerir = useMemo(
    () => filtrarOrdenes(entradas, { busqueda: '', desde, hasta, estado })
      .filter(o => coincideTipo(o, tipoFiltro))
      .filter(o => !proveedorFiltro || (o.proveedor_nombre ?? '') === proveedorFiltro)
      .filter(o => !placaFiltro || (o.placa ?? '') === placaFiltro),
    [entradas, desde, hasta, estado, tipoFiltro, proveedorFiltro, placaFiltro],
  );
  const sug = useMemo(() => sugerencias(paraSugerir, busqueda), [paraSugerir, busqueda]);
  const haySug = sugAbierta && (sug.articulos.length + sug.proveedores.length + sug.ordenes.length) > 0;

  const conteoTipo = useMemo(() => {
    const b = filtrarOrdenes(entradas, { busqueda, desde, hasta, estado });
    const n = (f: FiltroTipo) => b.filter(o => coincideTipo(o, f)).length;
    return { todas: b.length, oc: n('oc'), os: n('os'), sinOt: n('os-sin-ot'), conOt: n('os-con-ot') };
  }, [entradas, busqueda, desde, hasta, estado]);
  const conteo = useMemo(() => {
    const c = { registradas: 0, aprobadas: 0, procesadas: 0, recepcionadas: 0, anuladas: 0 };
    for (const o of entradas) c[categoriaOrden(o)]++;
    return { ...c, todas: entradas.length };
  }, [entradas]);
  const opcionesProveedor = useMemo(() => {
    const m = new Map<string, number>();
    entradas.forEach(o => { const p = (o.proveedor_nombre ?? '').trim(); if (p) m.set(p, (m.get(p) ?? 0) + 1); });
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], 'es')).map(([p, n]) => ({ value: p, label: `${p} (${n})` }));
  }, [entradas]);
  const opcionesPlaca = useMemo(() => {
    const s = new Set<string>();
    entradas.forEach(o => { if (o.placa) s.add(o.placa); });
    return [...s].sort().map(p => ({ value: p, label: p }));
  }, [entradas]);

  const totalPag = Math.max(1, Math.ceil(visibles.length / POR_PAGINA));
  const pag = Math.min(pagina, totalPag);
  const paginaOrdenes = visibles.slice((pag - 1) * POR_PAGINA, pag * POR_PAGINA);

  const seleccionada = seleccionadaId ? (entradas.find(x => x.id === seleccionadaId) ?? null) : null;
  const adjuntos = adjuntosId ? (entradas.find(x => x.id === adjuntosId) ?? null) : null;

  const unidadDe = (id: string | null) => (id ? (inventario.find(a => a.id === id)?.unidad ?? '') : '');

  /** Filas de la tabla: por orden, o por artículo (con la búsqueda aplicada a los artículos) */
  const filas = useMemo(() => {
    const q = busqueda.toLowerCase().trim();
    const out: Array<{ key: string; orden: EntradaInv; item: ItemEntrada | null; idx: number }> = [];
    for (const o of paginaOrdenes) {
      if (vista === 'ordenes') { out.push({ key: o.id, orden: o, item: null, idx: -1 }); continue; }
      const items = o.items ?? [];
      if (!items.length) { out.push({ key: `${o.id}-0`, orden: o, item: null, idx: -1 }); continue; }
      const coincideCab = q ? cabeceraCoincide(o, q) : true;
      const lista = articuloFiltro ? items.filter(it => it.inventario_id === articuloFiltro.codigo) : itemsVisibles(items, coincideCab, busqueda);
      lista.forEach((it, i) => out.push({ key: `${o.id}-${it.id ?? i}-${i}`, orden: o, item: it, idx: items.indexOf(it) }));
    }
    return out;
  }, [paginaOrdenes, vista, busqueda, articuloFiltro]);

  /** Columnas visibles: primero las del juego en su orden, luego las que la persona agregó */
  const idsVisibles = useMemo(() => {
    const sel = new Set(columnasSel);
    const baseJuego = COLUMNAS_JUEGO[juego];
    return [...baseJuego.filter(id => sel.has(id)), ...COLUMNAS.map(c => c.id).filter(id => sel.has(id) && !baseJuego.includes(id))];
  }, [columnasSel, juego]);

  const columnas = useMemo(() => idsVisibles.map(id => {
    const c = COLUMNAS.find(x => x.id === id)!;
    if (SIN_AJUSTE.includes(c.id)) return c;
    const textos = filas.map(f => textoColumna(c.id, f.orden, f.item, vista));
    const esp = ESPEC_COLUMNA[c.id] ?? {};
    // En Seguimiento la tabla debe caber en la pantalla: proveedor y artículo se recortan con puntos suspensivos
    const tope = juego === 'seguimiento' && (c.id === 'proveedor' || c.id === 'articulo') ? 168 : juego === 'seguimiento' && c.id === 'orden' ? 150 : (esp.max ?? 460);
    const ancho = anchoAjustado({ titulo: String(c.titulo), textos, min: c.minimo ?? 72, ...esp, max: tope });
    return { ...c, ancho, minimo: Math.min(c.minimo ?? 72, ancho) };
  }), [idsVisibles, filas, vista, juego]);

  function alternarColumna(id: string) {
    const s = new Set(columnasSel);
    if (s.has(id)) { if (s.size <= 3) return; s.delete(id); } else s.add(id);
    const lista = COLUMNAS.map(c => c.id).filter(x => s.has(x));
    setColumnasSel(lista);
    guardarColumnas(juego, lista);
  }

  function alternarFila(id: string) {
    setAbiertas(prev => { const s = new Set(prev); if (s.has(id)) s.delete(id); else s.add(id); return s; });
  }

  function quitarFiltros() {
    setBusqueda(''); setDesde(mesAtras(hoyLima())); setHasta(hoyLima()); setEstado('todas'); setTipoFiltro('todas');
    setSeguimiento('todas'); setProveedorFiltro(null); setPlacaFiltro(null); setArticuloFiltro(null);
  }

  // ── Acciones ──────────────────────────────────────────────────────────────

  const acciones: AccionesFila = {
    onVer: o => { setSeleccionadaId(o.id); },
    onAdjuntos: puedeEditar ? o => setAdjuntosId(o.id) : undefined,
    onPdf: o => { void verPdf(o, false); },
    onEditar: puedeEditar ? o => setFormulario({ entrada: o }) : undefined,
    onEliminar: puedeEliminar ? o => (estadoEditable(o.estado) ? setPorEliminar(o) : undefined) : undefined,
  };

  /** PDF de la orden: se descarga o se abre como vista previa */
  async function verPdf(o: EntradaInv, vistaPrevia: boolean) {
    const ventana = vistaPrevia ? window.open('', '_blank') : null;
    setGenerandoPdf(true);
    try {
      const unidades = new Map(inventario.map(a => [a.id, a.unidad ?? undefined]));
      const conUnidad = { ...o, items: (o.items ?? []).map(i => ({ ...i, item_unidad: i.item_unidad ?? unidades.get(i.inventario_id ?? '') })) };
      const blob = await generarPdfOrdenCompra(ordenDesdeEntrada({ entrada: conUnidad, empresa: empresaQ.data ?? null }));
      if (vistaPrevia) {
        const url = URL.createObjectURL(blob);
        if (ventana) ventana.location.href = url;
        else window.open(url, '_blank');
        mantenerUrl(url);
      } else {
        descargarArchivo(blob, `Orden_de_Compra_${codigoLimpio(o.id)}.pdf`);
      }
    } catch (err) {
      ventana?.close();
      toast(errorMessage(err), 'error');
    } finally {
      setGenerandoPdf(false);
    }
  }

  async function confirmarAnulacion() {
    if (!anulando) return;
    if (!motivoAnulacion.trim()) { toast('Escribe el motivo de la anulación', 'error'); return; }
    setEnviandoAnulacion(true);
    try {
      await anularEntrada(anulando.id, motivoAnulacion.trim());
      toast('Orden anulada');
      if (seleccionadaId === anulando.id) setSeleccionadaId(null);
      setAnulando(null);
      setMotivoAnulacion('');
      await qc.invalidateQueries({ queryKey: ['almacen', 'entradas'] });
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setEnviandoAnulacion(false);
    }
  }

  async function confirmarEliminar() {
    if (!porEliminar) return;
    setEliminando(true);
    try {
      await eliminarEntrada(porEliminar.id);
      toast('Orden eliminada');
      haptic('success');
      if (seleccionadaId === porEliminar.id) setSeleccionadaId(null);
      setPorEliminar(null);
      await qc.invalidateQueries({ queryKey: ['almacen', 'entradas'] });
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setEliminando(false);
    }
  }

  /** Excel: el mismo archivo de siempre (consolidado por orden o detalle por artículo) con lo filtrado */
  async function exportar() {
    if (!visibles.length) { toast('No hay datos para exportar', 'error'); return; }
    try {
      if (vista === 'ordenes') await exportarConsolidadoOC(visibles);
      else await exportarDetalleArticulosOC(visibles);
      haptic('success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  }

  const soloDetalle = !!seleccionada;
  // Acciones de la cabecera: iconos con color y su nombre al pasar el mouse (en teléfono y tablet, el nombre va debajo)
  const accionesCab: Array<{ tip: string; corto: string; tono: string; icono: ReactNode; onClick: () => void } | false> = [
    { tip: 'Exportar a Excel', corto: 'Excel', tono: 'verde', icono: <FileSpreadsheet size={17} />, onClick: exportar },
    { tip: 'Descargar plantilla para importar', corto: 'Plantilla', tono: 'azul', icono: <Download size={17} />, onClick: () => { void descargarPlantillaEntradas(); } },
    puedeCrear && { tip: 'Importar órdenes desde Excel', corto: 'Importar', tono: 'naranja', icono: <Upload size={17} />, onClick: () => setImportando(true) },
    { tip: 'Actualizar la lista', corto: 'Actualizar', tono: 'celeste', icono: <RefreshCw size={17} />, onClick: () => { void qc.invalidateQueries({ queryKey: ['almacen', 'entradas'] }); } },
  ];

  function elegirArticulo(a: { codigo: string; descripcion: string }) {
    setArticuloFiltro(a); setBusqueda(''); setSugAbierta(false); haptic('selection');
  }

  return (
    <Page fill={esTabla && !soloDetalle}>
      {!soloDetalle && (
        <PageHeader
          eyebrow="Almacén"
          title="Órdenes de compra"
          subtitle={isLoading ? 'Cargando…' : 'Seguimiento de lo que creamos: en qué va cada orden, qué llegó y qué documentos faltan'}
          actions={
            <>
              <div className="oc-cab-acciones">
                {accionesCab.map(a => a && (
                  <BotonTip key={a.tip} tip={a.tip} className={`btn btn--secondary btn--icon btn-tip btn-tip--${a.tono} oc-cab-btn`} onClick={a.onClick}>
                    {a.icono}<span className="oc-cab-btn__rotulo" aria-hidden="true">{a.corto}</span>
                  </BotonTip>
                ))}
                {/* En teléfono y tablet, "Nueva orden" va como un botón más de la fila */}
                {puedeCrear && (
                  <BotonTip tip="Nueva orden" className="btn btn--primary btn--icon oc-cab-btn oc-cab-btn--nueva" onClick={() => setFormulario({ entrada: null })}>
                    <Plus size={17} /><span className="oc-cab-btn__rotulo" aria-hidden="true">Nueva</span>
                  </BotonTip>
                )}
              </div>
              {puedeCrear && (
                <Button variant="primary" icon={<Plus size={16} />} className="oc-cab-nueva" onClick={() => setFormulario({ entrada: null })}>
                  Nueva orden
                </Button>
              )}
            </>
          }
        />
      )}

      {isLoading ? <PageLoader /> : isError ? (
        <Notice tone="error">{errorMessage(error)}</Notice>
      ) : entradas.length === 0 ? (
        <EmptyState icon={<PackagePlus size={22} />} title="Sin órdenes de compra">
          {puedeCrear ? <>Registra la primera con <strong>Nueva orden</strong>.</> : 'Cuando almacén registre compras, aparecerán aquí.'}
        </EmptyState>
      ) : (
        <div className="oc-cuerpo">
          <CasillasSeguimiento valor={seguimiento} onCambiar={setSeguimiento} lista={base} />

          {/* Búsqueda con sugerencias, juegos de columnas y filtros */}
          <div className="oc-barra-busqueda" ref={zonaBusqueda}>
            <BarraFiltros busqueda={busqueda} onBusqueda={v => { setBusqueda(v); setSugAbierta(true); }}
              placeholder="Orden, artículo o su código, proveedor, RUC, placa, OT o factura"
              activos={filtrosActivos} onAbrirFiltros={() => setFiltrando(true)}>
              {esTabla && (
                <>
                  <SegmentedControl<JuegoColumnas> label="Columnas" value={juego} onChange={setJuego}
                    options={(Object.keys(NOMBRE_JUEGO) as JuegoColumnas[]).map(j => ({ value: j, label: NOMBRE_JUEGO[j] }))} />
                  <Button variant="secondary" icon={<Columns3 size={16} />} onClick={() => setEligiendoColumnas(true)}
                    aria-label={`Elegir columnas: ${idsVisibles.length} de ${COLUMNAS.length}`}>
                    <span className="t-numeric">{idsVisibles.length}/{COLUMNAS.length}</span>
                  </Button>
                </>
              )}
            </BarraFiltros>
            <AnimatePresence>
              {haySug && (
                <motion.div className="oc-sugerencias" role="listbox" aria-label="Sugerencias"
                  initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} transition={{ duration: reduce ? 0 : 0.16 }}>
                  {sug.articulos.length > 0 && <p className="oc-sugerencias__grupo">Artículo</p>}
                  {sug.articulos.map(a => (
                    <button key={a.codigo} type="button" role="option" aria-selected={false} className="oc-sugerencia" onClick={() => elegirArticulo(a)}>
                      <span className="oc-sugerencia__codigo oc-mono"><Resaltar texto={a.codigo} q={busqueda} /></span>
                      <span className="oc-sugerencia__texto"><Resaltar texto={a.descripcion || a.codigo} q={busqueda} /></span>
                      <span className="oc-sugerencia__n">en {a.ordenes} {a.ordenes === 1 ? 'orden' : 'órdenes'}</span>
                    </button>
                  ))}
                  {sug.proveedores.length > 0 && <p className="oc-sugerencias__grupo">Proveedor</p>}
                  {sug.proveedores.map(p => (
                    <button key={p.nombre} type="button" role="option" aria-selected={false} className="oc-sugerencia"
                      onClick={() => { setProveedorFiltro(p.nombre); setBusqueda(''); setSugAbierta(false); }}>
                      <span className="oc-sugerencia__texto"><Resaltar texto={p.nombre} q={busqueda} /></span>
                      <span className="oc-sugerencia__n">{p.ordenes} {p.ordenes === 1 ? 'orden' : 'órdenes'}</span>
                    </button>
                  ))}
                  {sug.ordenes.length > 0 && <p className="oc-sugerencias__grupo">Orden</p>}
                  {sug.ordenes.map(o => (
                    <button key={o.id} type="button" role="option" aria-selected={false} className="oc-sugerencia"
                      onClick={() => { setSugAbierta(false); setSeleccionadaId(o.id); }}>
                      <span className="oc-sugerencia__codigo oc-mono"><Resaltar texto={o.codigo} q={busqueda} /></span>
                      <span className="oc-sugerencia__texto c-secondary">{o.proveedor || 'Sin proveedor'}{o.fecha ? ` · ${formatFechaPe(String(o.fecha).split('T')[0])}` : ''}</span>
                    </button>
                  ))}
                  <button type="button" className="oc-sugerencia oc-sugerencia--todo" onClick={() => setSugAbierta(false)}>
                    Buscar «{busqueda.trim()}» en todo
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Filtros activos como fichas */}
          {(filtrosActivos > 0 || seguimiento !== 'todas') && (
            <div className="oc-fichas">
              {articuloFiltro && <Ficha onQuitar={() => setArticuloFiltro(null)}>Artículo: <strong className="oc-mono">{articuloFiltro.codigo}</strong> {articuloFiltro.descripcion}</Ficha>}
              {proveedorFiltro && <Ficha onQuitar={() => setProveedorFiltro(null)}>Proveedor: <strong>{proveedorFiltro}</strong></Ficha>}
              {placaFiltro && <Ficha onQuitar={() => setPlacaFiltro(null)}>Placa: <strong>{placaFiltro}</strong></Ficha>}
              {tipoFiltro !== 'todas' && <Ficha onQuitar={() => setTipoFiltro('todas')}>Tipo: <strong>{({ oc: 'Compra', os: 'Servicio', 'os-sin-ot': 'Servicio sin OT', 'os-con-ot': 'Servicio con OT' } as Record<string, string>)[tipoFiltro]}</strong></Ficha>}
              {estado !== 'todas' && <Ficha onQuitar={() => setEstado('todas')}>Estado: <strong>{estado}</strong></Ficha>}
              {fechasCambiadas && <Ficha onQuitar={() => { setDesde(mesAtras(hoyLima())); setHasta(hoyLima()); }}>Fechas: <strong>{desde ? formatFechaPe(desde) : 'inicio'} – {hasta ? formatFechaPe(hasta) : 'hoy'}</strong></Ficha>}
              <button type="button" className="oc-fichas__limpiar" onClick={quitarFiltros}>Quitar todo</button>
            </div>
          )}

          <HojaFiltros open={filtrando} onClose={() => setFiltrando(false)} activos={filtrosActivos} resultado={visibles.length} unidad="registro"
            onLimpiar={quitarFiltros}>
            <GrupoFiltro titulo="Proveedor">
              <Combobox enHoja compacta tituloHoja="Proveedor" placeholder="Todos los proveedores" value={proveedorFiltro} onChange={v => setProveedorFiltro(v)} options={opcionesProveedor} />
            </GrupoFiltro>
            <GrupoFiltro titulo="Placa">
              <Combobox enHoja compacta tituloHoja="Placa" placeholder="Todas las placas" value={placaFiltro} onChange={v => setPlacaFiltro(v)} options={opcionesPlaca} />
            </GrupoFiltro>
            <GrupoFiltro titulo="Fechas">
              <div className="oc-fechas">
                <TextInput type="date" aria-label="Desde" value={desde} onChange={ev => setDesde(ev.target.value)} />
                <span className="t-footnote c-secondary">a</span>
                <TextInput type="date" aria-label="Hasta" value={hasta} onChange={ev => setHasta(ev.target.value)} />
                <button type="button" className="oc-cotizacion__quitar" aria-label="Quitar fechas" onClick={() => { setDesde(''); setHasta(''); }}>×</button>
              </div>
            </GrupoFiltro>
            <GrupoFiltro titulo="Tipo de orden">
              <Combobox enHoja compacta tituloHoja="Tipo de orden" placeholder="Elegir tipo" value={tipoFiltro} onChange={v => setTipoFiltro((v ?? 'todas') as FiltroTipo)}
                options={[
                  { value: 'todas', label: `Todas (${conteoTipo.todas})` },
                  { value: 'oc', label: `Órdenes de compra (${conteoTipo.oc})` },
                  { value: 'os', label: `Órdenes de servicio (${conteoTipo.os})` },
                  { value: 'os-sin-ot', label: `OS sin OT asignada (${conteoTipo.sinOt})` },
                  { value: 'os-con-ot', label: `OS asignadas a una OT (${conteoTipo.conOt})` },
                ]} />
            </GrupoFiltro>
            <GrupoFiltro titulo="Estado de la orden">
              <Combobox enHoja compacta tituloHoja="Estado de la orden" placeholder="Elegir estado" value={estado} onChange={v => setEstado((v ?? 'todas') as FiltroEstado)}
                options={[
                  { value: 'todas', label: `Todas (${conteo.todas})` }, { value: 'registradas', label: `Registradas (${conteo.registradas})` },
                  { value: 'aprobadas', label: `Aprobadas (${conteo.aprobadas})` }, { value: 'procesadas', label: `Procesadas (${conteo.procesadas})` },
                  { value: 'recepcionadas', label: `Recepcionadas (${conteo.recepcionadas})` }, { value: 'anuladas', label: `Anuladas (${conteo.anuladas})` },
                ]} />
            </GrupoFiltro>
            {!esTabla && (
              <GrupoFiltro titulo="Ver por">
                <SegmentedControl<JuegoColumnas> block label="Ver por" value={juego === 'articulos' ? 'articulos' : 'seguimiento'} onChange={setJuego}
                  options={[{ value: 'seguimiento', label: 'Por orden' }, { value: 'articulos', label: 'Por artículo' }]} />
              </GrupoFiltro>
            )}
          </HojaFiltros>

          {visibles.length === 0 ? (
            <EmptyState icon={<SearchX size={22} />} title="Ninguna orden coincide">
              <button type="button" className="placas-limpiar" onClick={quitarFiltros}>Quitar filtros</button>
            </EmptyState>
          ) : esTabla ? (
            <>
              <TablaRedimensionable id={`almacen-ordenes-compra-${juego}`} columnas={columnas} ariaLabel="Órdenes de compra" altoMax="68vh" ajusteAuto={false} className="oc-tabla tabla-redim--compacta oc-lista">
                {filas.map(f => (
                  <FilaOC key={f.key} orden={f.orden} item={f.item} vista={vista} ids={idsVisibles} q={busqueda}
                    recibidoItem={f.item && f.idx >= 0 ? (recibidosDe(f.orden)?.[f.idx] ?? null) : null}
                    abierta={vista === 'ordenes' && abiertas.has(f.orden.id)} onAlternar={() => alternarFila(f.orden.id)}
                    recibidos={vista === 'ordenes' && abiertas.has(f.orden.id) ? recibidosDe(f.orden) : null}
                    articuloFiltro={articuloFiltro?.codigo ?? null} {...acciones} />
                ))}
              </TablaRedimensionable>
              <PieLista total={kpis.total} monto={kpis.monto} pedido={recepTotal.pedido} recibido={recepTotal.recibido} pag={pag} totalPag={totalPag} onPagina={setPagina} />
            </>
          ) : (
            <>
              <div className="oc-tarjetas-lista">
                <AnimatePresence initial={false}>
                  {paginaOrdenes.map(o => (
                    <motion.div key={o.id} layout={!reduce} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={spring}>
                      <TarjetaOrden orden={o} acciones={acciones} q={busqueda} articulo={articuloFiltro?.codigo ?? null} />
                    </motion.div>
                  ))}
                </AnimatePresence>
              </div>
              <PieLista total={kpis.total} monto={kpis.monto} pedido={recepTotal.pedido} recibido={recepTotal.recibido} pag={pag} totalPag={totalPag} onPagina={setPagina} />
            </>
          )}
        </div>
      )}

      <Sheet open={eligiendoColumnas} onClose={() => setEligiendoColumnas(false)} title={`Columnas · ${NOMBRE_JUEGO[juego]}`}
        footer={
          <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between', width: '100%' }}>
            <Button variant="secondary" onClick={() => { guardarColumnas(juego, null); setColumnasSel(COLUMNAS_JUEGO[juego]); }}>Restablecer</Button>
            <Button variant="primary" onClick={() => setEligiendoColumnas(false)}>Listo</Button>
          </div>
        }>
        <p className="t-footnote c-secondary" style={{ margin: '0 0 var(--s-3)' }}>Elige qué columnas ves. Se guarda en este equipo. El Excel sale siempre completo, como antes.</p>
        <div className="oc-columnas">
          {COLUMNAS.map(c => {
            const on = columnasSel.includes(c.id);
            return (
              <label key={c.id} className={`oc-columna${on ? ' oc-columna--on' : ''}`}>
                <input type="checkbox" checked={on} onChange={() => alternarColumna(c.id)} />
                <span className="oc-columna__casilla" aria-hidden />
                <span>{c.titulo}</span>
              </label>
            );
          })}
        </div>
      </Sheet>

      <EntradaFormulario
        open={!!formulario}
        entrada={formulario?.entrada ?? null}
        onClose={() => setFormulario(null)}
        onGuardado={() => {
          setFormulario(null);
          void qc.invalidateQueries({ queryKey: ['almacen', 'entradas'] });
          void qc.invalidateQueries({ queryKey: ['almacen', 'inventario'] });
        }}
      />

      <Sheet open={!!seleccionada} onClose={() => setSeleccionadaId(null)} title="Orden de compra" extra ligera>
        {seleccionada && (
          <EntradaDetalle
            entrada={seleccionada}
            recepcion={recepciones.get(String(seleccionada.id))}
            recibidos={recibidosDe(seleccionada)}
            onVolver={() => setSeleccionadaId(null)}
            onEditar={puedeEditar && estadoEditable(seleccionada.estado) ? () => setFormulario({ entrada: seleccionada }) : undefined}
            onAdjuntos={puedeEditar ? () => setAdjuntosId(seleccionada.id) : undefined}
            onAnular={puedeAnular && !String(seleccionada.estado ?? '').toLowerCase().includes('anul') ? () => setAnulando(seleccionada) : undefined}
            onEliminar={puedeEliminar && estadoEditable(seleccionada.estado) ? () => setPorEliminar(seleccionada) : undefined}
            onPdf={() => { void verPdf(seleccionada, false); }}
            onVistaPrevia={() => { void verPdf(seleccionada, true); }}
            generandoPdf={generandoPdf}
            unidadDe={id => unidadDe(id) || null}
          />
        )}
      </Sheet>

      <AdjuntosEntradaSheet
        open={adjuntos !== null}
        entrada={adjuntos}
        onClose={() => setAdjuntosId(null)}
        onGuardado={() => setAdjuntosId(null)}
      />

      <ImportarEntradasSheet open={importando} onClose={() => setImportando(false)} inventario={inventario} />

      <Sheet
        open={!!anulando}
        onClose={() => !enviandoAnulacion && setAnulando(null)}
        title={`Anular orden ${anulando ? codigoLimpio(anulando.id) : ''}`}
        footer={
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <Button variant="secondary" onClick={() => setAnulando(null)} disabled={enviandoAnulacion}>Cancelar</Button>
            <Button variant="danger" onClick={confirmarAnulacion} loading={enviandoAnulacion}>Anular orden</Button>
          </div>
        }
      >
        <label style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--label-2)' }}>Motivo de la anulación *</span>
          <TextInput value={motivoAnulacion} onChange={ev => setMotivoAnulacion(ev.target.value)} placeholder="Ej: proveedor canceló la compra" autoFocus />
        </label>
      </Sheet>

      <ConfirmSheet
        open={!!porEliminar}
        onClose={() => !eliminando && setPorEliminar(null)}
        onConfirm={confirmarEliminar}
        loading={eliminando}
        title={`¿Eliminar la orden ${porEliminar ? codigoLimpio(porEliminar.id) : ''}?`}
        message="Se eliminarán sus artículos y se revertirán los movimientos de stock asociados."
        confirmLabel="Eliminar"
      />
    </Page>
  );
}

/** Tarjeta de una orden para el teléfono: código, proveedor, total, artículos, lo que llegó y sus documentos */
function TarjetaOrden({ orden: o, acciones, q, articulo }: { orden: EntradaInv; acciones: AccionesFila; q: string; articulo: string | null }) {
  const moneda = o.moneda === 'USD' ? 'USD' : 'PEN';
  const items = o.items ?? [];
  const tipo = esServicio(o.tipo_orden) ? 'servicio' : 'compra';
  const buscado = articulo ?? q.trim();
  const destacado = buscado ? items.find(it => `${it.inventario_id ?? ''} ${it.descripcion ?? ''}`.toLowerCase().includes(buscado.toLowerCase())) : undefined;
  const principal = destacado ?? items[0];
  const destino = [o.placa, situacionOt(o) && o.ot_id ? `OT ${o.ot_id}` : null].filter(Boolean).join(' · ');
  return (
    <article className="oc-tarjeta2">
      <button type="button" className="oc-tarjeta2__toque" onClick={() => acciones.onVer(o)} aria-label={`Ver la orden ${codigoLimpio(o.id)}`} />
      <div className="oc-tarjeta2__cab">
        <span className="oc-mono oc-tarjeta2__codigo"><Resaltar texto={codigoLimpio(o.id)} q={q} /></span>
        <span className="oc-tarjeta2__fecha">{o.fecha ? formatFechaPe(String(o.fecha).split('T')[0]) : '—'} · {tipo}</span>
        <span className="oc-tarjeta2__menu"><AccionesOrden acciones={menuDe(o, acciones)} resumen={<ResumenMenu orden={o} />} /></span>
      </div>
      <div className="oc-tarjeta2__fila">
        <strong className="oc-tarjeta2__proveedor"><Resaltar texto={o.proveedor_nombre || o.motivo_entrada || 'Sin proveedor'} q={q} /></strong>
        <strong className="oc-tarjeta2__monto t-numeric">{formatMoneda(totalOrden(o), moneda)}</strong>
      </div>
      <span className="oc-tarjeta2__sub">
        {principal ? <Resaltar texto={`${descripcionArticulo(principal.descripcion, principal.inventario_id) || principal.inventario_id || ''}${principal.inventario_id ? ` ${principal.inventario_id}` : ''}`} q={buscado} /> : 'Sin artículos'}
        {items.length > 1 ? ` + ${items.length - 1} más` : ''}{destino ? ` · ${destino}` : ''}
      </span>
      <div className="oc-tarjeta2__pie">
        <EstadoBadge orden={o} conAviso={false} />
        <span className="oc-tarjeta2__recep"><RecepcionOrden orden={o} /></span>
        <MarcasDocumentos orden={o} onSubir={acciones.onAdjuntos ? () => acciones.onAdjuntos?.(o) : undefined} />
      </div>
    </article>
  );
}

/** Resumen de lo filtrado y paginación */
function PieLista({ total, monto, pedido, recibido, pag, totalPag, onPagina }: {
  total: number; monto: number; pedido: number; recibido: number; pag: number; totalPag: number; onPagina: (n: number) => void;
}) {
  const f = (n: number) => n.toLocaleString('es-PE', { maximumFractionDigits: 2 });
  return (
    <div className="oc-pie-lista">
      <span className="oc-pie-lista__resumen">
        <strong className="t-numeric">{total}</strong> {total === 1 ? 'orden' : 'órdenes'} · <strong className="t-numeric">{formatSoles(monto)}</strong>
        {pedido > 0 && <> · pedidas <span className="t-numeric">{f(pedido)}</span> · llegaron <span className="t-numeric">{f(recibido)}</span></>}
      </span>
      {totalPag > 1 && (
        <nav className="oc-paginacion" aria-label="Paginación">
          <Button size="sm" variant="secondary" disabled={pag <= 1} onClick={() => onPagina(pag - 1)}>‹ Anterior</Button>
          <span className="t-footnote c-secondary t-numeric">Página {pag} de {totalPag}</span>
          <Button size="sm" variant="secondary" disabled={pag >= totalPag} onClick={() => onPagina(pag + 1)}>Siguiente ›</Button>
        </nav>
      )}
    </div>
  );
}


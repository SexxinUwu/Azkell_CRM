import { mantenerUrl } from '../../core/lib/blobUrl';
import { formatFechaHoraPe, formatSoles } from '../../core/lib/format';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, Ban, CalendarDays, ClipboardCheck, Disc, FileText, Gauge, Package, Paperclip, Play, Plus, Receipt, RotateCcw, Timer, Trash2, Wrench } from 'lucide-react';
import { ConfirmSheet } from '../../core/ui/Sheet';
import { Button, PageLoader } from '../../core/ui/Button';
import { Notice } from '../../core/ui/Display';
import { Celda, TablaRedimensionable, type ColumnaTabla } from '../../core/ui/TablaRedimensionable';
import { AccionesExpandibles, type AccionExpandible } from '../../core/ui/AccionesExpandibles';
import { IconoPdf, IconoWhatsapp, Pencil } from '../../core/ui/IconosArchivo';
import { pestanaConCamion } from '../../core/ui/CargaCamion';
import { LicensePlate } from '../../core/ui/LicensePlate';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { useToast } from '../../core/ui/Toast';
import { api, errorMessage } from '../../core/api/client';
import { useAuth } from '../../core/auth/AuthProvider';
import { compartirPDF } from '../../core/lib/pdf';
import { InspeccionFicha } from '../inspecciones/InspeccionFicha';
import { useInspecciones, type Inspeccion } from '../inspecciones/api';
import {
  aObjeto, cuentaAdjuntos, trabajoId, accionesDisponibles, limpioMotivo, otYaCerrada, costosOT, duracionPausa, etiquetaEstado, formatoDuracion, otDetalles, otDeConsumibles, otId,
  pausasDe, tiempoNetoOT, trabajoCosto, trabajosDeOT, useInspeccionesDeOT, useMateriales, useTrabajosOT,
  type AccionOT, type MaterialSalida, type OrdenTrabajo, type PausaOT, type TrabajoOT,
} from './api';
import { CerrarOTSheet, PausarOTSheet } from './OTAcciones';
import '../../core/ui/botonesIcono.css';
import './ot-detalle.css';
import { TrabajoOTSheet } from './TrabajoOTSheet';
import { OTServiciosTerceros, type ServicioOt } from './OTServiciosTerceros';
import { EditarFechasSheet, EditarKmSheet, EditarOTSheet, EditarSolicitudSheet } from './OTEditar';
import { SalidaFormulario } from '../almacen/SalidaFormulario';
import { pdfOt, pdfPlantillaInspeccion, pdfPlantillaLlantas, pdfPlantillaOt } from './otPdf';
import { usePlacas } from '../placas/api';
import { rotGetCleanMotivoDisplay } from './otPdfClasico';

export const ETIQUETA_ACCION: Record<AccionOT, string> = {
  iniciar:   'Iniciar OT',
  pausar:    'Pausar',
  reanudar:  'Reanudar',
  cerrar:    'Cerrar',
  anular:    'Anular',
  reactivar: 'Reactivar',
};

const soles = (n: number) => formatSoles(n);
const fechaCorta = (s: string | null | undefined) => {
  if (!s) return '—';
  const d = new Date(s.replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? '—' : formatFechaHoraPe(d);
};

/** Reloj que avanza cada segundo mientras `activo`; un solo intervalo para toda la ficha */
function useAhora(activo: boolean) {
  const [ahora, setAhora] = useState(() => Date.now());
  useEffect(() => {
    if (!activo) return;
    const id = window.setInterval(() => setAhora(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activo]);
  return ahora;
}

/** Duración de una pausa; si está en curso, sigue contando */
function DuracionPausa({ pausa, ahora }: { pausa: PausaOT; ahora: number }) {
  return <span className="ot-cronometro t-numeric">{formatoDuracion(duracionPausa(pausa, ahora))}</span>;
}

/** Color del encabezado según el estado de la OT */
function tonoEstado(estado: string): 'gris' | 'verde' | 'ambar' | 'azul' | 'rojo' {
  switch (estado) {
    case 'En Proceso': return 'verde';
    case 'Pausada':    return 'ambar';
    case 'Finalizado': return 'azul';
    case 'Cerrada':    return 'gris';
    case 'Anulado':    return 'rojo';
    default:           return 'azul';
  }
}

/** Etapas que muestra la barra de avance del encabezado */
const COLUMNAS_TRABAJOS: ColumnaTabla[] = [
  { id: 'n', titulo: '#', ancho: 40, minimo: 36 },
  { id: 'motivo', titulo: 'Motivo de ingreso', ancho: 250 },
  { id: 'trabajo', titulo: 'Trabajo realizado', ancho: 260 },
  { id: 'tecnico', titulo: 'Técnico', ancho: 170 },
  { id: 'inicio', titulo: 'Inicio', ancho: 120 },
  { id: 'fin', titulo: 'Fin', ancho: 120 },
  { id: 'estado', titulo: 'Estado', ancho: 100 },
  { id: 'importe', titulo: 'Importe', ancho: 90 },
];


/** Motivos por los que ingresó la unidad (las fallas del reporte o de la rampa) */
function motivosDeIngreso(d: Record<string, unknown>): string[] {
  const det = d.trabajos_det;
  if (Array.isArray(det) && det.length) return (det as Array<{ desc?: string }>).map(f => String(f?.desc ?? '').trim()).filter(Boolean);
  const desc = String(d.descripcion_falla ?? '').split('\n').map(l => l.replace(/^\s*•\s*/, '').trim()).filter(Boolean);
  if (desc.length) return desc;
  const motivo = String(d.motivo ?? '').split(' · ').map(l => l.trim()).filter(Boolean);
  return motivo;
}
const PASOS = ['Ingreso', 'En trabajo', 'Cerrada'];
function pasoDe(estado: string): number {
  if (estado === 'Cerrada' || estado === 'Finalizado') return 2;
  if (estado === 'En Proceso' || estado === 'Pausada') return 1;
  return 0;
}

/** Backlog de la unidad enlazado a esta OT (se importa al crear la OT) */
interface BacklogOT { id: number; backlog_id: string; placa: string; km: number | null; tema: string | null; tarea: string; reportado_por: string | null; estado: string; ticket_ot: string | null }

function useBacklogDeOT(ticket: string) {
  return useQuery<BacklogOT[]>({
    queryKey: ['mant', 'ot-backlog', undefined],
    queryFn: () => api<BacklogOT[]>('/ot-backlog'),
    staleTime: 30_000,
    select: (rows) => rows.filter(r => !!r.ticket_ot && r.ticket_ot === ticket),
  });
}

/** Parte el texto de la falla reportada en una lista: cada línea es una falla ("Sistema : detalle"); el origen ("Generado automáticamente…") y las notas van aparte */
function partirFalla(texto: string): { items: Array<{ cat: string | null; detalle: string }>; origen: string | null; nota: string | null } {
  const items: Array<{ cat: string | null; detalle: string }> = [];
  let origen: string | null = null; const notas: string[] = [];
  for (const crudo of texto.split('\n')) {
    const l = crudo.replace(/^\s*\d+[.)-]?\s+/, '').trim();
    if (!l) continue;
    if (/^Generado automáticamente/i.test(l)) { origen = l; continue; }
    if (/^Nota\s*:/i.test(l)) { notas.push(l.replace(/^Nota\s*:\s*/i, '')); continue; }
    const i = l.indexOf(' : ');
    items.push(i > 0 && i < 60 ? { cat: l.slice(0, i).trim(), detalle: l.slice(i + 3).trim() } : { cat: null, detalle: l });
  }
  return { items, origen, nota: notas.length ? notas.join(' · ') : null };
}

type Seccion = 'tareas' | 'tiempos' | 'repuestos' | 'terceros' | 'costos';

interface OTDetalleProps {
  ot: OrdenTrabajo;
  onVolver: () => void;
  puedeEditar: boolean;
  puedeEliminar: boolean;
  onAccion: (a: AccionOT) => void;
  onEliminar: () => void;
}

/** Fecha de una salida en dd/mm/yyyy, sin pasar por la zona horaria (la base guarda medianoche UTC) */
function diaPe(s: string | null | undefined): string {
  const m = String(s ?? '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : '—';
}

/** Código INV-xxxx y nombre del repuesto, quitando el código repetido del texto */
function partesItem(d: string | null | undefined): { codigo: string; nombre: string } {
  const t = String(d ?? '').trim();
  const m = t.match(/^((?:INV-\d+\s*—\s*)+)(.*)$/);
  if (!m) return { codigo: '', nombre: t || '—' };
  const cod = m[1].match(/INV-\d+/);
  return { codigo: cod ? cod[0] : '', nombre: m[2].trim() || t };
}

/** Palabras que marcan un ítem de vale como servicio tercerizado (lista del clásico) */
const PALABRAS_SERVICIO = ['SERVICIO', 'TORNO', 'SOLDADURA', 'RECTIFICAC', 'MANTENIMIENTO EXTERNO', 'REPARACION DE TANQUE', 'REPARACIÓN DE TANQUE', 'ALINEAMIENTO', 'BALANCEO', 'VULCANIZADO', 'LABORATORIO DIESEL'];

/** Pastilla de estado de una salida: Despachado en verde, Pendiente en ámbar, lo demás en gris */
function pastillaEstado(e: string | null | undefined): React.CSSProperties {
  const l = String(e ?? '').toLowerCase();
  const [fondo, color] = l.includes('pend') ? ['#fef3c7', '#b45309'] : l.includes('anul') ? ['#e5e7eb', '#374151'] : ['#dcfce7', '#15803d'];
  return { fontSize: 11, fontWeight: 700, padding: '3px 9px', borderRadius: 999, background: fondo, color, whiteSpace: 'nowrap' };
}

export function OTDetalle({ ot, onVolver, puedeEditar, puedeEliminar, onAccion, onEliminar }: OTDetalleProps) {
  const qc = useQueryClient();
  // La OT guarda el DNI de quien la inició o cerró, y el número de rampa: aquí se muestran nombre y nombre de rampa
  const { data: conductoresLista } = useQuery({
    queryKey: ['mant', 'conductores-nombres'],
    queryFn: () => api<unknown>('/conductores-lista').then(r => (Array.isArray(r) ? r : ((r as { data?: unknown[] })?.data ?? [])) as Record<string, unknown>[]),
    staleTime: 10 * 60_000,
  });
  const { data: catalogoTaller } = useQuery({
    queryKey: ['mant', 'catalogo-taller'],
    queryFn: () => api<{ rampas?: Record<string, unknown>[] }>('/catalogos_taller').catch(() => ({ rampas: [] })),
    staleTime: 10 * 60_000,
  });
  const nombrePersona = (v: string | null | undefined) => {
    const t = (v ?? '').trim();
    if (!/^\d{6,}$/.test(t)) return t;
    const c = (conductoresLista ?? []).find(x => String(x.dni ?? '').trim() === t);
    return c ? String(c.nombre ?? t) : t;
  };
  // La OT guarda el id de una fila de taller_rampas; esa fila tiene el número de rampa, y el catálogo le da el nombre
  const { data: rampasLista } = useQuery({
    queryKey: ['mant', 'rampas-nombres'],
    queryFn: async () => {
      const [activas, historial] = await Promise.all([
        api<unknown>('/taller-rampas').catch(() => []),
        api<unknown>('/taller-rampas?historial=1').catch(() => []),
      ]);
      return [...(Array.isArray(activas) ? activas : []), ...(Array.isArray(historial) ? historial : [])] as Record<string, unknown>[];
    },
    staleTime: 10 * 60_000,
  });
  const nombreRampa = (id: string | number | null | undefined) => {
    if (id == null || id === '') return '';
    const fila = (rampasLista ?? []).find(x => String(x.id) === String(id));
    const numero = fila ? String(fila.rampa) : String(id);
    const c = (catalogoTaller?.rampas ?? []).find(x => String(x.id) === numero);
    return c ? String(c.nombre_rampa ?? c.nombre ?? numero) : numero;
  };
  // Marca (tabla de placas), rampa (catálogo) y kilometraje: el PDF los muestra junto a los datos de la OT
  const { data: placasLista } = usePlacas();
  const extrasPdf = () => {
    const d = aObjeto(ot.detalles_json);
    return {
      marca: (placasLista ?? []).find(p => p.placa === ot.placa)?.marca || undefined,
      rampa: nombreRampa(ot.id_rampa) || undefined,
      kmTablero: (d.km ?? d.kilometraje ?? d.km_tablero) as string | number | undefined,
      kmGps: d.km_gps as string | number | undefined,
    };
  };
  const toast = useToast();
  const { user, can } = useAuth();
  // Mismo criterio que el servidor (rbac.js): pedir repuestos exige crear en estos módulos
  const puedeSolicitarRepuesto = puedeEditar || ['ot', 'trabajos_ot', 'status_rampa', 'sal_inv', 'inv'].some(m => can(`${m}.crear`));
  const usuario = user?.name ?? '';
  const idOt = otId(ot);
  const acciones = accionesDisponibles(ot.estado);
  const det = otDetalles(ot);
  const enCurso = ot.estado === 'En Proceso' || ot.estado === 'Pausada';

  const [seccion, setSeccion] = useState<Seccion>('tareas');
  const [pausando, setPausando] = useState(false);
  const [cerrando, setCerrando] = useState(false);
  const [exportando, setExportando] = useState(false);
  const [inspeccionAbierta, setInspeccionAbierta] = useState<string | null>(null);
  const [solicitando, setSolicitando] = useState(false);
  // Edición de la OT (encabezado, fechas, kilometraje) y de solicitudes de material (clásico: rot-drawer-editar-ot, fechas, km)
  const [editandoOT, setEditandoOT] = useState(false);
  const [editandoFechas, setEditandoFechas] = useState(false);
  const [editandoKm, setEditandoKm] = useState(false);
  const [solicitudEdit, setSolicitudEdit] = useState<MaterialSalida | null>(null);
  const [solicitudBorrar, setSolicitudBorrar] = useState<MaterialSalida | null>(null);
  const [borrando, setBorrando] = useState(false);
  // Formulario de trabajo: abierto para agregar (trabajoSel null) o para editar uno existente
  const [trabajoAbierto, setTrabajoAbierto] = useState(false);
  const [trabajoSel, setTrabajoSel] = useState<TrabajoOT | null>(null);
  const [motivoSel, setMotivoSel] = useState<string | null>(null);
  // Igual que el clásico (esAprobada): se pueden agregar trabajos desde Aprobada hasta Cerrada, también ya finalizada
  const puedeAgregarTrabajo = puedeEditar && ['Aprobada', 'En Proceso', 'Pausada', 'Finalizado', 'Cerrada'].includes(ot.estado);

  const ahora = useAhora(enCurso);
  const { data: materiales, isLoading: loadMat } = useMateriales(idOt);
  const { data: trabajosTodos, isLoading: loadTra } = useTrabajosOT();
  const { data: backlog = [] } = useBacklogDeOT(ot.ticket_entrada ?? idOt);
  const { data: idsInspeccion = [] } = useInspeccionesDeOT(idOt);
  const { data: inspecciones } = useInspecciones();

  const trabajos = trabajosDeOT(ot, trabajosTodos ?? []);
  const totalTrabajos = trabajos.reduce((sum, t) => sum + trabajoCosto(t), 0);
  // Una fila por cada motivo de ingreso con su trabajo; los trabajos que no corresponden a un motivo van como adicionales
  const registradoT = (t: TrabajoOT) => { const dt = aObjeto(t.detalles_json); return !!(t.fecha_trabajo || t.fecha_salida || trabajoCosto(t) > 0 || dt.realizado_registrado === true); };
  type FilaMotivo = { motivo: string; trabajo: TrabajoOT | null; backlog?: BacklogOT; veces?: number; continuacion?: boolean };
  const filasMotivo = (() => {
    // Un motivo repetido (reporte y backlog con el mismo texto) sale una sola vez, con su cantidad
    const vistos = new Map<string, { texto: string; veces: number }>();
    for (const m of motivosDeIngreso(det as Record<string, unknown>)) {
      const k = limpioMotivo(m) || m;
      const v = vistos.get(k);
      if (v) v.veces += 1; else vistos.set(k, { texto: m, veces: 1 });
    }
    const libres = [...trabajos];
    const coincide = (t: TrabajoOT, m: string) => {
      const dt = aObjeto(t.detalles_json); const k = limpioMotivo(m);
      const fr = limpioMotivo(dt.falla_reportada); const tr = limpioMotivo(t.trabajo_realizado);
      return k !== '' && (fr === k || tr === k || (tr !== '' && (tr.includes(k) || k.includes(tr))));
    };
    const filas: FilaMotivo[] = [];
    for (const { texto, veces } of vistos.values()) {
      const idx = libres.findIndex(t => coincide(t, texto));
      const t = idx >= 0 ? libres.splice(idx, 1)[0] : null;
      filas.push({ motivo: texto, trabajo: t, veces });
      // Más trabajos que declaran el mismo motivo van debajo de él
      const k = limpioMotivo(texto);
      for (let n = libres.length - 1; n >= 0; n--) {
        if (limpioMotivo(aObjeto(libres[n].detalles_json).falla_reportada) === k) filas.push({ motivo: '', trabajo: libres.splice(n, 1)[0], continuacion: true });
      }
    }
    // Las tareas del backlog ligadas a la OT también son motivos de ingreso (si ya figuran entre las fallas, no se repiten)
    for (const b of backlog) {
      const k = limpioMotivo(b.tarea);
      const ya = filas.find(f => { const m = limpioMotivo(f.motivo); return !f.continuacion && k !== '' && m !== '' && (m.includes(k) || k.includes(m)); });
      if (ya) { ya.backlog = b; continue; }
      const idx = libres.findIndex(t => coincide(t, b.tarea));
      const t = idx >= 0 ? libres.splice(idx, 1)[0] : null;
      filas.push({ motivo: b.tarea, trabajo: t, backlog: b });
    }
    libres.forEach(t => filas.push({ motivo: '', trabajo: t }));
    // Los trabajos que continúan un motivo quedan pegados a él
    return filas;
  })();
  // Una OT ya cerrada: lo que quedó anotado al cerrar manda; si no hay anotación, un motivo con trabajo se da por realizado
  const otCerrada = otYaCerrada(ot.estado);
  const cierreAnotado = Array.isArray((det as Record<string, unknown>).motivos_cierre_checklist) ? ((det as Record<string, unknown>).motivos_cierre_checklist as Array<{ texto?: string; realizado?: boolean }>) : [];
  const segunCierre = (m: string): boolean | undefined => {
    const k = limpioMotivo(m);
    const e = cierreAnotado.find(c => { const x = limpioMotivo(c.texto); return x !== '' && k !== '' && (x.includes(k) || k.includes(x)); });
    return e ? e.realizado === true : undefined;
  };
  // Un motivo solo está realizado cuando se registró su trabajo (nunca porque alguien marque el backlog). En una OT ya cerrada, un trabajo existente sin fechas cuenta como hecho salvo que al cerrar se anotara lo contrario.
  const filaHecha = (f: FilaMotivo) => !!f.trabajo && (registradoT(f.trabajo) || (otCerrada && (segunCierre(f.motivo) ?? true)));
  const filasPrincipales = filasMotivo.filter(f => !f.continuacion);
  // Un motivo está hecho si cualquiera de sus trabajos lo está
  const hechoMotivo = (f: FilaMotivo) => filaHecha(f) || filasMotivo.some(c => c.continuacion && c.trabajo && registradoT(c.trabajo) && limpioMotivo(aObjeto(c.trabajo.detalles_json).falla_reportada) === limpioMotivo(f.motivo));
  const motivosHechos = filasPrincipales.filter(hechoMotivo).length;
  // Un motivo sin trabajo registrado está Pendiente mientras la OT sigue abierta; al cerrarse pasa a No realizado
  // Para el cierre: qué motivos ya tienen su trabajo registrado
  const hechosMotivos: Record<string, boolean> = {};
  filasPrincipales.forEach(f => { if (f.motivo) hechosMotivos[limpioMotivo(f.motivo)] = hechoMotivo(f); });
  // Motivos aún sin trabajo (para elegirlos al agregar uno)
  const motivosLibres = filasPrincipales.filter(f => f.motivo && !hechoMotivo(f) && !f.trabajo).map(f => f.motivo);
  const mats = (materiales ?? []).filter(m => m.estado !== 'Anulado');
  // Servicios que llegaron como ítems de vale (clásico: rotEsItemServicio): salen de Repuestos y van a Terceros
  const esServicioItem = (d: string) => {
    const u = d.toUpperCase();
    return u.includes('SERV-') || u.includes('SRV-') || PALABRAS_SERVICIO.some(p => u.includes(p));
  };
  const partesSalida = (s: MaterialSalida) => s.items.filter(it => !esServicioItem(it.descripcion));
  const serviciosSalida = (s: MaterialSalida) => s.items.filter(it => esServicioItem(it.descripcion));
  const repuestosVista = mats
    .filter(s => partesSalida(s).length > 0 || serviciosSalida(s).length === 0)
    .map(s => {
      const partes = partesSalida(s);
      return partes.length && partes.length !== s.items.length
        ? { ...s, items: partes, total_pen: partes.reduce((n, it) => n + (Number(it.importe) || 0), 0) }
        : s;
    });
  const valesServicio = mats
    .filter(s => serviciosSalida(s).length > 0)
    .map(s => {
      const items = serviciosSalida(s);
      return { id: s.id, fecha: s.fecha, items, total: items.reduce((n, it) => n + (Number(it.importe) || 0), 0) };
    });
  const costosBase = costosOT(ot, trabajosTodos ?? [], materiales ?? []);
  // Servicios de terceros agregados a la OT (misma consulta que la pestaña Servicios, así comparten caché)
  const { data: serviciosOT } = useQuery<ServicioOt[]>({
    queryKey: ['mant', 'ot-servicios', ot.ticket_entrada || ot.id_ot],
    enabled: !!(ot.ticket_entrada || ot.id_ot),
    queryFn: () => api<{ data: ServicioOt[] }>(`/taller/ot-servicios?ot=${encodeURIComponent(ot.ticket_entrada || ot.id_ot)}`).then(r => r.data ?? []),
    staleTime: 20_000,
  });
  const servicios = (serviciosOT ?? []).reduce((a, x) => a + (Number(x.total_pen) || 0), 0);
  const costos = { ...costosBase, servicios, otros: Math.max(0, costosBase.total - costosBase.manoObra - costosBase.repuestos - servicios) };
  const pausas = pausasDe(ot);
  const pausaActiva = pausas.find(p => !p.fin) ?? null;
  const limitePausas = pausas.length >= 3;
  const tiempos = tiempoNetoOT(ot, ahora);
  const inspeccion: Inspeccion | null = useMemo(
    () => (inspeccionAbierta ? (inspecciones ?? []).find(i => i.id === inspeccionAbierta) ?? null : null),
    [inspeccionAbierta, inspecciones],
  );


  /** Elimina una solicitud de material (rotEliminarMaterial del clásico: DELETE /ot-materiales/:id) */
  async function eliminarSolicitud() {
    if (!solicitudBorrar) return;
    setBorrando(true);
    try {
      await api(`/ot-materiales/${encodeURIComponent(solicitudBorrar.id)}`, { method: 'DELETE' });
      toast('Solicitud eliminada');
      setSolicitudBorrar(null);
      await qc.invalidateQueries({ queryKey: ['mant', 'ot-materiales', idOt] });
      await qc.invalidateQueries({ queryKey: ['mant', 'ots'] });
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBorrando(false);
    }
  }

  /** Marca o desmarca un ítem del backlog enlazado (Completado / Pendiente) */
  /** PDF en otra pestaña (visor de PDF): la pestaña se abre al tocar el botón y muestra el camión mientras se genera, como en el acta de entrega */
  async function abrirPdf(generar: () => Promise<Blob>, nombre: string) {
    const win = window.open('', '_blank');
    pestanaConCamion(win);
    try {
      const url = URL.createObjectURL(await generar());
      if (win) win.location.href = url;
      else { const a = document.createElement('a'); a.href = url; a.download = nombre; document.body.appendChild(a); a.click(); a.remove(); }
      mantenerUrl(url);
    } catch (err) {
      win?.close();
      throw err;
    }
  }

  async function exportar(modo: 'descargar' | 'whatsapp') {
    setExportando(true);
    try {
      if (modo === 'descargar') {
        await abrirPdf(() => pdfOt({ ot, trabajos, materiales: materiales ?? [], usuario, extras: extrasPdf() }), `Orden de trabajo ${idOt} ${ot.placa}.pdf`);
        return;
      }
      const blob = await pdfOt({ ot, trabajos, materiales: materiales ?? [], usuario, extras: extrasPdf() });
      await compartirPDF(blob, `Orden de trabajo ${idOt} ${ot.placa}.pdf`, `Orden de trabajo ${idOt} · placa ${ot.placa}`);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setExportando(false);
    }
  }

  // Acciones principales según el ciclo de vida; el resto va al menú
  const principal = (() => {
    if (!puedeEditar) return null;
    if (acciones.includes('iniciar')) return <Button variant="primary" icon={<Play size={15} />} onClick={() => onAccion('iniciar')}>Iniciar OT</Button>;
    if (acciones.includes('reanudar')) return <Button variant="primary" icon={<Play size={15} />} onClick={() => onAccion('reanudar')}>Reanudar trabajo</Button>;
    return null;
  })();
  // En proceso: pausar o cerrar. Pausada: reanudar (cerrar queda en el menú).
  const botonesEstado = puedeEditar && acciones.includes('pausar') ? (
    <>
      <Button variant="secondary" icon={<Timer size={15} />} onClick={() => setPausando(true)} disabled={limitePausas}>Pausar</Button>
      <Button variant="primary" onClick={() => setCerrando(true)}>Cerrar OT</Button>
    </>
  ) : null;

  // Diagnóstico y asignación: en pantallas anchas van en la columna lateral; en el celular, dentro de Tareas
  const motivo = det.motivo || ot.observaciones
    ? String(rotGetCleanMotivoDisplay(det, ot)).replace(/^•\s*/gm, '').replace(/^(Falla Manual|MANUAL)\s*:\s*/i, '')
    : '';
  const fallas = useMemo(() => partirFalla(motivo), [motivo]);
  const datosFicha = ([
    ['Técnico responsable', ot.tecnico],
    ['Supervisor', ot.supervisor],
    ['Rampa', ot.rampa_origen || ot.id_rampa ? nombreRampa(ot.id_rampa) || ot.rampa_origen : ''],
    ['Situación', ot.situacion],
    ['Tipo', [det.tipo_ot, det.sub_tipo].filter(Boolean).join(' / ')],
    ['Km de ingreso', det.km ? String(det.km) : ''],
  ] as Array<[string, unknown]>)
    .map(([k, v]) => [k, String(v ?? '').trim()] as [string, string])
    .filter(([, v]) => !!v);
  const hayCierre = !!(ot.comentario_cierre || ot.cerrado_por);

  const ficha = (clase: string) => (
    <div className={`otd-ficha ${clase}`}>
      {motivo && (
        <section className="otd-grupo">
          <h3 className="otd-grupo__titulo">Falla reportada{fallas.items.length > 1 ? <span className="otd-cuenta">{fallas.items.length}</span> : null}</h3>
          <ol className="otd-fallas">
            {fallas.items.map((f, i) => (
              <li key={i} className="otd-falla-item">
                <span className="otd-falla-item__n" aria-hidden>{i + 1}</span>
                <span className="otd-falla-item__txt">
                  {/* Solo la falla reportada: el sistema ("Puerta, Chapas y Asientos") se omite para ahorrar espacio */}
                  <span>{f.detalle || f.cat}</span>
                </span>
                {i === 0 && fallas.items.length > 1 && <span className="otd-falla-item__principal" title="Es la primera falla reportada">Principal</span>}
              </li>
            ))}
          </ol>
          {(fallas.nota || fallas.origen) && <p className="otd-falla-pie">{fallas.nota ? `Nota: ${fallas.nota}` : ''}{fallas.nota && fallas.origen ? ' · ' : ''}{fallas.origen ?? ''}</p>}
        </section>
      )}
      {datosFicha.length > 0 && (
        <section className="otd-grupo">
          <h3 className="otd-grupo__titulo">Asignación</h3>
          <dl className="otd-datos otd-datos--compacto">
            {datosFicha.map(([k, v]) => (
              <div key={k} className="otd-datos__fila">
                <dt>{k}</dt>
                <dd className={k === 'Km de ingreso' ? 't-numeric' : undefined}>{v}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {idsInspeccion.length > 0 && (
        <section className="otd-grupo">
          <h3 className="otd-grupo__titulo">Inspecciones</h3>
          <div className="otd-enlaces">
            {idsInspeccion.map(id => (
              <button key={id} type="button" className="ot-enlace" onClick={() => setInspeccionAbierta(id)}>
                Inspección {id} <ArrowUpRight size={14} />
              </button>
            ))}
          </div>
        </section>
      )}
      {hayCierre && (
        <section className="otd-grupo">
          <h3 className="otd-grupo__titulo">Cierre</h3>
          <dl className="otd-datos otd-datos--compacto">
            {ot.comentario_cierre && <div className="otd-datos__fila otd-datos__fila--bloque"><dt>Observaciones finales</dt><dd>{ot.comentario_cierre}</dd></div>}
            {ot.cerrado_por && <div className="otd-datos__fila"><dt>Cerrado por</dt><dd>{nombrePersona(ot.cerrado_por)}</dd></div>}
          </dl>
        </section>
      )}
    </div>
  );

  // Resumen: cada casilla abre su sección
  const tabsRef = useRef<HTMLDivElement>(null);
  const irA = (s: Seccion) => {
    setSeccion(s);
    tabsRef.current?.scrollIntoView({ block: 'nearest' });
  };
  const kpis: Array<{ s: Seccion; etiqueta: string; valor: string; pie: string; icon: React.ReactNode; total?: boolean }> = [
    { s: 'tareas', etiqueta: 'Trabajos', valor: `${motivosHechos}/${filasPrincipales.length}`, pie: totalTrabajos > 0 ? soles(totalTrabajos) : 'Mano de obra', icon: <Wrench size={16} /> },
    { s: 'repuestos', etiqueta: 'Repuestos', valor: soles(costos.repuestos), pie: `${mats.length} salida${mats.length === 1 ? '' : 's'}`, icon: <Package size={16} /> },
    { s: 'tiempos', etiqueta: 'Pausas', valor: `${pausas.length} de 3`, pie: tiempos.pausado > 0 ? formatoDuracion(tiempos.pausado) : 'Sin pausas', icon: <Timer size={16} /> },
    { s: 'costos', etiqueta: 'Costo total', valor: soles(costos.total), pie: 'Ver desglose', icon: <Receipt size={16} />, total: true },
  ];

  // Acciones: iconos de color (el nombre se abre al costado al pasar el mouse), con las destructivas al final y separadas
  const sinDatos = exportando || loadMat || loadTra;
  const pdfSeguro = (generar: () => Promise<Blob>, nombre: string) =>
    abrirPdf(generar, nombre).catch(err => toast(errorMessage(err), 'error'));
  const accionesOT: Array<AccionExpandible | false> = [
    puedeEditar && { label: 'Editar OT', icon: <Pencil />, tono: 'azul', onSelect: () => setEditandoOT(true) },
    puedeEditar && { label: 'Fechas', icon: <CalendarDays />, tono: 'violeta', onSelect: () => setEditandoFechas(true) },
    puedeEditar && { label: 'Kilometraje', icon: <Gauge />, tono: 'ambar', onSelect: () => setEditandoKm(true) },
    { label: 'Descargar PDF', detalle: 'PDF de la orden', icon: <IconoPdf />, tono: 'original', onSelect: () => exportar('descargar'), disabled: sinDatos, separado: true },
    { label: 'Compartir por WhatsApp', detalle: 'PDF de la orden', icon: <IconoWhatsapp />, tono: 'original', onSelect: () => exportar('whatsapp'), disabled: sinDatos },
    { label: 'Plantilla de inspecciones', detalle: 'F-MAN-001', icon: <ClipboardCheck />, tono: 'verde', separado: true,
      onSelect: () => pdfSeguro(() => pdfPlantillaInspeccion(idOt, ot.placa, ot.fecha_inicio_ot || ot.fecha_ingreso || ot.creado_en || null, extrasPdf().kmTablero, extrasPdf().rampa), `Plantilla inspecciones ${idOt}.pdf`) },
    { label: 'Plantilla OT', detalle: 'Impresión rápida', icon: <FileText />, tono: 'azul',
      onSelect: () => pdfSeguro(() => pdfPlantillaOt(ot, extrasPdf()), `Plantilla orden de trabajo ${idOt}.pdf`) },
    { label: 'Plantilla de llantas', detalle: 'Formato A4 blanco', icon: <Disc />, tono: 'violeta',
      onSelect: () => pdfSeguro(() => pdfPlantillaLlantas(ot, extrasPdf()), `Plantilla de llantas ${idOt}.pdf`) },
    puedeEditar && acciones.includes('reactivar') && { label: 'Reactivar OT', icon: <RotateCcw />, tono: 'verde', onSelect: () => onAccion('reactivar'), separado: true },
    puedeEditar && acciones.includes('anular') && { label: 'Anular OT', icon: <Ban />, tono: 'ambar', onSelect: () => onAccion('anular'), separado: true },
    puedeEliminar && { label: 'Eliminar OT', icon: <Trash2 />, tono: 'rojo', onSelect: onEliminar, separado: !(puedeEditar && (acciones.includes('anular') || acciones.includes('reactivar'))) },
  ];

  const tono = tonoEstado(ot.estado);
  const paso = pasoDe(ot.estado);
  const cerrarPausada = puedeEditar && ot.estado === 'Pausada'
    ? <Button variant="secondary" onClick={() => setCerrando(true)}>Cerrar OT</Button>
    : null;
  const pieReloj = ot.estado === 'Pausada' ? 'Reloj detenido por pausa'
    : ot.estado === 'En Proceso' ? 'Contando en vivo'
    : ot.fecha_hora_salida ? `Salida ${fechaCorta(ot.fecha_hora_salida)}`
    : 'Aún sin iniciar';

  return (
    <div className="otd">
      <div className="tarjeta__barra tarjeta__barra--plana otd__barra">
        <button type="button" className="tarjeta__volver" onClick={onVolver}>
          <span style={{ fontSize: '1.2rem' }}>‹</span> Órdenes
        </button>
        <div className="otd__barra-acciones">
          <AccionesExpandibles acciones={accionesOT} etiqueta="Acciones de la orden de trabajo" />
        </div>
      </div>

      <div className="otd__layout">
        <aside className="otd__lateral">
          <section className={`otd-hero otd-hero--${tono}`} aria-label="Resumen de la orden">
            <div className="otd-hero__cabecera">
              <LicensePlate plate={ot.placa} size="lg" />
              <div className="otd-hero__ident">
                <span className="otd-hero__id t-numeric">{idOt}</span>
                <span className="otd-estado"><span className="otd-estado__punto" aria-hidden />{etiquetaEstado(ot.estado)}</span>
              </div>
            </div>

            <div className="otd-hero__reloj">
              <span className="otd-hero__etiqueta">Tiempo neto de trabajo</span>
              <span className="otd-hero__tiempo t-numeric">{tiempos.iniciado ? formatoDuracion(tiempos.neto) : '—'}</span>
              <span className="otd-hero__pie">{pieReloj}</span>
            </div>

            {ot.estado !== 'Anulado' && (
              <ol className="otd-pasos" aria-label="Avance de la orden">
                {PASOS.map((p, i) => (
                  <li key={p} className={`otd-pasos__paso${i < paso ? ' is-hecho' : ''}${i === paso ? ' is-actual' : ''}`} aria-current={i === paso ? 'step' : undefined}>
                    <span className="otd-pasos__barra" aria-hidden />
                    <span className="otd-pasos__nombre">{i === 1 && ot.estado === 'Pausada' ? 'En pausa' : p}</span>
                  </li>
                ))}
              </ol>
            )}

            {pausaActiva && (
              <div className="otd-pausa" role="status">
                <Timer size={18} />
                <div className="otd-pausa__texto">
                  <strong>{pausaActiva.motivo}</strong>
                  <span>Desde {fechaCorta(pausaActiva.inicio)}{pausaActiva.por ? ` · ${pausaActiva.por}` : ''}</span>
                </div>
                <DuracionPausa pausa={pausaActiva} ahora={ahora} />
              </div>
            )}

            {(principal || botonesEstado || cerrarPausada) && (
              <div className="otd-hero__acciones">
                {principal}
                {botonesEstado}
                {cerrarPausada}
              </div>
            )}
          </section>

          <div className="otd-kpis">
            {kpis.map(k => (
              <button key={k.s} type="button" className={`otd-kpi${k.total ? ' otd-kpi--total' : ''}`} aria-pressed={seccion === k.s} onClick={() => irA(k.s)}>
                <span className="otd-kpi__icono" aria-hidden>{k.icon}</span>
                <span className="otd-kpi__etiqueta">{k.etiqueta}</span>
                <span className="otd-kpi__valor t-numeric">{k.valor}</span>
                <span className="otd-kpi__pie">{k.pie}</span>
              </button>
            ))}
          </div>

          {ficha('otd-ficha--lateral')}
        </aside>

        <div className="otd__principal">
          <div className="otd-tabs" ref={tabsRef}>
            <SegmentedControl<Seccion> label="Secciones de la OT" block value={seccion} onChange={setSeccion} options={[
              { value: 'tareas', label: 'Tareas' },
              { value: 'tiempos', label: 'Tiempos' },
              { value: 'repuestos', label: 'Repuestos' },
              { value: 'terceros', label: 'Servicios' },
              { value: 'costos', label: 'Costos' },
            ]} />
          </div>

      {seccion === 'tareas' && (
        <>
          <section className="otd-seccion">
            <header className="otd-seccion__cabecera">
              <h3 className="otd-seccion__titulo">Motivos y trabajos <span className="otd-cuenta">{motivosHechos}/{filasPrincipales.length} realizados</span></h3>
              {puedeAgregarTrabajo && (
                <Button size="sm" variant="secondary" icon={<Plus size={14} />} onClick={() => { setTrabajoSel(null); setMotivoSel(null); setTrabajoAbierto(true); }}>
                  Agregar
                </Button>
              )}
            </header>
            {loadTra ? <PageLoader /> : filasMotivo.length === 0 ? (
              <p className="otd-vacio">No hay trabajos registrados{puedeAgregarTrabajo ? '. Toca «Agregar» para registrar el primero.' : '.'}</p>
            ) : (
              <>
                <TablaRedimensionable id="ot-trabajos-v2" columnas={COLUMNAS_TRABAJOS} ariaLabel="Motivos de ingreso y trabajos realizados" altoMax="60vh" className="tabla-redim--compacta">
                  {filasMotivo.map((f, idx) => {
                    const t = f.trabajo;
                    const dt = t ? aObjeto(t.detalles_json) : {};
                    const costo = t ? trabajoCosto(t) : 0;
                    const hecho = f.continuacion ? (!!t && (registradoT(t) || otCerrada)) : hechoMotivo(f);
                    const personal = t ? String(dt.personal ?? t.tecnico ?? '') : '';
                    const fecha = (v: unknown) => (v ? formatFechaHoraPe(String(v).replace('Z', '').replace(' ', 'T').slice(0, 16)) : 'Sin datos');
                    const abrir = () => { setTrabajoSel(t); setMotivoSel(t ? null : f.motivo || null); setTrabajoAbierto(true); };
                    const clic = t ? puedeEditar : puedeAgregarTrabajo;
                    return (
                      <tr key={t ? trabajoId(t) : `m-${idx}`} className={clic ? 'otd-tr--clic' : undefined} onClick={clic ? abrir : undefined}>
                        <Celda mono>{idx + 1}</Celda>
                        <Celda>{f.continuacion ? '↳ mismo motivo' : f.motivo ? `${f.backlog ? `Backlog ${f.backlog.backlog_id} · ` : ''}${f.motivo.replace(/^falla manual\s*:\s*/i, '')}${f.veces && f.veces > 1 ? ` (repetido ×${f.veces})` : ''}` : 'Adicional (sin motivo de ingreso)'}</Celda>
                        <Celda>{t ? (t.trabajo_realizado || '—') : '—'}{t && cuentaAdjuntos(t) > 0 && <span title={`${cuentaAdjuntos(t)} evidencia(s) adjunta(s)`} style={{ display: 'inline-flex', alignItems: 'center', gap: 2, marginLeft: 6, color: 'var(--label-3)', fontSize: '0.75rem' }}><Paperclip size={12} />{cuentaAdjuntos(t)}</span>}</Celda>
                        <Celda>{t ? (personal || 'Sin técnico') : '—'}</Celda>
                        <Celda mono>{t ? fecha(t.fecha_trabajo) : '—'}</Celda>
                        <Celda mono>{t ? fecha(t.fecha_salida) : '—'}</Celda>
                        <Celda><span className={`otd-fila__estado${hecho ? ' otd-fila__estado--ok' : otCerrada ? ' otd-fila__estado--no' : ''}`}>{hecho ? 'Realizado' : otCerrada ? 'No realizado' : 'Pendiente'}</span></Celda>
                        <Celda mono alinear="right">{costo > 0 ? soles(costo) : '—'}</Celda>
                      </tr>
                    );
                  })}
                </TablaRedimensionable>
                {totalTrabajos > 0 && (
                  <p className="otd-total otd-total--tabla"><span>Total mano de obra</span><span className="t-numeric">{soles(totalTrabajos)}</span></p>
                )}
              </>
            )}
          </section>

          {backlog.length > 0 && (
            <section className="otd-seccion">
              <header className="otd-seccion__cabecera">
                <h3 className="otd-seccion__titulo">Pendientes del backlog <span className="otd-cuenta">{backlog.filter(b => filasMotivo.some(f => f.backlog?.backlog_id === b.backlog_id && hechoMotivo(f))).length}/{backlog.length}</span></h3>
              </header>
              <div className="otd-lista otd-lista--checks">
                {backlog.map(b => {
                  // La marca no se pone a mano: aparece sola cuando el motivo de este backlog tiene su trabajo registrado
                  const hecho = filasMotivo.some(f => f.backlog?.backlog_id === b.backlog_id && hechoMotivo(f));
                  const clave = b.backlog_id;
                  return (
                    <div key={clave} className="ot-linea">
                      <button type="button" role="checkbox" aria-checked={hecho} className={`ot-check-tarea${hecho ? ' ot-check-tarea--ok' : ''}`}
                        disabled tabIndex={-1} aria-label={hecho ? `${b.tarea}: realizada` : `${b.tarea}: pendiente`}>
                        {hecho && <span aria-hidden>✓</span>}
                      </button>
                      <div className="ot-linea__cuerpo">
                        <span className={`ot-linea__titulo${hecho ? ' ot-linea__titulo--hecho' : ''}`}>{b.tarea}</span>
                        <span className="ot-linea__sub">Backlog {b.backlog_id}{b.tema ? ` · ${b.tema}` : ''}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {ficha('otd-ficha--movil')}
        </>
      )}

      {seccion === 'tiempos' && (
        <>
          <div className="ot-bento">
            <div className="ot-bento__card ot-bento__card--grande">
              <span className="ot-bento__etiqueta">Tiempo neto de trabajo</span>
              <span className="ot-bento__valor t-numeric">{tiempos.iniciado ? formatoDuracion(tiempos.neto) : '—'}</span>
              <span className="ot-bento__pie">{enCurso ? 'Contando en vivo' : ot.fecha_hora_salida ? 'Cerrada' : 'Sin iniciar'}</span>
            </div>
            <div className="ot-bento__card">
              <span className="ot-bento__etiqueta">En pausa</span>
              <span className="ot-bento__valor t-numeric">{formatoDuracion(tiempos.pausado)}</span>
              <span className="ot-bento__pie">{pausas.length} de 3 pausas</span>
            </div>
            <div className="ot-bento__card">
              <span className="ot-bento__etiqueta">Tiempo bruto</span>
              <span className="ot-bento__valor t-numeric">{formatoDuracion(tiempos.bruto)}</span>
              <span className="ot-bento__pie">Desde el inicio</span>
            </div>
          </div>

          {limitePausas && <Notice>Esta OT ya usó sus 3 pausas; no admite más.</Notice>}

          <div>
            <p className="tarjeta__grupo-titulo">Línea de Tiempo</p>
            <ol className="ot-timeline">
              <li className="ot-timeline__item">
                <span className="ot-timeline__punto" aria-hidden />
                <div className="ot-timeline__cuerpo">
                  <span className="ot-timeline__titulo">OT creada</span>
                  <span className="ot-timeline__sub">
                    {fechaCorta(ot.created_at || ot.creado_en || ot.fecha_ingreso)}
                    {' · '}{ot.creado_por && (otDeConsumibles(otDetalles(ot)) || ot.creado_por.trim().toLowerCase() !== 'sistema') ? nombrePersona(ot.creado_por) : 'Sin registro de usuario'}
                  </span>
                </div>
              </li>
              {!tiempos.iniciado ? (
                <li className="ot-timeline__item">
                  <span className="ot-timeline__punto" aria-hidden />
                  <div className="ot-timeline__cuerpo">
                    <span className="ot-timeline__titulo">Sin inicio de trabajo</span>
                    <span className="ot-timeline__sub">La OT aún no se inicia</span>
                  </div>
                </li>
              ) : (
                <>
                <li className="ot-timeline__item ot-timeline__item--inicio">
                  <span className="ot-timeline__punto" aria-hidden />
                  <div className="ot-timeline__cuerpo">
                    <span className="ot-timeline__titulo">Inicio de Trabajo</span>
                    <span className="ot-timeline__sub">{fechaCorta(ot.fecha_inicio_ot)}{` · ${ot.iniciado_por ? nombrePersona(ot.iniciado_por) : 'Sin registro de usuario'}`}</span>
                  </div>
                </li>
                {pausas.map(p => (
                  <li key={p.n} className={`ot-timeline__item${p.fin ? '' : ' ot-timeline__item--activa'}`}>
                    <span className="ot-timeline__punto" aria-hidden />
                    <div className="ot-timeline__cuerpo">
                      <span className="ot-timeline__titulo">Pausa {p.n} · {p.motivo}</span>
                      <span className="ot-timeline__sub">
                        {fechaCorta(p.inicio)} → {p.fin ? fechaCorta(p.fin) : 'en curso'}{` · ${p.por || 'Sin registro de usuario'}`}
                      </span>
                    </div>
                    <DuracionPausa pausa={p} ahora={ahora} />
                  </li>
                ))}
                {ot.fecha_hora_salida ? (
                  <li className="ot-timeline__item ot-timeline__item--fin">
                    <span className="ot-timeline__punto" aria-hidden />
                    <div className="ot-timeline__cuerpo">
                      <span className="ot-timeline__titulo">Salida de la Unidad</span>
                      <span className="ot-timeline__sub">{fechaCorta(ot.fecha_hora_salida)}{` · ${ot.cerrado_por ? nombrePersona(ot.cerrado_por) : 'Sin registro de usuario'}`}</span>
                    </div>
                  </li>
                ) : (
                  <li className="ot-timeline__item ot-timeline__item--activa">
                    <span className="ot-timeline__punto" aria-hidden />
                    <div className="ot-timeline__cuerpo">
                      <span className="ot-timeline__titulo">{ot.estado === 'Pausada' ? 'Trabajo pausado' : 'Trabajo en curso'}</span>
                      <span className="ot-timeline__sub">Sin cierre todavía</span>
                    </div>
                  </li>
                )}
                </>
              )}
            </ol>
          </div>
        </>
      )}

      {seccion === 'repuestos' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '14px 16px', borderRadius: 16, background: 'var(--surface)', border: '1px solid var(--separator)', boxShadow: '0 1px 2px rgba(0,0,0,0.04)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
              <span style={{ width: 38, height: 38, borderRadius: 12, background: '#fff1e6', color: '#f56300', display: 'grid', placeItems: 'center' }}><Package size={18} /></span>
              <div>
                <div style={{ fontWeight: 700, fontSize: '0.92rem' }}>Repuestos despachados</div>
                <div style={{ fontSize: '0.75rem', color: 'var(--label-2)' }}>{mats.length} salida{mats.length === 1 ? '' : 's'} de almacén</div>
              </div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: '0.68rem', color: 'var(--label-2)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>Total</div>
              <div className="t-numeric" style={{ fontWeight: 800, fontSize: '1.15rem' }}>{soles(costos.repuestos)}</div>
            </div>
          </div>

          <Button variant="primary" block icon={<Package size={15} />} onClick={() => setSolicitando(true)} disabled={!puedeSolicitarRepuesto}>
            Solicitar repuesto a almacén
          </Button>

          {loadMat ? <PageLoader /> : mats.length === 0 ? (
            <p className="t-footnote c-secondary" style={{ textAlign: 'center', padding: '12px 0' }}>Sin repuestos despachados a esta OT. Las salidas de almacén aparecen aquí valorizadas.</p>
          ) : repuestosVista.map(sal => (
            <div key={sal.id} style={{ borderRadius: 16, border: '1px solid var(--separator)', background: 'var(--surface)', overflow: 'hidden', boxShadow: '0 1px 2px rgba(0,0,0,0.04)' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '12px 14px', background: 'var(--fill-1)' }}>
                <div style={{ display: 'flex', flexDirection: 'column' }}>
                  <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '0.85rem' }}>{sal.id}</span>
                  <span style={{ fontSize: '0.75rem', color: 'var(--label-2)' }}>{diaPe(sal.fecha)}</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span style={pastillaEstado(sal.estado)}>{sal.estado}</span>
                  <span className="t-numeric" style={{ fontWeight: 800, fontSize: '0.95rem' }}>{soles(Number(sal.total_pen))}</span>
                  {puedeEditar && (
                    <>
                      {/* Ya despachado: ni se editan las cantidades ni se elimina (el stock ya salió del almacén) */}
                      {sal.estado !== 'Despachado' && (
                        <>
                          <Button size="sm" variant="plain" iconOnly icon={<Pencil size={14} />} aria-label={`Editar cantidades de ${sal.id}`} className="btn-tip btn-tip--azul" data-tip="Editar cantidades"
                            onClick={() => setSolicitudEdit(sal)} />
                          <Button size="sm" variant="plain" iconOnly icon={<Trash2 size={14} />} aria-label={`Eliminar solicitud ${sal.id}`} className="btn-tip btn-tip--rojo" data-tip="Eliminar solicitud"
                            onClick={() => setSolicitudBorrar(sal)} />
                        </>
                      )}
                    </>
                  )}
                </div>
              </div>
              {sal.items.map((it, idx) => {
                const { codigo, nombre } = partesItem(it.descripcion);
                return (
                  <div key={idx} style={{ display: 'grid', gridTemplateColumns: '1fr auto', gap: 8, padding: '10px 14px', borderTop: idx ? '1px solid var(--separator)' : 'none' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>{nombre}</div>
                      {codigo && <div style={{ fontFamily: 'var(--font-mono)', fontSize: '0.7rem', color: 'var(--label-2)' }}>{codigo}</div>}
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <div className="t-numeric" style={{ fontWeight: 700, fontSize: '0.875rem' }}>{soles(Number(it.importe))}</div>
                      <div style={{ fontSize: '0.72rem', color: 'var(--label-2)' }}>{it.cantidad} × {soles(Number(it.costo_unitario))}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {seccion === 'terceros' && (
        <>
          <OTServiciosTerceros ot={ot.ticket_entrada || ot.id_ot} puedeEditar={puedeEditar} cerrada={['finalizado', 'cerrada', 'cerrado'].includes(String(ot.estado ?? '').toLowerCase())} />
          {valesServicio.length > 0 && (
            <div>
              <p className="tarjeta__grupo-titulo">Servicios registrados en vales ({valesServicio.length})</p>
              <div className="tarjeta__lista">
                {valesServicio.map(v => (
                  <div key={v.id} className="dato" style={{ alignItems: 'center' }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: '0.875rem' }}>Servicio (Vale) · {v.id}</div>
                      <div style={{ fontSize: '0.75rem', color: 'var(--label-2)' }}>
                        {diaPe(v.fecha)} · {v.items.map(it => partesItem(it.descripcion).nombre).join(', ')}
                      </div>
                    </div>
                    <span className="t-numeric" style={{ fontWeight: 700 }}>{soles(v.total)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}


      {seccion === 'costos' && (
        <div className="ot-bento">
          <div className="ot-bento__card">
            <span className="ot-bento__etiqueta">Repuestos</span>
            <span className="ot-bento__valor t-numeric">{soles(costos.repuestos)}</span>
            <span className="ot-bento__pie">{mats.length} salida{mats.length === 1 ? '' : 's'} de almacén</span>
          </div>
          <div className="ot-bento__card">
            <span className="ot-bento__etiqueta">Mano de obra</span>
            <span className="ot-bento__valor t-numeric">{soles(costos.manoObra)}</span>
            <span className="ot-bento__pie">{trabajos.length} trabajo{trabajos.length === 1 ? '' : 's'}</span>
          </div>
          <div className="ot-bento__card">
            <span className="ot-bento__etiqueta">Servicios de terceros</span>
            <span className="ot-bento__valor t-numeric">{soles(costos.servicios)}</span>
            <span className="ot-bento__pie">{(serviciosOT ?? []).length} servicio{(serviciosOT ?? []).length === 1 ? '' : 's'}</span>
          </div>
          <div className="ot-bento__card ot-bento__card--total">
            <span className="ot-bento__etiqueta">Costo total de la OT</span>
            <span className="ot-bento__valor ot-bento__valor--total t-numeric">{soles(costos.total)}</span>
            <span className="ot-bento__pie">
              Repuestos {soles(costos.repuestos)} + Mano de obra {soles(costos.manoObra)} + Servicios {soles(costos.servicios)}
              {costos.otros > 0 ? ` + Otros ${soles(costos.otros)}` : ''}
            </span>
          </div>
        </div>
      )}

        </div>
      </div>

      {exportando && <span className="t-footnote c-secondary" role="status">Preparando el PDF…</span>}

      <EditarOTSheet ot={ot} open={editandoOT} onClose={() => setEditandoOT(false)} />
      <EditarFechasSheet ot={ot} open={editandoFechas} onClose={() => setEditandoFechas(false)} />
      <EditarKmSheet ot={ot} open={editandoKm} onClose={() => setEditandoKm(false)} />
      <EditarSolicitudSheet idOt={idOt} solicitud={solicitudEdit} onClose={() => setSolicitudEdit(null)} />
      <ConfirmSheet open={!!solicitudBorrar} onClose={() => !borrando && setSolicitudBorrar(null)} loading={borrando}
        onConfirm={eliminarSolicitud} title="Eliminar solicitud"
        message="¿Eliminar esta solicitud de material?" confirmLabel="Eliminar" />
      <PausarOTSheet ot={ot} open={pausando} onClose={() => setPausando(false)} usuario={usuario} />
      <CerrarOTSheet ot={ot} hechos={hechosMotivos} open={cerrando} onClose={() => setCerrando(false)} usuario={usuario} />
      <TrabajoOTSheet ot={ot} trabajo={trabajoSel} motivo={motivoSel} motivosLibres={motivosLibres} open={trabajoAbierto} onClose={() => setTrabajoAbierto(false)} usuario={usuario} />
      <SalidaFormulario
        comoSolicitud
        open={solicitando}
        salida={null}
        onClose={() => setSolicitando(false)}
        onGuardado={() => {
          // Es una solicitud (queda pendiente hasta que almacén despache): se refrescan los materiales de la OT, su costo y el almacén
          setSolicitando(false);
          qc.invalidateQueries({ queryKey: ['mant', 'ot-materiales', idOt] });
          qc.invalidateQueries({ queryKey: ['mant', 'ots'] });
          qc.invalidateQueries({ queryKey: ['almacen'] });
        }}
        preset={{ placa: ot.placa, ticket_ot: idOt, responsable: ot.tecnico ?? '', tipo_destino: 'Vehiculo' }}
      />
      {inspeccion && <InspeccionFicha inspeccion={inspeccion} onClose={() => setInspeccionAbierta(null)} />}
    </div>
  );
}

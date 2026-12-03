// Mantenimiento: Órdenes de Trabajo, Trabajos OT, Status Rampa
import { useQuery } from '@tanstack/react-query';
import { api } from '../../core/api/client';
import { formatFechaHoraPe } from '../../core/lib/format';
import type { VehiculoDisponibilidad } from '../flota/api';

// ─── Órdenes de Trabajo ──────────────────────────────────────────────────────

export const ESTADOS_OT = ['Pendiente', 'En Proceso', 'Pausada', 'Finalizado', 'Cerrada', 'Anulado'] as const;
export type EstadoOT = typeof ESTADOS_OT[number];

export interface DetallesOT {
  tipo_ot?: string;
  sub_tipo?: string;
  km?: string | number;
  horas_motor?: string | number;
  id_rampa?: string;
  [key: string]: unknown;
}

export interface OrdenTrabajo {
  id_ot: string;
  ticket_entrada: string | null;
  placa: string;
  tecnico: string | null;
  supervisor: string | null;
  situacion: string | null;
  estado: string;
  detalles_json: string | DetallesOT | null;
  fecha_ingreso: string | null;
  creado_en: string | null;
  created_at: string | null;
  fecha_inicio_ot: string | null;
  fecha_hora_salida: string | null;
  costo_total: number | null;
  aprobacion: string | null;
  id_rampa: string | null;
  observaciones: string | null;
  comentario_cierre?: string | null;
  cerrado_por?: string | null;
  rampa_origen?: string | null;
  iniciado_por?: string | null;
  /** Quién creó la OT (lo toma el servidor de la sesión) */
  creado_por?: string | null;
  costo_total_pen?: number | null;
  /** El servidor lo marca cuando el reporte de falla original de la OT ya no existe */
  reporte_desvinculado?: boolean;
  // Hasta 3 pausas por OT (ordenes_trabajo.fecha_pausaN / fecha_fin_pausaN / motivo_pausaN / pausado_por N)
  fecha_pausa1?: string | null; fecha_fin_pausa1?: string | null; motivo_pausa1?: string | null; pausado_por1?: string | null;
  fecha_pausa2?: string | null; fecha_fin_pausa2?: string | null; motivo_pausa2?: string | null; pausado_por2?: string | null;
  fecha_pausa3?: string | null; fecha_fin_pausa3?: string | null; motivo_pausa3?: string | null; pausado_por3?: string | null;
}

/** Motivos de pausa que se usan en el taller (el servidor acepta cualquier texto) */
export const MOTIVOS_PAUSA = ['Falta de repuesto', 'Almuerzo', 'Esperando autorización', 'Fin de turno', 'Otro'] as const;

/** Etiquetas del tablero: la OT recién ingresada (estado "Pendiente") se muestra como "Recepción" */
export const FILTROS_OT = [
  { clave: 'Todas', etiqueta: 'Todas', estados: null },
  { clave: 'Recepción', etiqueta: 'Recepción', estados: ['Pendiente'] },
  { clave: 'En Proceso', etiqueta: 'En proceso', estados: ['En Proceso'] },
  { clave: 'Pausada', etiqueta: 'Pausada', estados: ['Pausada'] },
  { clave: 'Finalizada', etiqueta: 'Cerrada', estados: ['Finalizado', 'Cerrada'] },
  { clave: 'Anulada', etiqueta: 'Anulada', estados: ['Anulado'] },
] as const;

export function etiquetaEstado(estado: string): string {
  if (estado === 'Pendiente') return 'Recepción';
  // Al cerrar la OT el sistema guarda el estado «Finalizado»: para el usuario es lo mismo, una OT cerrada
  if (estado === 'Cerrada' || estado === 'Finalizado') return 'Cerrada';
  return estado;
}

export interface PausaOT {
  n: number;
  inicio: string;
  fin: string | null;
  motivo: string;
  por: string | null;
}

/** Pausas registradas de la OT, en orden (la pausa en curso no tiene fin) */
export function pausasDe(o: OrdenTrabajo): PausaOT[] {
  const slots: Array<[number, string | null | undefined, string | null | undefined, string | null | undefined, string | null | undefined]> = [
    [1, o.fecha_pausa1, o.fecha_fin_pausa1, o.motivo_pausa1, o.pausado_por1],
    [2, o.fecha_pausa2, o.fecha_fin_pausa2, o.motivo_pausa2, o.pausado_por2],
    [3, o.fecha_pausa3, o.fecha_fin_pausa3, o.motivo_pausa3, o.pausado_por3],
  ];
  return slots
    .filter(([, inicio]) => !!inicio)
    .map(([n, inicio, fin, motivo, por]) => ({
      n, inicio: inicio as string, fin: fin ?? null, motivo: motivo || 'Sin motivo', por: por ?? null,
    }));
}

/** 1 h 05 min 09 s → "01:05:09" (las horas pueden pasar de 24) */
export function formatoDuracion(ms: number): string {
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
}

/** Milisegundos de una pausa; si sigue en curso, cuenta hasta `ahora` */
export function duracionPausa(p: PausaOT, ahora = Date.now()): number {
  const ini = new Date(p.inicio.replace(' ', 'T')).getTime();
  const fin = p.fin ? new Date(p.fin.replace(' ', 'T')).getTime() : ahora;
  return Number.isNaN(ini) || Number.isNaN(fin) ? 0 : Math.max(0, fin - ini);
}

export function otId(o: OrdenTrabajo): string {
  return o.id_ot || o.ticket_entrada || '';
}

/** OT de consumibles del mes (placa TALLER): la abre y la cierra el sistema */
export const otDeConsumibles = (det: DetallesOT) => Boolean(det.consumibles_mes);

export function otDetalles(o: OrdenTrabajo): DetallesOT {
  if (!o.detalles_json) return {};
  if (typeof o.detalles_json === 'object') return o.detalles_json as DetallesOT;
  return aObjeto(o.detalles_json) as DetallesOT;
}

export function otTipo(o: OrdenTrabajo): string {
  const d = otDetalles(o);
  const partes = [d.tipo_ot, d.sub_tipo].filter(Boolean);
  return partes.join(' / ') || '—';
}

export function otFecha(o: OrdenTrabajo): string {
  const f = o.fecha_ingreso || o.creado_en || o.created_at;
  return f ? String(f).slice(0, 10) : '—';
}

/** Fecha y hora tal como están guardadas (hora de Lima), sin conversión de zona: "01/12/2026 13:05" */
export const fechaHoraOT = formatFechaHoraPe;

export type AccionOT = 'iniciar' | 'pausar' | 'reanudar' | 'cerrar' | 'anular' | 'reactivar';

export function accionesDisponibles(estado: string): AccionOT[] {
  switch (estado) {
    case 'Pendiente':   return ['iniciar', 'anular'];
    case 'En Proceso':  return ['pausar', 'cerrar', 'anular'];
    case 'Pausada':     return ['reanudar', 'cerrar', 'anular'];
    case 'Finalizado':  return ['cerrar', 'reactivar'];
    case 'Cerrada':     return ['reactivar'];
    default:            return [];
  }
}

export function estadoColor(estado: string): string {
  switch (estado) {
    case 'En Proceso': return 'green';
    case 'Pausada':    return 'amber';
    case 'Finalizado': return 'blue';
    case 'Cerrada':    return 'neutral';
    case 'Anulado':    return 'red';
    default:           return 'neutral';
  }
}

/** La base guarda la hora de Perú, pero el servidor la envía marcada como UTC (…T09:20:00.000Z).
 *  Se toma tal cual: 09:20 se ve como 09:20, igual que en el clásico (no se convierte a otra zona). */
const HORA_UTC_MARCADA = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)?Z$/;
function sinZonaFechas<T>(v: T): T {
  if (typeof v === 'string') {
    const m = HORA_UTC_MARCADA.exec(v);
    return (m ? `${m[1]} ${m[2]}` : v) as T;
  }
  if (Array.isArray(v)) return v.map(sinZonaFechas) as T;
  if (v && typeof v === 'object') {
    const r: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) r[k] = sinZonaFechas(x);
    return r as T;
  }
  return v;
}

export function useOrdenesTrabajoData() {
  return useQuery<OrdenTrabajo[]>({
    queryKey: ['mant', 'ots'],
    queryFn: async () => sinZonaFechas(await api<OrdenTrabajo[]>('/ordenes-trabajo')),
    staleTime: 30_000,
  });
}

/** `editar` no cambia el estado: actualiza datos de la OT (p. ej. el kilometraje) */
export async function ejecutarAccionOT(idOT: string, accion: AccionOT | 'editar', extra: Record<string, unknown> = {}) {
  return api(`/ordenes-trabajo/${encodeURIComponent(idOT)}`, { method: 'PUT', body: { accion, ...extra } });
}

/** Pausa la OT con su motivo (el servidor lo exige) y quien la pausa */
export function pausarOT(idOT: string, motivo: string, pausadoPor: string) {
  return ejecutarAccionOT(idOT, 'pausar', { motivo, pausado_por: pausadoPor });
}

// ─── Materiales despachados a la OT (salidas de almacén, valorizadas) ───────

export interface MaterialSalida {
  id: string;
  fecha: string;
  placa: string | null;
  responsable: string | null;
  moneda: string;
  total_pen: number;
  estado: string;
  items: { descripcion: string; cantidad: number; costo_unitario: number; importe: number }[];
}

export function useMateriales(ticketOt?: string) {
  return useQuery<MaterialSalida[]>({
    queryKey: ['mant', 'ot-materiales', ticketOt],
    queryFn: () => api<MaterialSalida[]>(`/taller/ot-materiales?ticket_ot=${encodeURIComponent(ticketOt ?? '')}`),
    enabled: !!ticketOt,
    staleTime: 30_000,
  });
}

/** Trabajos (mano de obra) de una OT: se enlazan por su ticket de entrada o su id */
export function trabajosDeOT(ot: OrdenTrabajo, trabajos: TrabajoOT[]): TrabajoOT[] {
  const claves = new Set([ot.ticket_entrada, ot.id_ot].filter(Boolean) as string[]);
  return trabajos.filter(t => !!t.ticket_visita && claves.has(t.ticket_visita));
}

/** Tiempos de la OT: bruto (inicio → salida, o hasta `ahora`), pausado y neto (bruto − pausas) */
export function tiempoNetoOT(ot: OrdenTrabajo, ahora = Date.now()) {
  if (!ot.fecha_inicio_ot) return { bruto: 0, pausado: 0, neto: 0, iniciado: false };
  const inicio = new Date(ot.fecha_inicio_ot.replace(' ', 'T')).getTime();
  const fin = ot.fecha_hora_salida ? new Date(ot.fecha_hora_salida.replace(' ', 'T')).getTime() : ahora;
  const bruto = Number.isNaN(inicio) || Number.isNaN(fin) ? 0 : Math.max(0, fin - inicio);
  const pausado = Math.min(bruto, pausasDe(ot).reduce((s, p) => s + duracionPausa(p, ahora), 0));
  return { bruto, pausado, neto: bruto - pausado, iniciado: true };
}

/** Fecha y hora en el formato que acepta MySQL (YYYY-MM-DD HH:MM:SS) */
const fechaMysql = (s: string | null | undefined) => (s ? s.replace('T', ' ').slice(0, 19) : null);

/** Marca un trabajo de la OT como realizado o pendiente (checklist de avance) sin tocar sus demás datos */
export function marcarTrabajo(t: TrabajoOT, realizado: boolean) {
  return editarTrabajo(trabajoId(t), {
    trabajo_realizado: t.trabajo_realizado ?? '',
    fecha_trabajo: fechaMysql(t.fecha_trabajo),
    fecha_salida: fechaMysql(t.fecha_salida),
    personal: t.tecnico ?? '',
    costo: trabajoCosto(t),
    estado: realizado ? 'Realizado' : 'Pendiente',
  });
}

/** Inspecciones enlazadas a la OT (ids) */
export function useInspeccionesDeOT(idOt: string) {
  return useQuery<string[]>({
    queryKey: ['mant', 'inspecciones-ot', idOt],
    enabled: !!idOt,
    staleTime: 60_000,
    queryFn: () => api<Array<{ id?: unknown }>>(`/inspecciones-por-ot?id_ot=${encodeURIComponent(idOt)}`)
      .then(rows => (Array.isArray(rows) ? rows : []).map(r => String(r.id ?? '')).filter(Boolean)),
  });
}

/**
 * Pone la unidad "En Base" si tiene un registro guardado en Disponibilidad. El guardado reemplaza
 * todos los campos, así que se reenvía el registro completo. Sin registro guardado, el estado se
 * deriva solo de las rampas y OT (devuelve 'derivada').
 */
export async function marcarDisponibilidadEnBase(placa: string, usuario: string): Promise<'actualizada' | 'derivada'> {
  const r = await api<unknown>('/disponibilidad-flota');
  const lista = Array.isArray(r) ? r as VehiculoDisponibilidad[] : ((r as { data?: VehiculoDisponibilidad[] }).data ?? []);
  const clave = placa.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const reg = lista.find(v => v.id != null && [v.placa_camion, v.placa_carreta].some(p => (p ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '') === clave));
  if (!reg) return 'derivada';
  await api('/disponibilidad-flota', {
    method: 'POST',
    body: {
      id: reg.id, placa_camion: reg.placa_camion, placa_carreta: reg.placa_carreta,
      conductor_asignado: reg.conductor_asignado, marca: reg.marca, capacidad_tanque: reg.capacidad_tanque,
      tipo_unidad: reg.tipo_unidad, observaciones: reg.observaciones, estado: 'En Base', actualizado_por: usuario,
    },
  });
  return 'actualizada';
}

/**
 * Costos de la OT. El total lo calcula el servidor (lista de OT); mano de obra y repuestos
 * se suman aquí a partir de los trabajos y las salidas de almacén. "Otros" es lo que queda
 * del total (servicios externos, materiales directos).
 */
export function costosOT(ot: OrdenTrabajo, trabajos: TrabajoOT[], materiales: MaterialSalida[]) {
  const manoObra = trabajosDeOT(ot, trabajos).reduce((s, t) => s + trabajoCosto(t), 0);
  // Solo lo despachado cuenta como costo; las salidas pendientes todavía no salieron de almacén
  const repuestos = materiales.filter(m => String(m.estado ?? '').toLowerCase() === 'despachado').reduce((s, m) => s + Number(m.total_pen || 0), 0);
  const total = Number(ot.costo_total ?? 0);
  return { manoObra, repuestos, otros: Math.max(0, total - manoObra - repuestos), total };
}

export async function eliminarOT(idOT: string) {
  return api(`/ordenes-trabajo/${encodeURIComponent(idOT)}`, { method: 'DELETE' });
}

// ─── Trabajos de OT ─────────────────────────────────────────────────────────

export interface TrabajoOT {
  id?: number;
  id_ot: string;                    // TR-2026-001
  ticket_visita: string | null;     // ticket de entrada de la OT a la que pertenece
  ot_id?: string | null;
  placa: string | null;
  estado: string | null;            // Pendiente | En Proceso | Realizado
  trabajo_realizado: string | null;
  tecnico: string | null;           // personal separado por coma
  fecha_trabajo: string | null;
  fecha_salida: string | null;
  creado_por: string | null;
  fecha_creacion?: string | null;
  detalles_json: string | null;     // { personal, costo, … }
  ot_detalles_json: string | null;
}

/** Estados oficiales del trabajo de OT (vocabulario único de la pantalla y de la ficha) */
export const ESTADOS_TRABAJO = ['Pendiente', 'En Proceso', 'Realizado'] as const;
export type EstadoTrabajo = typeof ESTADOS_TRABAJO[number];

/**
 * Estado oficial de un trabajo, sin distinguir mayúsculas. 'Finalizado' (datos históricos) cuenta como 'Realizado'.
 * Lo que no se reconoce se muestra como 'Pendiente', para que ningún trabajo quede oculto por un filtro.
 */
export function estadoTrabajo(e: string | null | undefined): EstadoTrabajo {
  const l = (e ?? '').trim().toLowerCase();
  if (l.startsWith('realiz') || l.startsWith('final')) return 'Realizado';
  if (l.includes('proceso')) return 'En Proceso';
  return 'Pendiente';
}

/** Costo declarado en los detalles del trabajo */
/** Los campos JSON llegan como objeto (columna JSON) o como texto: se leen los dos casos */
export function aObjeto(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object') return v as Record<string, unknown>;
  if (typeof v === 'string' && v.trim()) {
    try { const x = JSON.parse(v); return x && typeof x === 'object' ? x : {}; } catch { return {}; }
  }
  return {};
}

/** Técnicos asignados a una OT al crearla o editarla (detalles_json.tecnicos, tecnicos_str o el técnico de cada motivo).
 *  Es lo que muestra la ficha de la OT; no depende de que esté iniciada ni de que ya tenga trabajos. */
export function tecnicosDeOT(o: { detalles_json?: unknown }): string[] {
  const d = aObjeto(o.detalles_json);
  const nombres = new Set<string>();
  const sumar = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(sumar);
    else if (typeof v === 'string') v.split(',').forEach(n => { const x = n.trim(); if (x) nombres.add(x); });
  };
  sumar(d.tecnicos); sumar(d.tecnicos_str);
  if (Array.isArray(d.motivos_array)) d.motivos_array.forEach(m => { const mm = aObjeto(m); sumar(mm.tecnico); sumar(mm.tecnico_nombre); });
  return [...nombres];
}

export function trabajoCosto(t: TrabajoOT): number {
  return Number(aObjeto(t.detalles_json).costo) || 0;
}

export const editarTrabajo = (id: string, d: {
  trabajo_realizado: string; fecha_trabajo: string | null; fecha_salida: string | null; personal: string; costo: number; estado: string;
}) => api<{ ok: boolean }>(`/ot-trabajos/${encodeURIComponent(id)}`, { method: 'PUT', body: { accion: 'editar', ...d } });

/** Texto comparable de un motivo: sin viñetas, numeración, acentos, «falla manual:» ni mayúsculas */
export const limpioMotivo = (x: unknown) => String(x ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/^\s*[•\d.)-]+\s*/, '').replace(/^falla manual\s*:\s*/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
/** Estados de un backlog que significan «ya se hizo» (la pantalla usa Completado y el cierre de OT guarda Realizado) */
export const backlogHecho = (estado: string | null | undefined) => estado === 'Completado' || estado === 'Realizado';
/** Estados de una OT que ya no admite trabajos nuevos */
export const otYaCerrada = (estado: string | null | undefined) => ['Finalizado', 'Cerrada', 'Anulada', 'Anulado'].includes(String(estado ?? ''));

export const crearTrabajo = (d: {
  ticket_visita: string; trabajo_realizado: string; fecha_trabajo: string | null; fecha_salida: string | null;
  creado_por: string; personal: string; costo: number; falla_reportada?: string;
}) => api<{ ok: boolean; id_ot: string }>('/ot-trabajos', {
  method: 'POST',
  body: {
    ticket_visita: d.ticket_visita, trabajo_realizado: d.trabajo_realizado, fecha_trabajo: d.fecha_trabajo,
    fecha_salida: d.fecha_salida, creado_por: d.creado_por, detalles_json: { personal: d.personal, costo: d.costo, ...(d.falla_reportada ? { falla_reportada: d.falla_reportada } : {}) },
  },
});

export const eliminarTrabajo = (id: string) =>
  api<{ ok: boolean }>(`/ot-trabajos/${encodeURIComponent(id)}`, { method: 'DELETE' });

/** Evidencia de un trabajo de la OT: foto, video o PDF (se guarda en los detalles del trabajo; el archivo, en S3) */
export interface AdjuntoTrabajo { id: string; url: string; nombre: string | null; tipo: 'foto' | 'video' | 'pdf'; subido_por: string | null; creado_en: string | null }

/** Cantidad de evidencias de un trabajo, sin consultar al servidor (viene en sus detalles) */
export function cuentaAdjuntos(t: TrabajoOT | null | undefined): number {
  const a = t ? aObjeto(t.detalles_json).adjuntos : null;
  return Array.isArray(a) ? a.length : 0;
}

export function useAdjuntosTrabajo(id: string | null) {
  return useQuery<AdjuntoTrabajo[]>({
    queryKey: ['mant', 'trabajos-ot', 'adjuntos', id], enabled: !!id, staleTime: 20_000,
    queryFn: () => api<{ data?: AdjuntoTrabajo[] }>(`/ot-trabajos/${encodeURIComponent(id ?? '')}/adjuntos`).then(r => r.data ?? []),
  });
}

/** Sube las evidencias de a una por solicitud (un video grande no frena a las demás). Devuelve los nombres de las que fallaron. */
export async function subirAdjuntosTrabajo(id: string, archivos: File[], alAvance?: (hechos: number, total: number) => void) {
  const fallidos: string[] = [];
  for (let i = 0; i < archivos.length; i++) {
    try {
      const f = new FormData();
      f.append('archivo', archivos[i]);
      const r = await api<{ ok?: boolean }>(`/ot-trabajos/${encodeURIComponent(id)}/adjuntos`, { method: 'POST', body: f });
      if (r.ok === false) fallidos.push(archivos[i].name);
    } catch {
      fallidos.push(archivos[i].name);
    }
    alAvance?.(i + 1, archivos.length);
  }
  return { fallidos };
}

export const quitarAdjuntoTrabajo = (id: string, adjId: string) =>
  api<{ ok?: boolean; error?: string; data?: AdjuntoTrabajo[] }>(`/ot-trabajos/${encodeURIComponent(id)}/adjuntos/${encodeURIComponent(adjId)}`, { method: 'DELETE' });

export function trabajoId(t: TrabajoOT): string {
  return String(t.id_ot || '').trim() || String(t.ticket_visita || '').trim() || '';
}

/** Mismo orden de campos que el clásico (totFmtKm): primero horas de motor, luego kilómetros */
export function trabajoKmHoras(t: TrabajoOT): string {
  const otDet = aObjeto(t.ot_detalles_json);
  const trDet = aObjeto(t.detalles_json);
  const extra = t as unknown as Record<string, unknown>;
  const horasMotor = otDet.horas_motor || trDet.horas_motor || extra.horas_motor;
  if (horasMotor) {
    const n = Number(horasMotor);
    return `${isNaN(n) ? String(horasMotor) : n.toLocaleString('es-PE')} hrs`;
  }
  const candidatos = [otDet.km, otDet.kilometraje, otDet.km_tablero, trDet.km, trDet.kilometraje, extra.kilometraje, extra.km];
  const km = candidatos.find(v => v !== undefined && v !== null && v !== '');
  if (km === undefined) return '—';
  const n = Number(km);
  return isNaN(n) ? String(km) : `${n.toLocaleString('es-PE')} km`;
}

// ─── OTs hijas de una visita (rampa) ────────────────────────────────────────

export interface OTHija {
  id_ot: string;
  ticket_visita: string | null;
  tipo_ot: string | null;
  sub_tipo: string | null;
  estado: string | null;
  fecha_creacion?: string | null;
}

/** Órdenes de trabajo hijas de una visita, por su ticket de entrada */
export function useOTsHijas(ticket: string | null) {
  return useQuery<OTHija[]>({
    queryKey: ['mant', 'ots-hijas', ticket],
    enabled: !!ticket,
    queryFn: () => api<{ data?: OTHija[] }>(`/taller/trabajos/${encodeURIComponent(ticket ?? '')}`).then(r => r.data ?? []),
    staleTime: 10_000,
  });
}

export const crearOTHija = (ticket: string, tipo_ot: string, sub_tipo: string, usuario: string) =>
  api<{ data?: string; id_ot?: string }>('/taller/generar_ot', { method: 'POST', body: { ticket_visita: ticket, tipo_ot, sub_tipo, usuario } });

/** Elimina la rampa y, con ella, todas sus OTs, trabajos e inspecciones (el servidor lo hace en cadena) */
export const eliminarRampaRegistro = (id: string, usuario: string) =>
  api<{ ok: boolean }>(`/taller-rampas/${encodeURIComponent(id)}`, { method: 'DELETE', body: { usuario } });

/** Trabajos de OT. Con `desde`/`hasta` (AAAA-MM-DD) el servidor filtra por día; sin fechas trae todos. */
export function useTrabajosOT(desde = '', hasta = '') {
  const rango = desde && hasta ? `?desde=${encodeURIComponent(desde)}&hasta=${encodeURIComponent(hasta)}` : '';
  return useQuery<TrabajoOT[]>({
    queryKey: ['mant', 'trabajos-ot', desde, hasta],
    queryFn: async () => sinZonaFechas(await api<TrabajoOT[]>(`/ot-trabajos${rango}`)),
    staleTime: 30_000,
  });
}

/** Registra técnicos por trabajo (solo donde no hay técnico; no cambia otros datos del trabajo) */
export const regularizarTecnicos = (items: Array<{ id: string; tecnicos: string[] }>) =>
  api<{ ok: boolean; actualizados: number }>('/ot-trabajos/regularizar-tecnicos', { method: 'POST', body: { items } });

/** Personal para elegir: catálogo + nombres ya registrados en trabajos */
export function useTecnicosDisponibles() {
  return useQuery<string[]>({
    queryKey: ['mant', 'tecnicos-disponibles'],
    queryFn: () => api('/ot-tecnicos-disponibles'),
    staleTime: 60_000,
  });
}

/** Último día con trabajos registrados (AAAA-MM-DD o null) */
export function useUltimoDiaTrabajos(activo = true) {
  return useQuery<{ fecha: string | null }>({
    queryKey: ['mant', 'ultimo-dia-trabajos'],
    queryFn: () => api('/ot-ultimo-dia'),
    enabled: activo,
    staleTime: 60_000,
  });
}

/** Horas por técnico y día, calculadas en el servidor (services/horas_tecnicos.js) */
export interface HorasTecnico {
  nombre: string;
  porDia: Record<string, number>;   // "AAAA-MM-DD" → horas reales ese día
  reales: number;
  proyectadas: number;
  eficiencia: number;              // porcentaje, un decimal
  enCurso: number;
}

export interface HorasTecnicosRespuesta {
  desde: string;
  hasta: string;
  dias: Array<{ fecha: string; laborable: boolean }>;
  diasLaborables: number;
  horasPorDiaLaborable: number;
  proyectadasPorTecnico: number;
  tecnicos: HorasTecnico[];
  resumen: { trabajos: number; enCurso: number; sinTecnico: number };
  trabajos: Array<TrabajoOT & { horas: number | null }>;
}

export function useHorasTecnicos(desde: string, hasta: string, activo = true) {
  return useQuery<HorasTecnicosRespuesta>({
    queryKey: ['mant', 'horas-tecnicos', desde, hasta],
    queryFn: () => api(`/ot-horas-tecnicos?desde=${encodeURIComponent(desde)}&hasta=${encodeURIComponent(hasta)}`),
    enabled: activo && !!desde && !!hasta && hasta >= desde,
    staleTime: 30_000,
  });
}

// ─── Status Rampa ────────────────────────────────────────────────────────────

export interface RampaEntrada {
  _id?: string;
  id?: string;
  rampa: string;                 // nombre de la rampa (del catálogo)
  rampaCatId: string;            // id de la rampa en el catálogo
  placa: string | null;
  conductor: string | null;
  chofer: string | null;
  reportado_por: string | null;
  ticket_entrada: string | null;
  fecha_ingreso: string | null;
  hora_ingreso: string | null;
  fecha_salida: string | null;   // salida REAL (solo si ya fue liberada)
  salida_programada: string | null;
  hora_salida_programada: string | null;
  situacion: string | null;
  estado: string | null;         // Activo | Liberado
  color: string | null;
  km: string | number | null;
  observaciones: string | null;
  evidencia_url: string | null;
  liberado_por: string | null;
}

export function rampaId(e: RampaEntrada): string {
  return String(e._id || e.id || '');
}

export function rampaConductor(e: RampaEntrada): string {
  return e.conductor || e.chofer || e.reportado_por || '—';
}

export interface CatalogosTaller {
  situaciones: Array<{ id?: number; descripcion?: string; nombre?: string }>;
  rampas: Array<{ id: number | string; nombre_rampa?: string; nombre?: string; color?: string }>;
}

const txt = (v: unknown) => (v == null ? null : String(v));

export function useCatalogosTaller() {
  return useQuery<CatalogosTaller>({
    queryKey: ['mant', 'catalogos-taller'],
    queryFn: () => api<CatalogosTaller>('/catalogos_taller'),
    // Corto: si otra persona cambia el catálogo, el formulario de ingreso no puede ofrecer una rampa ya borrada
    staleTime: 15_000,
  });
}

/** Ocupación de rampas (taller_rampas): las activas y el historial de liberadas, con el nombre y color del catálogo */
export function useStatusRampa() {
  return useQuery<RampaEntrada[]>({
    queryKey: ['mant', 'rampas'],
    queryFn: async () => {
      const [act, his, cat] = await Promise.all([
        api<unknown>('/taller-rampas'),
        api<unknown>('/taller-rampas?historial=1'),
        api<CatalogosTaller>('/catalogos_taller'),
      ]);
      const lista = (r: unknown) => (Array.isArray(r) ? r : ((r as { data?: unknown[] })?.data ?? [])) as Record<string, unknown>[];
      const nombre = (id: unknown) => {
        const c = (cat.rampas ?? []).find(x => String(x.id) === String(id));
        // Sin catálogo para ese id: se avisa, nunca se muestra el número interno
        return { nombre: c ? (c.nombre_rampa ?? c.nombre ?? 'Rampa sin nombre') : 'Rampa no registrada', color: c?.color ?? null };
      };
      return [...lista(act), ...lista(his)].map(row => {
        const n = nombre(row.rampa);
        const liberada = String(row.estado ?? '') === 'Liberado';
        return {
          _id: String(row.id ?? ''), id: String(row.id ?? ''),
          rampa: n.nombre, rampaCatId: String(row.rampa ?? ''), color: n.color,
          placa: txt(row.placa), conductor: txt(row.conductor), chofer: null, reportado_por: txt(row.creado_por),
          ticket_entrada: null,
          fecha_ingreso: txt(row.fecha_ingreso), hora_ingreso: txt(row.hora_ingreso),
          fecha_salida: liberada ? (txt(row.fecha_salida_real) ?? txt(row.fecha_liberado)) : null,
          salida_programada: txt(row.fecha_salida), hora_salida_programada: txt(row.hora_salida),
          situacion: txt(row.situacion), estado: txt(row.estado) ?? 'Activo',
          km: row.km == null ? null : String(row.km), observaciones: txt(row.obs),
          evidencia_url: txt(row.evidencia_url), liberado_por: txt(row.liberado_por),
        } as RampaEntrada;
      });
    },
    staleTime: 20_000,
    refetchInterval: 60_000,
  });
}

export interface RampaPayload {
  rampa: string; placa: string; km?: string; conductor?: string;
  fecha_ingreso?: string | null; hora_ingreso?: string | null; fecha_salida?: string | null; hora_salida?: string | null;
  situacion?: string; obs?: string; creado_por?: string; evidencia_url?: string | null;
}

export const ingresarRampa = (d: RampaPayload) => api<{ ok: boolean; id: number }>('/taller-rampas', { method: 'POST', body: d });
export const actualizarRampa = (id: string, d: RampaPayload) => api<{ ok: boolean }>(`/taller-rampas/${id}`, { method: 'PUT', body: d });
export const liberarRampa = (id: string, d: { liberado_por: string; fecha_salida_real: string; hora_salida_real: string; situacion?: string; usuario?: string }) =>
  api<{ ok: boolean }>(`/taller-rampas/${id}`, { method: 'PUT', body: { accion: 'liberar', ...d } });
export const reactivarRampa = (id: string, usuario: string) =>
  api<{ ok: boolean }>(`/taller-rampas/${id}`, { method: 'PUT', body: { accion: 'reactivar', usuario } });

// ─── Fleetrun ────────────────────────────────────────────────────────────────
// La API legada devuelve arrays posicionales: [id, ?, ?, fecha, placa, ?, cliente, uts, tipo_mp, km_cambio, frecuencia, km_prox, obs, ?, km_gps]
export type FleetrunFila = (string | number | null)[];

/** Fecha del registro en AAAA-MM-DD (frFecha viene como DD/MM/YYYY): sirve para filtrar y ordenar */
export function frFechaIso(r: FleetrunFila): string {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(frFecha(r));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
}
export function frPlaca(r: FleetrunFila)     { return String(r[4] ?? '') || '—'; }
export function frFecha(r: FleetrunFila)     { return String(r[3] ?? '') || '—'; }
export function frTipo(r: FleetrunFila)      { return String(r[8] ?? '') || '—'; }
export function frUts(r: FleetrunFila)       { return String(r[7] ?? ''); }      // modelo/uts
export function frKmCambio(r: FleetrunFila)  { return Number(r[9])  || 0; }
export function frFrecuencia(r: FleetrunFila){ return Number(r[10]) || 0; }
export function frKmProx(r: FleetrunFila)    { return Number(r[11]) || 0; }
export function frObs(r: FleetrunFila)       { return String(r[12] ?? ''); }
export function frId(r: FleetrunFila)        { return String(r[0]  ?? ''); }
export function frKmGps(r: FleetrunFila)     { return Number(r[14]) || 0; }     // km_gps Wialon

export function useFleetrun() {
  return useQuery<FleetrunFila[]>({
    queryKey: ['mant', 'fleetrun'],
    queryFn: () =>
      api('/script/obtenerDatosFleetrun', { method: 'POST', body: { args: [] } }).then(
        (r: unknown) => (r as { data?: FleetrunFila[] })?.data ?? []
      ),
    staleTime: 60_000,
  });
}

// ─── Neumáticos ──────────────────────────────────────────────────────────────
export interface NeumaticosUltimas {
  ok: boolean;
  data: NeuVehiculo[];
}

export interface NeuVehiculo {
  placa: string;
  dueno: string | null;
  tipo_unidad: string | null;
  fecha_inspeccion: string | null;
  inspector: string | null;
  estado_general: string | null;
  total_llantas: number | null;
  llantas_ok: number | null;
  llantas_reparar: number | null;
  llantas_cambiar: number | null;
  [key: string]: unknown;
}

export interface NeuRequerimiento {
  placa: string;
  dueno: string | null;
  tipo_llanta: string | null;
  medida: string | null;
  cantidad: number | null;
  motivo: string | null;
  fecha_solicitud: string | null;
  estado: string | null;
  [key: string]: unknown;
}

export function useNeumaticos() {
  return useQuery<{ ultimas: NeuVehiculo[]; requerimientos: NeuRequerimiento[] }>({
    queryKey: ['mant', 'neumaticos'],
    queryFn: async () => {
      const [u, r] = await Promise.all([
        api('/neumaticos/ultimas') as Promise<NeumaticosUltimas>,
        api('/neumaticos/requerimientos') as Promise<{ ok: boolean; data: NeuRequerimiento[] }>,
      ]);
      return { ultimas: u?.data ?? [], requerimientos: r?.data ?? [] };
    },
    staleTime: 60_000,
  });
}

// ─── Planificación ───────────────────────────────────────────────────────────
export interface PlanificacionItem {
  id: number | string;
  placa: string;
  tipo_mp: string;
  estado: string | null;            // Programada | Completada | Cancelada | Diferida
  fecha_inicio_ventana: string | null;
  fecha_fin_ventana: string | null;
  mes_ejecucion: number | null;
  anio_ejecucion: number | null;
  km_estimado: number | null;
  km_minimo: number | null;
  km_maximo: number | null;
  tecnico_asignado: string | null;
  prioridad: string | null;         // Normal | Alta | Urgente …
  observaciones_plan: string | null;
  motivo_cancelacion: string | null;
  fleetrun_id_ejecutado: string | null;
  fecha_real_ejecucion: string | null;
  km_real_ejecucion: number | null;
  desviacion_km: number | null;
  desviacion_dias: number | null;
  marca: string | null;
  cliente: string | null;
  [key: string]: unknown;
}

export type EstadoPlan = 'completada' | 'cancelada' | 'diferida' | 'atrasada' | 'porvencer' | 'vigente' | 'programada';

export function planEstado(p: PlanificacionItem): EstadoPlan {
  const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
  const fin = p.fecha_fin_ventana ? new Date(p.fecha_fin_ventana.split('T')[0] + 'T00:00:00') : null;
  const ini = p.fecha_inicio_ventana ? new Date(p.fecha_inicio_ventana.split('T')[0] + 'T00:00:00') : null;
  const est = (p.estado ?? '').toLowerCase();
  if (est === 'completada') return 'completada';
  if (est === 'cancelada')  return 'cancelada';
  if (est === 'diferida')   return 'diferida';
  if (fin && hoy > fin) return 'atrasada';
  if (fin) {
    const diff = Math.round((fin.getTime() - hoy.getTime()) / 86_400_000);
    if (diff <= 3) return 'porvencer';
  }
  if (ini && fin && hoy >= ini && hoy <= fin) return 'vigente';
  return 'programada';
}

export function planEstadoColor(e: EstadoPlan): string {
  switch (e) {
    case 'completada': return 'green';
    case 'cancelada':  return 'neutral';
    case 'diferida':   return 'amber';
    case 'atrasada':   return 'red';
    case 'porvencer':  return 'amber';
    case 'vigente':    return 'blue';
    default:           return 'neutral';
  }
}

export interface PlanNuevo {
  placa: string; tipo_mp: string; fecha_inicio_ventana: string; fecha_fin_ventana: string;
  mes_ejecucion: number; anio_ejecucion: number; km_estimado?: number; km_minimo?: number | null; km_maximo?: number | null;
  tecnico_asignado?: string; prioridad?: string; observaciones_plan?: string; created_by?: string;
}

export const crearPlan = (d: PlanNuevo) => api<{ ok: boolean; id: string }>('/planificacion', { method: 'POST', body: d });

export const editarPlan = (id: string | number, d: Partial<PlanNuevo> & { estado?: string; motivo_cancelacion?: string }) =>
  api<{ ok: boolean }>(`/planificacion/${id}`, { method: 'PUT', body: d });

export const completarPlan = (id: string | number, d: { fleetrun_id: string; fecha_real?: string; km_real?: number; usuario?: string }) =>
  api<{ ok: boolean; ya_completado?: boolean }>(`/planificacion/${id}/completar`, { method: 'POST', body: d });

export const cancelarPlan = (id: string | number, d: { motivo: string; usuario?: string }) =>
  api<{ ok: boolean }>(`/planificacion/${id}`, { method: 'DELETE', body: d });

export interface TipoMantenimiento { id: number; marca: string | null; tipo_mp: string; uts: string | null; frecuencia_km: number | null; frecuencia_dias: number | null }
export function useTiposMantenimiento() {
  return useQuery<TipoMantenimiento[]>({
    queryKey: ['mant', 'tipos-mantenimiento'],
    queryFn: () => api('/tipos-mantenimiento').then((r: unknown) => (Array.isArray(r) ? r : ((r as { data?: TipoMantenimiento[] }).data ?? [])) as TipoMantenimiento[]),
    staleTime: 5 * 60_000,
  });
}

export interface SugerenciaPlan {
  ok: boolean; mensaje?: string; fecha_sugerida?: string | null; fecha_fin_sugerida?: string | null; km_sugerido?: number | null;
}
export const sugerirPlan = (placa: string, tipomp: string) =>
  api<SugerenciaPlan>(`/planificacion-sugerir?placa=${encodeURIComponent(placa)}&tipomp=${encodeURIComponent(tipomp)}`);

export function usePlanificacion(mes: number, anio: number) {
  return useQuery<PlanificacionItem[]>({
    queryKey: ['mant', 'planificacion', mes, anio],
    queryFn: () =>
      api(`/planificacion?mes=${mes}&anio=${anio}`).then(
        (r: unknown) => {
          if (Array.isArray(r)) return r as PlanificacionItem[];
          return (r as { data?: PlanificacionItem[] }).data ?? [];
        }
      ),
    staleTime: 30_000,
  });
}

// ─── Incidencias en ruta ──────────────────────────────────────────────────────
export interface CostoIncidencia { concepto: string; monto: number }

export interface IncidenciaRuta {
  id: number;
  codigo: string | null;
  fecha_falla: string | null;
  placa: string;
  conductor: string | null;
  marca: string | null;
  ubicacion: string | null;
  tipo_unidad: string | null;
  transbordo: 'SI' | 'NO';
  motivo: string | null;
  falla: string | null;
  area_responsable: string | null;
  responsable: string | null;
  costos_detalle: CostoIncidencia[];
  total_costo: number | string | null;
  solucionado: 'Pendiente' | 'Atendido';
  observaciones: string | null;
  creado_por: string | null;
}

export interface KpisIncidencias {
  totalRegistros: number;
  totalPendientes: number;
  totalAtendidos: number;
  costoTotalAcumulado: number | string;
}

export interface ListaIncidencias {
  ok: boolean;
  data: IncidenciaRuta[];
  kpis: KpisIncidencias;
  total: number;
  totalPages: number;
  page: number;
}

export interface FiltrosIncidencias {
  page: number;
  limit: number;
  search: string;
  mes: string;
  placa: string;
  area: string;
  solucionado: string;
  sortField: string;
  sortDir: 'ASC' | 'DESC';
}

// Los filtros en "ALL" o vacíos no se envían: el servidor los trata como sin filtro
function queryIncidencias(f: Partial<FiltrosIncidencias> & { anio?: number }) {
  return Object.fromEntries(
    Object.entries(f).filter(([, v]) => v !== undefined && v !== '' && v !== 'ALL'),
  ) as Record<string, string | number>;
}

export function useListaIncidencias(filtros: FiltrosIncidencias) {
  return useQuery<ListaIncidencias>({
    queryKey: ['mant', 'incidencias', 'lista', filtros],
    queryFn: () => api<ListaIncidencias>('/mantenimiento/incidencias-ruta', { query: queryIncidencias(filtros) }),
    staleTime: 30_000,
    placeholderData: prev => prev,
  });
}

export interface AnaliticaIncidencias {
  ok: boolean;
  anio: number;
  resumen: {
    total: number;
    totalCosto: number;
    costoPromedio: number;
    totalTransbordos: number;
    tasaTransbordo: number;
    totalPendientes: number;
    totalAtendidos: number;
  };
  mensual: { labels: string[]; incidencias: number[]; costos: number[] };
  topPlacas: { placa: string; count: number; costo: number; tipo: string }[];
  areaMap: Record<string, number>;
  topResponsables: { nombre: string; count: number }[];
  topFallas: { falla: string; count: number }[];
}

export function useAnaliticaIncidencias(anio: number) {
  return useQuery<AnaliticaIncidencias>({
    queryKey: ['mant', 'incidencias', 'analitica', anio],
    queryFn: () => api<AnaliticaIncidencias>('/mantenimiento/incidencias-ruta/analytics', { query: { anio } }),
    staleTime: 60_000,
  });
}

export interface CatalogoIncidencias {
  data: { placa: string; marca: string; tipo: string }[];
  conductores: string[];
}

export function useCatalogoIncidencias() {
  return useQuery<CatalogoIncidencias>({
    queryKey: ['mant', 'incidencias', 'catalogo'],
    queryFn: () => api<CatalogoIncidencias>('/mantenimiento/incidencias-ruta/catalogo-placas'),
    staleTime: 5 * 60_000,
  });
}

export interface DatosIncidencia {
  fecha_falla: string;
  placa: string;
  conductor: string;
  marca: string;
  ubicacion: string;
  tipo_unidad: string;
  transbordo: 'SI' | 'NO';
  motivo: string;
  falla: string;
  area_responsable: string;
  responsable: string;
  costos_detalle: CostoIncidencia[];
  solucionado: 'Pendiente' | 'Atendido';
  observaciones: string;
}

/** Alta (id nulo) o edición de una incidencia */
export function guardarIncidencia(id: number | null, datos: DatosIncidencia) {
  return id == null
    ? api('/mantenimiento/incidencias-ruta', { method: 'POST', body: datos })
    : api(`/mantenimiento/incidencias-ruta/${id}`, { method: 'PUT', body: datos });
}

export function cambiarSolucionIncidencia(id: number) {
  return api<{ ok: boolean; nuevoEstado: string }>(`/mantenimiento/incidencias-ruta/${id}/toggle-solucion`, { method: 'PATCH' });
}

export function eliminarIncidencia(id: number) {
  return api(`/mantenimiento/incidencias-ruta/${id}`, { method: 'DELETE' });
}

export function importarIncidencias(registros: unknown[]) {
  return api<{ ok: boolean; insertados: number; errores: number }>('/mantenimiento/incidencias-ruta/importar', {
    method: 'POST',
    body: { registros },
  });
}

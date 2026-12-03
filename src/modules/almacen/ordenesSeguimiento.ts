import type { EntradaInv, ItemEntrada, RecepcionOC } from './api';
import { categoriaOrden, codigoLimpio, descripcionArticulo, recepcionDe } from './entradaReglas';

// Seguimiento de las órdenes de compra: este módulo no aprueba, no recepciona ni paga; solo muestra en qué va cada orden.

export type Seguimiento = 'todas' | 'por_aprobar' | 'sin_recibir' | 'parcial' | 'completas' | 'falta_doc';

/** Documentos de la orden: enlace firmado si existe */
export function documentosDe(o: EntradaInv) {
  return {
    cotizacion: o.url_cotizacion_presigned || o.url_cotizacion || null,
    factura: o.url_factura_presigned || o.url_factura || null,
    voucher: o.url_voucher_presigned || o.url_voucher || null,
  };
}

const anulada = (o: EntradaInv) => categoriaOrden(o) === 'anuladas';
const aprobada = (o: EntradaInv) => ['aprobadas', 'procesadas', 'recepcionadas'].includes(categoriaOrden(o));

/** ¿La orden está en ese grupo de seguimiento? */
export function enSeguimiento(o: EntradaInv, s: Seguimiento): boolean {
  if (s === 'todas') return true;
  if (anulada(o)) return false;
  const rec = recepcionDe(o).estado;
  switch (s) {
    case 'por_aprobar': return categoriaOrden(o) === 'registradas';
    case 'sin_recibir': return aprobada(o) && rec === 'PENDIENTE';
    case 'parcial': return rec === 'PARCIAL';
    case 'completas': return rec === 'COMPLETO';
    // Una orden aprobada debería tener su cotización; una recibida, además, su factura
    case 'falta_doc': {
      const d = documentosDe(o);
      return (!d.cotizacion && categoriaOrden(o) !== 'registradas') || (rec === 'COMPLETO' && !d.factura);
    }
    default: return true;
  }
}

export interface ResumenSeguimiento {
  conteo: Record<Exclude<Seguimiento, 'todas'>, number>;
  /** Días que lleva esperando la orden por aprobar más antigua */
  esperaMax: number;
  /** Monto en soles de las aprobadas que aún no llegan */
  montoSinRecibir: number;
  /** Porcentaje recibido de las órdenes con recepción parcial */
  pctParcial: number;
  sinFactura: number;
  sinCotizacion: number;
}

export function resumenSeguimiento(lista: EntradaInv[], hoy: string): ResumenSeguimiento {
  const conteo = { por_aprobar: 0, sin_recibir: 0, parcial: 0, completas: 0, falta_doc: 0 };
  let esperaMax = 0, montoSinRecibir = 0, pedidoParcial = 0, recibidoParcial = 0, sinFactura = 0, sinCotizacion = 0;
  const tHoy = Date.parse(hoy);
  for (const o of lista) {
    (Object.keys(conteo) as Array<keyof typeof conteo>).forEach(k => { if (enSeguimiento(o, k)) conteo[k]++; });
    if (enSeguimiento(o, 'por_aprobar') && o.fecha) {
      const dias = Math.floor((tHoy - Date.parse(String(o.fecha).split('T')[0])) / 86_400_000);
      if (dias > esperaMax) esperaMax = dias;
    }
    if (enSeguimiento(o, 'sin_recibir')) montoSinRecibir += Number(o.total_pen) || 0;
    if (enSeguimiento(o, 'parcial')) { const r = recepcionDe(o); pedidoParcial += r.pedido; recibidoParcial += r.recibido; }
    if (enSeguimiento(o, 'falta_doc')) {
      const d = documentosDe(o);
      if (!d.factura && recepcionDe(o).estado === 'COMPLETO') sinFactura++;
      if (!d.cotizacion && categoriaOrden(o) !== 'registradas') sinCotizacion++;
    }
  }
  return {
    conteo, esperaMax, montoSinRecibir, sinFactura, sinCotizacion,
    pctParcial: pedidoParcial > 0 ? Math.round((recibidoParcial / pedidoParcial) * 100) : 0,
  };
}

/**
 * Lo recibido de cada línea de la orden. Sale de Recepciones (si la orden está ahí); si no, de su estado:
 * recibida por completo → todo; sin recibir → nada; parcial sin detalle → desconocido (null).
 */
export function recibidoPorLinea(o: EntradaInv, rec: RecepcionOC | undefined): Array<number | null> {
  const items = o.items ?? [];
  if (rec) {
    const restante = new Map<string, number>();
    rec.items.forEach(it => {
      const k = String(it.inventario_id || it.descripcion);
      restante.set(k, (restante.get(k) ?? 0) + (Number(it.recepcionado) || 0));
    });
    return items.map(it => {
      const k = String(it.inventario_id || it.descripcion);
      if (!restante.has(k)) return null; // servicio: no se recepciona
      const pedido = Number(it.cantidad) || 0;
      const disp = restante.get(k) ?? 0;
      const toma = Math.min(pedido, disp);
      restante.set(k, disp - toma);
      return toma;
    });
  }
  const estado = recepcionDe(o).estado;
  if (estado === 'COMPLETO') return items.map(it => Number(it.cantidad) || 0);
  if (estado === 'PENDIENTE') return items.map(() => 0);
  return items.map(() => null);
}

export interface SugerenciaArticulo { codigo: string; descripcion: string; ordenes: number }
export interface SugerenciaOrden { id: string; codigo: string; proveedor: string; fecha: string | null }
export interface SugerenciaProveedor { nombre: string; ordenes: number }

/** Sugerencias del buscador: artículos (por código o nombre), proveedores y órdenes */
export function sugerencias(lista: EntradaInv[], texto: string) {
  const q = texto.trim().toLowerCase();
  const articulos = new Map<string, SugerenciaArticulo>();
  const proveedores = new Map<string, SugerenciaProveedor>();
  const ordenes: SugerenciaOrden[] = [];
  if (q.length < 2) return { articulos: [], proveedores: [], ordenes };
  for (const o of lista) {
    const vistos = new Set<string>();
    (o.items ?? []).forEach((it: ItemEntrada) => {
      const codigo = String(it.inventario_id ?? '').trim();
      const desc = descripcionArticulo(it.descripcion, it.inventario_id);
      if (!codigo || vistos.has(codigo)) return;
      if (!codigo.toLowerCase().includes(q) && !desc.toLowerCase().includes(q)) return;
      vistos.add(codigo);
      const a = articulos.get(codigo) ?? { codigo, descripcion: desc, ordenes: 0 };
      a.ordenes++;
      articulos.set(codigo, a);
    });
    const prov = String(o.proveedor_nombre ?? '').trim();
    if (prov && prov.toLowerCase().includes(q)) {
      const p = proveedores.get(prov) ?? { nombre: prov, ordenes: 0 };
      p.ordenes++;
      proveedores.set(prov, p);
    }
    const codigo = codigoLimpio(o.id);
    if (ordenes.length < 4 && codigo.toLowerCase().includes(q)) ordenes.push({ id: o.id, codigo, proveedor: prov, fecha: o.fecha });
  }
  const orden = <T extends { ordenes: number }>(m: Map<string, T>) => [...m.values()].sort((a, b) => b.ordenes - a.ordenes).slice(0, 5);
  return { articulos: orden(articulos), proveedores: orden(proveedores), ordenes };
}

/** ¿La orden lleva ese artículo? */
export const tieneArticulo = (o: EntradaInv, codigo: string) => (o.items ?? []).some(it => it.inventario_id === codigo);

/** Juegos de columnas de la tabla */
export type JuegoColumnas = 'seguimiento' | 'contabilidad' | 'articulos';

export const COLUMNAS_JUEGO: Record<JuegoColumnas, string[]> = {
  seguimiento: ['acciones', 'orden', 'fecha', 'proveedor', 'articulo', 'placa', 'estado', 'recepcion', 'docs', 'total_oc'],
  contabilidad: ['acciones', 'fecha', 'tipo', 'orden', 'estado', 'proveedor', 'motivo', 'cc', 'total_oc', 'total_soles', 'nc', 'pagado', 'voucher', 'cotizacion', 'factura'],
  articulos: ['acciones', 'fecha', 'orden', 'proveedor', 'codigo', 'articulo', 'cant', 'recibido', 'costo', 'total_oc', 'estado'],
};

const CLAVE_COLUMNAS = 'fleet_oc_columnas';

export function leerColumnas(juego: JuegoColumnas): string[] {
  try {
    const g = JSON.parse(localStorage.getItem(CLAVE_COLUMNAS) || '{}') as Partial<Record<JuegoColumnas, string[]>>;
    const lista = g[juego];
    return Array.isArray(lista) && lista.length ? lista : COLUMNAS_JUEGO[juego];
  } catch { return COLUMNAS_JUEGO[juego]; }
}

export function guardarColumnas(juego: JuegoColumnas, ids: string[] | null) {
  try {
    const g = JSON.parse(localStorage.getItem(CLAVE_COLUMNAS) || '{}') as Partial<Record<JuegoColumnas, string[]>>;
    if (ids) g[juego] = ids; else delete g[juego];
    localStorage.setItem(CLAVE_COLUMNAS, JSON.stringify(g));
  } catch { /* sin almacenamiento */ }
}

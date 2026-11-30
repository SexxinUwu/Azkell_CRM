// Registrar una inspección: mismos endpoints y formato que la versión actual.
//   GET  /api/mantenimiento/inspecciones/config       → secciones y puntos de la empresa
//   POST /api/mantenimiento/inspecciones/upload-url   → { ok, uploadUrl, finalUrl } (subida directa a S3)
//   POST /api/script/guardarInspeccion                → { data: 'Éxito', id: 'INSP-AAAA-NNNN' }
// El servidor numera la inspección y pasa las fallas a Reportes de fallas y a la OT activa.
import { useQuery } from '@tanstack/react-query';
import { api } from '../../core/api/client';
import { ESQUEMA_POR_DEFECTO } from './esquemaPorDefecto';
import { fotosDe, type Inspeccion, type PuntoRevisado } from './api';

// nivel: nivel de combustible (medidor). Solo aplica a unidades motoras; se guarda igual que un porcentaje
export type TipoPunto = 'okfalla' | 'percent' | 'nivel' | 'text';
export interface Seccion { titulo: string; items: Array<{ label: string; tipo: TipoPunto }> }

/** Respuesta de un punto mientras se llena el formulario */
export interface Respuesta {
  estado: 'OK' | 'FALLA' | '';
  observacion: string;
  porcentaje: string;
  texto: string;
  /** Evidencia del medidor de combustible: foto reducida (data URL) o URL ya guardada */
  foto: string;
  /** Fotos de la falla, todas las que se quieran: data URL (aún sin subir) o URL de S3 (ya guardada) */
  fotos: string[];
}

export const respuestaVacia = (): Respuesta => ({ estado: '', observacion: '', porcentaje: '', texto: '', foto: '', fotos: [] });

/** Corre `fn` sobre cada elemento con hasta `n` a la vez (las fotos se procesan y suben en paralelo) */
export async function enParalelo<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let sig = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (sig < items.length) { const i = sig++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

/** Toda plantilla de inspección tiene el medidor de combustible: si no lo trae, el sistema lo agrega (en MOTOR, o en un sistema nuevo).
 *  Se aplica al leer la plantilla, sin cambiar la base; al guardar la plantilla, el ítem queda guardado. */
export function asegurarNivelCombustible(esquema: Seccion[]): Seccion[] {
  if (esquema.some(s => s.items.some(it => it.tipo === 'nivel'))) return esquema;
  const item = { label: 'Nivel de combustible', tipo: 'nivel' as TipoPunto };
  const i = esquema.findIndex(s => /MOTOR/i.test(s.titulo));
  if (i >= 0) return esquema.map((s, k) => (k === i ? { ...s, items: [...s.items, item] } : s));
  return [...esquema, { titulo: 'COMBUSTIBLE', items: [item] }];
}

export function useEsquema() {
  return useQuery({
    queryKey: ['inspecciones', 'esquema'],
    staleTime: 10 * 60_000,
    queryFn: async (): Promise<Seccion[]> => {
      try {
        const r = await api<{ ok?: boolean; data?: Array<{ titulo?: string; items_json?: unknown }> }>('/mantenimiento/inspecciones/config');
        if (r.ok && Array.isArray(r.data) && r.data.length) {
          return asegurarNivelCombustible(r.data.map(d => {
            let items: Array<{ label?: string; type?: string } | string> = [];
            try { items = typeof d.items_json === 'string' ? JSON.parse(d.items_json) : (d.items_json as typeof items) ?? []; } catch { items = []; }
            return {
              titulo: (d.titulo || 'SISTEMA').toUpperCase(),
              items: items.map(it => (typeof it === 'string'
                ? { label: it, tipo: 'okfalla' as TipoPunto }
                : { label: it.label ?? '', tipo: (it.type as TipoPunto) || 'okfalla' })),
            };
          }).filter(s => s.items.length));
        }
      } catch { /* sin configuración: lista por defecto */ }
      return asegurarNivelCombustible(ESQUEMA_POR_DEFECTO);
    },
  });
}

/** Reduce una foto a 1400 px (JPEG) para subirla rápido desde el celular */
export async function reducirFoto(archivo: File, maximo = 1400): Promise<string> {
  const url = URL.createObjectURL(archivo);
  try {
    const img = await new Promise<HTMLImageElement>((ok, mal) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => mal(new Error('No se pudo abrir la foto.')); i.src = url; });
    const escala = Math.min(1, maximo / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * escala);
    c.height = Math.round(img.naturalHeight * escala);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.78);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Lee una evidencia: la foto se reduce; un documento PDF se guarda tal cual (hasta 8 MB) */
export async function leerEvidencia(archivo: File): Promise<string> {
  if (archivo.type === 'application/pdf') {
    if (archivo.size > 8 * 1024 * 1024) throw new Error('El documento supera 8 MB.');
    return await new Promise<string>((ok, mal) => { const l = new FileReader(); l.onload = () => ok(String(l.result)); l.onerror = () => mal(new Error('No se pudo leer el documento.')); l.readAsDataURL(archivo); });
  }
  if (!archivo.type.startsWith('image/')) throw new Error('Solo se aceptan fotos o documentos PDF.');
  return reducirFoto(archivo);
}

/** Sube una foto o documento a S3; si no se puede, lo deja en base64 (como la versión actual) */
async function subirFoto(dataUrl: string, idTemporal: string): Promise<string> {
  const mime = /^data:([^;,]+)/.exec(dataUrl)?.[1] ?? 'image/jpeg';
  const pdf = mime === 'application/pdf';
  try {
    const r = await api<{ ok?: boolean; uploadUrl?: string; finalUrl?: string }>('/mantenimiento/inspecciones/upload-url', {
      method: 'POST', body: { idInsp: idTemporal, fileName: pdf ? 'documento.pdf' : 'foto.jpg', fileType: mime },
    });
    if (!r.ok || !r.uploadUrl || !r.finalUrl) return dataUrl;
    // Sin fetch(dataUrl): la CSP (connect-src) no permite data: y el aviso llegaba al servidor
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
    const blob = new Blob([bytes], { type: mime });
    const put = await fetch(r.uploadUrl, { method: 'PUT', headers: { 'Content-Type': mime }, body: blob });
    return put.ok ? r.finalUrl : dataUrl;
  } catch {
    return dataUrl;
  }
}

export interface Cabecera { placa: string; fecha: string; km: string; cliente: string; tecnico: string; dias: string }

/** Fotos que un punto lleva al guardarse: las de la falla, o la evidencia del medidor de combustible */
function fotosDelPunto(it: { tipo: string }, r: Respuesta, motora: boolean): string[] {
  if (it.tipo === 'okfalla') return r.estado === 'FALLA' ? r.fotos : [];
  if (it.tipo === 'nivel' && motora && r.foto) return [r.foto];
  return [];
}

/**
 * Arma los puntos en el formato de detalles_json de la versión actual.
 * Todas las fotos nuevas se suben juntas (varias a la vez, directo a S3); las ya guardadas (URL) se conservan tal cual.
 */
export async function armarDetalles(esquema: Seccion[], respuestas: Record<string, Respuesta>, alSubir?: (hechas: number, total: number) => void, motora = true) {
  const idTemporal = 'Insp_' + Date.now();

  // 1) Todas las fotos nuevas de toda la inspección, sin repetir
  const pendientes: string[] = [];
  esquema.forEach((sec, s) => sec.items.forEach((it, i) => {
    if (it.tipo === 'nivel' && !motora) return;
    fotosDelPunto(it, respuestas[claveRespuesta(s, i)] ?? respuestaVacia(), motora)
      .forEach(f => { if (f && !f.startsWith('http') && !pendientes.includes(f)) pendientes.push(f); });
  }));

  // 2) Se suben en paralelo (5 a la vez); si una falla, queda en base64 como antes
  let hechas = 0;
  alSubir?.(0, pendientes.length);
  const subidas = new Map<string, string>();
  await enParalelo(pendientes, 5, async f => { subidas.set(f, await subirFoto(f, idTemporal)); alSubir?.(++hechas, pendientes.length); });

  // 3) Los puntos, con la lista completa de fotos
  const detalles: PuntoRevisado[] = [];
  for (let s = 0; s < esquema.length; s++) {
    for (let i = 0; i < esquema[s].items.length; i++) {
      const it = esquema[s].items[i];
      // El medidor de combustible no aplica a remolques ni carretas: ese punto no se guarda
      if (it.tipo === 'nivel' && !motora) continue;
      const r = respuestas[claveRespuesta(s, i)] ?? respuestaVacia();
      let estado = 'SIN DATOS', observacion = '';
      if (it.tipo === 'okfalla') {
        if (r.estado === 'OK') estado = 'OK';
        if (r.estado === 'FALLA') { estado = 'FALLA'; observacion = r.observacion.trim(); }
      } else if (it.tipo === 'percent' || it.tipo === 'nivel') {
        if (r.porcentaje !== '') estado = `${r.porcentaje}%`;
      } else if (it.tipo === 'text') {
        if (r.texto.trim()) { estado = 'REGISTRADO'; observacion = r.texto.trim(); }
      }
      const fotos = fotosDelPunto(it, r, motora).map(f => (f.startsWith('http') ? f : (subidas.get(f) ?? f)));
      detalles.push({ categoria: esquema[s].titulo, item: it.label, estado, observacion, foto: fotos[0] ?? '', fotos });
    }
  }
  return detalles;
}

export const claveRespuesta = (seccion: number, item: number) => `${seccion}_${item}`;

export async function guardarInspeccion(cab: Cabecera, detalles: PuntoRevisado[], firma: string, id = '') {
  const usuario = localStorage.getItem('fleet_user') || cab.tecnico;
  const r = await api<{ data?: string; id?: string }>('/script/guardarInspeccion', {
    method: 'POST',
    body: {
      usuario,
      form: {
        id, id_ot: '', fecha_ingreso: cab.fecha, placa: cab.placa.toUpperCase(), km_tablero: cab.km, cliente: cab.cliente,
        tecnico: cab.tecnico, dias_propuestos: cab.dias || '30', detalles_json: JSON.stringify(detalles), firma_base64: firma, usuarioAutor: usuario,
      },
    },
  });
  if (r.data !== 'Éxito' || (!r.id && !id)) throw new Error(r.data || 'No se pudo guardar la inspección');
  return r.id || id;
}

// ─── Borrador en el dispositivo (sin las fotos, que pesan) ───────────────────
const BORRADOR = 'azkell.inspeccion.borrador';
export interface Borrador { cabecera: Cabecera; respuestas: Record<string, Respuesta>; paso: number; guardado: number }

export function leerBorrador(): Borrador | null {
  try {
    const b = JSON.parse(localStorage.getItem(BORRADOR) || 'null');
    if (!b || !b.cabecera) return null;
    // Borradores de antes no traen la lista de fotos
    for (const k of Object.keys(b.respuestas ?? {})) if (!Array.isArray(b.respuestas[k].fotos)) b.respuestas[k].fotos = [];
    return b;
  } catch { return null; }
}
export function guardarBorrador(b: Omit<Borrador, 'guardado'>) {
  try {
    const sinFotos = Object.fromEntries(Object.entries(b.respuestas).map(([k, r]) => [k, { ...r, foto: '', fotos: [] }]));
    localStorage.setItem(BORRADOR, JSON.stringify({ ...b, respuestas: sinFotos, guardado: Date.now() }));
  } catch { /* sin espacio: se sigue sin borrador */ }
}
export function borrarBorrador() { try { localStorage.removeItem(BORRADOR); } catch { /* nada */ } }

export const hoyISO = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** Cabecera del formulario a partir de una inspección guardada */
export function cabeceraDesde(i: Inspeccion): Cabecera {
  const f = i.fecha;
  const fecha = f ? `${f.getFullYear()}-${String(f.getMonth() + 1).padStart(2, '0')}-${String(f.getDate()).padStart(2, '0')}` : hoyISO();
  return { placa: i.placa, fecha, km: i.km != null ? String(i.km) : '', cliente: i.cliente, tecnico: i.tecnico, dias: String(i.diasPropuestos || 30) };
}

/**
 * Respuestas del formulario a partir de los puntos guardados: cada punto se busca por sistema y por nombre del ítem.
 * Las fotos ya guardadas quedan como URL de S3 (se conservan al guardar).
 */
export function respuestasDesde(i: Inspeccion, esquema: Seccion[]): Record<string, Respuesta> {
  const out: Record<string, Respuesta> = {};
  esquema.forEach((s, si) => s.items.forEach((it, ii) => {
    const p = i.puntos.find(x => x.categoria === s.titulo && x.item === it.label);
    if (!p) return;
    const r = respuestaVacia();
    if (it.tipo === 'okfalla') {
      if (p.estado === 'OK') r.estado = 'OK';
      if (p.estado === 'FALLA') { r.estado = 'FALLA'; r.observacion = p.observacion ?? ''; r.fotos = fotosDe(p); }
    } else if (it.tipo === 'percent' || it.tipo === 'nivel') {
      const m = /^(\d+)%$/.exec(p.estado ?? '');
      if (m) r.porcentaje = m[1];
      if (it.tipo === 'nivel') r.foto = p.foto ?? '';
    } else if (p.estado === 'REGISTRADO') {
      r.texto = p.observacion ?? '';
    }
    out[claveRespuesta(si, ii)] = r;
  }));
  return out;
}

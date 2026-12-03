import { api } from '../../core/api/client';
import { MODULOS_PERMISO, type ModuloPermiso } from './permisosCatalogo';

// Lógica compartida de Roles: lectura y armado de permisos_json, plantillas de nivel y asignación de miembros.
// Formato del servidor: permisos_json con {modulo: {l, c, e, d, a}}; es_admin da acceso a todo.

export interface RolFila {
  id: number;
  nombre: string;
  color?: string | null;
  es_admin?: number | boolean;
  orden?: number | null;
  permisos_json?: string | null;
  miembros?: number;
}

/** Lo que se necesita de un usuario para mostrarlo y moverlo de rol */
export interface UsuarioRol {
  idUsuario?: string;
  id?: string | number;
  nombre?: string;
  correo?: string;
  email?: string;
  cargo?: string;
  dni?: string;
  estado?: string;
  rol?: string;
  rol_id?: number | string | null;
  rol_color?: string | null;
  [key: string]: unknown;
}

export type Accion = 'l' | 'c' | 'e' | 'd' | 'a';
export type Marcas = Partial<Record<Accion, boolean>>;
export const ETIQUETA_ACCION: Record<Accion, string> = { l: 'Ver', c: 'Crear', e: 'Editar', d: 'Eliminar', a: 'Aprobar' };

export const accionesDe = (mod: ModuloPermiso): Accion[] =>
  (mod.lcad ? (mod.aprobar ? ['l', 'c', 'e', 'd', 'a'] : ['l', 'c', 'e', 'd']) : ['l']);

export function leerPermisos(json: string | null | undefined): Record<string, Marcas> {
  try {
    const p = JSON.parse(json || '{}');
    if (!p || typeof p !== 'object') return {};
    const salida: Record<string, Marcas> = {};
    for (const [k, v] of Object.entries(p as Record<string, Record<string, unknown>>)) {
      if (!v || typeof v !== 'object') continue;
      salida[k] = Object.fromEntries(Object.entries(v).map(([a, x]) => [a, x === 1 || x === true || x === '1'])) as Marcas;
    }
    return salida;
  } catch { return {}; }
}

export interface Borrador { nombre: string; color: string; esAdmin: boolean; marcas: Record<string, Marcas> }

/** Solo lleva los módulos del catálogo; los que no tienen crear/editar/eliminar guardan solo "l" */
export function armarPermisos(b: Pick<Borrador, 'esAdmin' | 'marcas'>): string {
  if (b.esAdmin) return '{}';
  const salida: Record<string, Record<string, number>> = {};
  MODULOS_PERMISO.forEach(mod => {
    const m = b.marcas[mod.key] ?? {};
    salida[mod.key] = mod.lcad
      ? { l: m.l ? 1 : 0, c: m.c ? 1 : 0, e: m.e ? 1 : 0, d: m.d ? 1 : 0, ...(mod.aprobar ? { a: m.a ? 1 : 0 } : {}) }
      : { l: m.l ? 1 : 0 };
  });
  return JSON.stringify(salida);
}

export const modulosConAcceso = (marcas: Record<string, Marcas>) => MODULOS_PERMISO.filter(m => marcas[m.key]?.l).length;

export const plural = (n: number, uno: string, muchos: string) => `${n} ${n === 1 ? uno : muchos}`;

export const etiquetaGrupo = (g: string) => g.charAt(0) + g.slice(1).toLowerCase();

// ─── Plantillas de nivel (paso 2 del asistente y "Empieza con una plantilla") ───

export type NivelRol = 'consulta' | 'operador' | 'supervisor' | 'admin';

export interface NivelInfo {
  id: NivelRol;
  nombre: string;
  resumen: string;
  previo?: string;
  incluye: string[];
  color: string;
}

export const NIVELES_ROL: NivelInfo[] = [
  { id: 'consulta', nombre: 'Consulta', color: '#5865F2',
    resumen: 'Solo mira. Ideal para quien revisa información sin cambiar nada.',
    incluye: ['Ve todos los módulos', 'No crea, edita ni elimina'] },
  { id: 'operador', nombre: 'Operador', color: '#23A55A',
    resumen: 'Trabaja en el día a día y registra información nueva.',
    previo: 'Todo lo de Consulta, y:',
    incluye: ['Crea registros en todos los módulos'] },
  { id: 'supervisor', nombre: 'Supervisor', color: '#F0B232',
    resumen: 'Revisa y corrige el trabajo del equipo.',
    previo: 'Todo lo del Operador, y:',
    incluye: ['Edita registros', 'Elimina registros', 'Aprueba O/C, solicitudes y caja'] },
  { id: 'admin', nombre: 'Administrador', color: '#F23F43',
    resumen: 'Personas de confianza que te ayudan a dirigir el sistema.',
    previo: 'Todo lo del Supervisor, y:',
    incluye: ['Gestiona usuarios y roles', 'Cambia la configuración', 'Prácticamente cualquier cosa'] },
];

const ACCIONES_NIVEL: Record<Exclude<NivelRol, 'admin'>, Accion[]> = {
  consulta: ['l'],
  operador: ['l', 'c'],
  supervisor: ['l', 'c', 'e', 'd', 'a'],
};

/** Permisos que da una plantilla (el administrador no lleva casillas: es_admin) */
export function aplicarNivel(nivel: NivelRol): Pick<Borrador, 'esAdmin' | 'marcas'> {
  if (nivel === 'admin') return { esAdmin: true, marcas: {} };
  const permitidas = ACCIONES_NIVEL[nivel];
  const marcas: Record<string, Marcas> = {};
  MODULOS_PERMISO.forEach(mod => {
    marcas[mod.key] = Object.fromEntries(accionesDe(mod).filter(a => permitidas.includes(a)).map(a => [a, true])) as Marcas;
  });
  return { esAdmin: false, marcas };
}

// ─── Usuarios ───

export const idDeUsuario = (u: UsuarioRol) => String(u.idUsuario ?? u.id ?? '');
export const nombreDeUsuario = (u: UsuarioRol) => String(u.nombre || u.correo || u.email || 'Sin nombre');
export const usuarioActivo = (u: UsuarioRol) => String(u.estado ?? 'Activo').toLowerCase() === 'activo';

export function iniciales(nombre: string): string {
  const partes = nombre.trim().split(/\s+/).filter(Boolean);
  const texto = (partes[0]?.[0] ?? '') + (partes.length > 1 ? partes[1][0] : '');
  return texto.toUpperCase() || '?';
}

/**
 * Pasa a cada persona al rol indicado. Cada usuario tiene un solo rol, así que deja el que tenía.
 * Se envían los mismos datos de la ficha (el servidor los valida igual que al editar).
 */
export async function asignarRol(usuarios: UsuarioRol[], rolId: number): Promise<{ ok: number; fallos: string[] }> {
  let ok = 0;
  const fallos: string[] = [];
  for (const u of usuarios) {
    try {
      await api(`/usuarios-v2/${idDeUsuario(u)}`, {
        method: 'PUT',
        body: {
          nombre: String(u.nombre ?? ''),
          cargo: String(u.cargo ?? ''),
          correo: String(u.correo ?? u.email ?? ''),
          dni: String(u.dni ?? ''),
          estado: String(u.estado ?? 'Activo'),
          rol_id: rolId,
        },
      });
      ok++;
    } catch {
      fallos.push(nombreDeUsuario(u));
    }
  }
  return { ok, fallos };
}

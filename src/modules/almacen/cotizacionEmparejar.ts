import type { ArticuloInv } from './api';

/**
 * Empareja las filas de una cotización leída con IA con los artículos de nuestro almacén.
 * 1) Por código o N° de parte (LF9009, P550881…), en nuestros códigos o dentro de nuestro nombre.
 * 2) Por nombre, solo si se parece mucho. Si se parece a medias, queda como sugerencia para confirmar con un toque.
 * Lo que no coincide se carga igual (nombre, cantidad y precio) y se vincula escaneando nuestro código.
 */

export type Emparejado =
  | { tipo: 'memoria' | 'codigo' | 'nombre'; articulo: ArticuloInv }
  | { tipo: 'sugerido'; articulo: ArticuloInv }
  | { tipo: 'ninguno' };

const normal = (s: string | null | undefined) =>
  String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase();
/** Código sin espacios, guiones ni puntos: «LF-9009» = «LF 9009» = «LF9009» */
const compacto = (s: string | null | undefined) => normal(s).replace(/[^A-Z0-9]/g, '');

/**
 * ¿Parece un número de parte? Tiene letras y números, o 5+ dígitos, y no es una medida
 * (1/2, 3/8, M16, #100, 24V, 12MM, 295/80R22.5…), que se repiten entre artículos distintos.
 */
export function pareceNumeroDeParte(s: string | null | undefined): boolean {
  const t = normal(s).trim();
  if (!t || /[/#]/.test(t)) return false;
  const c = compacto(t);
  if (c.length < 4 || c.length > 25) return false;
  if (/^M\d{1,2}$|^\d+(MM|CM|V|W|A|HP|PSI|LTS?|GL|GLN|KG|AH)$/.test(c)) return false;
  if (/^\d+R\d+/.test(c)) return false;
  // Grados de aceite (15W40, SAE 80W90) y voltajes o amperajes compuestos (12V100AH) se repiten entre marcas
  if (/^(SAE)?\d{1,2}W\d{2}$/.test(c) || /^\d+V\d+AH$/.test(c)) return false;
  const letras = /[A-Z]/.test(c);
  const digitos = (c.match(/\d/g) ?? []).length;
  return (letras && digitos >= 2) || (!letras && digitos >= 5);
}

const VACIAS = new Set(['DE', 'LA', 'EL', 'LOS', 'LAS', 'PARA', 'CON', 'SIN', 'Y', 'EN', 'POR', 'DEL', 'AL', 'UND', 'UNID', 'UNIDAD', 'X', 'NRO', 'N', 'COD', 'CODIGO', 'MARCA', 'MOD', 'MODELO']);
function palabras(s: string): string[] {
  return normal(s).replace(/[^A-Z0-9]+/g, ' ').split(' ').filter(p => p.length >= 2 && !VACIAS.has(p));
}

/** Parecido de nombres (Dice sobre palabras): 1 = mismas palabras */
function parecido(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b);
  const comunes = new Set(a.filter(p => sb.has(p))).size;
  return (2 * comunes) / (new Set(a).size + sb.size);
}

interface Indice {
  porCodigo: Map<string, ArticuloInv[]>;
  conPalabras: Array<{ art: ArticuloInv; palabras: string[] }>;
}

/** Índice de nuestros artículos: códigos (propios y los que aparecen en el nombre) y palabras del nombre */
export function indexar(articulos: ArticuloInv[]): Indice {
  const porCodigo = new Map<string, ArticuloInv[]>();
  const agregar = (codigo: string, art: ArticuloInv) => {
    const lista = porCodigo.get(codigo);
    if (!lista) porCodigo.set(codigo, [art]);
    else if (!lista.includes(art)) lista.push(art);
  };
  const conPalabras: Indice['conPalabras'] = [];
  for (const art of articulos) {
    for (const c of [art.codigo_articulo, art.codigo_barras, art.codigo_item, art.id]) {
      if (pareceNumeroDeParte(c)) agregar(compacto(c), art);
    }
    const nombre = `${art.descripcion || art.articulo || ''} ${art.marca ?? ''}`;
    for (const p of normal(nombre).split(/[\s,;()]+/)) {
      if (pareceNumeroDeParte(p)) agregar(compacto(p), art);
    }
    conPalabras.push({ art, palabras: palabras(nombre) });
  }
  return { porCodigo, conPalabras };
}

/**
 * Clave con la que se recuerda una fila del proveedor: su N° de parte compacto («C:LF9009»)
 * o, si no tiene, las palabras de su descripción («T:FILTRO ACEITE MOTOR»).
 */
export function claveDe(fila: { codigo: string | null; descripcion: string | null }): string | null {
  if (pareceNumeroDeParte(fila.codigo)) return `C:${compacto(fila.codigo)}`;
  const p = palabras(fila.descripcion ?? '');
  return p.length ? `T:${p.join(' ')}`.slice(0, 160) : null;
}

/** Busca nuestro artículo para una fila de la cotización. memoria: lo ya vinculado antes con este proveedor (clave → artículo). */
export function emparejar(fila: { codigo: string | null; descripcion: string | null; marca: string | null }, indice: Indice, memoria?: Map<string, ArticuloInv>): Emparejado {
  // 0) Lo que ya se vinculó antes con este proveedor manda
  const clave = claveDe(fila);
  const recordado = clave ? memoria?.get(clave) : undefined;
  if (recordado) return { tipo: 'memoria', articulo: recordado };
  // 1) Código: el de la fila y los que vengan dentro de su descripción. Si el código lo tienen varios artículos, se desempata por nombre.
  const codigos = [fila.codigo, ...normal(fila.descripcion).split(/[\s,;()]+/)].filter(pareceNumeroDeParte).map(compacto);
  const palabrasFila = palabras(`${fila.descripcion ?? ''} ${fila.marca ?? ''}`);
  for (const c of codigos) {
    const candidatos = indice.porCodigo.get(c);
    if (!candidatos?.length) continue;
    if (candidatos.length === 1) return { tipo: 'codigo', articulo: candidatos[0] };
    const mejor = candidatos
      .map(art => ({ art, p: parecido(palabrasFila, palabras(`${art.descripcion || art.articulo || ''} ${art.marca ?? ''}`)) }))
      .sort((a, b) => b.p - a.p);
    // Duplicados de un mismo código: se sugiere el más parecido y la persona confirma
    return { tipo: 'sugerido', articulo: mejor[0].art };
  }
  // 2) Nombre
  if (palabrasFila.length < 2) return { tipo: 'ninguno' };
  let mejor: { art: ArticuloInv; p: number } | null = null;
  let segundo = 0;
  for (const { art, palabras: pa } of indice.conPalabras) {
    const p = parecido(palabrasFila, pa);
    if (!mejor || p > mejor.p) { segundo = mejor?.p ?? 0; mejor = { art, p }; }
    else if (p > segundo) segundo = p;
  }
  if (!mejor) return { tipo: 'ninguno' };
  if (mejor.p >= 0.85 && mejor.p - segundo >= 0.1) return { tipo: 'nombre', articulo: mejor.art };
  if (mejor.p >= 0.5 && mejor.p - segundo >= 0.05) return { tipo: 'sugerido', articulo: mejor.art };
  return { tipo: 'ninguno' };
}

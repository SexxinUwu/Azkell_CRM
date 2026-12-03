import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueries, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, CalendarClock, Camera, Check, CheckCheck, ClipboardList, Clock3, FileText, Layers, MapPin, MessageSquareText, PackageCheck, ScanLine, Send, Trash2, UserRound, Warehouse, Wrench, X } from 'lucide-react';
import { BotonTip } from '../../core/ui/BotonTip';
import { FilePdf, Pencil } from '../../core/ui/IconosArchivo';
import { Sheet } from '../../core/ui/Sheet';
import { Button } from '../../core/ui/Button';
import { Badge } from '../../core/ui/Display';
import { LicensePlate } from '../../core/ui/LicensePlate';
import { api } from '../../core/api/client';
import { haptic } from '../../core/lib/haptics';
import { formatFechaHoraPe, formatSoles } from '../../core/lib/format';
import { ETIQUETA_DESTINO, asociarCodigoBarras, estadoSalida, type ArticuloInv, type ItemSalida, type LoteInv, type SalidaInv } from './api';
import { duracion, tonoEspera } from './ControlSalidasSheet';
import { EscanerContinuo } from './EscanerContinuo';
import { separarLote } from './codigosLote';
import { pitido } from './pitido';
import { usePistola } from './usePistola';
import { SelectorLlantas, useLlantasDeArticulos } from './SelectorLlantas';
import { TicketOrden, type AvisoTicket, type DatosTicket } from './TicketOrden';
import { useAuth } from '../../core/auth/AuthProvider';
import { DESKTOP_QUERY, useMediaQuery } from '../../core/lib/useMediaQuery';
import './salidaDetalle.css';

// Hoja de despacho de una salida. Arriba los datos de la orden; abajo los artículos numerados, cada uno con su CONFORMIDAD:
// se confirma escaneando el QR del artículo (o de su lote) o marcándolo a mano. Se despacha lo que tiene conformidad,
// y cada línea sale del lote que se escaneó (o del más antiguo) con el costo real de ese lote.

/** Artículo del inventario de un ítem de la salida (por código, o por descripción como el clásico) */
function articuloDeItem(it: ItemSalida, inventario: ArticuloInv[]): ArticuloInv | undefined {
  return inventario.find(x =>
    (!!it.inventario_id && x.id === it.inventario_id)
    || (!!it.descripcion && x.descripcion === it.descripcion)
    || (!!it.descripcion && !!x.id && it.descripcion.startsWith(x.id)));
}

/** "juan.perez@azkell.com" → "Juan perez" (como el clásico) */
export function nombreSolicitante(v: string | null | undefined): string {
  const s = (v ?? '').trim();
  if (!s) return '—';
  if (!s.includes('@')) return s;
  const u = s.split('@')[0].replace(/[._-]/g, ' ');
  return u.charAt(0).toUpperCase() + u.slice(1);
}

/** Salidas grandes o caras: se entregan escaneando (sin «Entregar todo» ni «Marcar todo»). El servidor valida lo mismo */
const LIMITE_LINEAS = 5;
const LIMITE_MONTO = 500;

const cantidad = (n: number) => n.toLocaleString('es-PE', { maximumFractionDigits: 3 });
const EPS = 1e-9;

/** De qué lotes saldría una cantidad por PEPS (el más antiguo primero) y cuánto costaría */
function pepsEstimado(lotes: LoteInv[], cant: number, usado: Record<number, number> = {}) {
  let resto = cant;
  const partes: Array<{ numero: number; cantidad: number; costo: number }> = [];
  for (const l of [...lotes].sort((a, b) => a.numero - b.numero)) {
    if (resto <= EPS) break;
    const saldo = l.saldo - (usado[l.numero] || 0);
    if (saldo <= EPS) continue;
    const toma = Math.min(saldo, resto);
    partes.push({ numero: l.numero, cantidad: toma, costo: l.costo_unitario });
    resto -= toma;
  }
  return { partes, faltante: resto > EPS ? resto : 0 };
}

/** Lo que se despacha: ítems con entrega, lotes escaneados, cantidades parciales y códigos de fuego */
export interface SeleccionDespacho { id: number; itemIds: number[]; lotes?: Record<string, Array<{ numero: number; cantidad: number }>>; cantidades?: Record<string, number>; llantas?: Record<string, string[]>;
  /** Cómo se verificó lo entregado (queda en la auditoría firmada): escaneo, a_mano (círculos) o sin_escanear (Entregar todo) */
  verificacion?: 'escaneo' | 'a_mano' | 'sin_escanear' }

function esTactil() { try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; } }

/** Lo confirmado en una línea: unidades y, si se escaneó etiqueta de lote, de qué lote */
interface Conf { recogido: number; lotes: Record<number, number> }

export function SalidaDetalle({ open, onClose, salida, inventario, puedeEditar, puedeEliminar, onDespachar, onPdf, onVistaPrevia, onEditar, onAnular }: {
  open: boolean;
  onClose: () => void;
  salida: SalidaInv;
  inventario: ArticuloInv[];
  puedeEditar: boolean;
  puedeEliminar: boolean;
  /** Despacha lo elegido; el detalle muestra el ticket y espera: true si salió bien */
  onDespachar: (sel: SeleccionDespacho) => Promise<boolean>;
  onPdf: () => void;
  onVistaPrevia: () => void;
  onEditar: () => void;
  onAnular: () => void;
  onEliminar?: () => void;
}) {
  const estado = estadoSalida(salida);
  const pendiente = estado === 'Pendiente';
  const items = salida.items ?? [];

  // Lotes de cada artículo (misma consulta que usa la ficha del artículo)
  const idsArt = useMemo(() => [...new Set(items.map(i => i.inventario_id).filter((x): x is string => !!x && !/^SERV/i.test(x)))], [items]);
  const consultas = useQueries({
    queries: idsArt.map(id => ({
      queryKey: ['almacen', 'lotes', id, false],
      enabled: open && pendiente,
      staleTime: 15_000,
      queryFn: () => api<{ lotes: LoteInv[]; agotados: number }>(`/almacen/inventario/${encodeURIComponent(id)}/lotes`),
    })),
  });
  const lotesDe = useMemo(() => { const m = new Map<string, LoteInv[]>(); idsArt.forEach((id, i) => { const d = consultas[i]?.data; if (d) m.set(id, d.lotes); }); return m; }, [idsArt, consultas]);

  // Llantas: cada una se entrega por su código de fuego (los que se eligen aquí quedan ligados a la OT y a la placa)
  const llantasDe = useLlantasDeArticulos(idsArt, open && pendiente);
  const [llantas, setLlantas] = useState<Record<number, string[]>>({});

  // Conformidad de cada línea
  const [conf, setConf] = useState<Record<number, Conf>>({});
  const [camara, setCamara] = useState(false);
  const [lineaActiva, setLineaActiva] = useState<number | null>(null);
  const [manual, setManual] = useState('');
  const [aviso, setAviso] = useState<{ ok: boolean; texto: string; warn?: boolean } | null>(null);
  const entrada = useRef<HTMLInputElement>(null);
  /** Artículo recién escaneado esperando que se escriba la cantidad (como en caja: se escanea una vez y se teclea cuántos) */
  const [pregunta, setPregunta] = useState<{ idx: number; lote: number | null; valor: string } | null>(null);
  /** Código leído que no es de ningún artículo: se pregunta a cuál de la salida pertenece para guardarlo */
  const [desconocido, setDesconocido] = useState<{ codigo: string; texto: string } | null>(null);
  const [extras, setExtras] = useState<Record<string, string>>({});
  const [reintentar, setReintentar] = useState<string | null>(null);
  const qc = useQueryClient();
  // Lo que identifica el contenido de la salida: si cambia (la editaron) mientras se escanea, la conformidad ya no sirve
  const firma = items.map(i => `${i.id}:${i.cantidad}`).join('|');
  const claveGuardado = `fleet_despacho_${salida.id}`;
  useEffect(() => {
    if (!open) return;
    let previo: Record<number, Conf> = {};
    // La conformidad se guarda en el teléfono: si se cierra la pantalla o se cae el internet, se retoma donde quedó
    try {
      const raw = localStorage.getItem(claveGuardado);
      if (raw) { const d = JSON.parse(raw); if (d && d.firma === firma) previo = d.conf ?? {}; else localStorage.removeItem(claveGuardado); }
    } catch { /* sin almacenamiento: se empieza de cero */ }
    setLlantas({}); setConf(previo); setAMano({}); setCamara(false); setLineaActiva(null); setAviso(null); setManual(''); setPregunta(null); setDesconocido(null);
  }, [open, salida.id]);
  useEffect(() => {
    if (!open) return;
    try {
      if (!pendiente || Object.keys(conf).length === 0) localStorage.removeItem(claveGuardado);
      else localStorage.setItem(claveGuardado, JSON.stringify({ firma, conf }));
    } catch { /* nada */ }
  }, [conf, open, pendiente]);
  const firmaPrevia = useRef({ id: salida.id, firma });
  useEffect(() => {
    const p = firmaPrevia.current;
    if (open && p.id === salida.id && p.firma !== firma) { setConf({}); setPregunta(null); setAviso({ ok: false, texto: 'La salida cambió mientras se escaneaba: se reinició la conformidad.' }); }
    firmaPrevia.current = { id: salida.id, firma };
  }, [firma, salida.id]);
  // Al cerrar el cuadro de cantidad o de código nuevo, el cursor vuelve al campo para seguir con la pistola
  const bloqueado = !!pregunta || !!desconocido;
  const bloqueadoAntes = useRef(false);
  useEffect(() => {
    if (bloqueadoAntes.current && !bloqueado && !camara) entrada.current?.focus();
    bloqueadoAntes.current = bloqueado;
  }, [bloqueado, camara]);
  // Pistola láser: lo que se teclea sin campo activo va al campo de código
  usePistola(open && pendiente && puedeEditar, entrada);
  /** Cantidad automática: cada lectura confirma de una vez lo solicitado (para pistolear varios artículos seguidos sin cuadro intermedio) */
  const [auto, setAuto] = useState(() => { try { return localStorage.getItem('fleet_despacho_auto') === '1'; } catch { return false; } });
  const cambiarAuto = (v: boolean) => { setAuto(v); try { localStorage.setItem('fleet_despacho_auto', v ? '1' : '0'); } catch { /* nada */ } };

  const filas = useMemo(() => items.map((it, idx) => {
    const art = articuloDeItem(it, inventario);
    const cant = Number(it.cantidad) || 0;
    const cu = Number(it.costo_unitario) || 0;
    const stock = art ? Number(art.stock_actual) : null;
    const lotes = it.inventario_id ? lotesDe.get(it.inventario_id) : undefined;
    const imp = Number(it.importe) || cant * cu;
    // En una llanta, lo confirmado son los códigos de fuego elegidos (no se escanea por cantidad)
    const datosLl = it.inventario_id ? llantasDe.get(it.inventario_id) : undefined;
    const esLlanta = !!datosLl?.es_llanta;
    const sel = llantas[idx] ?? [];
    const c = esLlanta ? { recogido: sel.length, lotes: {} } : (conf[idx] ?? { recogido: 0, lotes: {} });
    const completa = cant > 0 && c.recogido >= cant - EPS;
    return { it, idx, art, cant, cu, imp, stock, alcanza: stock === null || stock >= cant, lotes, ubic: [art?.ubicacion, art?.anaquel].filter(Boolean).join(' · '), c, completa, esLlanta, datosLl, sel };
  }), [items, inventario, lotesDe, conf, llantasDe, llantas]);

  const totalCant = filas.reduce((a, f) => a + f.cant, 0);
  const totalImp = filas.reduce((a, f) => a + f.imp, 0);
  const montoFinal = Number(salida.total_pen) > 0 ? Number(salida.total_pen) : totalImp;
  // Con entrega = lo que se despacha: líneas completas y líneas parciales (se entrega lo confirmado; el resto queda pendiente)
  const conformes = filas.filter(f => f.c.recogido > EPS && f.it.id != null);
  const todoCompleto = conformes.length === items.length && conformes.every(f => f.completa);
  const hechasUnid = filas.reduce((a, f) => a + Math.min(f.c.recogido, f.cant), 0);

  /** Costo estimado de una línea: lo escaneado sale de su lote; el resto, del más antiguo con saldo */
  const costoLinea = (f: (typeof filas)[number]) => {
    if (!f.lotes || !f.lotes.length) return null;
    const partes: Array<{ numero: number; cantidad: number; costo: number }> = [];
    let tomado = 0;
    for (const [n, cant] of Object.entries(f.c.lotes)) {
      const l = f.lotes.find(x => x.numero === Number(n));
      if (l && cant > 0) { partes.push({ numero: l.numero, cantidad: cant, costo: l.costo_unitario }); tomado += cant; }
    }
    const resto = Math.max(0, (f.c.recogido > EPS ? Math.min(f.c.recogido, f.cant) : f.cant) - tomado);
    const extra = pepsEstimado(f.lotes, resto, Object.fromEntries(partes.map(p => [p.numero, p.cantidad])));
    const todas = [...partes, ...extra.partes];
    return { partes: todas, faltante: extra.faltante, importe: todas.reduce((s, p) => s + p.cantidad * p.costo, 0) + extra.faltante * f.cu };
  };
  const estimados = filas.map(costoLinea);
  const conLotes = filas.filter(f => f.it.inventario_id && !/^SERV/i.test(f.it.inventario_id));
  const costoLotes = pendiente && conLotes.length > 0 && conLotes.every(f => f.lotes) ? filas.reduce((s, f, i) => s + (estimados[i]?.importe ?? f.imp), 0) : null;

  // ── Conformidad ───────────────────────────────────────────────────────────
  /** Líneas confirmadas tocando el círculo (sin escanear): se informa en la auditoría */
  const [aMano, setAMano] = useState<Record<number, true>>({});
  const marcar = (idx: number) => { setAMano(p => ({ ...p, [idx]: true })); setConf(prev => {
    const f = filas[idx];
    if (f.esLlanta) return prev; // las llantas se confirman eligiendo sus códigos de fuego
    const ya = (prev[idx]?.recogido ?? 0) >= f.cant - EPS;
    return { ...prev, [idx]: ya ? { recogido: 0, lotes: {} } : { recogido: f.cant, lotes: prev[idx]?.lotes ?? {} } };
  }); };
  const todoConforme = () => {
    haptic('selection');
    setAMano(Object.fromEntries(filas.map(f => [f.idx, true as const])));
    setConf(Object.fromEntries(filas.filter(f => f.it.id != null && f.alcanza && !f.esLlanta).map(f => [f.idx, { recogido: f.cant, lotes: conf[f.idx]?.lotes ?? {} }])));
  };

  /** Un código leído (cámara, pistola o escrito): «INV-0212» confirma 1 unidad, «INV-0212-L2» la toma del lote 2, «5*INV-0212» confirma 5 */
  function leer(texto: string) {
    const m = /^\s*(\d+(?:[.,]\d+)?)\s*[*xX]\s*(\S.*)$/.exec(texto);
    const cuantas = m ? Math.max(1, parseFloat(m[1].replace(',', '.')) || 1) : 1;
    const { codigo: cod, lote } = separarLote((m ? m[2] : texto).trim());
    const codigo = cod.trim().toUpperCase();
    if (!codigo) return;
    if (pregunta || desconocido) return; // hay algo por confirmar: se ignora la lectura
    // Un código de fuego escaneado elige esa llanta en la línea que la pide
    for (const f of filas) {
      const ll = f.datosLl?.llantas.find(l => l.codigo.toUpperCase() === codigo);
      if (!ll) continue;
      if (f.sel.some(x => x.toUpperCase() === codigo)) { pitido(false); haptic('warning'); setAviso({ ok: false, texto: `${ll.codigo} ya está elegida.` }); return; }
      if (f.sel.length >= f.cant) { pitido(false); haptic('warning'); setAviso({ ok: false, texto: `La línea ${f.idx + 1} ya tiene sus ${cantidad(f.cant)} códigos.` }); return; }
      pitido(true); haptic('success'); setLlantas(p => ({ ...p, [f.idx]: [...(p[f.idx] ?? []), ll.codigo] })); setAviso({ ok: true, texto: `${ll.codigo} · línea ${f.idx + 1}` });
      return;
    }
    const idExtra = extras[codigo];
    const art = inventario.find(a => [a.id, a.codigo_barras, a.codigo_articulo].some(c => String(c ?? '').trim().toUpperCase() === codigo)) ?? (idExtra ? inventario.find(a => a.id === idExtra) : undefined);
    const idArt = (art?.id ?? idExtra ?? codigo).toUpperCase();
    const delArticulo = filas.filter(f => String(f.it.inventario_id ?? '').toUpperCase() === idArt);
    const error = (t: string) => { pitido(false); haptic('warning'); setAviso({ ok: false, texto: t }); };
    if (!delArticulo.length && !art && !idExtra) { pitido(false); haptic('warning'); setAviso(null); setDesconocido({ codigo, texto }); return; }
    if (!delArticulo.length) return error(art ? `${art.descripcion || art.articulo} no está en esta salida.` : `El código ${cod} no es de ningún artículo.`);
    // Si se escaneó desde la línea de un artículo, el código tiene que ser de ese artículo
    if (lineaActiva != null && filas[lineaActiva] && !delArticulo.some(f => f.idx === lineaActiva)) return error(`Ese código no es de «${filas[lineaActiva].it.descripcion || filas[lineaActiva].it.inventario_id}».`);
    const destino = lineaActiva != null && filas[lineaActiva] ? filas[lineaActiva] : delArticulo.find(f => !f.completa);
    if (!destino) return error(`${delArticulo[0].it.descripcion || idArt} ya tiene conformidad.`);
    if (destino.esLlanta) return error('Las llantas se entregan por código de fuego: escanea el código de la llanta o elígelo en su línea.');
    if (destino.completa) return error('Esa línea ya tiene conformidad.');
    // Lo máximo que se puede confirmar en la línea: lo pedido, o lo que hay en el sistema si es menos
    const falta = Math.min(destino.cant, destino.stock ?? Infinity) - destino.c.recogido;
    if (falta <= EPS) return error(`${destino.it.descripcion || idArt}: no hay más unidades disponibles en el sistema (stock ${cantidad(destino.stock ?? 0)}).`);
    if (!m && !auto && falta > 1 + EPS) {
      pitido(true); haptic('selection');
      setPregunta({ idx: destino.idx, lote, valor: String(falta) });
      setAviso(null);
      return;
    }
    aplicar(destino.idx, lote, Math.min(cuantas, falta));
  }

  /** Suma unidades confirmadas a una línea (y a su lote si se escaneó etiqueta de lote) */
  function aplicar(idx: number, lote: number | null, toma: number): boolean {
    const destino = filas[idx];
    if (!destino) return false;
    const error = (t: string) => { pitido(false); haptic('warning'); setAviso({ ok: false, texto: t }); return false; };
    if (!(toma > 0)) return error('Escribe una cantidad mayor que cero.');
    const falta = Math.min(destino.cant, destino.stock ?? Infinity) - destino.c.recogido;
    if (toma > falta + EPS) return error(falta < destino.cant - destino.c.recogido - EPS ? `Solo hay ${cantidad(Math.max(0, falta))} más en el sistema.` : `Solo faltan ${cantidad(falta)} de este artículo.`);
    if (lote != null) {
      const l = destino.lotes?.find(x => x.numero === lote);
      const usado = filas.filter(f => f.it.inventario_id === destino.it.inventario_id).reduce((s, f) => s + (f.c.lotes[lote] || 0), 0);
      if (!l || l.saldo <= EPS) return error(`El lote ${lote} está agotado: no se puede usar.`);
      if (usado + toma > l.saldo + EPS) return error(`El lote ${lote} solo tiene ${cantidad(Math.max(0, l.saldo - usado))} unidades disponibles.`);
    }
    pitido(true); haptic('success');
    setConf(prev => {
      const c = prev[idx] ?? { recogido: 0, lotes: {} };
      return { ...prev, [idx]: { recogido: c.recogido + toma, lotes: lote != null ? { ...c.lotes, [lote]: (c.lotes[lote] || 0) + toma } : c.lotes } };
    });
    // PEPS: si se toma un lote más nuevo habiendo uno más antiguo con saldo, se acepta pero se avisa
    const masAntiguo = lote != null ? [...(destino.lotes ?? [])].filter(l => l.saldo > EPS).sort((a, b) => a.numero - b.numero)[0] : undefined;
    const noPeps = lote != null && !!masAntiguo && masAntiguo.numero < lote;
    setAviso({ ok: true, warn: noPeps, texto: `${destino.it.descripcion || destino.it.inventario_id}${lote != null ? ` · Lote ${lote}` : ''} · ${cantidad(destino.c.recogido + toma)} de ${cantidad(destino.cant)}${noPeps && masAntiguo ? ` · Ojo: el lote ${masAntiguo.numero} es más antiguo y aún tiene saldo (sale primero lo más antiguo)` : ''}` });
    return true;
  }

  async function asociar(f: (typeof filas)[number]) {
    if (!desconocido || !f.it.inventario_id) return;
    try {
      await asociarCodigoBarras(f.it.inventario_id, desconocido.codigo);
      setExtras(p => ({ ...p, [desconocido.codigo]: f.it.inventario_id as string }));
      void qc.invalidateQueries({ queryKey: ['almacen'] });
      const t = desconocido.texto;
      setDesconocido(null);
      setReintentar(t);
    } catch (err) { setAviso({ ok: false, texto: err instanceof Error ? err.message : 'No se pudo guardar el código.' }); setDesconocido(null); }
  }
  useEffect(() => {
    if (reintentar && !desconocido) { const t = reintentar; setReintentar(null); leer(t); }
  }, [reintentar, extras]);

  // ── Despacho: un ticket como el de compras (deslizar en teléfono, recibo en web) ──
  const { user } = useAuth();
  const esEscritorio = useMediaQuery(DESKTOP_QUERY);
  const [ticket, setTicket] = useState<{ sel: SeleccionDespacho; datos: DatosTicket; avisos: AvisoTicket[] } | null>(null);
  const [generando, setGenerando] = useState(false);
  const [generada, setGenerada] = useState(false);
  /** Lo que sale con «Entregar todo» sin escanear: lo que tiene stock (las llantas, solo con sus códigos elegidos) */
  const entregables = filas.filter(f => f.it.id != null && f.alcanza && (!f.esLlanta || f.completa));
  const exigeEscaneo = items.length > LIMITE_LINEAS || totalImp > LIMITE_MONTO;
  function pedirEscaneo() {
    pitido(false); haptic('warning');
    setAviso({ ok: false, warn: true, texto: `Salida grande (${items.length > LIMITE_LINEAS ? `${items.length} artículos` : formatSoles(totalImp)}): escanea cada artículo. Si uno no tiene etiqueta, toca su círculo.` });
    entrada.current?.focus();
  }

  /** Arma el ticket. `directa`: entrega de todo lo pedido sin escanear */
  function prepararDespacho(lista: typeof filas, directa = false) {
    if (!lista.length) return;
    haptic('selection');
    const recogido = (f: (typeof filas)[number]) => (directa ? f.cant : Math.min(f.c.recogido, f.cant));
    const lotes: Record<string, Array<{ numero: number; cantidad: number }>> = {};
    for (const f of lista) {
      const ls = Object.entries(f.c.lotes).map(([n, c]) => ({ numero: Number(n), cantidad: c })).filter(z => z.cantidad > 0);
      if (ls.length) lotes[String(f.it.id)] = ls;
    }
    const parciales = directa ? [] : lista.filter(f => !f.completa);
    const cantidades: Record<string, number> = {};
    for (const f of parciales) cantidades[String(f.it.id)] = f.c.recogido;
    const llantasPorItem: Record<string, string[]> = {};
    for (const f of lista) if (f.esLlanta && f.sel.length) llantasPorItem[String(f.it.id)] = f.sel;
    const filasTicket = lista.map(f => {
      const imp = estimados[f.idx]?.importe ?? f.imp;
      return { cantidad: recogido(f), descripcion: f.it.descripcion || f.it.inventario_id || '—', importe: f.cant > 0 ? imp * recogido(f) / f.cant : imp };
    });
    const total = filasTicket.reduce((s, x) => s + x.importe, 0);
    const quedan = filas.filter(f => !lista.includes(f));
    const avisos: AvisoTicket[] = [
      ...(directa ? [{ id: 'sin-escanear', titulo: 'Entrega sin escanear', texto: 'Mira que cada artículo y su cantidad sean los que entregas.' }] : []),
      ...(quedan.length || parciales.length ? [{
        id: 'parcial', titulo: 'Entrega parcial',
        texto: [...parciales.map(f => `${f.it.descripcion || f.it.inventario_id}: ${cantidad(f.c.recogido)} de ${cantidad(f.cant)}`), ...quedan.map(f => `${f.it.descripcion || f.it.inventario_id}: ${!f.alcanza ? 'sin stock' : f.esLlanta ? 'faltan los códigos de fuego' : 'sin entregar'}`)].join(' · ') + '. Lo que falta queda pendiente en una nueva salida.',
      }] : []),
    ];
    const unidades = filasTicket.reduce((s, x) => s + x.cantidad, 0);
    const datos: DatosTicket = {
      codigo: String(salida.id), sello: 'DESPACHADA', servicio: false, edicion: false,
      empresa: user?.companyName || 'Azkell Fleet', fecha: new Date(),
      proveedor: 'Almacén', origen: 'Desde',
      destino: salida.placa ? String(salida.placa).toUpperCase() : (ETIQUETA_DESTINO[salida.tipo_destino ?? ''] || salida.responsable || salida.tipo_destino || '—'),
      pago: '', cuenta: null, moneda: 'PEN', tipoCambio: 1,
      filas: filasTicket, conIgv: false, gravado: total, igv: 0, total, detraccion: null, notasCredito: 0, neto: total,
      verFilas: directa,
      titulo: 'Despacho de almacén', verbo: quedan.length || parciales.length ? `Despachar ${lista.length} de ${items.length}` : 'Despachar',
      detalles: [['OT', salida.ticket_ot || 'Sin OT'], ['Responsable', salida.responsable || '—'], ['Unidades', cantidad(unidades)]],
    };
    setGenerada(false);
    const verificacion = directa ? 'sin_escanear' as const : lista.some(f => aMano[f.idx] && !f.esLlanta) ? 'a_mano' as const : 'escaneo' as const;
    setTicket({ sel: { id: salida.id, itemIds: lista.map(f => f.it.id as number), lotes, cantidades, llantas: llantasPorItem, verificacion }, datos, avisos });
  }

  async function confirmarTicket() {
    if (!ticket || generando) return;
    setGenerando(true);
    const ok = await onDespachar(ticket.sel);
    setGenerando(false);
    if (!ok) { setTicket(null); return; }
    setGenerada(true);
    try { localStorage.removeItem(claveGuardado); } catch { /* nada */ }
    window.setTimeout(() => { setTicket(null); setGenerada(false); onClose(); }, 1100);
  }

  const puedeDespachar = pendiente && puedeEditar;
  const tono = estado === 'Despachado' ? 'green' : estado === 'Anulado' ? 'red' : 'amber';
  const espera = pendiente ? Math.max(0, Math.round((Date.now() - (Date.parse(salida.created_at) || Date.now())) / 60000)) : null;
  const progreso = totalCant > 0 ? Math.min(1, hechasUnid / totalCant) : 0;
  const monto = pendiente ? (costoLotes ?? totalImp) : montoFinal;
  const destino = ETIQUETA_DESTINO[salida.tipo_destino ?? ''] || salida.tipo_destino || 'Sin destino';
  const acciones: Array<{ tip: string; corto: string; tono: string; icono: ReactNode; onClick: () => void } | null> = [
    { tip: 'Descargar PDF', corto: 'PDF', tono: 'naranja', icono: <FilePdf size={18} />, onClick: onPdf },
    { tip: 'Vista previa', corto: 'Ver', tono: 'celeste', icono: <FileText size={18} />, onClick: onVistaPrevia },
    puedeEditar ? { tip: 'Editar', corto: 'Editar', tono: 'azul', icono: <Pencil size={18} />, onClick: onEditar } : null,
    puedeEliminar && estado !== 'Anulado' ? { tip: 'Anular la salida', corto: 'Anular', tono: 'rojo', icono: <Trash2 size={18} />, onClick: onAnular } : null,
  ];
  const datos: Array<{ icono: ReactNode; color: string; rotulo: string; valor: ReactNode; mono?: boolean } | null> = [
    { icono: <ClipboardList size={17} />, color: '#007aff', rotulo: 'Tipo de orden', valor: salida.tipo_orden || 'Orden de salida' },
    { icono: <Wrench size={17} />, color: '#ff9500', rotulo: 'N° OT', valor: salida.ticket_ot || '—', mono: true },
    { icono: <UserRound size={17} />, color: '#34c759', rotulo: 'Responsable', valor: salida.responsable || '—' },
    { icono: <Send size={17} />, color: '#5856d6', rotulo: 'Solicitante', valor: nombreSolicitante(salida.creado_por) },
    { icono: <CalendarClock size={17} />, color: '#8e8e93', rotulo: 'Fecha', valor: formatFechaHoraPe(salida.created_at || salida.fecha) },
    salida.observaciones || (estado === 'Anulado' && salida.motivo_anulacion)
      ? { icono: <MessageSquareText size={17} />, color: estado === 'Anulado' ? '#ff3b30' : '#af52de', rotulo: 'Observación', valor: `${salida.observaciones ?? ''}${estado === 'Anulado' && salida.motivo_anulacion ? `${salida.observaciones ? ' — ' : ''}Anulada: ${salida.motivo_anulacion}` : ''}` }
      : null,
  ];

  // Datos de la orden, como una lista de Ajustes (en una pendiente van al final: primero se despacha)
  const datosOrden = (
        <div className="sdt2-grupo">
          {datos.map(d => d && (
            <div key={d.rotulo} className="sdt2-dato">
              <span className="sdt2-dato__icono" style={{ color: d.color }} aria-hidden="true">{d.icono}</span>
              <span className="sdt2-dato__rotulo">{d.rotulo}</span>
              <span className={`sdt2-dato__valor${d.mono ? ' sdt-mono' : ''}`}>{d.valor}</span>
            </div>
          ))}
        </div>
  );

  const pie = (
    <div className="sdt2-pie">
      {puedeDespachar ? (
        <>
          {!exigeEscaneo && (
            <BotonTip tip="Marcar todo conforme" className="btn btn--secondary btn--icon btn-tip btn-tip--verde sdt2-pie__todo" onClick={todoConforme}>
              <CheckCheck size={18} /><span className="sdt2-pie__rotulo" aria-hidden="true">Todo</span>
            </BotonTip>
          )}
          {conformes.length === 0 && exigeEscaneo ? (
            <Button variant="secondary" size="lg" className="sdt2-pie__principal" icon={<ScanLine size={18} />} onClick={pedirEscaneo}>
              Escanea para despachar
            </Button>
          ) : conformes.length === 0 ? (
            <Button variant="primary" size="lg" className="sdt2-pie__principal" icon={<PackageCheck size={18} />} disabled={entregables.length === 0} onClick={() => prepararDespacho(entregables, true)}>
              {entregables.length === items.length ? 'Entregar todo' : `Entregar ${entregables.length} de ${items.length}`}
            </Button>
          ) : (
            <Button variant="primary" size="lg" className="sdt2-pie__principal" icon={<PackageCheck size={18} />} onClick={() => prepararDespacho(conformes)}>
              {todoCompleto ? 'Despachar todo' : `Despachar ${conformes.length} de ${items.length}`}
            </Button>
          )}
        </>
      ) : (
        <Button variant="primary" size="lg" className="sdt2-pie__principal" icon={<FileText size={18} />} onClick={onPdf}>Descargar PDF</Button>
      )}
    </div>
  );

  return (
    <Sheet open={open} onClose={onClose} title={`Orden de salida N° ${salida.id}`} ancho footer={pie}>
      <div className="sdt sdt2">
        {/* Cabecera: estado, hacia dónde va y acciones */}
        <header className={`sdt2-hero sdt2-hero--${tono}`}>
          <div className="sdt2-hero__estado">
            <Badge tone={tono}>{estado}</Badge>
            {espera != null && <span className={`sdt-espera sdt-espera--${tonoEspera(espera)}`}><Clock3 size={12} /> Espera {duracion(espera)}</span>}
            {salida.tipo_orden && /ajuste/i.test(salida.tipo_orden) && <span className="sdt-chip">Ajuste</span>}
          </div>
          <div className="sdt2-ruta">
            <span className="sdt2-ruta__desde"><Warehouse size={16} /> Almacén</span>
            <span className="sdt2-ruta__linea" aria-hidden="true"><ArrowRight size={16} /></span>
            <span className="sdt2-ruta__hacia">{salida.placa ? <LicensePlate plate={salida.placa} size="sm" /> : destino}</span>
          </div>
          <div className="sdt2-hero__cifras">
            <div><b>{items.length}</b><span>{items.length === 1 ? 'artículo' : 'artículos'}</span></div>
            <div><b>{cantidad(totalCant)}</b><span>unidades</span></div>
            <div><b>{formatSoles(monto)}</b><span>{pendiente && costoLotes != null ? 'costo por lotes' : 'monto'}</span></div>
          </div>
          <div className="sdt2-acciones">
            {acciones.map(a => a && (
              <BotonTip key={a.tip} tip={a.tip} className={`btn btn--secondary btn--icon btn-tip btn-tip--${a.tono} sdt2-accion`} onClick={a.onClick}>
                {a.icono}<span className="sdt2-accion__rotulo" aria-hidden="true">{a.corto}</span>
              </BotonTip>
            ))}
          </div>
        </header>

        {!pendiente && datosOrden}

        {/* Artículos con su conformidad */}
        <section className="sdt2-seccion">
          {puedeDespachar && (
            <div className={`sdt2-escaner${aviso && !aviso.ok ? ' sdt2-escaner--error' : ''}${progreso >= 1 ? ' sdt2-escaner--listo' : ''}`}>
              <div className="sdt2-escaner__cab">
                <ScanLine size={22} aria-hidden="true" />
                <div>
                  <strong>{progreso >= 1 ? 'Todo recogido' : 'Escanea lo que recoges'}{exigeEscaneo && progreso < 1 && <span className="sdt2-obligatorio">Obligatorio</span>}</strong>
                  <span>{cantidad(hechasUnid)} de {cantidad(totalCant)} unidades con conformidad</span>
                </div>
              </div>
              <div className="sdt2-prog" aria-hidden="true"><span style={{ width: `${progreso * 100}%` }} /></div>
              <div className="sdt2-escaner__fila">
                <form className="sdt-scan__manual" onSubmit={e => { e.preventDefault(); leer(manual); setManual(''); entrada.current?.focus(); }}>
                  <input ref={entrada} className="input sdt2-escaner__campo" value={manual} onChange={e => setManual(e.target.value)} placeholder="Código, lote o 5*código" autoCapitalize="characters" autoCorrect="off" aria-label="Código del artículo o lote" />
                </form>
                <BotonTip tip={camara ? 'Cerrar cámara' : 'Escanear con la cámara'} className={`btn ${camara ? 'btn--primary' : 'btn--secondary'} btn--icon sdt2-escaner__camara`} onClick={() => { setCamara(v => !v); if (camara) setLineaActiva(null); }}>
                  {camara ? <X size={20} /> : <Camera size={20} />}
                </BotonTip>
              </div>
              <label className="sdt-auto" title="Cada lectura confirma de una vez la cantidad solicitada, sin preguntar"><input type="checkbox" checked={auto} onChange={e => cambiarAuto(e.target.checked)} /> Cantidad automática al escanear</label>
              {camara && (
                <>
                  {lineaActiva != null && filas[lineaActiva] && <p className="sdt-scan__linea">Confirmando solo la línea {lineaActiva + 1}: <b>{filas[lineaActiva].it.descripcion || filas[lineaActiva].it.inventario_id}</b> <button type="button" onClick={() => setLineaActiva(null)}>Cualquier línea</button></p>}
                  <EscanerContinuo activo={camara} onLeido={leer} />
                </>
              )}
              {aviso && <p className={`sdt-aviso ${aviso.warn ? 'sdt-aviso--warn' : aviso.ok ? 'sdt-aviso--ok' : 'sdt-aviso--error'}`} role="status">{aviso.texto}</p>}
            </div>
          )}

          {pregunta && (() => {
            const f = filas[pregunta.idx];
            if (!f) return null;
            const falta = Math.min(f.cant, f.stock ?? Infinity) - f.c.recogido;
            const valorNum = parseFloat(pregunta.valor.replace(',', '.'));
            const hermanas = filas.filter(x => x.it.inventario_id === f.it.inventario_id && !x.completa);
            const confirmar = () => { if (aplicar(pregunta.idx, pregunta.lote, parseFloat(pregunta.valor.replace(',', '.')))) setPregunta(null); };
            return (
              <div className="sdt-cant" role="dialog" aria-label="Cantidad">
                <p><b>{f.it.descripcion || f.it.inventario_id}</b>{pregunta.lote != null ? ` · Lote ${pregunta.lote}` : ''}<br /><small>Solicitado: {cantidad(f.cant)}{f.c.recogido > 0 ? ` · ya confirmado ${cantidad(f.c.recogido)}` : ''}{falta < f.cant - f.c.recogido - EPS ? ` · en el sistema solo hay ${cantidad(Math.max(0, f.stock ?? 0))}` : ''}. ¿Confirmas la cantidad?</small></p>
                {hermanas.length > 1 && <div className="sdt-cant__lineas">{hermanas.map(x => <button key={x.idx} type="button" className={`sdt-cant__linea${x.idx === pregunta.idx ? ' sdt-cant__linea--on' : ''}`} onClick={() => setPregunta({ ...pregunta, idx: x.idx, valor: String(Math.max(0, Math.min(x.cant, x.stock ?? Infinity) - x.c.recogido)) })}>Línea {x.idx + 1} · faltan {cantidad(x.cant - x.c.recogido)}</button>)}</div>}
                {Number.isFinite(valorNum) && valorNum > 0 && valorNum < f.cant - f.c.recogido - EPS && <p className="sdt-cant__resto">Quedarán {cantidad(f.cant - f.c.recogido - valorNum)} pendientes de esta línea.</p>}
                <form onSubmit={e => { e.preventDefault(); confirmar(); }}>
                  <input className="input sdt-cant__input" autoFocus inputMode="decimal" value={pregunta.valor} onFocus={e => e.currentTarget.select()}
                    onChange={e => setPregunta({ ...pregunta, valor: e.target.value })} aria-label="Cantidad" />
                  <Button type="submit" variant="primary" size="sm" icon={<Check size={15} />}>Guardar</Button>
                  <Button type="button" variant="plain" size="sm" onClick={() => setPregunta(null)}>Cancelar</Button>
                </form>
              </div>
            );
          })()}

          {desconocido && (
            <div className="sdt-cant" role="dialog" aria-label="Código nuevo">
              <p><b>El código {desconocido.codigo} no está registrado.</b><br /><small>¿A qué artículo de esta salida pertenece? Se guarda para reconocerlo la próxima vez.</small></p>
              <div className="sdt-cant__lineas">
                {filas.filter(f => f.it.inventario_id && f.it.id != null && !/^SERV/i.test(f.it.inventario_id)).map(f => <button key={f.idx} type="button" className="sdt-cant__linea" onClick={() => { void asociar(f); }}>{f.idx + 1}. {f.it.descripcion || f.it.inventario_id}</button>)}
                <Button type="button" variant="plain" size="sm" onClick={() => setDesconocido(null)}>Cancelar</Button>
              </div>
            </div>
          )}

          <p className="sdt2-titulo">Artículos · {items.length}{puedeDespachar ? <span>Sin escáner: toca el círculo</span> : null}</p>
          {items.length === 0 && <p className="sdt-vacio">No hay ítems registrados en esta salida.</p>}
          <ol className="sdt2-items">
            {filas.map((f, i) => {
              const est = estimados[i];
              const parcial = f.c.recogido > 0 && !f.completa;
              return (
                <li key={f.it.id ?? f.idx} className={`sdt2-item${f.completa ? ' sdt2-item--ok' : parcial ? ' sdt2-item--parcial' : ''}${f.alcanza || !pendiente ? '' : ' sdt2-item--sin-stock'}`}>
                  {puedeDespachar ? (
                    <button type="button" className={`sdt2-check${f.completa ? ' sdt2-check--on' : parcial ? ' sdt2-check--parcial' : ''}`} aria-pressed={f.completa}
                      aria-label={f.completa ? `Quitar la conformidad de la línea ${i + 1}` : `Dar conformidad a la línea ${i + 1}`} title={f.esLlanta ? 'Elige los códigos de fuego abajo' : f.completa ? 'Quitar conformidad' : 'Conformidad sin escanear'}
                      disabled={f.it.id == null || f.esLlanta} onClick={() => { haptic('selection'); marcar(f.idx); }}>
                      {f.completa ? <Check size={16} strokeWidth={3} /> : parcial ? <span className="sdt2-check__parte" /> : <span className="sdt2-check__n">{i + 1}</span>}
                    </button>
                  ) : <span className="sdt2-item__n">{i + 1}</span>}
                  <div className="sdt2-item__cuerpo">
                    <b className="sdt2-item__nombre" title={f.it.descripcion || undefined}>{f.it.descripcion || f.it.inventario_id || '—'}</b>
                    {/* Una sola línea: código · ubicación · stock (y el lote solo cuando importa) */}
                    {(() => {
                      const partes = pendiente && est ? est.partes : [];
                      const leidos = partes.filter(p => (f.c.lotes[p.numero] || 0) > 0);
                      const verLotes = partes.length > 1 || leidos.length > 0;
                      return (
                        <div className="sdt2-meta">
                          {f.it.inventario_id && <span className="sdt2-meta__cod">{f.it.inventario_id}</span>}
                          {pendiente && f.ubic && <span className="sdt2-meta__ubi"><MapPin size={12} aria-hidden="true" />{f.ubic}</span>}
                          {pendiente && f.stock !== null && <span className={f.alcanza ? undefined : 'sdt2-meta__mal'}>{f.alcanza ? `Stock ${cantidad(f.stock)}` : `Solo hay ${cantidad(f.stock)}`}</span>}
                          {!pendiente && <span>{formatSoles(f.cu)} c/u</span>}
                          {verLotes && <span className="sdt2-meta__lote" title={partes.map(p => `Lote ${p.numero}: ${cantidad(p.cantidad)} u. a ${formatSoles(p.costo)}`).join(' · ')}><Layers size={12} aria-hidden="true" />{partes.length > 1 ? `Lotes ${partes.map(p => p.numero).join(', ')}` : `Lote ${partes[0].numero}`}{leidos.length ? ' ✓' : ''}</span>}
                          {pendiente && est && est.faltante > 0 && <span className="sdt2-meta__mal">Faltan {cantidad(est.faltante)} en lotes</span>}
                        </div>
                      );
                    })()}
                    {puedeDespachar && f.esLlanta && f.datosLl && (
                      <SelectorLlantas datos={f.datosLl} cantidad={f.cant} valor={f.sel} onChange={cods => setLlantas(p => ({ ...p, [f.idx]: cods }))} />
                    )}
                  </div>
                  <div className="sdt2-item__cant">
                    <b>{parcial ? <>{cantidad(f.c.recogido)}<small>/{cantidad(f.cant)}</small></> : cantidad(f.cant)}</b>
                    <span>{formatSoles(est ? est.importe : f.imp)}</span>
                  </div>
                  {puedeDespachar && (
                    <BotonTip tip="Escanear esta línea con la cámara" className="sdt2-item__scan" disabled={f.it.id == null || f.completa}
                      onClick={() => { setCamara(true); setLineaActiva(f.idx); setAviso(null); }}><ScanLine size={18} /></BotonTip>
                  )}
                </li>
              );
            })}
          </ol>

          <div className="sdt2-total">
            <div>
              <span>{pendiente && costoLotes != null ? 'Costo por lotes' : pendiente ? 'Monto de la solicitud' : 'Total de la salida'}</span>
              {pendiente && costoLotes != null && Math.abs(costoLotes - totalImp) > 0.005 && <small>Estimado antes: {formatSoles(totalImp)}. Se costea con el lote real al despachar.</small>}
            </div>
            <b>{formatSoles(monto)}</b>
          </div>
        </section>

        {pendiente && datosOrden}
      </div>
      {ticket && (
        <TicketOrden open variante={esEscritorio && !esTactil() ? 'recibo' : 'pase'} datos={ticket.datos} avisos={ticket.avisos}
          generando={generando} generada={generada}
          onGenerar={() => { void confirmarTicket(); }}
          onEditar={() => setTicket(null)}
          onCancelar={() => setTicket(null)} />
      )}
    </Sheet>
  );
}

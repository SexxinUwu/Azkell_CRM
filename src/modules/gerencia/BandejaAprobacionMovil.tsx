// Bandeja de aprobación de compras para el celular de Gerencia.
// Lista con búsqueda y filtros; al tocar una orden sube una hoja con lo esencial, alertas y la decisión:
// mantener presionado para aprobar, o devolver / rechazar con motivos. Al decidir se abre sola la siguiente.
// Deslizar una fila a la derecha la aprueba sin abrirla. Las aprobaciones esperan unos segundos antes de enviarse
// para poder deshacerlas.
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as PE, type ReactNode } from 'react';
import { AlertTriangle, Check, CheckCircle2, ChevronRight, FileText, Search, Undo2, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '../../core/api/client';
import { formatMoneda, formatSoles } from '../../core/lib/format';
import { haptic } from '../../core/lib/haptics';
import { useMediaQuery } from '../../core/lib/useMediaQuery';
import { LlantasDeLinea, useLlantasReencauche } from '../almacen/LlantasReencaucheOrden';
import { CLAVE_OC, categoriaOc, decidirOrden, type OrdenCompra } from './api';
import { nombreLimpio, prioridadUrgente } from './presentacion';
import './bandeja-movil.css';

const ESPERA_DESHACER = 4500;
const MOTIVOS = ['Precio alto', 'Falta cotización', 'No es urgente', 'Pedir otro proveedor', 'Datos incompletos'];

type Filtro = 'todas' | 'urgentes' | 'altas' | 'sin_cotizacion' | 'observadas';
const FILTROS: Array<{ key: Filtro; texto: string }> = [
  { key: 'todas', texto: 'Todas' },
  { key: 'urgentes', texto: 'Urgentes' },
  { key: 'altas', texto: 'Más de S/ 1,000' },
  { key: 'sin_cotizacion', texto: 'Sin cotización' },
  { key: 'observadas', texto: 'Devueltas' },
];

interface Alerta { tono: 'aviso' | 'bien'; texto: string }

/** Sin el RUC que a veces viene pegado al nombre: «EMPRESA S.A (20100292875)» → «EMPRESA S.A» */
const nombreProv = (s: string | null) => (s ?? '').replace(/\s*\(\d{8,11}\)\s*$/, '').trim();
const soles = (o: OrdenCompra) => Number(o.total_pen) || 0;
const iniciales = (s: string) => s.replace(/S\.?A\.?C?\.?|E\.?I\.?R\.?L\.?/gi, '').trim().split(/\s+/).slice(0, 2).map(p => p[0] ?? '').join('').toUpperCase() || '·';
const fechaDe = (o: OrdenCompra) => String(o.fecha ?? '').slice(0, 10);
const unitSoles = (o: OrdenCompra, costo: number) => costo * (o.moneda === 'USD' ? Number(o.tipo_cambio) || 0 : 1);

/** Alertas de una orden, sacadas del historial de compras ya cargado: precio frente a la última compra, proveedor nuevo y cotización */
function alertasDe(o: OrdenCompra, historial: OrdenCompra[]): Alerta[] {
  const out: Alerta[] = [];
  const previas = historial.filter(h => h.id !== o.id && categoriaOc(h.estado) === 'aprobada' && fechaDe(h) <= fechaDe(o))
    .sort((a, b) => fechaDe(b).localeCompare(fechaDe(a)));
  let comparadas = 0;
  for (const it of o.items) {
    if (!it.inventario_id || !(it.costo_unitario > 0)) continue;
    for (const h of previas) {
      const igual = h.items.find(x => x.inventario_id === it.inventario_id && x.costo_unitario > 0);
      if (!igual) continue;
      const antes = unitSoles(h, igual.costo_unitario);
      const ahora = unitSoles(o, it.costo_unitario);
      if (antes > 0 && ahora > 0) {
        comparadas += 1;
        const dif = Math.round(((ahora - antes) / antes) * 100);
        if (dif >= 10) out.push({ tono: 'aviso', texto: `${it.descripcion}: ${dif} % más caro que la última compra (${formatSoles(antes)} c/u)` });
        else if (dif <= -10) out.push({ tono: 'bien', texto: `${it.descripcion}: ${-dif} % más barato que la última compra` });
      }
      break;
    }
  }
  if (comparadas > 0 && !out.length) out.push({ tono: 'bien', texto: 'Precios en línea con las últimas compras' });
  const prov = (o.proveedor_nombre ?? '').trim().toUpperCase();
  if (prov && !historial.some(h => h.id !== o.id && (h.proveedor_nombre ?? '').trim().toUpperCase() === prov && fechaDe(h) <= fechaDe(o))) {
    out.push({ tono: 'aviso', texto: 'Proveedor nuevo: es su primera compra' });
  }
  if (!o.url_cotizacion_presigned) out.push({ tono: 'aviso', texto: 'Sin cotización adjunta' });
  return out;
}

/** Número que sube contando al cargar o cambiar */
function useContador(valor: number, ms = 700) {
  const [v, setV] = useState(0);
  const desde = useRef(0);
  useEffect(() => {
    const reducir = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reducir) { setV(valor); desde.current = valor; return; }
    const a = desde.current;
    const t0 = performance.now();
    let raf = 0;
    const paso = (t: number) => {
      const k = Math.min(1, (t - t0) / ms);
      const x = a + (valor - a) * (1 - Math.pow(1 - k, 3));
      setV(x);
      if (k < 1) raf = requestAnimationFrame(paso); else desde.current = valor;
    };
    raf = requestAnimationFrame(paso);
    return () => { cancelAnimationFrame(raf); desde.current = valor; };
  }, [valor, ms]);
  return v;
}

/** Fila de la lista: se toca para abrir; se desliza a la derecha para aprobar */
function Fila({ o, puedeAprobar, onAbrir, onAprobar, indice, activa }: {
  o: OrdenCompra; puedeAprobar: boolean; onAbrir: () => void; onAprobar: () => void; indice: number; activa: boolean;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const g = useRef<{ x: number; y: number; dx: number; horizontal: boolean | null } | null>(null);
  const [dx, setDx] = useState(0);
  const urgente = prioridadUrgente(o.prioridad);
  const devuelta = categoriaOc(o.estado) === 'observada';

  function abajo(e: PE<HTMLButtonElement>) {
    g.current = { x: e.clientX, y: e.clientY, dx: 0, horizontal: null };
  }
  function mover(e: PE<HTMLButtonElement>) {
    const s = g.current;
    if (!s || !puedeAprobar) return;
    const mx = e.clientX - s.x;
    const my = e.clientY - s.y;
    if (s.horizontal == null && (Math.abs(mx) > 8 || Math.abs(my) > 8)) {
      s.horizontal = Math.abs(mx) > Math.abs(my);
      if (s.horizontal) ref.current?.setPointerCapture(e.pointerId);
    }
    if (s.horizontal) { s.dx = Math.max(0, mx); setDx(s.dx); }
  }
  function arriba() {
    const s = g.current;
    g.current = null;
    if (!s) return;
    if (s.horizontal && s.dx > 110) { setDx(600); haptic('success'); setTimeout(onAprobar, 180); return; }
    setDx(0);
    if (!s.horizontal) onAbrir();
  }

  return (
    <li className={`bam-fila${activa ? ' is-activa' : ''}`} style={{ animationDelay: `${Math.min(indice, 10) * 45}ms` }}>
      <span className="bam-fila__fondo" aria-hidden style={{ opacity: Math.min(1, dx / 110) }}><Check size={18} /> Aprobar</span>
      <button ref={ref} type="button" className={`bam-fila__frente${dx ? ' is-arrastrando' : ''}`}
        style={{ transform: dx ? `translateX(${dx}px)` : undefined }}
        onPointerDown={abajo} onPointerMove={mover} onPointerUp={arriba} onPointerCancel={() => { g.current = null; setDx(0); }}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onAbrir(); } }}>
        <span className="bam-fila__txt">
          <span className="bam-fila__prov">{urgente && <span className="bam-punto" aria-label="Urgente" />}{nombreProv(o.proveedor_nombre) || 'Sin proveedor'}</span>
          <span className="bam-fila__meta">{o.id}{o.placa ? ` · ${o.placa}` : ''}{devuelta ? ' · devuelta' : ''}</span>
        </span>
        <span className="bam-fila__monto">{formatMoneda(o.total_oc, o.moneda)}</span>
      </button>
    </li>
  );
}

/** Botón que se llena mientras se mantiene presionado: así no se aprueba por accidente */
function MantenerParaAprobar({ onListo, disabled }: { onListo: () => void; disabled?: boolean }) {
  const [k, setK] = useState(0);
  const raf = useRef(0);
  const listo = useRef(false);
  const empezar = () => {
    if (disabled) return;
    listo.current = false;
    const t0 = performance.now();
    const paso = (t: number) => {
      const p = Math.min(1, (t - t0) / 850);
      setK(p);
      if (p < 1) raf.current = requestAnimationFrame(paso);
      else { listo.current = true; haptic('success'); onListo(); }
    };
    haptic('selection');
    raf.current = requestAnimationFrame(paso);
  };
  const soltar = () => { cancelAnimationFrame(raf.current); if (!listo.current) setK(0); };
  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  return (
    <button type="button" className={`bam-mantener${k > 0.5 ? ' is-lleno' : ''}`} disabled={disabled}
      onPointerDown={empezar} onPointerUp={soltar} onPointerLeave={soltar} onPointerCancel={soltar}
      onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); empezar(); } }}
      onKeyUp={e => { if (e.key === 'Enter' || e.key === ' ') soltar(); }}
      onContextMenu={e => e.preventDefault()}>
      <span className="bam-mantener__relleno" style={{ width: `${k * 100}%` }} aria-hidden />
      <span className="bam-mantener__txt">{k >= 1 ? 'Aprobada' : 'Mantén para aprobar'}</span>
    </button>
  );
}

/** Hoja de una orden: lo esencial para decidir */
function HojaOrden({ o, historial, puedeAccionar, onCerrar, onAprobar, onDevolver, onVerTodo, enviando }: {
  o: OrdenCompra; historial: OrdenCompra[]; puedeAccionar: boolean; enviando: boolean;
  onCerrar: () => void; onAprobar: () => void; onDevolver: (tipo: 'Observado' | 'Rechazado', texto: string) => void; onVerTodo: () => void;
}) {
  const [abierto, setAbierto] = useState(false);
  const [tipo, setTipo] = useState<'Observado' | 'Rechazado'>('Observado');
  const [motivos, setMotivos] = useState<string[]>([]);
  const [nota, setNota] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setAbierto(false); setTipo('Observado'); setMotivos([]); setNota(''); setError(null); }, [o.id]);

  const alertas = useMemo(() => alertasDe(o, historial), [o, historial]);
  const conServicios = o.items.some(it => /^SERV-/i.test(it.inventario_id ?? ''));
  const llantas = useLlantasReencauche(o.id, conServicios).data ?? [];
  const solicitante = nombreLimpio(o.solicitante || o.autoriza || o.creador_nombre || o.creado_por);

  function enviar() {
    const texto = [motivos.join(', '), nota.trim()].filter(Boolean).join('. ');
    if (!texto) { setError('Elige un motivo o escribe una nota para Compras.'); haptic('warning'); return; }
    onDevolver(tipo, texto);
  }

  return (
    <>
      <button type="button" className="bam-hoja__agarre" aria-label="Cerrar" onClick={onCerrar} />
      <div className="bam-hoja__cab">
        <span className="bam-avatar" aria-hidden>{iniciales(nombreProv(o.proveedor_nombre))}</span>
        <div className="bam-hoja__quien">
          <strong>{nombreProv(o.proveedor_nombre) || 'Sin proveedor'}</strong>
          <span>{o.id} · {solicitante}{o.placa ? ` · ${o.placa}` : ''}</span>
        </div>
        <button type="button" className="bam-x" aria-label="Cerrar" onClick={onCerrar}><X size={18} /></button>
      </div>
      <div className="bam-hoja__monto">
        {formatMoneda(o.total_oc, o.moneda)}
        {o.moneda === 'USD' && <small>{formatSoles(soles(o))}</small>}
        {prioridadUrgente(o.prioridad) && <span className="bam-urgente">Urgente</span>}
      </div>
      {(o.motivo_entrada || o.observaciones) && <p className="bam-hoja__motivo">{o.motivo_entrada || o.observaciones}</p>}
      {alertas.map(a => (
        <div key={a.texto} className={`bam-alerta bam-alerta--${a.tono}`}>
          {a.tono === 'aviso' ? <AlertTriangle size={15} aria-hidden /> : <CheckCircle2 size={15} aria-hidden />}{a.texto}
        </div>
      ))}
      <ul className="bam-items">
        {o.items.map((it, i) => {
          const ll = llantas.filter(l => l.inventario_id === it.inventario_id);
          return (
            <li key={it.id ?? i}>
              <div className="bam-item"><span>{it.descripcion} <small>×{it.cantidad}</small></span><strong>{formatMoneda(it.importe, o.moneda)}</strong></div>
              {ll.length > 0 && <LlantasDeLinea llantas={ll} cantidad={it.cantidad} moneda={o.moneda} />}
            </li>
          );
        })}
      </ul>
      <div className="bam-enlaces">
        {o.url_cotizacion_presigned && <a href={o.url_cotizacion_presigned} target="_blank" rel="noopener noreferrer"><FileText size={15} aria-hidden /> Cotización</a>}
        <button type="button" onClick={onVerTodo}>Ver todo el detalle <ChevronRight size={15} aria-hidden /></button>
      </div>

      {puedeAccionar && (
        <>
          <div className="bam-acciones">
            <button type="button" className={`bam-devolver${abierto ? ' is-activo' : ''}`} onClick={() => { setAbierto(a => !a); haptic('selection'); }} disabled={enviando}>
              Devolver
            </button>
            <MantenerParaAprobar onListo={onAprobar} disabled={enviando} />
          </div>
          {abierto && (
            <div className="bam-motivos">
              <div className="bam-seg" role="group" aria-label="Qué hacer con la orden">
                <button type="button" aria-pressed={tipo === 'Observado'} onClick={() => setTipo('Observado')}>Para corregir</button>
                <button type="button" aria-pressed={tipo === 'Rechazado'} onClick={() => setTipo('Rechazado')}>Rechazar</button>
              </div>
              <span className="bam-motivos__t">Motivos (elige los que quieras)</span>
              <div className="bam-chips">
                {MOTIVOS.map(m => (
                  <button key={m} type="button" className="bam-chip" aria-pressed={motivos.includes(m)}
                    onClick={() => { setMotivos(x => (x.includes(m) ? x.filter(y => y !== m) : [...x, m])); setError(null); }}>{m}</button>
                ))}
              </div>
              <textarea className="input bam-nota" rows={2} value={nota} placeholder="Nota para Compras (opcional)"
                onChange={e => { setNota(e.target.value); setError(null); }} />
              {error && <span className="bam-error" role="alert">{error}</span>}
              <button type="button" className={`bam-enviar bam-enviar--${tipo === 'Rechazado' ? 'rojo' : 'ambar'}`} onClick={enviar} disabled={enviando}>
                {tipo === 'Rechazado' ? 'Rechazar y notificar' : 'Devolver y notificar'}
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}

export function BandejaAprobacionMovil({ ordenes, puedeAccionar, onVerDetalle }: {
  ordenes: OrdenCompra[]; puedeAccionar: boolean; onVerDetalle: (id: string) => void;
}) {
  const qc = useQueryClient();
  const [q, setQ] = useState('');
  const [filtro, setFiltro] = useState<Filtro>('todas');
  const [abiertaId, setAbiertaId] = useState<string | null>(null);
  const [enCurso, setEnCurso] = useState<Record<string, number>>({});
  const [aviso, setAviso] = useState<{ id: string; texto: string; deshacer: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const temporizadores = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const porDecidir = useMemo(() => ordenes
    .filter(o => { const c = categoriaOc(o.estado); return (c === 'pendiente' || c === 'observada') && !enCurso[o.id]; })
    .sort((a, b) => Number(prioridadUrgente(b.prioridad)) - Number(prioridadUrgente(a.prioridad)) || fechaDe(b).localeCompare(fechaDe(a))),
  [ordenes, enCurso]);

  const visibles = useMemo(() => {
    const t = q.trim().toUpperCase();
    return porDecidir.filter(o => {
      if (t && ![o.id, o.proveedor_nombre, o.proveedor_ruc, o.placa, o.solicitante, o.creador_nombre, o.motivo_entrada, String(o.total_oc)]
        .some(v => String(v ?? '').toUpperCase().includes(t))) return false;
      if (filtro === 'urgentes') return prioridadUrgente(o.prioridad);
      if (filtro === 'altas') return soles(o) > 1000;
      if (filtro === 'sin_cotizacion') return !o.url_cotizacion_presigned;
      if (filtro === 'observadas') return categoriaOc(o.estado) === 'observada';
      return true;
    });
  }, [porDecidir, q, filtro]);

  const total = porDecidir.reduce((s, o) => s + soles(o), 0);
  const nAnim = useContador(porDecidir.length);
  const totalAnim = useContador(total);
  const abierta = abiertaId ? ordenes.find(o => o.id === abiertaId) ?? null : null;
  // Tablet y computadora: lista a la izquierda y la orden a la derecha; siempre hay una abierta
  const ancho = useMediaQuery('(min-width: 768px)');
  useEffect(() => {
    if (ancho && (!abiertaId || !visibles.some(o => o.id === abiertaId)) && visibles[0]) setAbiertaId(visibles[0].id);
  }, [ancho, abiertaId, visibles]);

  const siguienteDe = useCallback((id: string) => {
    const i = visibles.findIndex(o => o.id === id);
    const resto = visibles.filter(o => o.id !== id);
    return resto[Math.min(Math.max(i, 0), resto.length - 1)] ?? null;
  }, [visibles]);

  const enviarAprobacion = useCallback(async (id: string) => {
    temporizadores.current.delete(id);
    try {
      await decidirOrden(id, 'Aprobado', '');
      await qc.invalidateQueries({ queryKey: CLAVE_OC });
      qc.invalidateQueries({ queryKey: ['tesoreria', 'pago-req'] });
    } catch (e) {
      setError(`No se pudo aprobar ${id}: ${errorMessage(e)}`);
      haptic('warning');
    } finally {
      setEnCurso(x => { const n = { ...x }; delete n[id]; return n; });
    }
  }, [qc]);

  // Al salir de la pantalla, las aprobaciones en espera se envían de inmediato
  useEffect(() => {
    const mapa = temporizadores.current;
    return () => { mapa.forEach((t, id) => { clearTimeout(t); void decidirOrden(id, 'Aprobado', '').catch(() => {}); }); mapa.clear(); };
  }, []);

  function aprobar(o: OrdenCompra, desdeHoja: boolean) {
    setError(null);
    const sig = desdeHoja ? siguienteDe(o.id) : null;
    setEnCurso(x => ({ ...x, [o.id]: Date.now() }));
    temporizadores.current.set(o.id, setTimeout(() => { void enviarAprobacion(o.id); }, ESPERA_DESHACER));
    setAviso({ id: o.id, texto: `Aprobada ${o.id}`, deshacer: true });
    if (desdeHoja) setAbiertaId(sig?.id ?? null);
  }

  function deshacer() {
    if (!aviso) return;
    const t = temporizadores.current.get(aviso.id);
    if (t) {
      clearTimeout(t);
      temporizadores.current.delete(aviso.id);
      setEnCurso(x => { const n = { ...x }; delete n[aviso.id]; return n; });
      haptic('selection');
    }
    setAviso(null);
  }

  async function devolver(o: OrdenCompra, tipo: 'Observado' | 'Rechazado', texto: string) {
    setEnviando(true); setError(null);
    try {
      await decidirOrden(o.id, tipo, texto);
      haptic('warning');
      const sig = siguienteDe(o.id);
      setAviso({ id: o.id, texto: `${tipo === 'Rechazado' ? 'Rechazada' : 'Devuelta'} ${o.id}`, deshacer: false });
      setAbiertaId(sig?.id ?? null);
      await qc.invalidateQueries({ queryKey: CLAVE_OC });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setEnviando(false);
    }
  }

  useEffect(() => {
    if (!aviso) return;
    const t = setTimeout(() => setAviso(null), ESPERA_DESHACER);
    return () => clearTimeout(t);
  }, [aviso]);

  useEffect(() => {
    if (!abierta) return;
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !ancho) setAbiertaId(null);
      // En computadora: flechas para pasar de una orden a otra
      if (ancho && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement)) {
        const i = visibles.findIndex(o => o.id === abierta.id);
        const sig = visibles[i + (e.key === 'ArrowDown' ? 1 : -1)];
        if (sig) { e.preventDefault(); setAbiertaId(sig.id); }
      }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [abierta, ancho, visibles]);

  // En el celular la hoja, el velo y el aviso van sobre todo (también sobre la barra de módulos)
  const flotante = (n: ReactNode) => (ancho ? n : createPortal(<div className="bam-capa">{n}</div>, document.body));

  return (
    <div className="bam">
      <div className="bam-col">
      <div className="bam-cab">
        <div>
          <span className="bam-cab__n">{Math.round(nAnim)}</span>
          <span className="bam-cab__t">{porDecidir.length === 1 ? 'orden por aprobar' : 'órdenes por aprobar'}</span>
        </div>
        <div className="bam-cab__total"><span>Pendiente</span><strong>{formatSoles(totalAnim)}</strong></div>
      </div>

      <label className="bam-buscar">
        <Search size={16} aria-hidden />
        <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Proveedor, N°, placa o monto" aria-label="Buscar órdenes" />
      </label>
      <div className="bam-chips bam-chips--filtro" role="group" aria-label="Filtrar">
        {FILTROS.map(f => (
          <button key={f.key} type="button" className="bam-chip" aria-pressed={filtro === f.key} onClick={() => { setFiltro(f.key); haptic('selection'); }}>{f.texto}</button>
        ))}
      </div>

      {error && <div className="bam-alerta bam-alerta--aviso" role="alert" onClick={() => setError(null)}><AlertTriangle size={15} aria-hidden />{error}</div>}

      {porDecidir.length === 0 ? (
        <div className="bam-vacio"><CheckCircle2 size={44} aria-hidden /><strong>Todo al día</strong><span>No hay órdenes por aprobar.</span></div>
      ) : visibles.length === 0 ? (
        <div className="bam-vacio"><Search size={32} aria-hidden /><strong>Sin coincidencias</strong>
          <button type="button" className="bam-chip" onClick={() => { setQ(''); setFiltro('todas'); }}>Ver todas</button></div>
      ) : (
        <ul className="bam-lista">
          {visibles.map((o, i) => (
            <Fila key={o.id} o={o} indice={i} activa={o.id === abiertaId} puedeAprobar={puedeAccionar} onAbrir={() => { setAbiertaId(o.id); haptic('selection'); }} onAprobar={() => aprobar(o, false)} />
          ))}
        </ul>
      )}
      {puedeAccionar && porDecidir.length > 0 && <p className="bam-ayuda">Toca una orden para abrirla · desliza a la derecha para aprobar</p>}
      </div>

      {flotante(<>
      <div className={`bam-velo${abierta ? ' is-on' : ''}`} aria-hidden onClick={() => setAbiertaId(null)} />
      <section className={`bam-hoja${abierta ? ' is-on' : ''}`} role={ancho ? 'region' : 'dialog'} aria-modal={ancho ? undefined : true} aria-label={abierta ? `Orden ${abierta.id}` : 'Orden'}>
        {!abierta && <div className="bam-hoja__nada"><ChevronRight size={28} aria-hidden /><span>Elige una orden de la lista</span></div>}
        {abierta && (
          <HojaOrden o={abierta} historial={ordenes} puedeAccionar={puedeAccionar} enviando={enviando}
            onCerrar={() => setAbiertaId(null)} onAprobar={() => aprobar(abierta, true)}
            onDevolver={(tipo, texto) => void devolver(abierta, tipo, texto)}
            onVerTodo={() => onVerDetalle(abierta.id)} />
        )}
      </section>

      <div className={`bam-aviso${aviso ? ' is-on' : ''}${abierta && !ancho ? ' is-sobre-hoja' : ''}`} role="status">
        <span>{aviso?.texto}</span>
        {aviso?.deshacer && <button type="button" onClick={deshacer}><Undo2 size={15} aria-hidden /> Deshacer</button>}
      </div>
      </>)}
    </div>
  );
}

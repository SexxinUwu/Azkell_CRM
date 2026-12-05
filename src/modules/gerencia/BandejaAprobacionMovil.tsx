// Bandeja de aprobación de compras para el celular de Gerencia.
// Lista con búsqueda y filtros; al tocar una orden sube una hoja con lo esencial, alertas y la decisión:
// mantener presionado para aprobar, o devolver / rechazar con motivos. Al decidir se abre sola la siguiente.
// Deslizar una fila a la derecha la aprueba sin abrirla. Las aprobaciones esperan unos segundos antes de enviarse
// para poder deshacerlas.
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as PE, type ReactNode } from 'react';
import { AlertTriangle, Check, CheckCircle2, ChevronRight, FileText, Search, Undo2, X } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../core/api/client';
import { formatMoneda, formatSoles } from '../../core/lib/format';
import { haptic } from '../../core/lib/haptics';
import { useMediaQuery } from '../../core/lib/useMediaQuery';
import { desgloseIgv } from '../almacen/entradaReglas';
import { LlantasDeLinea, useLlantasReencauche } from '../almacen/LlantasReencaucheOrden';
import { CLAVE_OC, categoriaOc, decidirOrden, type OrdenCompra } from './api';
import { nombreLimpio, prioridadUrgente } from './presentacion';
import './bandeja-movil.css';

const ESPERA_DESHACER = 4500;

/**
 * Enlaces firmados de S3 de los documentos de la orden (válidos 2 h), pedidos con la sesión de la app.
 * El enlace /api/...?/ver se abre fuera de la app en el celular, sin la cookie de sesión (SameSite=strict),
 * y el servidor respondía «No autorizado». Mientras llegan, queda el enlace /api (sirve en computadora).
 */
function useEnlacesFirmados(id: string, docs: Array<{ t: string; url?: string | null }>): Record<string, string> {
  const conUrl = docs.filter(d => d.url);
  return useQuery({
    queryKey: ['gerencia', 'oc-documentos', id, conUrl.map(d => d.url).join('|')],
    enabled: conUrl.length > 0,
    staleTime: 30 * 60_000,
    queryFn: async () => {
      const out: Record<string, string> = {};
      await Promise.all(conUrl.map(async d => {
        try {
          const ruta = String(d.url).replace(/^\/api/, '');
          const r = await api<{ url?: string }>(`${ruta}${ruta.includes('?') ? '&' : '?'}enlace=1`);
          if (r.url) out[d.t] = r.url;
        } catch { /* queda el enlace /api */ }
      }));
      return out;
    },
  }).data ?? {};
}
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

/** Fila de la lista: se toca para abrir; a la derecha aprueba, a la izquierda abre el rechazo */
function Fila({ o, puedeAprobar, onAbrir, onAprobar, onRechazar, indice, activa }: {
  o: OrdenCompra; puedeAprobar: boolean; onAbrir: () => void; onAprobar: () => void; onRechazar: () => void; indice: number; activa: boolean;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const g = useRef<{ x: number; y: number; dx: number; horizontal: boolean | null } | null>(null);
  // Hubo deslizamiento: el click que llega después no abre la orden
  const deslizo = useRef(false);
  const [dx, setDx] = useState(0);
  const urgente = prioridadUrgente(o.prioridad);
  const devuelta = categoriaOc(o.estado) === 'observada';
  const UMBRAL = 96;

  function abajo(e: PE<HTMLButtonElement>) {
    deslizo.current = false;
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
    if (s.horizontal) {
      // Pasado el umbral la fila sigue, pero frenada (como en iOS)
      const lim = (v: number) => (Math.abs(v) > UMBRAL ? Math.sign(v) * (UMBRAL + (Math.abs(v) - UMBRAL) * 0.5) : v);
      if ((Math.abs(s.dx) < UMBRAL) !== (Math.abs(mx) < UMBRAL)) haptic('selection');
      s.dx = mx;
      setDx(lim(mx));
    }
  }
  function arriba() {
    const s = g.current;
    g.current = null;
    if (!s) return;
    deslizo.current = !!s.horizontal;
    if (s.horizontal && s.dx > UMBRAL) { setDx(700); haptic('success'); setTimeout(onAprobar, 200); return; }
    if (s.horizontal && s.dx < -UMBRAL) { setDx(0); setTimeout(onRechazar, 0); return; }
    setDx(0);
  }
  // Abrir va en el click y no al soltar: si se abría al soltar, el click de ese mismo toque caía sobre el velo
  // recién puesto y cerraba la hoja (en el celular solo se quedaba abierta manteniendo presionado).
  function click() {
    if (deslizo.current) { deslizo.current = false; return; }
    onAbrir();
  }

  const lado = dx > 0 ? 'aprobar' : dx < 0 ? 'rechazar' : '';
  return (
    <li className={`bam-fila${activa ? ' is-activa' : ''}`} style={{ animationDelay: `${Math.min(indice, 10) * 45}ms` }}>
      <span className={`bam-fila__fondo bam-fila__fondo--${lado || 'nada'}`} aria-hidden style={{ opacity: Math.min(1, Math.abs(dx) / UMBRAL) }}>
        {lado === 'rechazar' ? <><X size={18} /> Rechazar</> : <><Check size={18} /> Aprobar</>}
      </span>
      <button ref={ref} type="button" className={`bam-fila__frente${dx ? ' is-arrastrando' : ''}`}
        style={{ transform: dx ? `translateX(${dx}px)` : undefined }}
        onPointerDown={abajo} onPointerMove={mover} onPointerUp={arriba} onPointerCancel={() => { g.current = null; setDx(0); }}
        onClick={click}>
        <span className="bam-fila__txt">
          <span className="bam-fila__prov">{urgente && <span className="bam-punto" aria-label="Urgente" />}{nombreProv(o.proveedor_nombre) || 'Sin proveedor'}</span>
          <span className="bam-fila__meta">{o.id}{o.placa ? ` · ${o.placa}` : ''}{devuelta ? ' · devuelta' : ''}</span>
        </span>
        <span className="bam-fila__monto">{formatMoneda(o.total_oc, o.moneda)}</span>
      </button>
    </li>
  );
}

/** Aprobar: se mantiene presionado y se llena (así no se aprueba por accidente) */
function BotonAprobar({ onListo, disabled }: { onListo: () => void; disabled?: boolean }) {
  const [k, setK] = useState(0);
  const [pista, setPista] = useState(false);
  const raf = useRef(0);
  const listo = useRef(false);
  const t0 = useRef(0);
  const empezar = () => {
    if (disabled) return;
    listo.current = false;
    setPista(false);
    t0.current = performance.now();
    const paso = (t: number) => {
      const p = Math.min(1, (t - t0.current) / 700);
      setK(p);
      if (p < 1) raf.current = requestAnimationFrame(paso);
      else { listo.current = true; haptic('success'); onListo(); }
    };
    haptic('selection');
    raf.current = requestAnimationFrame(paso);
  };
  const soltar = () => {
    cancelAnimationFrame(raf.current);
    if (listo.current) return;
    // Un toque corto: se recuerda que hay que mantener
    if (performance.now() - t0.current < 250) { setPista(true); haptic('warning'); }
    setK(0);
  };
  useEffect(() => () => cancelAnimationFrame(raf.current), []);
  useEffect(() => { if (!pista) return; const t = setTimeout(() => setPista(false), 1800); return () => clearTimeout(t); }, [pista]);
  return (
    <button type="button" className={`bam-aprobar${k > 0.45 ? ' is-lleno' : ''}${pista ? ' is-pista' : ''}`} disabled={disabled}
      onPointerDown={empezar} onPointerUp={soltar} onPointerLeave={() => { if (k > 0) soltar(); }} onPointerCancel={soltar}
      onKeyDown={e => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); empezar(); } }}
      onKeyUp={e => { if (e.key === 'Enter' || e.key === ' ') soltar(); }}
      onContextMenu={e => e.preventDefault()}>
      <span className="bam-aprobar__relleno" style={{ width: `${k * 100}%` }} aria-hidden />
      <span className="bam-aprobar__txt">
        <span><Check size={18} aria-hidden /> {k >= 1 ? 'Aprobada' : 'Aprobar'}</span>
        <small>Mantén presionado</small>
      </span>
    </button>
  );
}

/** Una fila de dato, como en Ajustes del celular */
function Dato({ k, v, mono }: { k: string; v: ReactNode; mono?: boolean }) {
  if (v == null || v === '' || v === '—') return null;
  return <div className="bam-dato"><span>{k}</span><strong className={mono ? 'bam-mono' : undefined}>{v}</strong></div>;
}

const fechaLarga = (f: string | null) => {
  if (!f) return '';
  const d = new Date(String(f).slice(0, 10) + 'T12:00:00');
  return Number.isNaN(d.getTime()) ? String(f) : d.toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric' });
};

/** La orden completa: lo esencial arriba, el resto en grupos, y la decisión siempre abajo */
function HojaOrden({ o, historial, puedeAccionar, onCerrar, onAprobar, onDecidir, enviando, rechazoAbierto }: {
  o: OrdenCompra; historial: OrdenCompra[]; puedeAccionar: boolean; enviando: boolean; rechazoAbierto: boolean;
  onCerrar: () => void; onAprobar: () => void; onDecidir: (tipo: 'Observado' | 'Rechazado', texto: string) => void;
}) {
  const [abierto, setAbierto] = useState(rechazoAbierto);
  const [tipo, setTipo] = useState<'Observado' | 'Rechazado'>('Rechazado');
  const [motivos, setMotivos] = useState<string[]>([]);
  const [nota, setNota] = useState('');
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { setAbierto(rechazoAbierto); setTipo('Rechazado'); setMotivos([]); setNota(''); setError(null); }, [o.id, rechazoAbierto]);
  useEffect(() => { if (abierto) panel.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [abierto]);

  const alertas = useMemo(() => alertasDe(o, historial), [o, historial]);
  const conServicios = o.items.some(it => /^SERV-/i.test(it.inventario_id ?? ''));
  const llantas = useLlantasReencauche(o.id, conServicios).data ?? [];
  const solicitante = nombreLimpio(o.solicitante || o.autoriza || o.creador_nombre || o.creado_por);
  const igv = desgloseIgv(o.total_oc, o.tipo_igv);
  const credito = /cr[eé]dito/i.test(o.condicion_pago ?? '');
  const docs = [
    { t: 'Cotización', url: o.url_cotizacion_presigned },
    { t: 'Factura', url: o.url_factura_presigned },
  ];
  const firmados = useEnlacesFirmados(o.id, docs);

  function enviar() {
    const texto = [motivos.join(', '), nota.trim()].filter(Boolean).join('. ');
    if (!texto) { setError('Elige un motivo o escribe una nota para Compras.'); haptic('warning'); return; }
    onDecidir(tipo, texto);
  }

  return (
    <>
      <div className="bam-hoja__barra">
        <button type="button" className="bam-hoja__agarre" aria-label="Cerrar" onClick={onCerrar} />
        <div className="bam-hoja__cab">
          <span className="bam-avatar" aria-hidden>{iniciales(nombreProv(o.proveedor_nombre))}</span>
          <div className="bam-hoja__quien">
            <strong>{nombreProv(o.proveedor_nombre) || 'Sin proveedor'}</strong>
            <span>{o.id} · {fechaLarga(o.fecha)}</span>
          </div>
          <button type="button" className="bam-x" aria-label="Cerrar" onClick={onCerrar}><X size={18} /></button>
        </div>
      </div>

      <div className="bam-hoja__cuerpo">
        <div className="bam-hoja__monto">
          <span>{formatMoneda(o.total_oc, o.moneda)}</span>
          <div className="bam-hoja__monto-sub">
            {o.moneda === 'USD' && <small>{formatSoles(soles(o))}</small>}
            {prioridadUrgente(o.prioridad) && <span className="bam-urgente">Urgente</span>}
            {categoriaOc(o.estado) === 'observada' && <span className="bam-urgente bam-urgente--azul">Devuelta antes</span>}
          </div>
        </div>
        {(o.motivo_entrada || o.observaciones) && <p className="bam-hoja__motivo">{o.motivo_entrada || o.observaciones}</p>}

        {alertas.length > 0 && (
          <div className="bam-alertas">
            {alertas.map(a => (
              <div key={a.texto} className={`bam-alerta bam-alerta--${a.tono}`}>
                {a.tono === 'aviso' ? <AlertTriangle size={15} aria-hidden /> : <CheckCircle2 size={15} aria-hidden />}{a.texto}
              </div>
            ))}
          </div>
        )}

        <section className="bam-grupo" aria-label="Ítems">
          <h3 className="bam-grupo__t">{o.items.length} {o.items.length === 1 ? 'ítem' : 'ítems'}</h3>
          <ul className="bam-grupo__caja bam-items">
            {o.items.map((it, i) => {
              const ll = llantas.filter(l => l.inventario_id === it.inventario_id);
              return (
                <li key={it.id ?? i}>
                  <div className="bam-item">
                    <span>{it.descripcion}<small>{it.cantidad} × {formatMoneda(it.costo_unitario, o.moneda)}</small></span>
                    <strong>{formatMoneda(it.importe, o.moneda)}</strong>
                  </div>
                  {ll.length > 0 && <LlantasDeLinea llantas={ll} cantidad={it.cantidad} moneda={o.moneda} />}
                </li>
              );
            })}
            <li className="bam-totales">
              {igv.igv > 0 && <><Dato k="Subtotal" v={formatMoneda(igv.gravado, o.moneda)} /><Dato k="IGV 18 %" v={formatMoneda(igv.igv, o.moneda)} /></>}
              <Dato k="Total" v={formatMoneda(o.total_oc, o.moneda)} />
            </li>
          </ul>
        </section>

        <section className="bam-grupo" aria-label="Datos de la orden">
          <h3 className="bam-grupo__t">Datos</h3>
          <div className="bam-grupo__caja">
            <Dato k="Solicitante" v={solicitante} />
            <Dato k="Placa" v={o.placa} mono />
            <Dato k="Orden de trabajo" v={o.ot_id} mono />
            <Dato k="Pago" v={credito ? `A crédito, ${o.dias_credito ?? 0} días` : 'Al contado'} />
            {o.moneda === 'USD' && <Dato k="Tipo de cambio" v={o.tipo_cambio ? Number(o.tipo_cambio).toFixed(3) : ''} />}
          </div>
        </section>

        <section className="bam-grupo" aria-label="Proveedor">
          <h3 className="bam-grupo__t">Proveedor</h3>
          <div className="bam-grupo__caja">
            <Dato k="Razón social" v={nombreProv(o.proveedor_nombre)} />
            <Dato k="RUC" v={o.proveedor_ruc && o.proveedor_ruc !== '-' ? o.proveedor_ruc : ''} mono />
            <Dato k="Teléfono" v={o.proveedor_telefono ? <a href={`tel:${o.proveedor_telefono}`}>{o.proveedor_telefono}</a> : ''} />
          </div>
        </section>

        <section className="bam-grupo" aria-label="Documentos">
          <h3 className="bam-grupo__t">Documentos</h3>
          <div className="bam-grupo__caja">
            {docs.map(d => d.url ? (
              <a key={d.t} className="bam-doc" href={firmados[d.t] ?? d.url} target="_blank" rel="noopener noreferrer">
                <FileText size={18} aria-hidden /><span>{d.t}</span><ChevronRight size={16} aria-hidden />
              </a>
            ) : (
              <div key={d.t} className="bam-doc bam-doc--falta"><FileText size={18} aria-hidden /><span>{d.t}</span><small>Sin archivo</small></div>
            ))}
          </div>
        </section>

        {puedeAccionar && abierto && (
          <div className="bam-motivos" ref={panel}>
            <div className="bam-seg" role="group" aria-label="Qué hacer con la orden">
              <button type="button" aria-pressed={tipo === 'Rechazado'} onClick={() => setTipo('Rechazado')}>Rechazar</button>
              <button type="button" aria-pressed={tipo === 'Observado'} onClick={() => setTipo('Observado')}>Devolver para corregir</button>
            </div>
            <span className="bam-motivos__t">Motivo</span>
            <div className="bam-chips">
              {MOTIVOS.map(m => (
                <button key={m} type="button" className="bam-chip" aria-pressed={motivos.includes(m)}
                  onClick={() => { setMotivos(x => (x.includes(m) ? x.filter(y => y !== m) : [...x, m])); setError(null); }}>{m}</button>
              ))}
            </div>
            <textarea className="input bam-nota" rows={2} value={nota} placeholder="Nota para Compras (opcional)"
              onChange={e => { setNota(e.target.value); setError(null); }} />
            {error && <span className="bam-error" role="alert">{error}</span>}
          </div>
        )}
      </div>

      {puedeAccionar && (
        <div className="bam-acciones">
          {abierto ? (
            <>
              <button type="button" className="bam-cancelar" onClick={() => setAbierto(false)} disabled={enviando}>Cancelar</button>
              <button type="button" className={`bam-enviar bam-enviar--${tipo === 'Rechazado' ? 'rojo' : 'ambar'}`} onClick={enviar} disabled={enviando}>
                {tipo === 'Rechazado' ? 'Rechazar orden' : 'Devolver a Compras'}
              </button>
            </>
          ) : (
            <>
              <button type="button" className="bam-rechazar" onClick={() => { setAbierto(true); haptic('selection'); }} disabled={enviando}>
                <X size={18} aria-hidden /> Rechazar
              </button>
              <BotonAprobar onListo={onAprobar} disabled={enviando} />
            </>
          )}
        </div>
      )}
    </>
  );
}

export function BandejaAprobacionMovil({ ordenes, puedeAccionar }: { ordenes: OrdenCompra[]; puedeAccionar: boolean }) {
  const qc = useQueryClient();
  const [q, setQ] = useState('');
  const [filtro, setFiltro] = useState<Filtro>('todas');
  const [abiertaId, setAbiertaId] = useState<string | null>(null);
  // Deslizar a la izquierda abre la orden con el rechazo ya abierto
  const [rechazoDe, setRechazoDe] = useState<string | null>(null);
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
            <Fila key={o.id} o={o} indice={i} activa={o.id === abiertaId} puedeAprobar={puedeAccionar} onAbrir={() => { setRechazoDe(null); setAbiertaId(o.id); haptic('selection'); }} onAprobar={() => aprobar(o, false)}
              onRechazar={() => { setRechazoDe(o.id); setAbiertaId(o.id); }} />
          ))}
        </ul>
      )}
      {puedeAccionar && porDecidir.length > 0 && <p className="bam-ayuda">Toca una orden para abrirla · desliza → para aprobar o ← para rechazar</p>}
      </div>

      {flotante(<>
      <div className={`bam-velo${abierta ? ' is-on' : ''}`} aria-hidden onClick={() => setAbiertaId(null)} />
      <section className={`bam-hoja${abierta ? ' is-on' : ''}`} role={ancho ? 'region' : 'dialog'} aria-modal={ancho ? undefined : true} aria-label={abierta ? `Orden ${abierta.id}` : 'Orden'}>
        {!abierta && <div className="bam-hoja__nada"><ChevronRight size={28} aria-hidden /><span>Elige una orden de la lista</span></div>}
        {abierta && (
          <HojaOrden o={abierta} historial={ordenes} puedeAccionar={puedeAccionar} enviando={enviando}
            rechazoAbierto={rechazoDe === abierta.id}
            onCerrar={() => setAbiertaId(null)} onAprobar={() => aprobar(abierta, true)}
            onDecidir={(tipo, texto) => void devolver(abierta, tipo, texto)} />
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

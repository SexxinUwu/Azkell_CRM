// Bandeja de aprobación de compras de Gerencia (celular, tablet y computadora).
// Arriba los indicadores; la lista con lo que se compra, quién lo pide, hace cuánto y sus alertas; la orden completa
// en una hoja (celular) o a la derecha (tablet y computadora). Solo dos decisiones: Aprobar y Rechazar.
// Toda aprobación pasa por una confirmación (también al deslizar una fila a la derecha) y aun así se puede deshacer unos segundos.
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as PE, type ReactNode } from 'react';
import { AlertTriangle, Check, CheckCircle2, ChevronRight, Clock, FileText, Search, ShieldAlert, Undo2, X } from 'lucide-react';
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
const MOTIVOS = ['Precio alto', 'Falta cotización', 'No es urgente', 'Pedir otro proveedor', 'Datos incompletos'];

type Filtro = 'todas' | 'urgentes' | 'alertas' | 'altas';

interface Alerta { tono: 'aviso' | 'bien'; texto: string; corto: string }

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

/** Sin el RUC que a veces viene pegado al nombre: «EMPRESA S.A (20100292875)» → «EMPRESA S.A» */
const nombreProv = (s: string | null) => (s ?? '').replace(/\s*\(\d{8,11}\)\s*$/, '').trim();
const soles = (o: OrdenCompra) => Number(o.total_pen) || 0;
const iniciales = (s: string) => s.replace(/S\.?A\.?C?\.?|E\.?I\.?R\.?L\.?/gi, '').trim().split(/\s+/).slice(0, 2).map(p => p[0] ?? '').join('').toUpperCase() || '·';
const fechaDe = (o: OrdenCompra) => String(o.fecha ?? '').slice(0, 10);
const unitSoles = (o: OrdenCompra, costo: number) => costo * (o.moneda === 'USD' ? Number(o.tipo_cambio) || 0 : 1);
const diasDesde = (o: OrdenCompra) => {
  const t = Date.parse(`${fechaDe(o)}T12:00:00`);
  return Number.isNaN(t) ? 0 : Math.max(0, Math.floor((Date.now() - t) / 86_400_000));
};
const haceTexto = (d: number) => (d === 0 ? 'hoy' : d === 1 ? 'ayer' : `hace ${d} d`);
const fechaLarga = (f: string | null) => {
  if (!f) return '';
  const d = new Date(String(f).slice(0, 10) + 'T12:00:00');
  return Number.isNaN(d.getTime()) ? String(f) : d.toLocaleDateString('es-PE', { day: 'numeric', month: 'short', year: 'numeric' });
};
/** Qué se compra, en pocas palabras: el motivo o el primer ítem (y cuántos más) */
const resumenDe = (o: OrdenCompra) => {
  const primero = o.items[0]?.descripcion ?? '';
  const base = (o.motivo_entrada || primero || '').trim();
  const corto = base.length > 42 ? `${base.slice(0, 40).trim()}…` : base;
  return !o.motivo_entrada && o.items.length > 1 ? `${corto} y ${o.items.length - 1} más` : corto;
};
const solicitanteDe = (o: OrdenCompra) => nombreLimpio(o.solicitante || o.autoriza || o.creador_nombre || o.creado_por);
const mismoProv = (a: OrdenCompra, b: OrdenCompra) => (a.proveedor_nombre ?? '').trim().toUpperCase() === (b.proveedor_nombre ?? '').trim().toUpperCase();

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
        if (dif >= 10) out.push({ tono: 'aviso', corto: `+${dif} % precio`, texto: `${it.descripcion}: ${dif} % más caro que la última compra (${formatSoles(antes)} c/u)` });
        else if (dif <= -10) out.push({ tono: 'bien', corto: `${dif} % precio`, texto: `${it.descripcion}: ${-dif} % más barato que la última compra` });
      }
      break;
    }
  }
  if (comparadas > 0 && !out.length) out.push({ tono: 'bien', corto: 'Precio en línea', texto: 'Precios en línea con las últimas compras' });
  const prov = (o.proveedor_nombre ?? '').trim();
  if (prov && !historial.some(h => h.id !== o.id && mismoProv(h, o) && fechaDe(h) <= fechaDe(o))) {
    out.push({ tono: 'aviso', corto: 'Proveedor nuevo', texto: 'Proveedor nuevo: es su primera compra' });
  }
  if (!o.url_cotizacion_presigned) out.push({ tono: 'aviso', corto: 'Sin cotización', texto: 'Sin cotización adjunta' });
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
      setV(a + (valor - a) * (1 - Math.pow(1 - k, 3)));
      if (k < 1) raf = requestAnimationFrame(paso); else desde.current = valor;
    };
    raf = requestAnimationFrame(paso);
    return () => { cancelAnimationFrame(raf); desde.current = valor; };
  }, [valor, ms]);
  return v;
}

/**
 * Tablet y computadora: la bandeja ocupa justo el alto libre de la pantalla (desde donde empieza hasta el borde,
 * o hasta la barra de módulos en tablet). La página no se desplaza; solo la lista y el detalle, cada uno por dentro.
 */
function useAltoLibre(activo: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [alto, setAlto] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!activo) { setAlto(null); return; }
    const medir = () => {
      const el = ref.current;
      if (!el) return;
      const dock = document.querySelector<HTMLElement>('nav[aria-label="Módulos"]');
      const dockTop = dock && getComputedStyle(dock).display !== 'none' ? dock.getBoundingClientRect().top : null;
      const fin = dockTop != null ? dockTop - 16 : window.innerHeight - 40;
      setAlto(Math.max(420, Math.floor(fin - el.getBoundingClientRect().top)));
    };
    medir();
    window.addEventListener('resize', medir);
    const t = setTimeout(medir, 300);
    return () => { window.removeEventListener('resize', medir); clearTimeout(t); };
  }, [activo]);
  return { ref, alto };
}

/** Fila de la lista: se toca para abrir; a la derecha pide aprobar (con confirmación), a la izquierda abre el rechazo */
function Fila({ o, alertas, puedeAprobar, onAbrir, onAprobar, onRechazar, indice, activa }: {
  o: OrdenCompra; alertas: Alerta[]; puedeAprobar: boolean; onAbrir: () => void; onAprobar: () => void; onRechazar: () => void; indice: number; activa: boolean;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const g = useRef<{ x: number; y: number; dx: number; horizontal: boolean | null } | null>(null);
  // Hubo deslizamiento: el click que llega después no abre la orden
  const deslizo = useRef(false);
  const [dx, setDx] = useState(0);
  const urgente = prioridadUrgente(o.prioridad);
  const UMBRAL = 96;
  const aviso = alertas.find(a => a.tono === 'aviso');
  const dias = diasDesde(o);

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
    setDx(0);
    if (s.horizontal && s.dx > UMBRAL) { haptic('selection'); setTimeout(onAprobar, 0); return; }
    if (s.horizontal && s.dx < -UMBRAL) { setTimeout(onRechazar, 0); }
  }
  // Abrir va en el click y no al soltar: si se abría al soltar, el click de ese mismo toque caía sobre el velo
  // recién puesto y cerraba la hoja (en el celular solo se quedaba abierta manteniendo presionado).
  function click() {
    if (deslizo.current) { deslizo.current = false; return; }
    onAbrir();
  }

  const lado = dx > 0 ? 'aprobar' : dx < 0 ? 'rechazar' : '';
  const prov = nombreProv(o.proveedor_nombre) || 'Sin proveedor';
  return (
    <li className={`bam-fila${activa ? ' is-activa' : ''}`} style={{ animationDelay: `${Math.min(indice, 10) * 40}ms` }}>
      <span className={`bam-fila__fondo bam-fila__fondo--${lado || 'nada'}`} aria-hidden style={{ opacity: Math.min(1, Math.abs(dx) / UMBRAL) }}>
        {lado === 'rechazar' ? <><X size={18} /> Rechazar</> : <><Check size={18} /> Aprobar</>}
      </span>
      <button ref={ref} type="button" className={`bam-fila__frente${dx ? ' is-arrastrando' : ''}`}
        style={{ transform: dx ? `translateX(${dx}px)` : undefined }}
        onPointerDown={abajo} onPointerMove={mover} onPointerUp={arriba} onPointerCancel={() => { g.current = null; setDx(0); }}
        onClick={click}>
        <span className={`bam-avatar bam-avatar--sm${urgente ? ' bam-avatar--urgente' : ''}`} aria-hidden>{iniciales(prov)}</span>
        <span className="bam-fila__txt">
          <span className="bam-fila__prov">{prov}</span>
          <span className="bam-fila__meta">{resumenDe(o) || o.id}</span>
          <span className="bam-fila__meta bam-fila__meta--sub">
            {solicitanteDe(o) ? `${solicitanteDe(o)} · ` : ''}<span className={dias >= 7 ? 'bam-viejo' : undefined}>{haceTexto(dias)}</span>{o.placa ? ` · ${o.placa}` : ''}
          </span>
        </span>
        <span className="bam-fila__der">
          <span className="bam-fila__monto">{formatMoneda(o.total_oc, o.moneda)}</span>
          {urgente ? <span className="bam-tag bam-tag--urgente">Urgente</span>
            : aviso ? <span className="bam-tag bam-tag--aviso">{aviso.corto}</span>
              : o.moneda === 'USD' ? <span className="bam-fila__sub">{formatSoles(soles(o))}</span> : null}
        </span>
      </button>
    </li>
  );
}

/** Una fila de dato, como en Ajustes del celular */
function Dato({ k, v, mono }: { k: string; v: ReactNode; mono?: boolean }) {
  if (v == null || v === '' || v === '—') return null;
  return <div className="bam-dato"><span>{k}</span><strong className={mono ? 'bam-mono' : undefined}>{v}</strong></div>;
}

/** Confirmación antes de aprobar: qué se aprueba, por cuánto y qué pasa después */
function ConfirmarAprobacion({ o, onCancelar, onConfirmar }: { o: OrdenCompra; onCancelar: () => void; onConfirmar: () => void }) {
  const boton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    boton.current?.focus({ preventScroll: true });
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onCancelar(); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [onCancelar]);
  const credito = /cr[eé]dito/i.test(o.condicion_pago ?? '');
  const n = o.items.length;
  return createPortal(
    <div className="bam-confirma" role="presentation" onClick={onCancelar}>
      <div className="bam-confirma__caja" role="alertdialog" aria-modal="true" aria-labelledby="bam-confirma-t" onClick={e => e.stopPropagation()}>
        <span className="bam-confirma__icono" aria-hidden><Check size={22} /></span>
        <h2 id="bam-confirma-t" className="bam-confirma__t">¿Aprobar esta orden?</h2>
        <p className="bam-confirma__quien">{nombreProv(o.proveedor_nombre) || 'Sin proveedor'} · {o.id}</p>
        <div className="bam-confirma__monto">{formatMoneda(o.total_oc, o.moneda)}</div>
        {o.moneda === 'USD' && <div className="bam-confirma__sub">{formatSoles(soles(o))}</div>}
        <p className="bam-confirma__det">
          {n} {n === 1 ? 'ítem' : 'ítems'} · {credito ? `a crédito, ${o.dias_credito ?? 0} días` : 'al contado'} · pasa a Tesorería para el pago
        </p>
        <div className="bam-confirma__botones">
          <button type="button" className="bam-btn bam-btn--suave" onClick={onCancelar}>Cancelar</button>
          <button ref={boton} type="button" className="bam-btn bam-btn--verde" onClick={onConfirmar}><Check size={18} aria-hidden /> Confirmar</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** La orden completa: cabecera con el monto, el detalle en dos columnas (en pantallas anchas) y la decisión siempre abajo */
function HojaOrden({ o, historial, puedeAccionar, onCerrar, onAprobar, onRechazar, enviando, rechazoAbierto }: {
  o: OrdenCompra; historial: OrdenCompra[]; puedeAccionar: boolean; enviando: boolean; rechazoAbierto: boolean;
  onCerrar: () => void; onAprobar: () => void; onRechazar: (texto: string) => void;
}) {
  const [abierto, setAbierto] = useState(rechazoAbierto);
  const [motivos, setMotivos] = useState<string[]>([]);
  const [nota, setNota] = useState('');
  const [error, setError] = useState<string | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => { setAbierto(rechazoAbierto); setMotivos([]); setNota(''); setError(null); }, [o.id, rechazoAbierto]);
  useEffect(() => { if (abierto) panel.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [abierto]);

  const alertas = useMemo(() => alertasDe(o, historial), [o, historial]);
  const conServicios = o.items.some(it => /^SERV-/i.test(it.inventario_id ?? ''));
  const llantas = useLlantasReencauche(o.id, conServicios).data ?? [];
  const igv = desgloseIgv(o.total_oc, o.tipo_igv);
  const credito = /cr[eé]dito/i.test(o.condicion_pago ?? '');
  const dias = diasDesde(o);
  const docs = [
    { t: 'Cotización', url: o.url_cotizacion_presigned },
    { t: 'Factura', url: o.url_factura_presigned },
  ];
  const firmados = useEnlacesFirmados(o.id, docs);
  // Compras anteriores ya aprobadas al mismo proveedor
  const previas = useMemo(() => historial
    .filter(h => h.id !== o.id && mismoProv(h, o) && categoriaOc(h.estado) === 'aprobada')
    .sort((a, b) => fechaDe(b).localeCompare(fechaDe(a))), [historial, o]);

  function enviar() {
    const texto = [motivos.join(', '), nota.trim()].filter(Boolean).join('. ');
    if (!texto) { setError('Elige un motivo o escribe una nota para Compras.'); haptic('warning'); return; }
    onRechazar(texto);
  }

  return (
    <>
      <div className="bam-hoja__barra">
        <button type="button" className="bam-hoja__agarre" aria-label="Cerrar" onClick={onCerrar} />
        <div className="bam-hoja__cab">
          <span className={`bam-avatar${prioridadUrgente(o.prioridad) ? ' bam-avatar--urgente' : ''}`} aria-hidden>{iniciales(nombreProv(o.proveedor_nombre))}</span>
          <div className="bam-hoja__quien">
            <span className="bam-hoja__ref">{o.id} · {fechaLarga(o.fecha)}</span>
            <strong>{nombreProv(o.proveedor_nombre) || 'Sin proveedor'}</strong>
            <span className="bam-hoja__ref">
              {o.proveedor_ruc && o.proveedor_ruc !== '-' ? `RUC ${o.proveedor_ruc}` : ''}
              {o.proveedor_telefono ? <> · <a href={`tel:${o.proveedor_telefono}`}>{o.proveedor_telefono}</a></> : null}
            </span>
          </div>
          <div className="bam-hoja__cifra">
            <span className="bam-hoja__total">{formatMoneda(o.total_oc, o.moneda)}</span>
            <span className="bam-hoja__ref">
              {o.moneda === 'USD' ? `${formatSoles(soles(o))} · ` : ''}{credito ? `Crédito ${o.dias_credito ?? 0} d` : 'Al contado'}
            </span>
            <span className="bam-hoja__marcas">
              {prioridadUrgente(o.prioridad) && <span className="bam-tag bam-tag--urgente">Urgente</span>}
              <span className={`bam-tag${dias >= 7 ? ' bam-tag--aviso' : ''}`}><Clock size={12} aria-hidden /> {dias === 0 ? 'Hoy' : `${dias} ${dias === 1 ? 'día' : 'días'} esperando`}</span>
            </span>
          </div>
          <button type="button" className="bam-x" aria-label="Cerrar" onClick={onCerrar}><X size={18} /></button>
        </div>
      </div>

      <div className="bam-hoja__cuerpo">
        {(o.motivo_entrada || o.observaciones) && <p className="bam-hoja__motivo">{o.motivo_entrada || o.observaciones}</p>}

        <div className="bam-hoja__cols">
          <div className="bam-hoja__col">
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
          </div>

          <div className="bam-hoja__col">
            <section className="bam-grupo" aria-label="Contexto">
              <h3 className="bam-grupo__t">Contexto</h3>
              <div className="bam-grupo__caja">
                <Dato k="Solicitante" v={solicitanteDe(o)} />
                <Dato k="Placa" v={o.placa} mono />
                <Dato k="Orden de trabajo" v={o.ot_id} mono />
                <Dato k="Pago" v={credito ? `A crédito, ${o.dias_credito ?? 0} días` : 'Al contado'} />
                {o.moneda === 'USD' && <Dato k="Tipo de cambio" v={o.tipo_cambio ? Number(o.tipo_cambio).toFixed(3) : ''} />}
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

            <section className="bam-grupo" aria-label="Historial del proveedor">
              <h3 className="bam-grupo__t">Historial del proveedor</h3>
              <div className="bam-grupo__caja">
                {previas.length === 0 ? (
                  <div className="bam-dato"><span>Sin compras aprobadas antes</span></div>
                ) : (
                  <>
                    <Dato k="Compras aprobadas" v={`${previas.length}`} />
                    <Dato k="Total comprado" v={formatSoles(previas.reduce((s, h) => s + soles(h), 0))} />
                    <Dato k="Última compra" v={`${fechaLarga(previas[0].fecha)} · ${formatMoneda(previas[0].total_oc, previas[0].moneda)}`} />
                  </>
                )}
              </div>
            </section>
          </div>
        </div>

        {puedeAccionar && abierto && (
          <div className="bam-motivos" ref={panel}>
            <span className="bam-motivos__t"><ShieldAlert size={15} aria-hidden /> Motivo del rechazo</span>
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
              <button type="button" className="bam-btn bam-btn--suave" onClick={() => setAbierto(false)} disabled={enviando}>Cancelar</button>
              <button type="button" className="bam-btn bam-btn--rojo" onClick={enviar} disabled={enviando}>Rechazar orden</button>
            </>
          ) : (
            <>
              <button type="button" className="bam-btn bam-btn--rechazar" onClick={() => { setAbierto(true); haptic('selection'); }} disabled={enviando}>
                <X size={18} aria-hidden /> Rechazar
              </button>
              <button type="button" className="bam-btn bam-btn--verde" onClick={onAprobar} disabled={enviando}>
                <Check size={18} aria-hidden /> Aprobar {formatMoneda(o.total_oc, o.moneda)}
              </button>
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
  // Orden que espera la confirmación de aprobar (desde el botón o al deslizar)
  const [confirmar, setConfirmar] = useState<{ o: OrdenCompra; desdeHoja: boolean } | null>(null);
  const [enCurso, setEnCurso] = useState<Record<string, number>>({});
  const [aviso, setAviso] = useState<{ id: string; texto: string; deshacer: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const temporizadores = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const porDecidir = useMemo(() => ordenes
    .filter(o => { const c = categoriaOc(o.estado); return (c === 'pendiente' || c === 'observada') && !enCurso[o.id]; })
    .sort((a, b) => Number(prioridadUrgente(b.prioridad)) - Number(prioridadUrgente(a.prioridad)) || fechaDe(a).localeCompare(fechaDe(b))),
  [ordenes, enCurso]);
  const alertasPor = useMemo(() => new Map(porDecidir.map(o => [o.id, alertasDe(o, ordenes)])), [porDecidir, ordenes]);
  const conAlerta = (o: OrdenCompra) => (alertasPor.get(o.id) ?? []).some(a => a.tono === 'aviso');

  const visibles = useMemo(() => {
    const t = q.trim().toUpperCase();
    return porDecidir.filter(o => {
      if (t && ![o.id, o.proveedor_nombre, o.proveedor_ruc, o.placa, o.solicitante, o.creador_nombre, o.motivo_entrada, String(o.total_oc), ...o.items.map(i => i.descripcion)]
        .some(v => String(v ?? '').toUpperCase().includes(t))) return false;
      if (filtro === 'urgentes') return prioridadUrgente(o.prioridad);
      if (filtro === 'alertas') return (alertasPor.get(o.id) ?? []).some(a => a.tono === 'aviso');
      if (filtro === 'altas') return soles(o) > 1000;
      return true;
    });
  }, [porDecidir, q, filtro, alertasPor]);

  const total = porDecidir.reduce((s, o) => s + soles(o), 0);
  const usd = porDecidir.filter(o => o.moneda === 'USD').reduce((s, o) => s + (Number(o.total_oc) || 0), 0);
  const nUrgentes = porDecidir.filter(o => prioridadUrgente(o.prioridad)).length;
  const nAlertas = porDecidir.filter(conAlerta).length;
  const masVieja = porDecidir.reduce<OrdenCompra | null>((m, o) => (!m || fechaDe(o) < fechaDe(m) ? o : m), null);
  const nAnim = useContador(porDecidir.length);
  const totalAnim = useContador(total);
  const abierta = abiertaId ? ordenes.find(o => o.id === abiertaId) ?? null : null;
  // Tablet y computadora: lista a la izquierda y la orden a la derecha; siempre hay una abierta
  const ancho = useMediaQuery('(min-width: 768px)');
  const { ref: marco, alto } = useAltoLibre(ancho);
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
    haptic('success');
    const estabaAbierta = abiertaId === o.id;
    const sig = estabaAbierta ? siguienteDe(o.id) : null;
    setEnCurso(x => ({ ...x, [o.id]: Date.now() }));
    temporizadores.current.set(o.id, setTimeout(() => { void enviarAprobacion(o.id); }, ESPERA_DESHACER));
    setAviso({ id: o.id, texto: `Aprobada ${o.id}`, deshacer: true });
    // Al aprobar la orden abierta se pasa a la siguiente (en el celular, solo si se aprobó desde la hoja)
    if (estabaAbierta) setAbiertaId(ancho || desdeHoja ? sig?.id ?? null : null);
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

  async function rechazar(o: OrdenCompra, texto: string) {
    setEnviando(true); setError(null);
    try {
      await decidirOrden(o.id, 'Rechazado', texto);
      haptic('warning');
      const sig = siguienteDe(o.id);
      setAviso({ id: o.id, texto: `Rechazada ${o.id}`, deshacer: false });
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
    if (!abierta || confirmar) return;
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
  }, [abierta, ancho, visibles, confirmar]);

  // En el celular la hoja, el velo y el aviso van sobre todo (también sobre la barra de módulos)
  const flotante = (n: ReactNode) => (ancho ? n : createPortal(<div className="bam-capa">{n}</div>, document.body));
  const cerrarConfirmar = useCallback(() => setConfirmar(null), []);

  const kpis = (
    <div className="bam-kpis">
      <div className="bam-kpi bam-kpi--grande">
        <span className="bam-kpi__t">Pendiente de aprobar</span>
        <strong className="bam-kpi__v">{formatSoles(totalAnim)}</strong>
        <span className="bam-kpi__s">{Math.round(nAnim)} {porDecidir.length === 1 ? 'orden' : 'órdenes'}{usd > 0 ? ` · incluye ${formatMoneda(usd, 'USD')}` : ''}</span>
      </div>
      <button type="button" className="bam-kpi" aria-pressed={filtro === 'urgentes'} onClick={() => setFiltro(f => (f === 'urgentes' ? 'todas' : 'urgentes'))}>
        <span className="bam-kpi__t">Urgentes</span>
        <strong className={`bam-kpi__v${nUrgentes ? ' bam-kpi__v--ambar' : ''}`}>{nUrgentes}</strong>
        <span className="bam-kpi__s">{nUrgentes ? 'Ver urgentes' : 'Ninguna'}</span>
      </button>
      <button type="button" className="bam-kpi" aria-pressed={filtro === 'alertas'} onClick={() => setFiltro(f => (f === 'alertas' ? 'todas' : 'alertas'))}>
        <span className="bam-kpi__t">Con alertas</span>
        <strong className={`bam-kpi__v${nAlertas ? ' bam-kpi__v--rojo' : ''}`}>{nAlertas}</strong>
        <span className="bam-kpi__s">Precio, proveedor o cotización</span>
      </button>
      <button type="button" className="bam-kpi" disabled={!masVieja} onClick={() => masVieja && setAbiertaId(masVieja.id)}>
        <span className="bam-kpi__t">Más antigua</span>
        <strong className="bam-kpi__v">{masVieja ? `${diasDesde(masVieja)} d` : '—'}</strong>
        <span className="bam-kpi__s">{masVieja ? masVieja.id : 'Sin pendientes'}</span>
      </button>
    </div>
  );

  return (
    <div className="bam" ref={marco} style={alto ? { height: alto } : undefined}>
      {kpis}
      <div className="bam-cuerpo">
        <div className="bam-col">
          <div className="bam-col__barra">
            <label className="bam-buscar">
              <Search size={16} aria-hidden />
              <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="Proveedor, N°, placa, ítem o monto" aria-label="Buscar órdenes" />
            </label>
            <div className="bam-chips bam-chips--filtro" role="group" aria-label="Filtrar">
              {([['todas', `Todas ${porDecidir.length}`], ['urgentes', `Urgentes ${nUrgentes}`], ['alertas', `Con alerta ${nAlertas}`], ['altas', 'Más de S/ 1,000']] as Array<[Filtro, string]>).map(([k, t]) => (
                <button key={k} type="button" className="bam-chip" aria-pressed={filtro === k} onClick={() => { setFiltro(k); haptic('selection'); }}>{t}</button>
              ))}
            </div>
          </div>

          {error && <div className="bam-alerta bam-alerta--aviso" role="alert" onClick={() => setError(null)}><AlertTriangle size={15} aria-hidden />{error}</div>}

          <div className="bam-col__lista">
            {porDecidir.length === 0 ? (
              <div className="bam-vacio"><CheckCircle2 size={44} aria-hidden /><strong>Todo al día</strong><span>No hay órdenes por aprobar.</span></div>
            ) : visibles.length === 0 ? (
              <div className="bam-vacio"><Search size={32} aria-hidden /><strong>Sin coincidencias</strong>
                <button type="button" className="bam-chip" onClick={() => { setQ(''); setFiltro('todas'); }}>Ver todas</button></div>
            ) : (
              <ul className="bam-lista">
                {visibles.map((o, i) => (
                  <Fila key={o.id} o={o} alertas={alertasPor.get(o.id) ?? []} indice={i} activa={o.id === abiertaId} puedeAprobar={puedeAccionar}
                    onAbrir={() => { setRechazoDe(null); setAbiertaId(o.id); haptic('selection'); }}
                    onAprobar={() => setConfirmar({ o, desdeHoja: false })}
                    onRechazar={() => { setRechazoDe(o.id); setAbiertaId(o.id); }} />
                ))}
              </ul>
            )}
            {puedeAccionar && porDecidir.length > 0 && <p className="bam-ayuda">Toca una orden para verla · desliza → para aprobar o ← para rechazar</p>}
          </div>
        </div>

        {flotante(<>
          <div className={`bam-velo${abierta ? ' is-on' : ''}`} aria-hidden onClick={() => setAbiertaId(null)} />
          <section className={`bam-hoja${abierta ? ' is-on' : ''}`} role={ancho ? 'region' : 'dialog'} aria-modal={ancho ? undefined : true} aria-label={abierta ? `Orden ${abierta.id}` : 'Orden'}>
            {!abierta && <div className="bam-hoja__nada"><ChevronRight size={28} aria-hidden /><span>Elige una orden de la lista</span></div>}
            {abierta && (
              <HojaOrden o={abierta} historial={ordenes} puedeAccionar={puedeAccionar} enviando={enviando}
                rechazoAbierto={rechazoDe === abierta.id}
                onCerrar={() => setAbiertaId(null)} onAprobar={() => setConfirmar({ o: abierta, desdeHoja: true })}
                onRechazar={texto => void rechazar(abierta, texto)} />
            )}
          </section>

          <div className={`bam-aviso${aviso ? ' is-on' : ''}${abierta && !ancho ? ' is-sobre-hoja' : ''}`} role="status">
            <span>{aviso?.texto}</span>
            {aviso?.deshacer && <button type="button" onClick={deshacer}><Undo2 size={15} aria-hidden /> Deshacer</button>}
          </div>
        </>)}
      </div>

      {confirmar && (
        <ConfirmarAprobacion o={confirmar.o} onCancelar={cerrarConfirmar}
          onConfirmar={() => { const c = confirmar; setConfirmar(null); aprobar(c.o, c.desdeHoja); }} />
      )}
    </div>
  );
}

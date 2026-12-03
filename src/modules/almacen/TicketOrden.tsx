import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion, useTransform, type PanInfo } from 'motion/react';
import { AlertTriangle, Check, ChevronDown, ChevronsRight, Pencil, Truck, Wrench, X } from 'lucide-react';
import { formatMoneda } from '../../core/lib/format';
import './ticket-orden.css';

/**
 * Resumen antes de generar una orden, con forma de ticket.
 * - Web (escritorio con mouse): recibo de ticketera que sale impreso; al generar cae el sello.
 * - Tableta y teléfono: pase con muescas y línea perforada; se genera deslizando.
 * Las alertas del sistema (moneda distinta a la de la cuenta, servicio sin OT) van arriba y hay que marcarlas como revisadas.
 */

export interface FilaTicket { cantidad: number; descripcion: string; importe: number }
export interface AvisoTicket { id: string; titulo: string; texto: string }

export interface DatosTicket {
  codigo: string;
  servicio: boolean;
  edicion: boolean;
  empresa: string;
  fecha: Date;
  proveedor: string;
  destino: string;
  pago: string;
  cuenta: string | null;
  moneda: 'PEN' | 'USD';
  tipoCambio: number;
  filas: FilaTicket[];
  conIgv: boolean;
  gravado: number;
  igv: number;
  total: number;
  detraccion: { texto: string; monto: number } | null;
  notasCredito: number;
  neto: number;
  /** Para usarlo fuera de compras (p. ej. salidas): título, verbo del botón, rótulo del origen y filas de datos propias */
  titulo?: string;
  verbo?: string;
  origen?: string;
  detalles?: Array<[string, string]>;
  /** Texto del sello al terminar (por defecto GENERADA o GUARDADA) */
  sello?: string;
  /** Abre la lista de artículos desde el inicio (p. ej. una entrega sin escanear, para revisarla con la vista) */
  verFilas?: boolean;
}

interface Props {
  open: boolean;
  variante: 'recibo' | 'pase';
  datos: DatosTicket;
  avisos: AvisoTicket[];
  generando: boolean;
  generada: boolean;
  onGenerar: () => void;
  onEditar: () => void;
  onCancelar: () => void;
}

const dosDigitos = (n: number) => String(n).padStart(2, '0');
const fechaCorta = (d: Date) => `${dosDigitos(d.getDate())}/${dosDigitos(d.getMonth() + 1)}/${d.getFullYear()} · ${dosDigitos(d.getHours())}:${dosDigitos(d.getMinutes())}`;

/** Código de barras decorativo, siempre igual para el mismo N° de orden */
function Barras({ texto, alto = 38 }: { texto: string; alto?: number }) {
  const ancho = 220;
  const barras = useMemo(() => {
    let s = 7;
    for (const c of texto) s = (Math.imul(s, 31) + c.charCodeAt(0)) >>> 0;
    const out: Array<[number, number]> = [];
    let x = 0;
    while (x < ancho) {
      s = (Math.imul(s, 1103515245) + 12345) >>> 0;
      const w = 1 + ((s >>> 16) % 3);
      out.push([x, Math.min(w, ancho - x)]);
      x += w + 1 + ((s >>> 21) % 2);
    }
    return out;
  }, [texto]);
  return (
    <svg className="tko-barras" viewBox={`0 0 ${ancho} ${alto}`} preserveAspectRatio="none" aria-hidden="true">
      {barras.map(([x, w]) => <rect key={x} x={x} width={w} height={alto} fill="currentColor" />)}
    </svg>
  );
}

export function TicketOrden({ open, variante, datos, avisos, generando, generada, onGenerar, onEditar, onCancelar }: Props) {
  const [revisado, setRevisado] = useState(false);
  const [sacudir, setSacudir] = useState(0);
  const botonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => { if (open) setRevisado(false); }, [open]);

  const faltaRevisar = avisos.length > 0 && !revisado;
  /** Genera solo si las alertas están revisadas; si no, las sacude para que se vean */
  function intentar(): boolean {
    if (generando || generada) return false;
    if (faltaRevisar) { setSacudir(n => n + 1); return false; }
    onGenerar();
    return true;
  }

  // Escape vuelve al formulario (sin cerrar la hoja de atrás); Enter genera en web
  const intentarRef = useRef(intentar);
  intentarRef.current = intentar;
  useEffect(() => {
    if (!open) return;
    const tecla = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); if (!generando && !generada) onEditar(); }
      else if (ev.key === 'Enter' && variante === 'recibo' && (ev.target as HTMLElement)?.tagName !== 'INPUT') { ev.preventDefault(); intentarRef.current(); }
    };
    window.addEventListener('keydown', tecla, true);
    const t = window.setTimeout(() => botonRef.current?.focus({ preventScroll: true }), 50);
    return () => { window.removeEventListener('keydown', tecla, true); window.clearTimeout(t); };
  }, [open, variante, generando, generada, onEditar]);

  const dinero = (n: number) => formatMoneda(n, datos.moneda);
  const titulo = datos.titulo ?? (datos.servicio ? 'Orden de servicio' : 'Orden de compra');
  const verbo = datos.edicion ? 'Guardar cambios' : datos.verbo ?? 'Generar orden';

  const bloqueAvisos = avisos.length > 0 && (
    <motion.div key={sacudir} className="tko-avisos" animate={sacudir ? { x: [0, -10, 10, -6, 6, 0] } : undefined} transition={{ duration: 0.4 }}>
      {avisos.map(a => (
        <div key={a.id} className="tko-aviso" role="alert">
          <AlertTriangle size={18} aria-hidden="true" />
          <div><strong>{a.titulo}</strong><span>{a.texto}</span></div>
        </div>
      ))}
      <label className={`tko-revisado${revisado ? ' tko-revisado--ok' : ''}${sacudir && !revisado ? ' tko-revisado--falta' : ''}`}>
        <input type="checkbox" checked={revisado} onChange={ev => setRevisado(ev.target.checked)} />
        <span className="tko-revisado__caja">{revisado && <Check size={13} strokeWidth={3} />}</span>
        {avisos.length > 1 ? 'Revisé los avisos y quiero continuar' : 'Revisé el aviso y quiero continuar'}
      </label>
    </motion.div>
  );

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div key="tko" className={`tko-escena tko-escena--${variante}`} role="dialog" aria-modal="true" aria-label={`Resumen de la ${titulo.toLowerCase()}`}
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}
          onClick={ev => { if (ev.target === ev.currentTarget && !generando && !generada) onEditar(); }}>
          {variante === 'recibo'
            ? <Recibo datos={datos} titulo={titulo} verbo={verbo} dinero={dinero} generando={generando} generada={generada} avisos={bloqueAvisos}
                botonRef={botonRef} onGenerar={intentar} onEditar={onEditar} onCancelar={onCancelar} />
            : <Pase datos={datos} titulo={titulo} verbo={verbo} dinero={dinero} generando={generando} generada={generada} avisos={bloqueAvisos}
                botonRef={botonRef} onGenerar={intentar} onEditar={onEditar} onCancelar={onCancelar} />}
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

interface VistaProps {
  datos: DatosTicket;
  titulo: string;
  verbo: string;
  dinero: (n: number) => string;
  generando: boolean;
  generada: boolean;
  avisos: React.ReactNode;
  botonRef: React.RefObject<HTMLButtonElement | null>;
  onGenerar: () => boolean;
  onEditar: () => void;
  onCancelar: () => void;
}

/** Totales comunes de las dos vistas */
function Totales({ datos, dinero, clase }: { datos: DatosTicket; dinero: (n: number) => string; clase: string }) {
  return (
    <div className={clase}>
      {datos.conIgv && <div><span>Gravado</span><span>{dinero(datos.gravado)}</span></div>}
      {datos.conIgv && <div><span>IGV 18 %</span><span>{dinero(datos.igv)}</span></div>}
      {(datos.detraccion || datos.notasCredito > 0) && <div className="tko-fila-total"><span>Total</span><span>{dinero(datos.total)}</span></div>}
      {datos.detraccion && <div className="tko-menos"><span>{datos.detraccion.texto}</span><span>− {dinero(datos.detraccion.monto)}</span></div>}
      {datos.notasCredito > 0 && <div className="tko-menos"><span>Notas de crédito</span><span>− {dinero(datos.notasCredito)}</span></div>}
    </div>
  );
}

// ── A · Recibo de ticketera (web) ──────────────────────────────────────────

function Recibo({ datos, titulo, verbo, dinero, generando, generada, avisos, botonRef, onGenerar, onEditar, onCancelar }: VistaProps) {
  const quieto = useReducedMotion();
  const descuentos = !!datos.detraccion || datos.notasCredito > 0;
  return (
    <div className="tko-recibo-col">
      {avisos}
      <div className="tko-impresora">
        <div className="tko-ranura" aria-hidden="true" />
        <div className="tko-papel-marco">
          <motion.article className="tko-papel"
            initial={quieto ? { opacity: 0 } : { y: '-100%' }}
            animate={quieto ? { opacity: 1 } : { y: 0 }}
            transition={quieto ? { duration: 0.2 } : { duration: 1.1, ease: (t: number) => Math.floor(t * 16) / 16 }}>
            <header className="tko-papel__cab">
              <span className="tko-papel__tipo">{titulo.toUpperCase()}</span>
              <span>N° {datos.codigo}</span>
            </header>
            <div className="tko-papel__empresa">{datos.empresa}</div>
            <div className="tko-papel__fecha">{fechaCorta(datos.fecha)}</div>
            <hr />
            <dl className="tko-papel__datos">
              <div><dt>{datos.origen ?? 'Proveedor'}</dt><dd>{datos.proveedor}</dd></div>
              {datos.detalles
                ? datos.detalles.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)
                : <>
                    <div><dt>Pago</dt><dd>{datos.pago}</dd></div>
                    {datos.cuenta && <div><dt>Cuenta</dt><dd>{datos.cuenta}</dd></div>}
                  </>}
              <div><dt>{datos.servicio ? 'Para' : 'Destino'}</dt><dd>{datos.destino}</dd></div>
            </dl>
            <hr />
            <ul className="tko-papel__items">
              {datos.filas.map((f, i) => (
                <li key={i}>
                  <span className="tko-papel__desc">{f.cantidad} × {f.descripcion}</span>
                  <span className="tko-papel__puntos" aria-hidden="true" />
                  <span>{dinero(f.importe)}</span>
                </li>
              ))}
            </ul>
            <hr />
            <Totales datos={datos} dinero={dinero} clase="tko-papel__totales" />
            <div className="tko-papel__neto">
              <span>{descuentos ? 'NETO A PAGAR' : 'TOTAL'}</span>
              <strong>{dinero(datos.neto)}</strong>
            </div>
            {datos.moneda === 'USD' && datos.tipoCambio > 0 && <div className="tko-papel__tc">≈ {formatMoneda(datos.neto * datos.tipoCambio, 'PEN')} · T.C. {datos.tipoCambio}</div>}
            <Barras texto={datos.codigo} />
            <div className="tko-papel__codigo">{datos.codigo}</div>
            <div className="tko-papel__gracias">¡Gracias!</div>
            <AnimatePresence>
              {generada && (
                <motion.div className="tko-sello" aria-live="polite"
                  initial={{ opacity: 0, scale: 2.4, rotate: -14 }} animate={{ opacity: 1, scale: 1, rotate: -14 }}
                  transition={{ type: 'spring', stiffness: 520, damping: 18 }}>
                  {datos.sello ?? (datos.edicion ? 'GUARDADA' : 'GENERADA')}
                </motion.div>
              )}
            </AnimatePresence>
          </motion.article>
        </div>
      </div>
      <div className="tko-acciones">
        <button type="button" className="tko-btn tko-btn--suave" onClick={onCancelar} disabled={generando || generada}><X size={16} /> Cancelar</button>
        <button type="button" className="tko-btn tko-btn--suave" onClick={onEditar} disabled={generando || generada}><Pencil size={15} /> Editar</button>
        <button ref={botonRef} type="button" className="tko-btn tko-btn--principal" onClick={() => onGenerar()} disabled={generando || generada}>
          {generada ? <><Check size={16} strokeWidth={3} /> Listo</> : generando ? 'Generando…' : verbo}
          {!generando && !generada && <kbd>Enter</kbd>}
        </button>
      </div>
    </div>
  );
}

// ── B · Pase (tableta y teléfono) ──────────────────────────────────────────

function Pase({ datos, titulo, verbo, dinero, generando, generada, avisos, botonRef, onGenerar, onEditar, onCancelar }: VistaProps) {
  const quieto = useReducedMotion();
  const [verItems, setVerItems] = useState(!!datos.verFilas);
  const unidades = datos.filas.reduce((s, f) => s + f.cantidad, 0);
  const descuentos = !!datos.detraccion || datos.notasCredito > 0;
  return (
    <div className="tko-pase-col">
      {avisos}
      <motion.article className="tko-pase"
        initial={quieto ? { opacity: 0 } : { opacity: 0, y: 80, rotate: -3 }}
        animate={{ opacity: 1, y: 0, rotate: 0 }}
        transition={quieto ? { duration: 0.2 } : { type: 'spring', stiffness: 260, damping: 22 }}>
        <div className="tko-pase__arriba">
        <div className="tko-pase__cab">
          <span>{titulo}</span>
          <span className="tko-pase__codigo">{datos.codigo}</span>
        </div>
        <div className="tko-pase__ruta">
          <div className="tko-pase__lugar">
            <small>{datos.origen ?? 'Proveedor'}</small>
            <strong>{datos.proveedor}</strong>
          </div>
          <div className="tko-pase__trayecto" aria-hidden="true">
            <svg viewBox="0 0 100 20" preserveAspectRatio="none">
              <motion.path d="M2 10 L98 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 4"
                initial={quieto ? false : { pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ delay: 0.35, duration: 0.8 }} />
            </svg>
            <motion.span className="tko-pase__vehiculo" initial={quieto ? false : { left: '0%' }} animate={{ left: '50%' }} transition={{ delay: 0.35, duration: 0.9, ease: [0.2, 0.8, 0.2, 1] }}>
              {datos.servicio ? <Wrench size={15} /> : <Truck size={15} />}
            </motion.span>
          </div>
          <div className="tko-pase__lugar tko-pase__lugar--fin">
            <small>{datos.servicio ? 'Para' : 'Destino'}</small>
            <strong>{datos.destino}</strong>
          </div>
        </div>
        <dl className="tko-pase__grid">
          {datos.detalles
            ? <>
                <div><dt>Fecha</dt><dd>{fechaCorta(datos.fecha)}</dd></div>
                {datos.detalles.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
              </>
            : <>
                <div><dt>Pago</dt><dd>{datos.pago}</dd></div>
                <div><dt>Fecha</dt><dd>{fechaCorta(datos.fecha)}</dd></div>
                <div><dt>Cuenta</dt><dd>{datos.cuenta || 'Sin cuenta'}</dd></div>
                <div><dt>Moneda</dt><dd>{datos.moneda === 'USD' ? `Dólares${datos.tipoCambio > 0 ? ` · ${datos.tipoCambio}` : ''}` : 'Soles'}</dd></div>
              </>}
        </dl>
        <button type="button" className="tko-pase__ver" aria-expanded={verItems} onClick={() => setVerItems(v => !v)}>
          <span>{datos.filas.length} {datos.filas.length === 1 ? 'fila' : 'filas'} · {unidades} {unidades === 1 ? 'unidad' : 'unidades'}</span>
          <ChevronDown size={16} style={{ transform: verItems ? 'rotate(180deg)' : undefined, transition: 'transform .2s' }} />
        </button>
        <AnimatePresence initial={false}>
          {verItems && (
            <motion.ul className="tko-pase__items" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
              {datos.filas.map((f, i) => <li key={i}><span>{f.cantidad} × {f.descripcion}</span><span>{dinero(f.importe)}</span></li>)}
            </motion.ul>
          )}
        </AnimatePresence>
        <div className="tko-pase__perforado" aria-hidden="true" />
        </div>
        <div className="tko-pase__pie">
          <Totales datos={datos} dinero={dinero} clase="tko-pase__totales" />
          <div className="tko-pase__neto">
            <div>
              <small>{descuentos ? 'Neto a pagar' : 'Total'}</small>
              <strong>{dinero(datos.neto)}</strong>
            </div>
            <Barras texto={datos.codigo} alto={34} />
          </div>
        </div>
        <AnimatePresence>
          {generada && (
            <motion.div className="tko-sello tko-sello--pase" initial={{ opacity: 0, scale: 2.4, rotate: -12 }} animate={{ opacity: 1, scale: 1, rotate: -12 }}
              transition={{ type: 'spring', stiffness: 520, damping: 18 }}>
              {datos.sello ?? (datos.edicion ? 'GUARDADA' : 'GENERADA')}
            </motion.div>
          )}
        </AnimatePresence>
      </motion.article>
      <Deslizador texto={`Desliza para ${verbo.toLowerCase()}`} generando={generando} generada={generada} onGenerar={onGenerar} botonRef={botonRef} />
      <div className="tko-acciones tko-acciones--pase">
        <button type="button" className="tko-btn tko-btn--suave" onClick={onEditar} disabled={generando || generada}><Pencil size={15} /> Editar</button>
        <button type="button" className="tko-btn tko-btn--suave" onClick={onCancelar} disabled={generando || generada}><X size={16} /> Cancelar</button>
      </div>
    </div>
  );
}

/** Deslizar para generar: evita generar por un toque accidental. Con teclado, Enter o espacio sobre la perilla. */
function Deslizador({ texto, generando, generada, onGenerar, botonRef }: { texto: string; generando: boolean; generada: boolean; onGenerar: () => boolean; botonRef: React.RefObject<HTMLButtonElement | null> }) {
  const pista = useRef<HTMLDivElement>(null);
  const [max, setMax] = useState(0);
  const x = useMotionValue(0);
  const relleno = useTransform(x, v => `${Math.round(v + 52)}px`);
  const opacidadTexto = useTransform(x, [0, Math.max(1, max * 0.6)], [1, 0]);

  useLayoutEffect(() => {
    const medir = () => setMax(Math.max(0, (pista.current?.offsetWidth ?? 0) - 56));
    medir();
    window.addEventListener('resize', medir);
    return () => window.removeEventListener('resize', medir);
  }, []);

  useEffect(() => {
    if (generada || generando) animate(x, max, { type: 'spring', stiffness: 400, damping: 34 });
    else animate(x, 0, { type: 'spring', stiffness: 500, damping: 30 });
  }, [generada, generando, max, x]);

  function soltar(_: PointerEvent, info: PanInfo) {
    const llega = x.get() + info.velocity.x * 0.15 > max * 0.82;
    if (llega && onGenerar()) { animate(x, max, { type: 'spring', stiffness: 400, damping: 34 }); return; }
    animate(x, 0, { type: 'spring', stiffness: 500, damping: 30 });
  }

  return (
    <div ref={pista} className={`tko-desliza${generada ? ' tko-desliza--ok' : ''}`}>
      <motion.div className="tko-desliza__relleno" style={{ width: relleno }} />
      <motion.span className="tko-desliza__texto" style={{ opacity: opacidadTexto }}>{generando ? 'Generando…' : generada ? 'Listo' : texto}</motion.span>
      <motion.button ref={botonRef} type="button" className="tko-desliza__perilla" aria-label={texto}
        drag={generando || generada ? false : 'x'} dragConstraints={{ left: 0, right: max }} dragElastic={0.04} dragMomentum={false}
        style={{ x }} onDragEnd={soltar}
        onKeyDown={ev => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ev.stopPropagation(); onGenerar(); } }}>
        {generada ? <Check size={20} strokeWidth={3} /> : <ChevronsRight size={20} />}
      </motion.button>
    </div>
  );
}

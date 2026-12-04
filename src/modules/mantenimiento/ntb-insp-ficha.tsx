// Panel derecho de la inspección neumática: ficha corta de la llanta elegida (datos, medición, presión y ubicación)
// y sus últimos movimientos con quién los hizo, para que el técnico vea qué cambió otro. Solo lectura.
import type { ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ArrowRight, Disc3, History, MapPin, UserRound } from 'lucide-react';
import { hoyLima } from '../../core/lib/format';
import { useFicha } from './NeumaticoHojaVida';
import type { EventoLlanta, LlantaTablero } from './neumaticos-tablero-tipos';
import { fechaHoraTexto, useLineaTiempo } from './ntb-api';
import { etiquetaEvento } from './ntb-linea-tiempo';
import { RemanenteChip, VidaChip, remanenteMinimo } from './ntb-llanta';
import type { Fila } from './insp-neumatico-estado';

export interface SeleccionFicha { llanta: LlantaTablero; grupo: 'bodega' | 'unidad' | 'reforma' | 'descarte'; posicion: string | null }

const num = (v: string | number | null | undefined) => { const n = Number(v); return v === '' || v == null || !Number.isFinite(n) ? null : n; };
const miles = (n: number | null | undefined) => (n == null ? '—' : Number(n).toLocaleString('es-PE'));

function Dato({ etiqueta, children, ancho }: { etiqueta: string; children: ReactNode; ancho?: boolean }) {
  return <div className={`nif-dato${ancho ? ' nif-dato--ancho' : ''}`}><dt>{etiqueta}</dt><dd>{children}</dd></div>;
}

/** De dónde a dónde fue la llanta en un movimiento (almacén o placa · posición) */
function trayecto(e: EventoLlanta): { desde: string | null; hacia: string | null } {
  const lugar = e.placa ? `${e.placa}${e.posicion ? ` · Pos ${e.posicion}` : ''}` : null;
  const t = e.tipo.toUpperCase();
  if (t === 'INSTALACION') return { desde: e.origen, hacia: lugar };
  if (t.startsWith('RETIRO')) return { desde: lugar, hacia: e.destino ?? 'Retén' };
  return { desde: e.origen, hacia: e.destino ?? lugar };
}

function Movimientos({ codigo, onVerTodo }: { codigo: string; onVerTodo: () => void }) {
  const { data, isLoading, error } = useLineaTiempo(codigo);
  const hoy = hoyLima();
  if (isLoading) return <p className="nif-nota">Cargando movimientos…</p>;
  if (error) return <p className="nif-nota">No se pudieron cargar los movimientos.</p>;
  const eventos = [...(data?.eventos ?? [])].sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
  if (!eventos.length) return <p className="nif-nota">Sin movimientos registrados.</p>;
  return (
    <>
      <ol className="nif-movs">
        {eventos.slice(0, 5).map((e, i) => {
          const et = etiquetaEvento(e.tipo);
          const { desde, hacia } = trayecto(e);
          const esHoy = String(e.fecha).slice(0, 10) === hoy;
          return (
            <li key={`${e.id}-${i}`} className="nif-mov">
              <span className={`ntb-linea__punto ntb-linea__punto--${et.tono}`} aria-hidden />
              <div className="nif-mov__cuerpo">
                <span className="nif-mov__titulo">
                  {et.texto.charAt(0).toUpperCase() + et.texto.slice(1)}
                  {esHoy && <em className="nif-hoy">Hoy</em>}
                </span>
                {desde && hacia ? (
                  <span className="nif-mov__ruta">
                    <span>{desde}</span><ArrowRight size={12} aria-hidden /><span>{hacia}</span>
                  </span>
                ) : desde || hacia ? (
                  <span className="nif-mov__ruta">{hacia ? `En ${hacia}` : `Desde ${desde}`}</span>
                ) : e.detalle ? <span className="nif-mov__ruta">{e.detalle}</span> : null}
                <span className="nif-mov__meta">
                  {fechaHoraTexto(e.fecha)}
                  {e.usuario && <><span aria-hidden> · </span><UserRound size={11} aria-hidden /> {e.usuario}</>}
                </span>
              </div>
            </li>
          );
        })}
      </ol>
      {eventos.length > 5 && (
        <button type="button" className="ntb-linea__todo" onClick={onVerTodo}>Ver los {eventos.length} movimientos</button>
      )}
    </>
  );
}

function Ficha({ sel, placa, medicion, onVerTodo }: { sel: SeleccionFicha; placa: string; medicion: Fila | null; onVerTodo: () => void }) {
  const { llanta, grupo, posicion } = sel;
  const q = useFicha(llanta.codigo);
  const f = q.data?.llanta ?? null;
  const c = q.data?.cocada ?? null;
  const ultima = (c?.mediciones ?? []).filter(m => m.origen !== 'Alta').slice(-1)[0] ?? null;

  // Lo medido en esta inspección manda; si no, la última medición registrada; sin inspecciones, la cocada con que llegó (alta o reencauche)
  const cocadaHoja = c?.actual ?? c?.inicial ?? null;
  const deFabrica = !medicion && !ultima && llanta.r1 == null && cocadaHoja != null && cocadaHoja > 0;
  const r = medicion ? [num(medicion.r1), num(medicion.r2), num(medicion.r3)]
    : ultima ? [ultima.interno, ultima.central, ultima.externo]
      : deFabrica ? [cocadaHoja, cocadaHoja, cocadaHoja] : [llanta.r1 ?? null, llanta.r2 ?? null, llanta.r3 ?? null];
  const conR = r.filter((x): x is number => x != null && x > 0);
  const minimo = conR.length ? Math.min(...conR) : (ultima?.minimo ?? remanenteMinimo(llanta));
  const psiEnc = medicion ? num(medicion.psiEncontrado) : null;
  const psiDej = medicion ? num(medicion.psiDejado) : null;
  const psiPrevio = q.data?.presionUltima ?? null;

  const ubicacion = grupo === 'unidad' ? `${placa} · Pos ${posicion ?? '—'}`
    : grupo === 'bodega' ? (llanta.almacen ?? 'Almacén') : grupo === 'reforma' ? 'Reforma' : 'Descarte';

  return (
    <>
      <header className="nif-cab">
        <div className="nif-cab__ico" aria-hidden><Disc3 size={20} /></div>
        <div className="nif-cab__txt">
          <span className="nif-codigo">{llanta.codigo}</span>
          <span className="nif-sub">{[llanta.marca, llanta.modelo].filter(Boolean).join(' · ') || 'Sin marca'}</span>
        </div>
        <VidaChip vida={llanta.vida} />
      </header>
      <span className={`nif-ubi nif-ubi--${grupo}`}><MapPin size={12} aria-hidden /> {ubicacion}</span>

      <dl className="nif-datos">
        <Dato etiqueta="Medida">{llanta.medida ?? '—'}</Dato>
        <Dato etiqueta="DOT">{f?.dot ?? '—'}</Dato>
        <Dato etiqueta="Reencauches">{f?.reencauches ?? '—'}</Dato>
        <Dato etiqueta="Km recorridos">{miles(llanta.km_recorridos ?? f?.kmAcumulado)}</Dato>
        <Dato etiqueta={medicion ? 'Mínimo (hoy)' : 'Remanente mín.'}><RemanenteChip mm={minimo} /></Dato>
        <Dato etiqueta="PSI">
          {psiEnc != null || psiDej != null
            ? <span className="nif-psi">{psiEnc ?? '—'}<ArrowRight size={11} aria-hidden />{psiDej ?? '—'}</span>
            : psiPrevio != null ? `${psiPrevio}` : '—'}
        </Dato>
        <Dato etiqueta="R1 · R2 · R3" ancho>
          <span className="nif-erres">
            {r.map((x, i) => <span key={i} className="nif-erre">{x != null && x > 0 ? x.toFixed(1) : '—'}</span>)}
            <span className="nif-erres__u">mm</span>
          </span>
        </Dato>
      </dl>
      {!medicion && ultima?.fecha && <p className="nif-nota">Última medición: {fechaHoraTexto(ultima.fecha)}</p>}
      {deFabrica && <p className="nif-nota">Cocada con que llegó{(f?.vida ?? 0) > 0 ? ' del reencauche' : ''}: aún sin inspecciones</p>}
      {medicion && <p className="nif-nota nif-nota--ok">Medida en esta inspección</p>}

      <h3 className="nif-subt"><History size={13} aria-hidden /> Movimientos recientes</h3>
      <Movimientos codigo={llanta.codigo} onVerTodo={onVerTodo} />
    </>
  );
}

export function InspFichaLlanta({ sel, placa, medicion, montadas, libres, onVerTodo }: {
  sel: SeleccionFicha | null; placa: string; medicion: Fila | null; montadas: number; libres: number; onVerTodo: (codigo: string) => void;
}) {
  const quieto = useReducedMotion();
  return (
    <aside className="card ntb-col ntb-detalle nif" aria-label="Ficha del neumático">
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={sel?.llanta.codigo ?? 'vacio'}
          className="nif-cuerpo"
          initial={quieto ? { opacity: 0 } : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          exit={quieto ? { opacity: 0 } : { opacity: 0, y: -6 }}
          transition={{ type: 'spring', stiffness: 420, damping: 34, mass: 0.7 }}
        >
          {sel ? (
            <Ficha sel={sel} placa={placa} medicion={medicion} onVerTodo={() => onVerTodo(sel.llanta.codigo)} />
          ) : (
            <div className="nif-vacio">
              <div className="nif-vacio__ico" aria-hidden><Disc3 size={26} /></div>
              <strong>Selecciona una llanta</strong>
              <span>Toca una posición del plano o una llanta disponible para ver su ficha y quién la movió.</span>
              <span className="nif-vacio__conteo">{montadas} montadas · {libres} libres</span>
            </div>
          )}
        </motion.div>
      </AnimatePresence>
    </aside>
  );
}

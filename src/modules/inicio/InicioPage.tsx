import { useMemo, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  CheckCircle2, ChevronRight, ClipboardCheck, FileWarning, Gavel, MapPin, PackageX, Search, Wrench, type LucideIcon,
} from 'lucide-react';
import { useAuth } from '../../core/auth/AuthProvider';
import { esFundadorSaaS } from '../../core/auth/permisos';
import { api } from '../../core/api/client';
import { Page } from '../../core/ui/Display';
import { firstName, formatLongDate } from '../../core/lib/format';
import { spring } from '../../core/lib/motion';
import { visibleSections, type NavItem } from '../../core/layout/navigation';
import { useNavBadges } from '../../core/layout/useNavBadges';
import { EscenaCarretera, MOMENTO, saludoDe, useHoraLima } from '../auth/EscenaCarretera';
import { estadoUnidad, useUnidadesGps, type EstadoUnidad } from '../flota/api';
import './inicio.css';

const entra = (i: number) => ({
  initial: { opacity: 0, y: 10 },
  animate: { opacity: 1, y: 0 },
  transition: { ...spring, delay: 0.05 * i },
});

interface Resumen {
  pendientes: Partial<Record<'documentos_vencidos' | 'documentos_por_vencer' | 'papeletas_por_vencer' | 'ot_abiertas' | 'stock_bajo_minimo' | 'stock_sin_stock', number | null>>;
}

interface Pendiente { key: string; icono: LucideIcon; texto: string; detalle?: string; n: number; to: string; tono: 'rojo' | 'ambar' | 'acento' | 'neutro' }

const cifra = (n: number) => n.toLocaleString('es-PE');

/**
 * Inicio: la carretera de la hora de Lima (el camión del login llega y se estaciona), el saludo y un buscador;
 * debajo, lo que necesita la atención de cada persona según sus permisos, el estado de la flota (con GPS)
 * y las últimas pantallas que abrió. La lista completa de pantallas está en el menú.
 */
export function InicioPage() {
  const { user, can } = useAuth();
  const navigate = useNavigate();
  const { fase, hora, min } = useHoraLima();

  const resumenQ = useQuery<Resumen>({
    queryKey: ['inicio', 'resumen'],
    queryFn: () => api('/inicio/resumen'),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
  const aprobOc = can('gerencia_aprobaciones_oc.ver');
  const aprobCaja = can('gerencia_aprobaciones_caja.ver');
  const aprobSol = can('gerencia_aprobaciones_solicitudes.ver');
  const badges = useNavBadges(aprobOc || aprobCaja || aprobSol);

  const p = resumenQ.data?.pendientes ?? {};
  const pendientes: Pendiente[] = [
    { key: 'docs', icono: FileWarning, texto: 'Documentos de flota vencidos', n: p.documentos_vencidos ?? 0, to: '/flota/documentos', tono: 'rojo' as const },
    { key: 'docs15', icono: FileWarning, texto: 'Documentos que vencen en 15 días', n: p.documentos_por_vencer ?? 0, to: '/flota/documentos', tono: 'ambar' as const },
    { key: 'pap', icono: Gavel, texto: 'Papeletas por vencer', n: p.papeletas_por_vencer ?? 0, to: '/flota/papeletas', tono: 'ambar' as const },
    { key: 'aoc', icono: ClipboardCheck, texto: 'Compras por aprobar', n: aprobOc ? badges['aprob-oc'] ?? 0 : 0, to: '/gerencia/aprobaciones-oc', tono: 'acento' as const },
    { key: 'acaja', icono: ClipboardCheck, texto: 'Movimientos de caja por aprobar', n: aprobCaja ? badges['aprob-caja'] ?? 0 : 0, to: '/gerencia/aprobaciones-caja', tono: 'acento' as const },
    { key: 'asol', icono: ClipboardCheck, texto: 'Solicitudes por aprobar', n: aprobSol ? badges['aprob-sol'] ?? 0 : 0, to: '/gerencia/aprobaciones-solicitudes', tono: 'acento' as const },
    { key: 'stock', icono: PackageX, texto: 'Artículos bajo el stock mínimo', detalle: p.stock_sin_stock ? `${cifra(p.stock_sin_stock)} ya sin stock` : undefined, n: p.stock_bajo_minimo ?? 0, to: '/almacen/inventario', tono: 'ambar' as const },
    { key: 'ot', icono: Wrench, texto: 'Órdenes de trabajo abiertas', n: p.ot_abiertas ?? 0, to: '/mantenimiento/reportes-ot', tono: 'neutro' as const },
  ].filter(x => x.n > 0);
  const total = pendientes.length;

  // Todas las pantallas que la persona puede abrir (para traducir las recientes a su nombre e ícono)
  const pantallas = useMemo(() => {
    const planas = (items: NavItem[]): NavItem[] => items.flatMap(i => (i.children ? planas(i.children) : [i]));
    return visibleSections(can, esFundadorSaaS(user)).flatMap(s => planas(s.items)).filter(i => i.to && i.to !== '/' && !i.pronto);
  }, [can, user]);
  const [recientes] = useState<NavItem[]>(() => {
    try {
      const claves: string[] = JSON.parse(localStorage.getItem(`fleet_recientes_${user?.email ?? 'anonimo'}`) ?? '[]');
      return claves.map(k => pantallas.find(i => i.key === k)).filter((i): i is NavItem => !!i).slice(0, 6);
    } catch { return []; }
  });

  const subtitulo = resumenQ.isLoading ? 'Revisando tus pendientes…'
    : total === 0 ? 'Todo al día. No tienes pendientes.'
    : `Tienes ${total} ${total === 1 ? 'tema' : 'temas'} por revisar.`;

  return (
    <Page>
      <header className={`ini-hero ini-hero--${fase}`}>
        <EscenaCarretera variante="banda" camion="llega" empresa={user?.companyName} />
        <motion.div className="ini-hero__texto" {...entra(1)}>
          <span className="ini-hero__fecha">{formatLongDate()} · {hora} · {MOMENTO[fase]}</span>
          <h1 className="ini-hero__saludo">{saludoDe(min)}, {firstName(user!.name)}</h1>
          <p className="ini-hero__sub">{subtitulo}</p>
        </motion.div>
        <motion.button type="button" className="ini-buscar" onClick={() => window.dispatchEvent(new Event('fleet:abrir-paleta'))} {...entra(2)}>
          <Search size={17} />
          <span>Busca una pantalla</span>
          <kbd>Ctrl K</kbd>
        </motion.button>
      </header>

      <div className="ini-cuerpo">
        <motion.section className="ini-bloque" aria-labelledby="ini-pendientes" {...entra(3)}>
          <h2 id="ini-pendientes" className="ini-bloque__titulo">Necesita tu atención</h2>
          {resumenQ.isLoading ? (
            <ul className="ini-lista">{[0, 1, 2].map(i => <li key={i} className="ini-fila ini-fila--cargando" />)}</ul>
          ) : total === 0 ? (
            <div className="ini-aldia"><CheckCircle2 size={22} /> <span>Todo al día. Cuando algo necesite tu atención aparecerá aquí.</span></div>
          ) : (
            <ul className="ini-lista">
              {pendientes.map(x => (
                <li key={x.key}>
                  <button type="button" className={`ini-fila ini-fila--${x.tono}`} onClick={() => navigate(x.to)}>
                    <span className="ini-fila__icono"><x.icono size={18} strokeWidth={1.9} /></span>
                    <span className="ini-fila__texto">
                      {x.texto}
                      {x.detalle && <small>{x.detalle}</small>}
                    </span>
                    <span className="ini-fila__n">{cifra(x.n)}</span>
                    <ChevronRight size={16} className="ini-fila__flecha" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </motion.section>

        <div className="ini-lateral">
          {can('gps.ver') && <FlotaAhora onAbrir={() => navigate('/flota/ubicacion')} />}

          {recientes.length > 0 && (
            <motion.section className="ini-bloque" aria-labelledby="ini-recientes" {...entra(5)}>
              <h2 id="ini-recientes" className="ini-bloque__titulo">Seguir donde lo dejaste</h2>
              <div className="ini-recientes">
                {recientes.map(i => (
                  <button key={i.key} type="button" className="ini-reciente" onClick={() => i.to && navigate(i.to)}>
                    <i.icon size={16} strokeWidth={1.9} /> {i.label}
                  </button>
                ))}
              </div>
            </motion.section>
          )}
        </div>
      </div>
    </Page>
  );
}

const ESTADOS: { k: EstadoUnidad; t: string }[] = [
  { k: 'movimiento', t: 'En ruta' },
  { k: 'ralenti', t: 'Motor encendido' },
  { k: 'detenido', t: 'Detenidas' },
  { k: 'sin_senal', t: 'Sin señal' },
];

/** Estado de la flota por GPS (Wialon): cuántas unidades van en ruta, con motor encendido, detenidas o sin señal */
function FlotaAhora({ onAbrir }: { onAbrir: () => void }) {
  const q = useUnidadesGps(60_000);
  const unidades = q.data ?? [];
  const conteo = useMemo(() => {
    const c: Record<EstadoUnidad, number> = { movimiento: 0, ralenti: 0, detenido: 0, sin_senal: 0 };
    const ahora = Date.now();
    for (const u of unidades) c[estadoUnidad(u, ahora)]++;
    return c;
  }, [unidades]);
  const total = unidades.length;

  let cuerpo: ReactNode;
  if (q.isLoading) cuerpo = <p className="ini-nota">Consultando el GPS…</p>;
  else if (q.isError || total === 0) cuerpo = <p className="ini-nota">El GPS no respondió. Ábrelo para reintentar.</p>;
  else cuerpo = (
    <>
      <div className="ini-flota__barra" aria-hidden>
        {ESTADOS.map(e => conteo[e.k] > 0 && <span key={e.k} className={`ini-flota__tramo ini-flota__tramo--${e.k}`} style={{ flexGrow: conteo[e.k] }} />)}
      </div>
      <dl className="ini-flota__cifras">
        {ESTADOS.map(e => (
          <div key={e.k} className={`ini-flota__cifra ini-flota__cifra--${e.k}`}>
            <dt><i aria-hidden />{e.t}</dt>
            <dd>{conteo[e.k]}</dd>
          </div>
        ))}
      </dl>
    </>
  );

  return (
    <motion.section className="ini-bloque ini-flota" aria-labelledby="ini-flota" {...entra(4)}>
      <div className="ini-bloque__cab">
        <h2 id="ini-flota" className="ini-bloque__titulo">Flota ahora</h2>
        {total > 0 && <span className="ini-bloque__extra">{total} unidades con GPS</span>}
      </div>
      {cuerpo}
      <button type="button" className="ini-enlace" onClick={onAbrir}><MapPin size={15} /> Ver en el mapa</button>
    </motion.section>
  );
}

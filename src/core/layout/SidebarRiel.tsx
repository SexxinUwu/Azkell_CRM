import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { Activity, Check, CheckCheck, ChevronRight, Download, EyeOff, LogOut, PanelLeftClose, PanelLeftOpen, Search, Star, UserRound, type LucideIcon } from 'lucide-react';
import { BrandMark } from './BrandMark';
import { ThemeButton } from '../ui/ThemeToggle';
import { AvatarPropio } from '../../modules/perfil/AvatarPropio';
import { haptic } from '../lib/haptics';
import type { NavItem } from './navigation';
import './sidebar-riel.css';

/**
 * Barra lateral de escritorio (rediseño 2026-12): un riel de iconos con el color de cada módulo.
 * - Burbuja: al pasar el mouse (o tocar) un módulo, sus pantallas salen flotando a su lado; el riel nunca se abre entero.
 * - Lente: una lente de vidrio se desliza al icono que estás mirando y vuelve al módulo actual.
 * - Anillos: cada módulo con pendientes lleva un anillo que se llena según cuánto espera.
 * - Isla: arriba, lo que está en curso (un despacho a medias, aprobaciones, salidas por despachar); se expande al tocarla.
 * - Fijado: junto al riel queda el panel del módulo, con la pestaña activa unida al riel y su nombre en vertical.
 */

export interface ModuloRiel {
  key: string;
  titulo: string;
  icono: LucideIcon;
  color: string;
  items: NavItem[];
  pendientes: number;
  indicador?: string | null;
}

// Adónde lleva cada cifra de la isla: la pantalla que la cuenta, con el mismo filtro (clave de la opción del menú + ruta)
const DESTINO_INDICADOR: Record<string, Array<[string, string]>> = {
  'Mantenimiento': [['reportes-ot', '/mantenimiento/reportes-ot?estado=abiertas']],
  'Tesorería': [['movimientos', '/tesoreria/movimientos?periodo=hoy'], ['caja', '/tesoreria/caja']],
  'Flota': [['documentos', '/flota/documentos?estado=vencido']],
  'Operaciones Marsisa': [['marsisa-vales', '/operaciones/marsisa-vales']],
  'Operaciones': [['vales-viaje', '/operaciones/vales-viaje'], ['vales', '/operaciones/vales']],
  'Almacén': [['salidas', '/almacen/salidas']],
};
function destinoIndicador(m: ModuloRiel): string | null {
  const claves = new Set(m.items.flatMap(i => [i, ...(i.children ?? [])]).filter(i => i.to).map(i => i.key));
  const d = (DESTINO_INDICADOR[m.titulo] ?? []).find(([k]) => claves.has(k));
  return d ? d[1] : null;
}

export interface FavoritoRiel { key: string; label: string; to: string; icon?: LucideIcon }

interface Props {
  modulos: ModuloRiel[];
  favoritos: FavoritoRiel[];
  activo: string | null;
  contador: Record<string, number>;
  esActivo: (item: NavItem) => boolean;
  inicio: string;
  usuario: { name: string; roleName?: string | null; companyName?: string | null };
  fijo: boolean;
  onFijo: () => void;
  modoFoco: boolean;
  onFoco: () => void;
  onBuscar: () => void;
  onSalir: () => void;
  instalar?: (() => void) | null;
}

const MAX_ANILLO = 20;

/** Lo que está en curso, para la isla */
interface Vivo { key: string; texto: string; detalle?: string; color: string; to: string; n?: number }

function despachosAMedias(): Vivo[] {
  const out: Vivo[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i) ?? '';
      const m = /^fleet_despacho_(.+)$/.exec(k);
      if (!m || m[1] === 'auto') continue;
      const d = JSON.parse(localStorage.getItem(k) ?? 'null');
      const n = d?.conf ? Object.keys(d.conf).length : 0;
      if (n > 0) out.push({ key: k, texto: `Despacho ${m[1]} a medias`, detalle: `${n} ${n === 1 ? 'línea confirmada' : 'líneas confirmadas'}`, color: '#af52de', to: '/almacen/salidas' });
    }
  } catch { /* sin almacenamiento */ }
  return out;
}

function contadorItem(item: NavItem, contador: Record<string, number>): number {
  return (item.badge ? contador[item.badge] ?? 0 : 0) + (item.children ?? []).reduce((s, c) => s + contadorItem(c, contador), 0);
}

export function SidebarRiel(p: Props) {
  const reducido = useReducedMotion();
  const navigate = useNavigate();
  const raiz = useRef<HTMLElement>(null);
  const lista = useRef<HTMLDivElement>(null);
  const botones = useRef(new Map<string, HTMLButtonElement>());
  const [mirando, setMirando] = useState<string | null>(null);
  // ancla: centro del icono (respecto del riel); alto y espacio: medidos al abrir, para que la burbuja quepa en la pantalla
  const [burbuja, setBurbuja] = useState<{ key: string; ancla: number; espacio: number } | null>(null);
  const [altoBurbuja, setAltoBurbuja] = useState(0);
  const [bordes, setBordes] = useState({ arriba: false, abajo: false });
  const cajaBurbuja = useRef<HTMLDivElement>(null);
  const scrollBurbuja = useRef<HTMLDivElement>(null);
  const [panelKey, setPanelKey] = useState<string | null>(null);
  const [isla, setIsla] = useState(false);
  const [cuenta, setCuenta] = useState(false);
  const [lente, setLente] = useState<{ top: number; color: string } | null>(null);
  const cierre = useRef<number | undefined>(undefined);
  const apertura = useRef<number | undefined>(undefined);

  const favorito: ModuloRiel | null = p.favoritos.length ? {
    key: '__favoritos', titulo: 'Favoritos', icono: Star, color: '#ff9f0a', pendientes: 0,
    items: p.favoritos.map(f => ({ key: f.key, label: f.label, to: f.to, icon: f.icon ?? Activity } as NavItem)),
  } : null;
  const todos = favorito ? [favorito, ...p.modulos] : p.modulos;
  const porKey = (k: string | null) => todos.find(m => m.key === k) ?? null;

  // Lente: sigue al icono que miras y vuelve al módulo actual
  const objetivo = mirando ?? p.activo;
  useLayoutEffect(() => {
    const b = objetivo ? botones.current.get(objetivo) : undefined;
    const m = porKey(objetivo);
    if (!b || !m) { setLente(null); return; }
    setLente({ top: b.offsetTop, color: m.color });
  }, [objetivo, p.modulos.length, p.favoritos.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // El módulo actual a la vista (por si la lista se desplaza)
  useEffect(() => {
    const b = p.activo ? botones.current.get(p.activo) : undefined;
    b?.scrollIntoView({ block: 'nearest', behavior: reducido ? 'auto' : 'smooth' });
    setPanelKey(p.activo);
  }, [p.activo]); // eslint-disable-line react-hooks/exhaustive-deps

  function abrirBurbuja(key: string, inmediato = false) {
    if (p.fijo) return;
    window.clearTimeout(cierre.current);
    window.clearTimeout(apertura.current);
    const ir = () => {
      const b = botones.current.get(key);
      const r = raiz.current?.getBoundingClientRect();
      if (!b || !r) return;
      const br = b.getBoundingClientRect();
      setBurbuja({ key, ancla: br.top - r.top + br.height / 2, espacio: Math.min(r.height, window.innerHeight - r.top) });
    };
    if (inmediato || burbuja) ir(); else apertura.current = window.setTimeout(ir, 70);
  }
  // Al abrir otra burbuja: medir su alto y ver si hay más contenido arriba o abajo (desvanecido en los bordes)
  function medirBordes() {
    const s = scrollBurbuja.current;
    if (!s) return;
    const arriba = s.scrollTop > 2;
    const abajo = s.scrollTop + s.clientHeight < s.scrollHeight - 2;
    setBordes(b => (b.arriba === arriba && b.abajo === abajo ? b : { arriba, abajo }));
  }
  useLayoutEffect(() => {
    if (!burbuja) return;
    if (scrollBurbuja.current) scrollBurbuja.current.scrollTop = 0;
    setAltoBurbuja(cajaBurbuja.current?.offsetHeight ?? 0);
    medirBordes();
  }, [burbuja?.key]); // eslint-disable-line react-hooks/exhaustive-deps

  function cerrarLuego() {
    window.clearTimeout(apertura.current);
    window.clearTimeout(cierre.current);
    cierre.current = window.setTimeout(() => { setBurbuja(null); setMirando(null); }, 180);
  }
  const mantener = () => window.clearTimeout(cierre.current);

  // Escape y clic afuera cierran lo flotante
  useEffect(() => {
    const tecla = (e: KeyboardEvent) => { if (e.key === 'Escape') { setBurbuja(null); setIsla(false); setCuenta(false); } };
    const fuera = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest('.riel, .riel-flota')) { setBurbuja(null); setIsla(false); setCuenta(false); }
    };
    window.addEventListener('keydown', tecla);
    window.addEventListener('pointerdown', fuera);
    return () => { window.removeEventListener('keydown', tecla); window.removeEventListener('pointerdown', fuera); };
  }, []);

  function tocarModulo(m: ModuloRiel) {
    haptic('selection');
    if (p.fijo) { setPanelKey(m.key); return; }
    const directos = m.items.filter(i => i.to && !i.children);
    if (m.items.length === 1 && directos.length === 1) { navigate(directos[0].to!); setBurbuja(null); return; }
    if (burbuja?.key === m.key) setBurbuja(null); else abrirBurbuja(m.key, true);
  }

  // Isla: despachos a medias, pendientes con contador e indicadores de los módulos
  const medias = despachosAMedias();
  const vivos: Vivo[] = [
    ...medias,
    ...p.modulos.flatMap(m => m.items.flatMap(i => (i.children ?? [i])).filter(i => i.to && i.badge && (p.contador[i.badge] ?? 0) > 0)
      .map(i => ({ key: i.key, texto: i.label, color: m.color, to: i.to!, n: p.contador[i.badge!] }))),
    // Indicadores solo de módulos que no salieron ya por un contador (no repetir lo mismo dos veces)
    // Cada cifra lleva a la pantalla que la muestra, ya filtrada; sin esa pantalla (permisos), la fila no sale
    ...p.modulos.filter(m => m.indicador && !m.pendientes).flatMap(m => {
      const to = destinoIndicador(m);
      return to ? [{ key: `ind-${m.key}`, texto: m.titulo, detalle: m.indicador ?? undefined, color: m.color, to }] : [];
    }),
  ];
  const totalPend = vivos.reduce((s, v) => s + (v.n ?? 0), 0) + medias.length;
  const enCurso = vivos[0];

  const mBurbuja = porKey(burbuja?.key ?? null);
  // Posición: alineada al icono; si no cabe hacia abajo, sube lo justo. La flecha sigue apuntando al icono.
  const topBurbuja = burbuja ? Math.max(8, Math.min(burbuja.ancla - 36, burbuja.espacio - 8 - altoBurbuja)) : 0;
  const flecha = burbuja ? Math.max(14, Math.min(burbuja.ancla - topBurbuja - 6, Math.max(14, altoBurbuja - 26))) : 26;
  const mPanel = p.fijo ? porKey(panelKey ?? p.activo) ?? todos[0] : null;
  const resorte = reducido ? { duration: 0 } : { type: 'spring' as const, stiffness: 520, damping: 34, mass: 0.7 };

  return (
    <aside ref={raiz} className={`sidebar riel${p.fijo ? ' sidebar--fijo riel--fijo' : ''}`} aria-label="Navegación principal">
      <div className="riel__col">
        <Link to={p.inicio} className="riel__marca" aria-label="Inicio"><BrandMark size={30} /></Link>

        {/* Isla dinámica */}
        <button type="button" className={`riel-isla${totalPend > 0 ? ' riel-isla--viva' : ''}`} aria-expanded={isla} aria-label={totalPend > 0 ? `${totalPend} pendientes en curso` : 'Todo al día'}
          title={enCurso ? `${enCurso.texto}${enCurso.n ? ` · ${enCurso.n}` : ''}` : 'Todo al día'}
          onClick={() => { haptic('selection'); setIsla(v => !v); setBurbuja(null); setCuenta(false); }}>
          {totalPend > 0 ? <><Activity size={16} strokeWidth={2.4} /><span className="riel-isla__n">{totalPend > 99 ? '99+' : totalPend}</span></> : <CheckCheck size={17} strokeWidth={2.2} />}
        </button>

        <div ref={lista} className="riel__lista" onMouseLeave={() => { if (!burbuja) setMirando(null); }}>
          {lente && <span className="riel__lente" style={{ transform: `translateY(${lente.top}px)`, ['--c' as string]: lente.color } as CSSProperties} aria-hidden />}
          {todos.map(m => {
            const Ico = m.icono;
            const esActivo = p.activo === m.key;
            const pct = Math.min(1, m.pendientes / MAX_ANILLO);
            return (
              <button key={m.key} type="button" ref={el => { if (el) botones.current.set(m.key, el); else botones.current.delete(m.key); }}
                className={`riel__mod${esActivo ? ' riel__mod--activo' : ''}${burbuja?.key === m.key || (p.fijo && mPanel?.key === m.key) ? ' riel__mod--abierto' : ''}`}
                style={{ ['--c' as string]: m.color } as CSSProperties}
                aria-label={`${m.titulo}${m.pendientes ? `, ${m.pendientes} pendientes` : ''}`} aria-haspopup="menu" aria-expanded={burbuja?.key === m.key}
                onMouseEnter={() => { setMirando(m.key); abrirBurbuja(m.key); }}
                onMouseLeave={cerrarLuego}
                onFocus={() => { setMirando(m.key); }}
                onClick={() => tocarModulo(m)}
                onKeyDown={e => { if (e.key === 'ArrowRight' || e.key === 'Enter') { e.preventDefault(); abrirBurbuja(m.key, true); window.setTimeout(() => (document.querySelector('.riel-burbuja a, .riel-burbuja button') as HTMLElement | null)?.focus(), 60); } }}>
                {m.pendientes > 0 && (
                  <svg className="riel__anillo" viewBox="0 0 44 44" aria-hidden>
                    <circle cx="22" cy="22" r="20" className="riel__anillo-fondo" />
                    <circle cx="22" cy="22" r="20" className="riel__anillo-carga" pathLength={100} strokeDasharray={`${Math.max(8, pct * 100)} 100`} />
                  </svg>
                )}
                <Ico size={20} strokeWidth={2} aria-hidden />
                {m.pendientes > 0 && <span className="riel__n">{m.pendientes > 99 ? '99+' : m.pendientes}</span>}
              </button>
            );
          })}
        </div>

        <div className="riel__base">
          <button type="button" className="riel__accion" aria-label="Buscar pantalla (Ctrl+K)" title="Buscar pantalla (Ctrl+K)" onClick={p.onBuscar}><Search size={19} /></button>
          <button type="button" className={`riel__yo${cuenta ? ' riel__yo--abierto' : ''}`} aria-label="Tu cuenta" aria-expanded={cuenta}
            onClick={() => { haptic('selection'); setCuenta(v => !v); setIsla(false); setBurbuja(null); }}>
            <AvatarPropio name={p.usuario.name} size="sm" accent />
          </button>
        </div>
      </div>

      {/* Fijado: el panel del módulo queda abierto junto al riel */}
      {mPanel && (
        <div className="riel__panel" style={{ ['--c' as string]: mPanel.color } as CSSProperties}>
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={mPanel.key} className="riel__panel-cuerpo"
              initial={reducido ? false : { opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }} exit={reducido ? undefined : { opacity: 0, x: 8 }} transition={{ duration: 0.18 }}>
              <ContenidoModulo m={mPanel} contador={p.contador} esActivo={p.esActivo} onIr={() => undefined} panel />
            </motion.div>
          </AnimatePresence>
          <span className="riel__vertical" aria-hidden>{mPanel.titulo}</span>
        </div>
      )}

      {/* Burbuja del módulo */}
      <AnimatePresence>
        {mBurbuja && burbuja && !p.fijo && (
          <motion.div key="burbuja" ref={cajaBurbuja} className="riel-flota riel-burbuja" role="menu" aria-label={mBurbuja.titulo}
            style={{ top: topBurbuja, ['--c' as string]: mBurbuja.color, ['--flecha' as string]: `${flecha}px`, ['--alto-max' as string]: `${Math.max(160, burbuja.espacio - 16)}px` } as CSSProperties}
            initial={reducido ? false : { opacity: 0, x: -10, scale: 0.96 }} animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={reducido ? undefined : { opacity: 0, x: -6, scale: 0.97, transition: { duration: 0.12 } }} transition={resorte}
            onMouseEnter={mantener} onMouseLeave={cerrarLuego}>
            <div ref={scrollBurbuja} onScroll={medirBordes}
              className={`riel-burbuja__scroll${bordes.arriba ? ' riel-burbuja__scroll--arriba' : ''}${bordes.abajo ? ' riel-burbuja__scroll--abajo' : ''}`}>
              <ContenidoModulo m={mBurbuja} contador={p.contador} esActivo={p.esActivo} onIr={() => { setBurbuja(null); setMirando(null); }} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Isla expandida */}
      <AnimatePresence>
        {isla && (
          <motion.div key="isla" className="riel-flota riel-isla__pop" role="dialog" aria-label="En curso"
            initial={reducido ? false : { clipPath: 'inset(0 calc(100% - 44px) calc(100% - 44px) 0 round 22px)', opacity: 0.6 }}
            animate={{ clipPath: 'inset(0 0 0 0 round 22px)', opacity: 1 }}
            exit={reducido ? undefined : { clipPath: 'inset(0 calc(100% - 44px) calc(100% - 44px) 0 round 22px)', opacity: 0, transition: { duration: 0.2 } }}
            transition={reducido ? { duration: 0 } : { type: 'spring', stiffness: 380, damping: 32 }}>
            <p className="riel-isla__titulo">{vivos.length ? 'En curso' : 'Todo al día'}</p>
            {vivos.length === 0 && <p className="riel-isla__vacio">No hay pendientes ni trabajos a medias.</p>}
            {vivos.slice(0, 6).map(v => (
              <Link key={v.key} to={v.to} className="riel-isla__fila" onClick={() => setIsla(false)} style={{ ['--c' as string]: v.color } as CSSProperties}>
                <span className="riel-isla__punto" aria-hidden />
                <span className="riel-isla__texto"><strong>{v.texto}</strong>{v.detalle && <small>{v.detalle}</small>}</span>
                {v.n ? <span className="riel-isla__cuenta">{v.n}</span> : <ChevronRight size={15} aria-hidden />}
              </Link>
            ))}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Menú de la cuenta */}
      <AnimatePresence>
        {cuenta && (
          <motion.div key="cuenta" className="riel-flota riel-cuenta" role="menu" aria-label="Tu cuenta"
            initial={reducido ? false : { opacity: 0, y: 8, scale: 0.97 }} animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducido ? undefined : { opacity: 0, y: 6, scale: 0.98, transition: { duration: 0.12 } }} transition={resorte}>
            <div className="riel-cuenta__cab">
              <AvatarPropio name={p.usuario.name} accent />
              <span><strong>{p.usuario.name}</strong><small>{[p.usuario.roleName, p.usuario.companyName].filter(Boolean).join(' · ')}</small></span>
            </div>
            <FilaCuenta to="/perfil" icono={<UserRound size={17} />} color="#007aff" onIr={() => setCuenta(false)}>Mi cuenta</FilaCuenta>
            <FilaCuenta icono={<Search size={17} />} color="#8e8e93" onClick={() => { setCuenta(false); p.onBuscar(); }} extra="Ctrl K">Buscar pantalla</FilaCuenta>
            <FilaCuenta icono={p.fijo ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />} color="#5856d6" onClick={() => { setCuenta(false); p.onFijo(); }}>{p.fijo ? 'Soltar el menú' : 'Fijar el menú abierto'}</FilaCuenta>
            <FilaCuenta icono={<EyeOff size={17} />} color="#30b0c7" onClick={p.onFoco} extra={p.modoFoco ? 'Activo' : undefined}>Modo foco</FilaCuenta>
            {p.instalar && <FilaCuenta icono={<Download size={17} />} color="#34c759" onClick={() => { setCuenta(false); p.instalar?.(); }}>Instalar aplicación</FilaCuenta>}
            <div className="riel-cuenta__pie">
              <button type="button" className="riel-cuenta__salir" onClick={p.onSalir}><LogOut size={16} /> Cerrar sesión</button>
              <ThemeButton className="riel-cuenta__tema" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </aside>
  );
}

function FilaCuenta({ to, icono, color, children, onClick, onIr, extra }: { to?: string; icono: ReactNode; color: string; children: ReactNode; onClick?: () => void; onIr?: () => void; extra?: string }) {
  const cont = (
    <>
      <span className="riel-cuenta__icono" style={{ color }} aria-hidden>{icono}</span>
      <span className="riel-cuenta__texto">{children}</span>
      {extra && <span className="riel-cuenta__extra">{extra}</span>}
    </>
  );
  return to
    ? <NavLink to={to} className="riel-cuenta__fila" role="menuitem" onClick={onIr}>{cont}</NavLink>
    : <button type="button" className="riel-cuenta__fila" role="menuitem" onClick={onClick}>{cont}</button>;
}

/** Pantallas de un módulo: las sueltas juntas; cada submenú con su título */
function ContenidoModulo({ m, contador, esActivo, onIr, panel = false }: { m: ModuloRiel; contador: Record<string, number>; esActivo: (i: NavItem) => boolean; onIr: () => void; panel?: boolean }) {
  const grupos: Array<{ key: string; titulo?: string; filas: NavItem[] }> = [];
  for (const it of m.items) {
    if (it.children) grupos.push({ key: it.key, titulo: it.label, filas: it.children });
    else {
      const u = grupos[grupos.length - 1];
      if (u && !u.titulo) u.filas.push(it); else grupos.push({ key: `s-${it.key}`, filas: [it] });
    }
  }
  let i = 0;
  return (
    <>
      <div className="riel-mod__cab">
        <span className="riel-mod__titulo">{m.titulo}</span>
        {m.indicador && <span className="riel-mod__ind">{m.indicador}</span>}
      </div>
      {grupos.map(g => (
        <div key={g.key} className="riel-mod__grupo">
          {g.titulo && <span className="riel-mod__sub">{g.titulo}</span>}
          {g.filas.flatMap(f => (f.children ?? [f])).map(f => {
            const n = contadorItem(f, contador);
            const act = esActivo(f);
            const Ico = f.icon;
            const cont = (
              <>
                <span className="riel-mod__icono" aria-hidden><Ico size={16} strokeWidth={2} /></span>
                <span className="riel-mod__label">{f.label}</span>
                {n > 0 && <span className="riel-mod__n">{n}</span>}
                {f.pronto ? <span className="riel-mod__pronto">Pronto</span> : act ? <Check size={15} strokeWidth={2.6} className="riel-mod__check" aria-label="Estás aquí" /> : null}
              </>
            );
            const estilo = { ['--i' as string]: i++ } as CSSProperties;
            if (f.pronto || !f.to) return <span key={f.key} className="riel-mod__fila riel-mod__fila--pronto" style={estilo} aria-disabled="true">{cont}</span>;
            return (
              <NavLink key={f.key} to={f.to} end={f.to === '/'} role="menuitem" className={`riel-mod__fila${act ? ' riel-mod__fila--activa' : ''}${panel && act ? ' riel-mod__fila--pestana' : ''}`} style={estilo} onClick={onIr}>
                {cont}
              </NavLink>
            );
          })}
        </div>
      ))}
    </>
  );
}

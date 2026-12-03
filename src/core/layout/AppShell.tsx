import { reiniciarBloqueos } from '../ui/bloqueoPagina';
import { Suspense, useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { VolverOtros } from './VolverOtros';
import {
  Banknote, Boxes, Check, ChevronRight, Contact, IdCard, House, LogOut, Palette, Route, Settings, Share, ShieldCheck, Truck,
  SquarePlus, Smartphone, Users, Wrench, type LucideIcon,
} from 'lucide-react';
import { Calculator, ClipboardCheck, FileStack, Handshake } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { PaletaComandos, type OpcionPaleta } from './PaletaComandos';
import { useInstallApp } from '../lib/useInstallApp';
import { useAuth } from '../auth/AuthProvider';
import { esFundadorSaaS } from '../auth/permisos';
import { AvatarPropio } from '../../modules/perfil/AvatarPropio';
import { VigilanteVersion } from './VigilanteVersion';
import { Novedades } from './Novedades';
import { Button, PageLoader } from '../ui/Button';
import { LimiteDeError } from '../ui/LimiteDeError';
import { Sheet } from '../ui/Sheet';
import { BrandMark } from './BrandMark';
import { ModuleDock, type DockItem } from './ModuleDock';
import { SidebarRiel, type ModuloRiel } from './SidebarRiel';
import { AccentPicker } from '../ui/AccentPicker';
import { ThemeButton, ThemeSelector } from '../ui/ThemeToggle';
import { ConnectionBanner } from './ConnectionBanner';
import { programarPrecarga } from '../lib/precargaOffline';
import { AsistenteFab } from '../../modules/asistente/components/AsistenteFab';
import { useLiveUpdates } from '../api/live';
import { cargarLogoEmpresa } from '../lib/logoEmpresa';
import { useNavBadges } from './useNavBadges';
import { findNavItem, homePath, visibleSections, type NavItem, type NavSection } from './navigation';
import './layout.css';
import './menu-secciones.css';

// Todas las pantallas de una sección (los submenús se aplanan) para la paleta Ctrl+K
function aplanarOpciones(items: NavItem[], seccion: string): OpcionPaleta[] {
  return items.flatMap(i => (i.children
    ? aplanarOpciones(i.children, seccion)
    : i.to ? [{ key: i.key, label: i.label, seccion, to: i.to, icon: i.icon }] : []));
}

// Pendientes de una sección: los contadores de sus opciones (y de sus submenús)
function contadorDe(item: NavItem, contador: Record<string, number>): number {
  return (item.badge ? contador[item.badge] ?? 0 : 0) + (item.children ?? []).reduce((s, c) => s + contadorDe(c, contador), 0);
}

export function AppShell() {
  const { user, can, logout } = useAuth();
  const location = useLocation();
  // Al cambiar de módulo no debe quedar la página bloqueada por una hoja que no llegó a cerrarse
  useEffect(() => { reiniciarBloqueos(); }, [location.pathname]);
  // Logo de la empresa para los documentos imprimibles (OT, rampa, status de unidades)
  useEffect(() => { void cargarLogoEmpresa(); }, []);
  // Baja en segundo plano toda la app para poder navegarla sin internet
  useEffect(() => { programarPrecarga(); }, []);
  const navigate = useNavigate();
  const [moreOpen, setMoreOpen] = useState(false); // hoja de Ajustes
  const [moduloAbierto, setModuloAbierto] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);
  const [iosHelp, setIosHelp] = useState(false);
  const [androidHelp, setAndroidHelp] = useState(false);
  // Barra lateral fijada abierta (escritorio). Se recuerda en este navegador.
  const [menuFijo, setMenuFijo] = useState(() => { try { return localStorage.getItem('fleet_nav_fijo') === '1'; } catch { return false; } });
  const alternarMenuFijo = () => setMenuFijo(v => { const nv = !v; try { localStorage.setItem('fleet_nav_fijo', nv ? '1' : '0'); } catch { /* nada */ } return nv; });
  const app = useInstallApp();
  const live = useLiveUpdates(); // cambios de otros dispositivos, al instante
  const sections = visibleSections(can, esFundadorSaaS(user));
  const contadorGerencia = useNavBadges(can('gerencia_aprobaciones_oc.ver'));
  // Ctrl+K: paleta de pantallas. Favoritos y modo foco se guardan por usuario en este navegador.
  const [paletaAbierta, setPaletaAbierta] = useState(false);
  const claveUsuario = user?.email ?? 'anonimo';
  const [favoritos, setFavoritos] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(`fleet_favoritos_${claveUsuario}`) ?? '[]'); } catch { return []; } });
  const [modoFoco, setModoFoco] = useState(() => { try { return localStorage.getItem('fleet_modo_foco') === '1'; } catch { return false; } });
  const indicadores = useQuery<{ indicadores: Record<string, string | null>; contadores?: Record<string, number> }>({
    queryKey: ['nav', 'indicadores-v2'],
    queryFn: () => api<{ indicadores: Record<string, string | null>; contadores?: Record<string, number> }>('/nav/indicadores'),
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });
  const contador: Record<string, number> = { ...contadorGerencia, ...(indicadores.data?.contadores ?? {}) };
  const contadorTotal = contador;
  useEffect(() => {
    const teclado = (e: KeyboardEvent) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPaletaAbierta(v => !v); } };
    window.addEventListener('keydown', teclado);
    return () => window.removeEventListener('keydown', teclado);
  }, []);
  // Modo foco: al cambiar de pantalla el menú vuelve a contraerse (se despliega al pasar el cursor)
  useEffect(() => { if (modoFoco) setMenuFijo(false); }, [location.pathname, modoFoco]);
  const opcionesPaleta: OpcionPaleta[] = sections.flatMap(s => aplanarOpciones(s.items, s.title));
  const favoritosItems = favoritos.map(k => opcionesPaleta.find(o => o.key === k)).filter((o): o is OpcionPaleta => !!o && !!o.to);
  // Últimas pantallas abiertas (para "Seguir donde lo dejaste" del Inicio): por usuario, en este navegador
  useEffect(() => {
    const p = location.pathname;
    if (p === '/' || p === '/perfil') return;
    const o = opcionesPaleta.filter(x => x.to && x.to !== '/' && (p === x.to || p.startsWith(x.to + '/'))).sort((a, b) => (b.to?.length ?? 0) - (a.to?.length ?? 0))[0];
    if (!o) return;
    try {
      const clave = `fleet_recientes_${claveUsuario}`;
      const antes: string[] = JSON.parse(localStorage.getItem(clave) ?? '[]');
      localStorage.setItem(clave, JSON.stringify([o.key, ...antes.filter(k => k !== o.key)].slice(0, 8)));
    } catch { /* sin almacenamiento: no se guarda */ }
  }, [location.pathname]); // eslint-disable-line react-hooks/exhaustive-deps
  // El buscador del Inicio abre la misma paleta Ctrl+K
  useEffect(() => {
    const abrir = () => setPaletaAbierta(true);
    window.addEventListener('fleet:abrir-paleta', abrir);
    return () => window.removeEventListener('fleet:abrir-paleta', abrir);
  }, []);
  function alternarFavorito(key: string) {
    setFavoritos(prev => {
      const nx = prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key].slice(-5);
      try { localStorage.setItem(`fleet_favoritos_${claveUsuario}`, JSON.stringify(nx)); } catch { /* sin almacenamiento: no se guarda */ }
      return nx;
    });
  }
  function alternarFoco() {
    setModoFoco(v => {
      const nv = !v;
      try { localStorage.setItem('fleet_modo_foco', nv ? '1' : '0'); } catch { /* sin almacenamiento */ }
      if (nv) setMenuFijo(false);
      return nv;
    });
  }
  function elegirOpcion(o: OpcionPaleta) {
    setPaletaAbierta(false);
    if (o.to) navigate(o.to);
  }
  const current = findNavItem(location.pathname);
  const pageTitle = location.pathname === '/perfil' ? 'Mi cuenta'
    : location.pathname.startsWith('/q/') ? 'Unidad'
    : current?.label ?? user?.companyName ?? 'Azkell Fleet';

  // La barra superior se vuelve material translúcido solo cuando hay contenido debajo.
  // En celular el contenido se desplaza dentro de <main> (como la versión actual); en escritorio, la ventana.
  const mainRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const main = mainRef.current;
    const onScroll = () => setScrolled(Math.max(window.scrollY, main?.scrollTop ?? 0) > 8);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    main?.addEventListener('scroll', onScroll, { passive: true });
    return () => { window.removeEventListener('scroll', onScroll); main?.removeEventListener('scroll', onScroll); };
  }, [!!user]);

  // Cada pantalla empieza arriba; cierra "Más" al navegar.
  useEffect(() => {
    window.scrollTo(0, 0);
    mainRef.current?.scrollTo(0, 0);
    setMoreOpen(false);
    setModuloAbierto(null);
  }, [location.pathname]);

  if (!user) return null;
  // Elegir a una persona en RRHH o en el Directorio solo cambia la ficha: la pantalla no se vuelve a montar ni repite la transición
  const claveVista = location.pathname.replace(/^(\/(?:rrhh|directorio)\/personal)\/[^/]+$/, '$1');
  // Barra del celular: Inicio, un botón por módulo (con su nombre) y Ajustes al final.
  // Configuración y Sistema viven en Ajustes.
  const modulos = sections.filter(sec => !SECCIONES_AJUSTES.includes(sec.title) && sec.title !== SECCION_INICIO)
    .map(sec => ({ ...sec, items: sec.items.filter(i => i.key !== 'inicio') }))
    .filter(sec => sec.items.length > 0);
  const ajustes = sections.filter(sec => SECCIONES_AJUSTES.includes(sec.title));
  // Módulo de la pantalla actual: por la ruta de sus opciones; si ninguna coincide (una pestaña interna con otra ruta),
  // por el primer tramo de la ruta (/terceros/…, /almacen/…)
  const tramo = (ruta: string) => ruta.split('/')[1] ?? '';
  const moduloActual = modulos.find(m => m.items.some(i => isActive(i, location.pathname)))?.title
    ?? modulos.find(m => m.items.some(i => !!i.to && i.to !== '/' && tramo(i.to) === tramo(location.pathname)))?.title;
  const enInicio = location.pathname === '/';
  const dock: DockItem[] = [
    { key: 'inicio', label: 'Inicio', icon: House, active: enInicio && !moreOpen && !moduloAbierto, onSelect: () => navigate(homePath(can)) },
    ...modulos.map(m => ({
      key: m.title, label: etiquetaModulo(m.title), icon: iconoModulo(m.title), color: colorModulo(m.title),
      active: moduloAbierto ? moduloAbierto === m.title : !moreOpen && moduloActual === m.title,
      onSelect: () => { setMoreOpen(false); setModuloAbierto(m.title); },
    })),
    { key: 'ajustes', label: 'Ajustes', icon: Settings, active: moreOpen || location.pathname === '/perfil',
      onSelect: () => { setModuloAbierto(null); setMoreOpen(true); } },
  ];
  const moduloSheet = modulos.find(m => m.title === moduloAbierto);
  // Riel de escritorio: un icono por sección (Inicio y Configuración incluidos), con sus pendientes e indicador
  const modulosRiel: ModuloRiel[] = sections.map(sec => ({
    key: sec.title, titulo: sec.title === SECCION_INICIO ? 'Inicio' : sec.title, icono: iconoModulo(sec.title), color: colorModulo(sec.title),
    items: sec.items, pendientes: sec.items.reduce((s, i) => s + contadorDe(i, contador), 0), indicador: indicadores.data?.indicadores?.[sec.title] ?? null,
  }));
  const moduloRielActivo = location.pathname === '/perfil' ? null
    : sections.find(s => s.items.some(i => tieneActivo(i, location.pathname)))?.title
      ?? sections.find(s => s.items.some(i => !!i.to && i.to !== '/' && tramo(i.to) === tramo(location.pathname)))?.title ?? null;

  return (
    <div className={`app${menuFijo ? ' app--barra-fija' : ''}`}>
      <SidebarRiel modulos={modulosRiel} favoritos={favoritosItems.map(o => ({ key: o.key, label: o.label, to: o.to!, icon: o.icon }))}
        activo={moduloRielActivo} contador={contadorTotal} esActivo={item => isActive(item, location.pathname)} inicio={homePath(can)}
        usuario={{ name: user.name, roleName: user.roleName, companyName: user.companyName }}
        fijo={menuFijo} onFijo={alternarMenuFijo} modoFoco={modoFoco} onFoco={alternarFoco} onBuscar={() => setPaletaAbierta(true)} onSalir={logout}
        instalar={!app.standalone && app.canPrompt ? () => { void app.install(); } : null} />

      <div className="app__contenido">
        <header className={`topbar${scrolled ? ' is-scrolled' : ''}`}>
          <Link to={homePath(can)} className="topbar__brand" aria-label="Inicio"><BrandMark size={28} /></Link>
          <div className="topbar__title" aria-hidden>{pageTitle}</div>
          <ThemeButton className="topbar__tema" />
          <Link to="/perfil" className="topbar__avatar" aria-label="Mi cuenta">
            <AvatarPropio name={user.name} size="sm" accent />
          </Link>
        </header>

        <main className="main" ref={mainRef}>
          {/* Pantallas que se descargan aparte: el marco (barras) no se mueve mientras llegan */}
          <VolverOtros />
          <Suspense fallback={<PageLoader />}>
            {/* Detecta una versión nueva publicada y recarga al cambiar de pantalla, para no pedir módulos que ya no existen */}
            <VigilanteVersion />
            <Novedades />
            {/* Cada módulo entra con su propia transición; la clave cambia con la ruta. Si una pantalla falla, el menú sigue arriba */}
            <LimiteDeError key={claveVista}>
              <div key={claveVista} className="vista-transicion">
                <Outlet />
              </div>
            </LimiteDeError>
          </Suspense>
        </main>
      </div>

      <ConnectionBanner state={live} />
      <AsistenteFab />

      <ModuleDock items={dock} />

      {/* Lista de pantallas del módulo elegido */}
      {paletaAbierta && (
        <PaletaComandos opciones={opcionesPaleta} favoritos={favoritos} onToggleFavorito={alternarFavorito}
          onElegir={elegirOpcion} onCerrar={() => setPaletaAbierta(false)} />
      )}
      <Sheet open={!!moduloSheet} onClose={() => setModuloAbierto(null)} title={moduloSheet?.title ?? ''} anclaAbajo>
        {moduloSheet && (
          <ListaModulo items={moduloSheet.items} pathname={location.pathname} contador={contador} onNavegar={() => setModuloAbierto(null)} />
        )}
      </Sheet>

      {/* Ajustes: cuenta, color, instalación y configuración */}
      <Sheet open={moreOpen} onClose={() => setMoreOpen(false)} title="Ajustes">
        <NavLink to="/perfil" className="modulo-fila" style={{ marginBottom: 'var(--s-4)' }}>
          <AvatarPropio name={user.name} accent />
          <span className="modulo-fila__texto">
            {user.name}
            <span className="modulo-fila__sub">{user.roleName} · {user.companyName}</span>
          </span>
          <ChevronRight size={18} className="modulo-fila__flecha" />
        </NavLink>

        <div className="more-section">
          <div className="list__header">Apariencia</div>
          <div className="list"><ThemeSelector /></div>
        </div>

        <div className="more-section">
          <div className="list__header"><Palette size={14} style={{ verticalAlign: '-2px' }} /> Color de la app</div>
          <div className="list"><AccentPicker /></div>
        </div>

        {ajustes.map(section => (
          <AjusteSeccion key={section.title} section={section} activa={location.pathname} contador={contador} />
        ))}

        <div className="more-section">
          <div className="list">
            {!app.standalone && (
              <button type="button" className="row" onClick={() => { if (app.canPrompt) { void app.install(); } else if (app.needsIosSteps) { setIosHelp(true); } else { setAndroidHelp(true); } }}>
                <Smartphone size={20} strokeWidth={1.8} />
                <span className="row__main row__title">Instalar app en este teléfono</span>
              </button>
            )}
            <button type="button" className="row" onClick={logout} style={{ color: 'var(--red-ink)' }}>
              <LogOut size={20} strokeWidth={1.8} />
              <span className="row__main row__title">Cerrar sesión</span>
            </button>
          </div>
        </div>

        {/* Espacio final: que la última opción no quede pegada al borde redondeado de la hoja */}
        <div aria-hidden style={{ height: 'calc(40px + env(safe-area-inset-bottom, 0px))' }} />
      </Sheet>

      <Sheet open={iosHelp} onClose={() => setIosHelp(false)} title="Instalar en tu iPhone" footer={<Button variant="primary" onClick={() => setIosHelp(false)}>Entendido</Button>}>
        <ol className="install-steps">
          <li><span className="install-steps__n">1</span><span>Abre Azkell Fleet en <strong>Safari</strong> (no funciona desde otros navegadores).</span></li>
          <li><span className="install-steps__n">2</span><span>Toca el botón <strong>Compartir</strong> <Share size={16} style={{ display: 'inline', verticalAlign: '-2px' }} /> de la barra inferior.</span></li>
          <li><span className="install-steps__n">3</span><span>Elige <strong>Añadir a pantalla de inicio</strong> <SquarePlus size={16} style={{ display: 'inline', verticalAlign: '-2px' }} /> y toca <strong>Añadir</strong>.</span></li>
        </ol>
      </Sheet>

      <Sheet open={androidHelp} onClose={() => setAndroidHelp(false)} title="Instalar en tu teléfono" footer={<Button variant="primary" onClick={() => setAndroidHelp(false)}>Entendido</Button>}>
        <ol className="install-steps">
          <li><span className="install-steps__n">1</span><span>Toca los <strong>tres puntos (⋮)</strong> en la esquina superior derecha del navegador.</span></li>
          <li><span className="install-steps__n">2</span><span>Elige <strong>Instalar aplicación</strong> (o «Añadir a pantalla de inicio»).</span></li>
          <li><span className="install-steps__n">3</span><span>Toca <strong>Instalar</strong>. Se creará la app con el logo a color de tu empresa en tu pantalla de inicio.</span></li>
        </ol>
      </Sheet>
    </div>
  );
}

function isActive(item: NavItem, pathname: string) {
  if (!item.to) return false;
  const base = item.activoEn ?? item.to;
  return base === '/' ? pathname === '/' : pathname.startsWith(base);
}

const SECCIONES_AJUSTES = ['Configuración'];
// El inicio ya está en la barra inferior (Inicio), así que su sección no genera un botón aparte
const SECCION_INICIO = 'Dashboard';

const ICONOS_MODULO: Record<string, LucideIcon> = {
  Operaciones: Route, 'Operaciones Marsisa': Route, Flota: Truck, Mantenimiento: Wrench, 'Almacén': Boxes,
  Gerencia: ShieldCheck, RRHH: Users, 'Tesorería': Banknote, Conductor: IdCard, Seguridad: ShieldCheck, Directorio: Contact, Herramientas: FileStack, Dashboard: House,
  Solicitudes: ClipboardCheck, Terceros: Handshake, Contabilidad: Calculator,
};
const iconoModulo = (titulo: string): LucideIcon => ICONOS_MODULO[titulo] ?? Boxes;
// Color de cada módulo en la barra inferior (suave en reposo, fuerte cuando está elegido)
const COLORES_MODULO: Record<string, string> = {
  Dashboard: '#0a84ff', 'Configuración': '#8e8e93', Operaciones: '#007aff', 'Operaciones Marsisa': '#007aff', Flota: '#00a884', Mantenimiento: '#ff9500', 'Almacén': '#af52de',
  Solicitudes: '#ff2d55', Gerencia: '#5856d6', RRHH: '#30b0c7', 'Tesorería': '#34c759', Terceros: '#a2845e', Contabilidad: '#5856d6',
  Conductor: '#30b0c7', Seguridad: '#ff3b30', Directorio: '#007aff', Herramientas: '#8e8e93',
};
const colorModulo = (titulo: string) => COLORES_MODULO[titulo] ?? colorIcono(titulo);
// El nombre del módulo va completo, tal cual aparece en el menú
const etiquetaModulo = (titulo: string) => titulo;

type Contador = Record<string, number>;

function Insignia({ item, contador, className }: { item: NavItem; contador: Contador; className: string }) {
  const n = item.badge ? (contador[item.badge] ?? 0) : 0;
  return n > 0 ? <span className={className}>{n}</span> : null;
}

// Escritorio: un enlace, una opción con destino en la versión actual, un grupo desplegable o una opción "Pronto"
function tieneActivo(item: NavItem, pathname: string): boolean {
  return isActive(item, pathname) || !!item.children?.some(c => tieneActivo(c, pathname));
}

// Celular: la lista de pantallas de un módulo, estilo Ajustes. Las pantallas sueltas van juntas en un grupo;
// cada submenú es otro grupo con su título. La pantalla actual lleva ✓ y los pendientes su número.
const COLORES_ICONO = ['#ff9500', '#007aff', '#34c759', '#af52de', '#ff2d55', '#30b0c7', '#ff3b30', '#5856d6', '#a2845e', '#00a884'];
function colorIcono(clave: string) {
  let h = 0;
  for (const c of clave) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORES_ICONO[h % COLORES_ICONO.length];
}

function ListaModulo({ items, pathname, contador, onNavegar }: { items: NavItem[]; pathname: string; contador: Contador; onNavegar: () => void }) {
  const grupos: { key: string; titulo?: string; filas: NavItem[] }[] = [];
  for (const item of items) {
    if (item.children) grupos.push({ key: item.key, titulo: item.label, filas: item.children });
    else {
      const ultimo = grupos[grupos.length - 1];
      if (ultimo && !ultimo.titulo) ultimo.filas.push(item);
      else grupos.push({ key: `suelto-${item.key}`, filas: [item] });
    }
  }
  let i = 0;
  return (
    <div className="modulo-lista">
      {grupos.map(g => (
        <section key={g.key} className="modulo-grupo">
          {g.titulo && <h3 className="modulo-grupo__titulo" style={{ '--i': i++ } as React.CSSProperties}>{g.titulo}</h3>}
          <div className="modulo-grupo__filas">
            {g.filas.map(c => <FilaModulo key={c.key} item={c} orden={i++} activa={isActive(c, pathname)} contador={contador} onNavegar={onNavegar} />)}
          </div>
        </section>
      ))}
    </div>
  );
}

function FilaModulo({ item, orden, activa, contador, onNavegar }: { item: NavItem; orden: number; activa: boolean; contador: Contador; onNavegar: () => void }) {
  const estilo = { '--i': orden, '--icono': colorIcono(item.key) } as React.CSSProperties;
  const contenido = (
    <>
      <span className="modulo-fila__icono"><item.icon size={22} strokeWidth={1.8} /></span>
      <span className="modulo-fila__texto">{item.label}</span>
      <Insignia item={item} contador={contador} className="modulo-fila__contador" />
      {item.pronto
        ? <span className="nav-item__tag">Pronto</span>
        : activa
          ? <Check size={18} strokeWidth={2.4} className="modulo-fila__check" aria-label="Estás aquí" />
          : <ChevronRight size={17} className="modulo-fila__flecha" />}
    </>
  );
  if (item.pronto) return <span className="modulo-fila modulo-fila--pronto" style={estilo} aria-disabled="true">{contenido}</span>;
  if (!item.to) return null;
  const clase = `modulo-fila${activa ? ' modulo-fila--activa' : ''}`;
  return <NavLink to={item.to} end={item.to === '/'} className={clase} style={estilo} onClick={onNavegar}>{contenido}</NavLink>;
}

function AjusteSeccion({ section, activa, contador }: { section: NavSection; activa: string; contador: Contador }) {
  return (
    <div className="more-section">
      <div className="list__header">{section.title}</div>
      <div className="list">
        {section.items.flatMap(i => i.children ?? [i]).filter(item => item.pronto || item.to).map(item => (
          item.pronto ? (
            <div key={item.key} className="row" aria-disabled="true" style={{ color: 'var(--label-2)' }}>
              <item.icon size={20} strokeWidth={1.8} />
              <span className="row__main row__title">{item.label}</span>
              <span className="nav-item__tag">Pronto</span>
            </div>
          ) : (
            <NavLink key={item.key} to={item.to!} className="row" style={{ color: 'var(--label)', textDecoration: 'none' }}
              aria-current={isActive(item, activa) ? 'page' : undefined}>
              <item.icon size={20} strokeWidth={1.8} />
              <span className="row__main row__title">{item.label}</span>
              <Insignia item={item} contador={contador} className="nav-item__contador" />
            </NavLink>
          )
        ))}
      </div>
    </div>
  );
}

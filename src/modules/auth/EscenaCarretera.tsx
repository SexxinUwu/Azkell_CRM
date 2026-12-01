import { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import './escena.css';

// Fondo del inicio de sesión: una carretera de la costa peruana con los Andes detrás.
// El cielo, el sol o la luna y la luz cambian con la hora real de Lima.
// Para revisarla a otra hora: /login?fase=amanecer | dia | atardecer | noche

export type Fase = 'amanecer' | 'dia' | 'atardecer' | 'noche';
const FASES: Fase[] = ['amanecer', 'dia', 'atardecer', 'noche'];

/** Hora de Lima en minutos desde la medianoche */
function minutosLima(): number {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const h = Number(p.find(x => x.type === 'hour')?.value ?? 0) % 24;
  const m = Number(p.find(x => x.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

function faseDe(min: number): Fase {
  if (min >= 5 * 60 && min < 6 * 60 + 40) return 'amanecer';
  if (min >= 6 * 60 + 40 && min < 17 * 60 + 30) return 'dia';
  if (min >= 17 * 60 + 30 && min < 18 * 60 + 50) return 'atardecer';
  return 'noche';
}

// La fase de prueba se recuerda en la pestaña para que la bienvenida use la misma (?fase=auto la quita)
const FASE_PRUEBA = 'fleet_fase_prueba';
function faseForzada(): Fase | null {
  try {
    const f = new URLSearchParams(window.location.search).get('fase');
    if (f === 'auto') sessionStorage.removeItem(FASE_PRUEBA);
    else if (FASES.includes(f as Fase)) sessionStorage.setItem(FASE_PRUEBA, f as Fase);
    const g = sessionStorage.getItem(FASE_PRUEBA);
    return FASES.includes(g as Fase) ? (g as Fase) : null;
  } catch { return null; }
}

/** Fase actual y hora de Lima, al minuto */
export function useHoraLima() {
  const [min, setMin] = useState(minutosLima);
  useEffect(() => {
    const t = window.setInterval(() => setMin(minutosLima()), 30_000);
    return () => window.clearInterval(t);
  }, []);
  const forzada = faseForzada();
  const fase = forzada ?? faseDe(min);
  // Con la fase forzada (?fase=) se muestra una hora típica de esa fase
  const m = forzada ? HORA_TIPICA[forzada] : min;
  const hora = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return { fase, hora, min: m, forzada: !!forzada };
}

const HORA_TIPICA: Record<Fase, number> = { amanecer: 6 * 60, dia: 10 * 60 + 30, atardecer: 17 * 60 + 50, noche: 22 * 60 };

/** Saludo por la hora, no por la luz: a las 13:00 todavía es de día, pero ya son "buenas tardes" */
export function saludoDe(min: number): string {
  if (min >= 5 * 60 && min < 12 * 60) return 'Buenos días';
  if (min >= 12 * 60 && min < 19 * 60) return 'Buenas tardes';
  return 'Buenas noches';
}
export const MOMENTO: Record<Fase, string> = { amanecer: 'Amanece en Lima', dia: 'De día en Lima', atardecer: 'Atardece en Lima', noche: 'De noche en Lima' };

/** Posición del astro (sol de 6 a 18 h, luna el resto) en % de la pantalla */
function posicionAstro(min: number, fase: Fase) {
  const m = min;
  const deDia = fase !== 'noche';
  const desde = deDia ? 5.5 * 60 : 18.5 * 60;
  const largo = deDia ? 13.25 * 60 : 10.5 * 60;
  const t = Math.min(1, Math.max(0, (((m - desde) % 1440) + 1440) % 1440 / largo));
  // Cerca del horizonte se queda justo sobre los cerros (si no, se escondería detrás)
  return { x: 8 + t * 84, y: Math.min(44, 62 - Math.sin(t * Math.PI) * 50) };
}

// Estrellas fijas (pseudoaleatorias con semilla: siempre las mismas)
const ESTRELLAS = (() => {
  let s = 7;
  const r = () => (s = (s * 9301 + 49297) % 233280) / 233280;
  return Array.from({ length: 90 }, () => ({ x: r() * 1600, y: r() * 520, r: 0.4 + r() * 1.3, d: r() * 6 }));
})();

// ─── Relieve de las cordilleras ───
type Pt = [number, number];
const LEJOS: Pt[] = [[0, 300], [90, 236], [150, 258], [240, 170], [300, 214], [360, 188], [450, 120], [520, 190], [600, 160], [690, 96], [760, 170], [840, 140], [930, 70], [1010, 160], [1080, 130], [1170, 88], [1250, 176], [1330, 142], [1420, 104], [1500, 190], [1600, 150]];
const MEDIO: Pt[] = [[0, 330], [120, 270], [210, 300], [330, 232], [430, 290], [540, 250], [640, 300], [760, 236], [880, 296], [1000, 252], [1110, 300], [1230, 244], [1350, 296], [1470, 258], [1600, 300]];

const REMOTA: Pt[] = [[0, 210], [140, 150], [260, 186], [380, 120], [520, 170], [640, 110], [800, 160], [980, 100], [1120, 150], [1260, 116], [1440, 168], [1600, 130]];

/** Cresta fractal: cada tramo se parte en dos y el punto medio se desvía al azar, con menos fuerza
    en cada nivel (desplazamiento del punto medio). Así la cresta tiene quiebres grandes y chicos,
    como una roca erosionada, y las cumbres de la lista quedan en su sitio. */
function quebrar(pts: Pt[], semilla: number, amp: number, niveles = 5): Pt[] {
  let s = semilla;
  const r = () => (s = (s * 9301 + 49297) % 233280) / 233280;
  let out = pts;
  for (let n = 0, a = amp; n < niveles; n++, a *= 0.55) {
    const sig: Pt[] = [];
    for (let i = 0; i < out.length - 1; i++) {
      const [x1, y1] = out[i], [x2, y2] = out[i + 1];
      sig.push(out[i], [Math.round((x1 + x2) / 2 * 10) / 10, Math.round(((y1 + y2) / 2 + (r() - 0.5) * a) * 10) / 10]);
    }
    sig.push(out[out.length - 1]);
    out = sig;
  }
  return out;
}

/** Laderas de cada cumbre: la que mira al sol y la opuesta. Se dibujan difuminadas, así dan volumen
    sin verse como caras de un polígono. */
function laderas(base: Pt[]) {
  let sombra = '', luz = '';
  for (let i = 1; i < base.length - 1; i++) {
    const [lx, ly] = base[i - 1], [px, py] = base[i], [rx, ry] = base[i + 1];
    if (py >= ly || py >= ry) continue; // solo cumbres
    const mx = px + (rx - px) * 0.18, my = Math.max(ly, ry) + 60;
    luz += `M${lx} ${ly + 8} L${px} ${py} L${mx} ${my} Z `;
    sombra += `M${px} ${py} L${rx} ${ry + 8} L${mx} ${my} Z `;
  }
  return { sombra, luz };
}
const LADERAS_LEJOS = laderas(LEJOS);
const LADERAS_MEDIO = laderas(MEDIO);

const silueta = (pts: Pt[]) => `M${pts.map(p => p.join(' ')).join(' L')} L1600 420 L0 420 Z`;
const CRESTA_REMOTA = silueta(quebrar(REMOTA, 5, 16));
const CRESTA_LEJOS = silueta(quebrar(LEJOS, 11, 22));
const CRESTA_MEDIO = silueta(quebrar(MEDIO, 23, 18));

interface Props {
  /** 'parado' en el login (en marcha, en su sitio); 'sale' en la bienvenida: arranca y cruza la pantalla;
      'llega' en el Inicio: entra desde la izquierda, frena y se estaciona */
  camion?: 'parado' | 'sale' | 'llega' | null;
  /** 'banda': franja baja dentro de una página (Inicio), con el paisaje quieto; por defecto ocupa la pantalla */
  variante?: 'pantalla' | 'banda';
  /** Con la contraseña escrita el camión enciende las luces */
  encendido?: boolean;
  /** Mientras se verifica la contraseña, el motor acelera (respuesta inmediata al clic) */
  arrancando?: boolean;
  fijo?: boolean;
  /** Nombre de la empresa: Marsisa lleva sus colores en el camión; las demás, los de Azkell Fleet */
  empresa?: string;
}

// Colores del camión: los de Marsisa solo en Marsisa; en el resto, los del logo de Azkell Fleet
function marcaDe(empresa?: string): 'marsisa' | 'azkell' {
  let nombre = empresa ?? '';
  if (!nombre) { try { nombre = localStorage.getItem('fleet_empresa_nombre') ?? ''; } catch { /* sin almacenamiento */ } }
  const host = typeof window === 'undefined' ? '' : window.location.hostname;
  return /marsisa/i.test(nombre || host) ? 'marsisa' : 'azkell';
}

export function EscenaCarretera({ camion = null, encendido = false, arrancando = false, fijo = false, empresa, variante = 'pantalla' }: Props) {
  const { fase, min } = useHoraLima();
  const astro = useMemo(() => posicionAstro(min, fase), [min, fase]);
  // La luz llega a las laderas desde el lado donde está el sol o la luna (de arriba a la izquierda o a la derecha)
  const azimut = astro.x < 50 ? 225 : 315;
  const luces = encendido || arrancando || fase === 'noche' || fase === 'amanecer' || camion === 'sale';
  // Todas las capas arrancan en el punto que les toca según el reloj: si la escena se vuelve
  // a montar (login → bienvenida), el paisaje sigue sin saltar
  const [desfase] = useState(() => `-${Date.now() % 1_000_000}ms`);

  return (
    <div className={`escena escena--${fase}${fijo ? ' escena--fija' : ''}${variante === 'banda' ? ' escena--banda' : ''}`} style={{ ['--desfase' as string]: desfase }} aria-hidden>
      <div className="escena__cielo" />
      <div className="escena__horizonte" />

      {(fase === 'noche' || fase === 'amanecer') && (
        <svg className="escena__estrellas" viewBox="0 0 1600 520" preserveAspectRatio="xMidYMin slice">
          {ESTRELLAS.map((e, i) => <circle key={i} cx={e.x} cy={e.y} r={e.r} style={{ animationDelay: `${e.d}s` }} />)}
        </svg>
      )}

      <div className={`escena__astro${fase === 'noche' ? ' escena__astro--luna' : ''}`} style={{ left: `${astro.x}%`, top: `${astro.y}%` }} />

      <div className="escena__nubes">
        <svg viewBox="0 0 1600 300" preserveAspectRatio="xMidYMin slice">
          {/* Cada nube con la base en sombra y la cima iluminada */}
          <g className="escena__nube">
            <ellipse className="escena__nube-base" cx="230" cy="98" rx="160" ry="18" />
            <ellipse cx="220" cy="88" rx="150" ry="22" /><ellipse cx="300" cy="72" rx="90" ry="26" /><ellipse cx="160" cy="80" rx="70" ry="18" />
            <ellipse className="escena__nube-luz" cx="290" cy="62" rx="60" ry="12" />
          </g>
          <g className="escena__nube">
            <ellipse className="escena__nube-base" cx="910" cy="148" rx="220" ry="14" />
            <ellipse cx="900" cy="138" rx="210" ry="20" /><ellipse cx="980" cy="122" rx="110" ry="24" />
            <ellipse className="escena__nube-luz" cx="975" cy="110" rx="70" ry="10" />
          </g>
          <g className="escena__nube">
            <ellipse className="escena__nube-base" cx="1390" cy="78" rx="150" ry="12" />
            <ellipse cx="1380" cy="70" rx="140" ry="16" /><ellipse cx="1440" cy="58" rx="80" ry="20" />
            <ellipse className="escena__nube-luz" cx="1438" cy="48" rx="48" ry="8" />
          </g>
        </svg>
      </div>

      {/* Andes: cada cordillera con laderas en sombra y al sol, y bruma que las separa (perspectiva aérea) */}
      {/* En la franja del Inicio (ancha y baja) los cerros se ajustan al alto de la franja en vez de recortarse */}
      <svg className="escena__montes" viewBox="0 0 1600 420" preserveAspectRatio={variante === 'banda' ? 'none' : 'xMidYMax slice'}>
        <defs>
          {/* Roca: ruido estirado en vertical (cárcavas de erosión) iluminado desde el lado del sol.
              Los cerros no se mueven: el filtro se dibuja una sola vez y no frena la animación. */}
          <filter id="esc-roca" x="0" y="0" width="1600" height="420" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
            <feTurbulence type="fractalNoise" baseFrequency="0.011 0.0042" numOctaves="6" seed="7" result="ruido" />
            <feDiffuseLighting in="ruido" surfaceScale="3.2" diffuseConstant="1.2" lightingColor="#fff" result="luz">
              <feDistantLight azimuth={azimut} elevation="38" />
            </feDiffuseLighting>
            <feComposite in="SourceGraphic" in2="luz" operator="arithmetic" k1="0.62" k2="0.5" k3="0" k4="0" result="tinte" />
            <feComposite in="tinte" in2="SourceAlpha" operator="in" />
          </filter>
          <filter id="esc-roca-fina" x="0" y="0" width="1600" height="420" filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
            <feTurbulence type="fractalNoise" baseFrequency="0.02 0.007" numOctaves="5" seed="3" result="ruido" />
            <feDiffuseLighting in="ruido" surfaceScale="2.4" diffuseConstant="1.2" lightingColor="#fff" result="luz">
              <feDistantLight azimuth={azimut} elevation="42" />
            </feDiffuseLighting>
            <feComposite in="SourceGraphic" in2="luz" operator="arithmetic" k1="0.5" k2="0.58" k3="0" k4="0" result="tinte" />
            <feComposite in="tinte" in2="SourceAlpha" operator="in" />
          </filter>
          <filter id="esc-difuso" x="0" y="0" width="1600" height="420" filterUnits="userSpaceOnUse">
            <feGaussianBlur stdDeviation="7" />
          </filter>
          {/* Cada cordillera se oscurece hacia la cumbre y se aclara al pie, donde la bruma la alcanza */}
          <clipPath id="esc-recorte-lejos"><path d={CRESTA_LEJOS} /></clipPath>
          <clipPath id="esc-recorte-medio"><path d={CRESTA_MEDIO} /></clipPath>
          <linearGradient id="esc-volumen" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#000" stopOpacity="0.12" /><stop offset="0.6" stopColor="#000" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="esc-bruma-lejos" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: 'var(--bruma)' }} stopOpacity="0" /><stop offset="1" style={{ stopColor: 'var(--bruma)' }} stopOpacity="0.7" />
          </linearGradient>
          <linearGradient id="esc-bruma-medio" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: 'var(--bruma)' }} stopOpacity="0" /><stop offset="1" style={{ stopColor: 'var(--bruma)' }} stopOpacity="0.45" />
          </linearGradient>
        </defs>
        <path className="escena__monte--remota" d={CRESTA_REMOTA} filter="url(#esc-roca-fina)" />
        <rect x="0" y="100" width="1600" height="320" fill="url(#esc-bruma-lejos)" />
        <g className="escena__monte--lejos">
          <path d={CRESTA_LEJOS} filter="url(#esc-roca)" />
          <path d={CRESTA_LEJOS} fill="url(#esc-volumen)" />
          <g clipPath="url(#esc-recorte-lejos)" filter="url(#esc-difuso)">
            <path d={LADERAS_LEJOS.sombra} fill="#000" opacity="0.2" />
            <path d={LADERAS_LEJOS.luz} fill="#fff" opacity="0.12" />
          </g>
        </g>
        <path className="escena__nieve" d="M450 120 L475 145 L462 142 L452 152 L440 140 L430 146 Z M690 96 L718 126 L704 122 L692 134 L680 120 L668 128 Z M930 70 L962 106 L946 100 L934 114 L920 98 L906 108 Z M1170 88 L1198 120 L1184 116 L1172 128 L1160 114 L1148 120 Z M1420 104 L1446 132 L1432 128 L1422 138 L1410 126 L1400 132 Z" />
        <rect x="0" y="150" width="1600" height="270" fill="url(#esc-bruma-lejos)" />
        <g className="escena__monte--medio">
          <path d={CRESTA_MEDIO} filter="url(#esc-roca-fina)" />
          <path d={CRESTA_MEDIO} fill="url(#esc-volumen)" />
          <g clipPath="url(#esc-recorte-medio)" filter="url(#esc-difuso)">
            <path d={LADERAS_MEDIO.sombra} fill="#000" opacity="0.2" />
            <path d={LADERAS_MEDIO.luz} fill="#fff" opacity="0.1" />
          </g>
        </g>
        <rect x="0" y="260" width="1600" height="160" fill="url(#esc-bruma-medio)" />
        {fase === 'noche' && (
          <g className="escena__pueblo">
            {[180, 196, 214, 228, 610, 622, 640, 1050, 1064, 1080, 1098, 1390, 1404].map((x, i) => <circle key={i} cx={x} cy={318 + (i % 3) * 6} r="1.6" />)}
          </g>
        )}
      </svg>

      {/* Lo cercano pasa más rápido que lo lejano: lomas, desierto, postes y pista a distinta velocidad */}
      <div className="escena__lomas" />
      <div className="escena__suelo">
        <span className="escena__arbustos" />
        <span className="escena__postes" />
      </div>

      <div className="escena__pista">
        <span className="escena__huellas" />
        <span className="escena__berma" />
        <span className="escena__linea" />
        <span className="escena__ojos" />
        <span className="escena__borde" />
      </div>
      {/* Fuera de la pista: la pista recorta lo que se desplaza y el camión sobresale por arriba */}
      {camion && <Camion estado={camion} luces={luces} arrancando={arrancando} fijo={fijo} marca={marcaDe(empresa)} />}

      <div className="escena__luz" />
      <div className="escena__grano" />
    </div>
  );
}

const RAD = Math.PI / 180;

function Rueda({ cx }: { cx: number }) {
  return (
    <g>
      <circle cx={cx} cy="122" r="16.5" fill="url(#cam-llanta)" />
      {/* Banda de rodadura */}
      <circle cx={cx} cy="122" r="15.6" fill="none" stroke="#262626" strokeWidth="1.6" strokeDasharray="2.2 1.7" />
      <circle cx={cx} cy="122" r="11.2" fill="#181818" />
      <g className="camion__rin" style={{ transformOrigin: `${cx}px 122px` }}>
        <circle cx={cx} cy="122" r="9.8" fill="url(#cam-rin)" />
        <circle cx={cx} cy="122" r="6.8" fill="none" stroke="#6f6f6f" strokeWidth="0.8" />
        {[0, 45, 90, 135, 180, 225, 270, 315].map(a => (
          <circle key={a} cx={cx + Math.cos(a * RAD) * 5.2} cy={122 + Math.sin(a * RAD) * 5.2} r="0.95" fill="#454545" />
        ))}
        <circle cx={cx} cy="122" r="3.1" fill="url(#cam-maza)" />
      </g>
      {/* El brillo del rin queda fijo: la luz no gira con la rueda */}
      <path d={`M${cx - 7.5} 118 A9 9 0 0 1 ${cx + 1} 113`} stroke="#fff" strokeOpacity="0.55" strokeWidth="1.1" fill="none" strokeLinecap="round" />
    </g>
  );
}

const RUEDAS = [58, 94, 314, 350, 411];

function Camion({ estado, luces, arrancando, fijo, marca }: { estado: 'parado' | 'sale' | 'llega'; luces: boolean; arrancando?: boolean; fijo: boolean; marca: 'marsisa' | 'azkell' }) {
  const sale = estado === 'sale';
  const llega = estado === 'llega';
  // Al llegar, las ruedas giran mientras entra y se detienen cuando frena del todo
  const [estacionado, setEstacionado] = useState(!llega || fijo);
  return (
    <motion.div
      className={`camion camion--${marca}${luces ? ' camion--luces' : ''}${sale ? ' camion--sale' : ''}${arrancando ? ' camion--arranca' : ''}${llega ? (estacionado ? ' camion--estacionado' : ' camion--llegando') : ''}`}
      initial={{ x: llega && !fijo ? '-110vw' : '0vw' }}
      animate={{ x: sale && !fijo ? '125vw' : '0vw' }}
      // Llega, frena poco a poco y se estaciona: la espera deja que la página termine de aparecer antes de moverse
      transition={sale ? { duration: 1.1, ease: [0.45, 0, 0.75, 0.4] } : llega ? { duration: 3, delay: 0.35, ease: [0.2, 0.7, 0.3, 1] } : { duration: 0 }}
      onAnimationComplete={() => { if (llega) setEstacionado(true); }}
    >
      <span className="camion__charco" />
      <svg viewBox="0 0 470 140" className="camion__svg">
        <defs>
          <linearGradient id="cam-caja" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#fdfcfa" /><stop offset="0.55" stopColor="#efece6" /><stop offset="1" stopColor="#d6d1c8" />
          </linearGradient>
          <linearGradient id="cam-cabina" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#ffffff" /><stop offset="0.5" stopColor="#f1eee9" /><stop offset="1" stopColor="#d2ccc2" />
          </linearGradient>
          {/* Luz lateral: el sol viene de adelante, la parte trasera queda un poco más oscura */}
          <linearGradient id="cam-luz" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#000" stopOpacity="0.09" /><stop offset="0.6" stopColor="#000" stopOpacity="0" /><stop offset="1" stopColor="#fff" stopOpacity="0.12" />
          </linearGradient>
          <linearGradient id="cam-vidrio" x1="0" y1="0" x2="0.4" y2="1">
            <stop offset="0" stopColor="#8fb1c9" /><stop offset="0.35" stopColor="#3b5263" /><stop offset="1" stopColor="#111a21" />
          </linearGradient>
          <linearGradient id="cam-cromo" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#f7f8f9" /><stop offset="0.35" stopColor="#b9c0c6" /><stop offset="0.55" stopColor="#7d858c" /><stop offset="1" stopColor="#d5dade" />
          </linearGradient>
          <linearGradient id="cam-oscuro" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#5a5f64" /><stop offset="1" stopColor="#24272a" />
          </linearGradient>
          <linearGradient id="cam-riel" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#f2f4f5" /><stop offset="0.5" stopColor="#c3c8cc" /><stop offset="1" stopColor="#9aa0a5" />
          </linearGradient>
          <linearGradient id="cam-oclusion" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#000" stopOpacity="0.16" /><stop offset="1" stopColor="#000" stopOpacity="0" />
          </linearGradient>
          <linearGradient id="cam-naranja" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" style={{ stopColor: 'var(--marca-banda-1)' }} /><stop offset="1" style={{ stopColor: 'var(--marca-banda-2)' }} />
          </linearGradient>
          <linearGradient id="cam-barro" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#8a6a4a" stopOpacity="0" /><stop offset="1" stopColor="#6e5034" stopOpacity="0.38" />
          </linearGradient>
          <radialGradient id="cam-llanta" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0.6" stopColor="#2b2b2b" /><stop offset="1" stopColor="#0c0c0c" />
          </radialGradient>
          <radialGradient id="cam-rin" cx="0.42" cy="0.38" r="0.65">
            <stop offset="0" stopColor="#fafafa" /><stop offset="0.55" stopColor="#b4b4b4" /><stop offset="1" stopColor="#626262" />
          </radialGradient>
          <radialGradient id="cam-maza" cx="0.4" cy="0.35" r="0.7">
            <stop offset="0" stopColor="#f0f0f0" /><stop offset="1" stopColor="#6d6d6d" />
          </radialGradient>
          <radialGradient id="cam-sombra" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="#000" stopOpacity="0.5" /><stop offset="1" stopColor="#000" stopOpacity="0" />
          </radialGradient>
          {/* Cinta reflectiva roja y blanca, como la llevan los semirremolques */}
          <pattern id="cam-cinta" width="16" height="3" patternUnits="userSpaceOnUse">
            <rect width="8" height="3" fill="#d8262a" /><rect x="8" width="8" height="3" fill="#f4f4f4" />
          </pattern>
        </defs>

        {/* Sombra en la pista y contacto de cada llanta */}
        <ellipse cx="232" cy="136" rx="240" ry="7" fill="url(#cam-sombra)" />
        {RUEDAS.map(x => <ellipse key={x} cx={x} cy="138.4" rx="17" ry="2.1" fill="#000" opacity="0.55" />)}

        <g className="camion__cuerpo">
          {/* ── Semirremolque ── */}
          <rect x="12" y="100" width="296" height="7" fill="#232323" />
          <rect x="10" y="16" width="296" height="84" rx="2.5" fill="url(#cam-caja)" />
          {Array.from({ length: 21 }, (_, i) => {
            const x = 22 + i * 13.6;
            return (
              <g key={i}>
                <rect x={x} y="22" width="1.3" height="70" fill="#fff" opacity="0.6" />
                <rect x={x + 1.3} y="22" width="1" height="70" fill="#000" opacity="0.07" />
              </g>
            );
          })}
          <rect x="10" y="60" width="296" height="40" fill="url(#cam-barro)" />
          <rect x="10" y="16" width="296" height="84" fill="url(#cam-luz)" />
          <rect x="10" y="16" width="296" height="5.5" rx="1.5" fill="url(#cam-riel)" />
          <rect x="10" y="21.5" width="296" height="4" fill="url(#cam-oclusion)" />
          <rect x="10" y="91" width="296" height="9" fill="url(#cam-riel)" />
          <rect x="12" y="95" width="292" height="2.8" fill="url(#cam-cinta)" />
          {/* Marco y bisagras de la puerta trasera */}
          <rect x="10" y="16" width="5.5" height="84" fill="#d2cdc4" />
          {[30, 56, 82].map(y => <rect key={y} x="11" y={y} width="3.6" height="5" rx="0.8" fill="#8d8d8d" />)}
          {/* Marca */}
          <path d="M196 90 L230 26 L244 26 L210 90 Z" style={{ fill: 'var(--marca-1)' }} />
          <path d="M216 90 L250 26 L266 26 L232 90 Z" style={{ fill: 'var(--marca-2)' }} />
          <path d="M238 90 L272 26 L290 26 L256 90 Z" style={{ fill: 'var(--marca-3)' }} />
          <text x="35" y="61" fontSize="26" fontWeight="800" letterSpacing="3" fill="#000" opacity="0.08" fontFamily="Helvetica Neue, Arial, sans-serif">AZKELL</text>
          <text x="34" y="60" fontSize="26" fontWeight="800" letterSpacing="3" fill="#262626" fontFamily="Helvetica Neue, Arial, sans-serif" style={{ fill: 'var(--marca-texto)' }}>AZKELL</text>
          <text x="36" y="77" fontSize="10" fontWeight="700" letterSpacing="5" fill="#6b6b6b" fontFamily="Helvetica Neue, Arial, sans-serif">FLEET · PERÚ</text>
          {/* Pasos de rueda, defensa lateral, patas de apoyo, parachoques y lodera */}
          <path d="M37 124 A21 21 0 0 1 58 103 L94 103 A21 21 0 0 1 115 124 Z" fill="#0b0b0b" opacity="0.7" />
          <rect x="128" y="103" width="104" height="5" rx="1" fill="url(#cam-oscuro)" />
          {[132, 180, 228].map(x => <rect key={x} x={x} y="100" width="2" height="5" fill="#2b2b2b" />)}
          <rect x="254" y="104" width="4.5" height="22" fill="#3a3a3a" /><rect x="250" y="125" width="13" height="3" rx="1" fill="#242424" />
          <rect x="12" y="106" width="24" height="5" rx="1" fill="url(#cam-oscuro)" />
          <rect x="15" y="107" width="5" height="3" fill="#b3121a" /><rect x="28" y="107" width="5" height="3" fill="#b3121a" />
          <rect x="114" y="106" width="3" height="25" rx="1" fill="#121212" />

          {/* ── Tracto ── */}
          <rect x="298" y="100" width="154" height="9" fill="#1f1f1f" />
          <rect x="300" y="96" width="36" height="5" fill="#161616" />
          <rect x="309" y="2" width="6" height="76" rx="2" fill="url(#cam-cromo)" />
          <rect x="308" y="1" width="8" height="3" rx="1" fill="#6f777d" />
          <path d="M322 16 Q325 5 342 3 L424 3 Q434 3 435 11 L436 16 Z" fill="url(#cam-cabina)" />
          <path d="M320 30 Q320 15 336 15 L430 15 Q441 15 443 28 L449 90 L449 108 L320 108 Z" fill="url(#cam-cabina)" />
          <path d="M320 30 Q320 15 336 15 L430 15 Q441 15 443 28 L449 90 L449 108 L320 108 Z" fill="url(#cam-luz)" />
          <rect x="320" y="80" width="129" height="28" fill="url(#cam-barro)" />
          <path d="M320 86 L448.6 86 L449 108 L320 108 Z" fill="url(#cam-naranja)" />
          <rect x="320" y="86" width="129" height="1.2" fill="#fff" opacity="0.35" />
          <rect x="338" y="30" width="22" height="14" rx="3" fill="url(#cam-vidrio)" />
          <path d="M398 24 L430 24 Q435 24 436 29 L439 60 L398 60 Z" fill="url(#cam-vidrio)" />
          <path d="M404 26 L418 26 L408 58 L402 58 Z" fill="#fff" opacity="0.14" />
          <path d="M437 24 L442 24 L448 62 L441 62 Z" fill="#18222a" />
          <path d="M394 20 L394 104 M320 64 L446 64" stroke="#000" strokeOpacity="0.1" />
          <rect x="402" y="66" width="12" height="2.6" rx="1.3" fill="url(#cam-cromo)" />
          <path d="M428 13 L446 13 L447 17 L430 18 Z" fill="#222" />
          <path d="M442 36 L452 33" stroke="#222" strokeWidth="1.6" />
          <rect x="450" y="25" width="6" height="27" rx="2" fill="#1d1d1d" />
          <rect x="450.8" y="26" width="1" height="25" fill="#fff" opacity="0.25" />
          <rect x="445" y="62" width="7" height="22" rx="1" fill="#141414" />
          {[66, 70, 74, 78].map(y => <rect key={y} x="445.5" y={y} width="6" height="1" fill="#3a3a3a" />)}
          <rect x="444" y="78" width="10" height="9" rx="2" fill="#2a2a2a" />
          <rect x="438" y="90" width="18" height="16" rx="3" fill="url(#cam-oscuro)" />
          <rect x="402" y="92" width="22" height="3" rx="1" fill="url(#cam-cromo)" />
          <rect x="404" y="99" width="20" height="3" rx="1" fill="url(#cam-cromo)" />
          <rect x="368" y="94" width="26" height="15" rx="6" fill="url(#cam-cromo)" />
          <path d="M375 94 L375 109 M387 94 L387 109" stroke="#555" strokeWidth="1" />
          <rect x="296" y="104" width="3" height="27" rx="1" fill="#121212" />
          <path d="M293 124 A21 21 0 0 1 314 103 L350 103 A21 21 0 0 1 371 124 Z M390 124 A21 21 0 0 1 432 124 Z" fill="#0b0b0b" opacity="0.7" />
        </g>

        <g className="camion__ruedas">
          {RUEDAS.map(x => <Rueda key={x} cx={x} />)}
        </g>

        <g className="camion__luces">
          <rect x="446" y="80" width="7" height="6" rx="1.5" className="camion__faro" />
          <rect x="444" y="81" width="2" height="5" rx="0.6" className="camion__galibo" />
          {[60, 120, 180, 240, 300].map(x => <rect key={x} x={x} y="98.5" width="5" height="3" rx="1" className="camion__galibo" />)}
          {[404, 414, 424].map(x => <rect key={x} x={x} y="2.5" width="4" height="2.5" rx="1" className="camion__galibo" />)}
          <rect x="10" y="82" width="4" height="13" rx="1" className="camion__stop" />
        </g>
      </svg>
      <span className="camion__haz" />
      {sale && !fijo && <span className="camion__polvo" />}
    </motion.div>
  );
}

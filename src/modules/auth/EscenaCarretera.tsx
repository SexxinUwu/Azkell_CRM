import { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import './escena.css';
import cuerpoUrl from './camion/camion-cuerpo.webp';
import ruedaUrl from './camion/camion-rueda.webp';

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

// Camión del modelo 3D de Placas (tracto Scania P460 con su semirremolque furgón de 3 ejes), visto de perfil.
// Las imágenes salen del visor 3D, con su misma luz de estudio y reflejos: el cuerpo trae huecos donde van
// las ruedas, y las ruedas van debajo para que giren y queden detrás de guardafangos y loderas.
// La marca va encima, con los colores de cada empresa. Cuadro de 3000 × 758 (17,6 m × 4,4 m).
const RUEDAS = [275, 498.7, 722.4, 2085.4, 2717.3];
const RUEDA_Y = 643.3;
const RUEDA_R = 88.8;
const LETRA = 'Helvetica Neue, Arial, sans-serif';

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
      <svg viewBox="0 0 3000 758" className="camion__svg">
        <defs>
          <radialGradient id="cam-sombra" cx="0.5" cy="0.5" r="0.5">
            <stop offset="0" stopColor="#000" stopOpacity="0.5" /><stop offset="1" stopColor="#000" stopOpacity="0" />
          </radialGradient>
          {/* Volumen del furgón: más claro arriba y hacia el frente (de donde viene la luz), algo de polvo abajo */}
          <linearGradient id="cam-panel" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#fff" stopOpacity="0.3" /><stop offset="0.4" stopColor="#fff" stopOpacity="0" /><stop offset="1" stopColor="#6e5034" stopOpacity="0.18" />
          </linearGradient>
          <linearGradient id="cam-luz" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#000" stopOpacity="0.07" /><stop offset="0.6" stopColor="#000" stopOpacity="0" /><stop offset="1" stopColor="#fff" stopOpacity="0.08" />
          </linearGradient>
          {/* Cinta reflectiva roja y blanca del semirremolque */}
          <pattern id="cam-cinta" width="64" height="14" patternUnits="userSpaceOnUse">
            <rect width="32" height="14" fill="#c9262a" /><rect x="32" width="32" height="14" fill="#eeeeee" />
          </pattern>
        </defs>

        {/* Sombra en la pista y contacto de cada llanta */}
        <ellipse cx="1500" cy="744" rx="1510" ry="22" fill="url(#cam-sombra)" />
        {RUEDAS.map(x => <ellipse key={x} cx={x} cy="733" rx="86" ry="9" fill="#000" opacity="0.5" />)}

        <g className="camion__ruedas">
          {RUEDAS.map(x => (
            <image key={x} className="camion__rin" href={ruedaUrl} x={x - RUEDA_R} y={RUEDA_Y - RUEDA_R} width={RUEDA_R * 2} height={RUEDA_R * 2} style={{ transformOrigin: `${x}px ${RUEDA_Y}px` }} />
          ))}
        </g>

        <g className="camion__cuerpo">
          <image href={cuerpoUrl} x="0" y="0" width="3000" height="758" />
          {/* Costado del furgón: volumen, marca y cinta reflectiva */}
          <rect x="33" y="34" width="2278" height="426" fill="url(#cam-panel)" />
          <rect x="33" y="34" width="2278" height="426" fill="url(#cam-luz)" />
          <path d="M1650 452 L1850 42 L1925 42 L1725 452 Z" style={{ fill: 'var(--marca-1)' }} />
          <path d="M1760 452 L1960 42 L2040 42 L1840 452 Z" style={{ fill: 'var(--marca-2)' }} />
          <path d="M1875 452 L2075 42 L2165 42 L1965 452 Z" style={{ fill: 'var(--marca-3)' }} />
          <text x="172" y="300" fontSize="236" fontWeight="800" letterSpacing="10" fontFamily={LETRA} fill="#000" opacity="0.07">AZKELL</text>
          <text x="166" y="294" fontSize="236" fontWeight="800" letterSpacing="10" fontFamily={LETRA} style={{ fill: 'var(--marca-texto)' }}>AZKELL</text>
          <text x="176" y="392" fontSize="72" fontWeight="600" letterSpacing="38" fontFamily={LETRA} fill="#6f6f6f">FLEET · PERÚ</text>
          <rect x="40" y="484" width="2266" height="14" fill="url(#cam-cinta)" />
        </g>

        <g className="camion__luces">
          <rect x="2912" y="548" width="64" height="48" rx="8" className="camion__faro" />
          {[596, 1110, 1621, 2134].map(x => <rect key={x} x={x - 12} y="440" width="24" height="14" rx="4" className="camion__galibo" />)}
          <rect x="62" y="624" width="30" height="26" rx="5" className="camion__stop" />
        </g>
      </svg>
      <span className="camion__haz" />
      {sale && !fijo && <span className="camion__polvo" />}
    </motion.div>
  );
}

import { useEffect, useRef, useState } from 'react';
import type { Fase } from './EscenaCarretera';
import './video-login.css';

// Fondo fotorrealista del inicio de sesión: el tracto con su semirremolque AZKELL FLEET en la carretera del desierto,
// un video por momento del día (hora de Lima). Los archivos están en public/media/login/ (ver su README).
// - Primero se ve la foto fija del video (liviana) y, cuando el video bajó, se funde encima.
// - El video se baja una sola vez y las dos copias que hacen el bucle usan la misma descarga.
// - Al repetirse, la vuelta se funde (el fondo del video no empalma solo); al cambiar la hora, el video nuevo se funde sobre el anterior.
// - Con "Reducir movimiento" o "Ahorro de datos", solo la foto. Si no hay archivo o falla, queda la carretera dibujada de abajo.

const BASE = `${import.meta.env.BASE_URL}media/login/`;
/** Video de cada momento. Por ahora solo está el de día y se usa a toda hora. Al agregar uno: ponerlo aquí. */
const ARCHIVO: Record<Fase, string> = { amanecer: 'camion-dia', dia: 'camion-dia', atardecer: 'camion-dia', noche: 'camion-dia' };
/** Videos que tienen versión vertical para el teléfono (`<archivo>-vertical.mp4` y `.jpg`). Sin ella, el teléfono recorta el horizontal. */
const CON_VERTICAL = new Set<string>(['camion-dia']);
const VERTICAL = '(max-aspect-ratio: 4/5)';
/** Segundos del fundido al dar la vuelta el video y al cambiar de momento del día */
const FUNDIDO_BUCLE = 1;
const FUNDIDO_HORA = 3;

const ahorroDeDatos = () => {
  try { return !!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData; } catch { return false; }
};

interface Props {
  fase: Fase;
  /** Solo la foto fija, sin video (Reducir movimiento) */
  fijo?: boolean;
  /** true mientras el video (o su foto) esté disponible: la carretera dibujada no se pinta. false si falló: vuelve la carretera */
  onListo?: (listo: boolean) => void;
}

interface Capa { id: number; archivo: string; }

export function VideoLogin({ fase, fijo = false, onListo }: Props) {
  const soloFoto = fijo || ahorroDeDatos();
  // Teléfono en vertical: la toma vertical, si existe
  const [vertical, setVertical] = useState(() => window.matchMedia(VERTICAL).matches);
  useEffect(() => {
    const mq = window.matchMedia(VERTICAL);
    const cambio = () => setVertical(mq.matches);
    mq.addEventListener('change', cambio);
    return () => mq.removeEventListener('change', cambio);
  }, []);
  const base = ARCHIVO[fase];
  const archivo = vertical && CON_VERTICAL.has(base) ? base + '-vertical' : base;
  const sig = useRef(0);
  // Capas apiladas: la última es la del momento actual; las anteriores se quitan cuando la nueva terminó de fundirse
  const [capas, setCapas] = useState<Capa[]>(() => [{ id: sig.current++, archivo }]);
  const [listas, setListas] = useState<Record<number, boolean>>({});
  const [fallo, setFallo] = useState(false);

  useEffect(() => {
    setCapas(cs => (cs[cs.length - 1]?.archivo === archivo ? cs : [...cs, { id: sig.current++, archivo }]));
  }, [archivo]);

  const ultima = capas[capas.length - 1];
  // La carretera dibujada se oculta desde el inicio (no se ve un fundido entre las dos); solo vuelve si el video falla
  useEffect(() => { onListo?.(!fallo); }, [fallo, onListo]);

  // Cuando la capa nueva ya se ve, las de abajo se retiran después del fundido
  useEffect(() => {
    if (capas.length < 2 || !listas[ultima.id]) return;
    const t = window.setTimeout(() => setCapas(cs => cs.slice(-1)), FUNDIDO_HORA * 1000 + 200);
    return () => window.clearTimeout(t);
  }, [capas, listas, ultima.id]);

  if (fallo) return null;

  return (
    <div className="login-video" aria-hidden>
      {capas.map(c => (
        <CapaVideo
          key={c.id}
          archivo={c.archivo}
          soloFoto={soloFoto}
          visible={!!listas[c.id]}
          onListo={() => setListas(l => ({ ...l, [c.id]: true }))}
          // Si falla la única capa, vuelve la carretera dibujada; si falla una nueva, se queda la anterior
          onFalla={() => (capas.length === 1 ? setFallo(true) : setCapas(cs => cs.filter(x => x.id !== c.id)))}
        />
      ))}
      {/* Velo: oscurece apenas arriba y abajo para que el texto se lea */}
      <div className="login-video__velo" />
    </div>
  );
}

function CapaVideo({ archivo, soloFoto, visible, onListo, onFalla }: { archivo: string; soloFoto: boolean; visible: boolean; onListo: () => void; onFalla: () => void }) {
  const a = useRef<HTMLVideoElement>(null);
  const b = useRef<HTMLVideoElement>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [activo, setActivo] = useState(0);
  const [corriendo, setCorriendo] = useState(false);
  const cb = useRef({ onListo, onFalla });
  cb.current = { onListo, onFalla };

  // Una sola descarga para las dos copias del bucle (y queda en la caché del navegador para la próxima vez)
  useEffect(() => {
    if (soloFoto) return;
    const ctl = new AbortController();
    let creada: string | null = null;
    fetch(BASE + archivo + '.mp4', { signal: ctl.signal })
      .then(r => { if (!r.ok || !/video/.test(r.headers.get('content-type') ?? '')) throw new Error('sin video'); return r.blob(); })
      .then(bl => { creada = URL.createObjectURL(bl); setUrl(creada); })
      .catch(e => { if ((e as Error).name !== 'AbortError') console.warn('[login] video no disponible:', archivo); });
    return () => { ctl.abort(); if (creada) URL.revokeObjectURL(creada); };
  }, [archivo, soloFoto]);

  // Bucle con fundido: un poco antes del final arranca la otra copia desde el inicio y se funde encima
  useEffect(() => {
    if (!url) return;
    const vids = [a.current!, b.current!];
    let act = 0, cambiando = false, raf = 0, t = 0;
    vids[0].play().catch(() => { /* reproducción automática bloqueada: queda la foto */ });
    const mirar = () => {
      const v = vids[act];
      if (!cambiando && v.duration && v.currentTime >= v.duration - FUNDIDO_BUCLE) {
        cambiando = true;
        const otro = vids[1 - act];
        otro.currentTime = 0;
        otro.play().catch(() => { /* nada */ });
        act = 1 - act;
        setActivo(act);
        t = window.setTimeout(() => { v.pause(); cambiando = false; }, FUNDIDO_BUCLE * 1000 + 150);
      }
      raf = requestAnimationFrame(mirar);
    };
    raf = requestAnimationFrame(mirar);
    // Con la pestaña oculta no se gasta: se pausa y se retoma al volver
    const vis = () => { if (document.hidden) vids.forEach(x => x.pause()); else vids[act].play().catch(() => { /* nada */ }); };
    document.addEventListener('visibilitychange', vis);
    return () => { cancelAnimationFrame(raf); window.clearTimeout(t); document.removeEventListener('visibilitychange', vis); vids.forEach(x => x.pause()); };
  }, [url]);

  return (
    <div className={`login-video__capa${visible ? ' login-video__capa--visible' : ''}${archivo.endsWith('-vertical') ? ' login-video__capa--vertical' : ''}`}>
      {/* Pantallas no tan anchas: la toma entra completa abajo y arriba se extiende su propio cielo, difuminado */}
      <img className="login-video__cielo" src={BASE + archivo + '.jpg'} alt="" decoding="async" />
      <img className="login-video__medio" src={BASE + archivo + '.jpg'} alt="" decoding="async" onLoad={() => cb.current.onListo()} onError={() => cb.current.onFalla()} />
      {url && [a, b].map((ref, i) => (
        <video
          key={i}
          ref={ref}
          className={`login-video__medio login-video__clip${corriendo && activo === i ? ' login-video__clip--activo' : ''}`}
          src={url}
          muted
          playsInline
          preload="auto"
          disablePictureInPicture
          disableRemotePlayback
          // Se muestra cuando de verdad corre (la promesa de play() no siempre avisa)
          onPlaying={() => setCorriendo(true)}
        />
      ))}
    </div>
  );
}

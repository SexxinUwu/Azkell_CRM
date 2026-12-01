// Voz del asistente:
//   - Dictado: Web Speech API (SpeechRecognition) en español de Perú.
//   - Lectura: voz natural del servidor (Piper) y, si no está o falla, speechSynthesis con una voz en español del navegador.
// Chrome, Edge y Safari tienen dictado; Firefox no (el botón del micrófono no aparece).
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, apiFetch } from '../../core/api/client';

interface ResultadoVoz { isFinal: boolean; 0: { transcript: string } }
interface EventoVoz { results: ArrayLike<ResultadoVoz> }
interface Reconocedor {
  lang: string; continuous: boolean; interimResults: boolean; maxAlternatives: number;
  onresult: ((e: EventoVoz) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
}
type ConstructorReconocedor = new () => Reconocedor;

function constructorReconocedor(): ConstructorReconocedor | null {
  const w = window as unknown as { SpeechRecognition?: ConstructorReconocedor; webkitSpeechRecognition?: ConstructorReconocedor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const CLAVE_LEER = 'fleet_asistente_leer';
const CLAVE_VOZ = 'fleet_asistente_voz';
/** Valor del selector para la voz natural del servidor */
export const VOZ_SERVIDOR = '__servidor__';

// ¿El servidor tiene voz propia? Se pregunta una sola vez por sesión
let vozServidorPromesa: Promise<boolean> | null = null;
function consultarVozServidor(): Promise<boolean> {
  vozServidorPromesa ??= api<{ disponible: boolean }>('/asistente/voz/estado').then(r => !!r.disponible).catch(() => false);
  return vozServidorPromesa;
}

// Voces en español que trae el dispositivo. Las "naturales" o en línea suenan mucho mejor: se ponen primero.
function vocesEspanol(): SpeechSynthesisVoice[] {
  const puntos = (v: SpeechSynthesisVoice) =>
    (v.lang.toLowerCase().startsWith('es-pe') ? 4 : v.lang.toLowerCase().startsWith('es') ? 2 : 0) + (/natural|online/i.test(v.name) ? 3 : /google/i.test(v.name) ? 1 : 0);
  return window.speechSynthesis.getVoices()
    .filter(v => v.lang.toLowerCase().startsWith('es'))
    .sort((a, b) => puntos(b) - puntos(a) || a.name.localeCompare(b.name));
}

function leerVozGuardada(): string {
  try { return localStorage.getItem(CLAVE_VOZ) || ''; } catch { return ''; }
}

/** Quita lo que no se debe leer (markdown, enlaces) y deletrea placas y unidades para que suenen bien. */
export function textoParaVoz(texto: string): string {
  return texto
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[*_`#>|]/g, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/\b([A-Z0-9]{3})-?(\d{3})\b/g, (_, a: string, b: string) => `${a.split('').join(' ')}, ${b.split('').join(' ')},`)
    .replace(/\bkm\/h\b/gi, 'kilómetros por hora')
    .replace(/\bkm\b/gi, 'kilómetros')
    .replace(/\bgl\b/gi, 'galones')
    .replace(/S\/\s?([\d.,]+)/g, '$1 soles')
    .replace(/\s*\n+\s*/g, '. ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Parte el texto en frases cortas: la primera suena enseguida y las demás se generan mientras tanto */
export function enFrases(texto: string, maximo = 220): string[] {
  const frases = (texto.match(/[^.!?;:\n]+[.!?;:]*/g) ?? [texto]).map(f => f.trim()).filter(Boolean);
  const out: string[] = [];
  for (const f of frases) {
    // Una frase muy larga se corta en la coma más cercana al límite
    let resto = f;
    while (resto.length > maximo) {
      const corte = resto.lastIndexOf(',', maximo);
      const n = corte > 40 ? corte + 1 : resto.lastIndexOf(' ', maximo);
      out.push(resto.slice(0, n > 0 ? n : maximo).trim());
      resto = resto.slice(n > 0 ? n : maximo).trim();
    }
    if (resto) out.push(resto);
  }
  // Las frases muy cortas ("Sí.", "Ok.") se unen a la siguiente para que no suene entrecortado
  const unidas: string[] = [];
  for (const f of out) {
    if (unidas.length && unidas[unidas.length - 1].length < 25) unidas[unidas.length - 1] += ' ' + f; else unidas.push(f);
  }
  return unidas;
}

// La voz que eligió la persona; si no eligió ninguna, la mejor que haya en el dispositivo
function elegirVoz(): SpeechSynthesisVoice | null {
  const voces = vocesEspanol();
  const guardada = leerVozGuardada();
  return voces.find(v => v.name === guardada) ?? voces[0] ?? null;
}

export function useVoz(onDictado: (texto: string) => void) {
  const soporteMic = typeof window !== 'undefined' && !!constructorReconocedor();
  const [vozServidor, setVozServidor] = useState(false);
  const sinVozNavegador = typeof window === 'undefined' || !('speechSynthesis' in window);
  const soporteVoz = !sinVozNavegador || vozServidor;
  const audio = useRef<HTMLAudioElement | null>(null);
  const pedido = useRef(0);
  const [escuchando, setEscuchando] = useState(false);
  const [hablando, setHablando] = useState(false);
  const [parcial, setParcial] = useState('');
  const [aviso, setAviso] = useState<string | null>(null);
  const [leerSiempre, setLeerSiempre] = useState(() => {
    try { return localStorage.getItem(CLAVE_LEER) === '1'; } catch { return false; }
  });
  const [voces, setVoces] = useState<SpeechSynthesisVoice[]>([]);
  const [vozNombre, setVozNombreState] = useState(leerVozGuardada);
  const reconocedor = useRef<Reconocedor | null>(null);
  const dictado = useRef(onDictado);
  dictado.current = onDictado;

  const detenerAudio = useCallback(() => {
    pedido.current++;
    if (audio.current) { const a = audio.current; audio.current = null; a.pause(); a.dispatchEvent(new Event('ended')); }
  }, []);

  const detener = useCallback(() => {
    detenerAudio();
    if (!sinVozNavegador) window.speechSynthesis.cancel();
    setHablando(false);
  }, [detenerAudio, sinVozNavegador]);

  const hablarConNavegador = useCallback((limpio: string) => {
    if (sinVozNavegador) { setHablando(false); return; }
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(limpio);
    const voz = elegirVoz();
    if (voz) { u.voice = voz; u.lang = voz.lang; } else { u.lang = 'es-PE'; }
    u.rate = 1.02;
    u.onstart = () => setHablando(true);
    u.onend = () => setHablando(false);
    u.onerror = () => setHablando(false);
    window.speechSynthesis.speak(u);
  }, [sinVozNavegador]);

  const hablar = useCallback(async (texto: string) => {
    const limpio = textoParaVoz(texto);
    if (!limpio) return;
    detener();
    const elegida = leerVozGuardada();
    // Voz natural del servidor, salvo que la persona haya elegido una voz del navegador
    if (vozServidor && (elegida === '' || elegida === VOZ_SERVIDOR)) {
      const mio = ++pedido.current;
      setHablando(true);
      const frases = enFrases(limpio);
      // Pide todas las frases en orden; mientras suena una, las siguientes ya se están generando
      const pedir = (f: string) => apiFetch('/asistente/voz', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ texto: f }) })
        .then(async r => { if (!r.ok) throw new Error('sin voz'); return URL.createObjectURL(await r.blob()); });
      const urls = frases.map(f => pedir(f));
      urls.forEach(u => u.catch(() => undefined));
      let sono = false;
      try {
        for (let i = 0; i < urls.length; i++) {
          const url = await urls[i];
          if (mio !== pedido.current) { URL.revokeObjectURL(url); continue; }
          const a = new Audio(url);
          audio.current = a;
          await new Promise<void>((ok, mal) => {
            a.onended = () => ok();
            a.onerror = () => mal(new Error('audio'));
            a.play().catch(mal);
          });
          sono = true;
          URL.revokeObjectURL(url);
          if (mio !== pedido.current) break;
        }
        if (mio === pedido.current) { audio.current = null; setHablando(false); }
        return;
      } catch {
        // Lo que no alcanzó a pedirse se libera; si ya sonó algo, no se repite con otra voz
        urls.forEach(u => u.then(x => URL.revokeObjectURL(x), () => undefined));
        if (mio !== pedido.current) return;
        audio.current = null;
        if (sono) { setHablando(false); return; }
      }
    }
    hablarConNavegador(limpio);
  }, [vozServidor, detener, hablarConNavegador]);

  const alternarLeer = useCallback(() => {
    setLeerSiempre(v => {
      const n = !v;
      try { localStorage.setItem(CLAVE_LEER, n ? '1' : '0'); } catch { /* sin almacenamiento */ }
      return n;
    });
  }, []);

  const parar = useCallback(() => { reconocedor.current?.stop(); }, []);

  const escuchar = useCallback(() => {
    const Ctor = constructorReconocedor();
    if (!Ctor) return;
    detener();
    setAviso(null); setParcial('');
    const r = new Ctor();
    r.lang = 'es-PE'; r.continuous = false; r.interimResults = true; r.maxAlternatives = 1;
    let final = '';
    r.onresult = (e) => {
      let interino = '';
      for (let i = 0; i < e.results.length; i++) {
        const t = e.results[i][0].transcript;
        if (e.results[i].isFinal) final += t; else interino += t;
      }
      setParcial((final + interino).trim());
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') setAviso('Permite el micrófono en el navegador para hablar con el asistente.');
      else if (e.error === 'no-speech') setAviso('No te escuché. Toca el micrófono y habla de nuevo.');
      else if (e.error !== 'aborted') setAviso('No pude escucharte. Intenta de nuevo.');
    };
    r.onend = () => {
      setEscuchando(false); setParcial('');
      reconocedor.current = null;
      const texto = final.trim();
      if (texto) dictado.current(texto);
    };
    reconocedor.current = r;
    try { r.start(); setEscuchando(true); } catch { setAviso('No pude activar el micrófono.'); }
  }, [detener]);

  // Las voces del navegador cargan de forma diferida; se listan cuando llegan y al cerrar el panel se corta lo que esté sonando
  useEffect(() => {
    let vivo = true;
    consultarVozServidor().then(ok => { if (vivo) setVozServidor(ok); });
    return () => { vivo = false; };
  }, []);

  useEffect(() => {
    if (sinVozNavegador) return;
    const cargar = () => setVoces(vocesEspanol());
    cargar();
    window.speechSynthesis.addEventListener('voiceschanged', cargar);
    return () => window.speechSynthesis.removeEventListener('voiceschanged', cargar);
  }, [sinVozNavegador]);

  // Al cerrar el panel se corta lo que esté sonando o escuchando
  useEffect(() => () => {
    detenerAudio();
    if (!sinVozNavegador) window.speechSynthesis.cancel();
    reconocedor.current?.abort();
  }, [detenerAudio, sinVozNavegador]);

  const setVozNombre = useCallback((nombre: string) => {
    setVozNombreState(nombre);
    try { localStorage.setItem(CLAVE_VOZ, nombre); } catch { /* sin almacenamiento: vale solo en esta sesión */ }
  }, []);

  // Opciones del selector: la voz natural del servidor (si existe) y las del navegador
  const opciones = [
    ...(vozServidor ? [{ valor: VOZ_SERVIDOR, etiqueta: 'Natural (Azkell)' }] : []),
    ...voces.map(v => ({ valor: v.name, etiqueta: v.name.replace(/^Microsoft\s+/, '') })),
  ];
  // Voz activa para mostrar en el selector (la guardada, o la que usará por defecto)
  const vozActiva = opciones.find(o => o.valor === vozNombre)?.valor ?? opciones[0]?.valor ?? '';

  return { soporteMic, soporteVoz, escuchando, hablando, parcial, aviso, leerSiempre, opciones, vozActiva, setVozNombre, escuchar, parar, hablar, detener, alternarLeer };
}

export type Voz = ReturnType<typeof useVoz>;

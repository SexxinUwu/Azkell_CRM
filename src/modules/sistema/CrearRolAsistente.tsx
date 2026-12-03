import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ChevronRight, X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../core/api/client';
import { bloquearPagina } from '../../core/ui/bloqueoPagina';
import { Notice } from '../../core/ui/Display';
import { useToast } from '../../core/ui/Toast';
import { haptic } from '../../core/lib/haptics';
import { spring } from '../../core/lib/motion';
import { COLORES_ROL } from './permisosCatalogo';
import { CarruselNiveles, SelectorColor, SelectorMiembros } from './rolesUi';
import {
  aplicarNivel, armarPermisos, asignarRol, idDeUsuario, type Borrador, type NivelRol, type UsuarioRol,
} from './rolesLogica';

// Crear un rol en tres pasos, como en Discord: 1) nombre y color, 2) cuánto poder tiene, 3) a quién se le da.
// El rol se crea al final (cerrar a medias no deja nada creado). En el teléfono ocupa toda la pantalla.

type Paso = 1 | 2 | 3;

export function CrearRolAsistente({ open, onClose, usuarios, puedeAdmin, onCreado }: {
  open: boolean;
  onClose: () => void;
  usuarios: UsuarioRol[];
  puedeAdmin: boolean;
  onCreado: (id: number) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const sinMovimiento = useReducedMotion();
  const [paso, setPaso] = useState<Paso>(1);
  const [nombre, setNombre] = useState('');
  const [color, setColor] = useState<string>(COLORES_ROL[0]);
  const [verColores, setVerColores] = useState(false);
  const [permisos, setPermisos] = useState<Pick<Borrador, 'esAdmin' | 'marcas'>>({ esAdmin: false, marcas: {} });
  const [elegidos, setElegidos] = useState<Set<string>>(new Set());
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Cada vez que se abre empieza de cero
  useEffect(() => {
    if (!open) return;
    setPaso(1); setNombre(''); setColor(COLORES_ROL[0]); setVerColores(false);
    setPermisos({ esAdmin: false, marcas: {} }); setElegidos(new Set()); setError(null);
    const liberar = bloquearPagina();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    const t = window.setTimeout(() => inputRef.current?.focus(), 250);
    return () => { liberar(); window.removeEventListener('keydown', onKey); window.clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const nombreValido = nombre.trim().length >= 2;

  function elegirNivel(n: NivelRol | null) {
    setPermisos(n ? aplicarNivel(n) : { esAdmin: false, marcas: {} });
    setPaso(3);
  }

  async function crear(conMiembros: boolean) {
    const limpio = nombre.trim();
    setEnviando(true); setError(null);
    try {
      const r = await api<{ id?: number }>('/roles', {
        method: 'POST',
        body: { nombre: limpio, color, permisos_json: armarPermisos(permisos), es_admin: permisos.esAdmin ? 1 : 0, orden: 0 },
      });
      const id = Number(r?.id);
      let aviso = '';
      if (conMiembros && id && elegidos.size) {
        const lista = usuarios.filter(u => elegidos.has(idDeUsuario(u)));
        const { ok, fallos } = await asignarRol(lista, id);
        aviso = fallos.length ? ` ${ok} añadidos; no se pudo con ${fallos.join(', ')}.` : ` ${ok} ${ok === 1 ? 'miembro añadido' : 'miembros añadidos'}.`;
      }
      haptic('success');
      toast(`Rol ${limpio} creado.${aviso}`);
      await qc.invalidateQueries({ queryKey: ['sistema'] });
      if (id) onCreado(id);
      onClose();
    } catch (err) {
      setError(errorMessage(err)); haptic('warning');
    } finally { setEnviando(false); }
  }

  const deslizar = sinMovimiento ? 0 : 28;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div className="drol-asis-fondo" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          onClick={e => { if (e.target === e.currentTarget && !enviando) onClose(); }}>
          <motion.div className="drol-asis" role="dialog" aria-modal="true" aria-label="Crear un nuevo rol"
            initial={{ opacity: 0, y: sinMovimiento ? 0 : 40 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: sinMovimiento ? 0 : 40 }}
            transition={sinMovimiento ? { duration: 0.01 } : spring}>
            <header className="drol-asis__cab">
              <button type="button" className="drol-icono-boton" aria-label="Cerrar" onClick={onClose} disabled={enviando}><X size={26} /></button>
              <span className="drol-asis__paso">Paso {paso} de 3</span>
              <span className="drol-icono-boton" aria-hidden />
            </header>

            <AnimatePresence mode="wait" initial={false}>
              <motion.div key={paso} className="drol-asis__cuerpo"
                initial={{ opacity: 0, x: deslizar }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -deslizar }}
                transition={sinMovimiento ? { duration: 0.01 } : { duration: 0.22, ease: [0.2, 0, 0, 1] }}>
                {paso === 1 && (
                  <>
                    <h2 className="drol-asis__titulo">Crea un nuevo rol</h2>
                    <p className="drol-asis__texto">Dale un nombre y un color únicos a este rol. Siempre puedes cambiarlos más tarde.</p>
                    <form className="drol-asis__form" onSubmit={e => { e.preventDefault(); if (nombreValido) setPaso(2); }}>
                      <label className="drol-etiqueta" htmlFor="drol-nombre-nuevo">Nombre del rol <span className="drol-req">*</span></label>
                      <input id="drol-nombre-nuevo" ref={inputRef} className="drol-campo drol-campo--grande" value={nombre} maxLength={60}
                        placeholder="nuevo rol" autoComplete="off" onChange={e => setNombre(e.target.value)} />
                      <p className="drol-ayuda">Por ejemplo: supervisor de flota, almacenero, tesorería, conductor.</p>

                      <button type="button" className="drol-tarjeta drol-fila-color" aria-expanded={verColores}
                        onClick={() => setVerColores(v => !v)}>
                        <span>Color del rol</span>
                        <span className="drol-fila-color__valor">
                          <span className="drol-fila-color__muestra" style={{ '--c': color } as CSSProperties} aria-hidden />
                          {color}
                          <ChevronRight size={20} className={verColores ? 'drol-giro' : ''} aria-hidden />
                        </span>
                      </button>
                      {verColores && <div className="drol-tarjeta drol-tarjeta--relleno"><SelectorColor value={color} onChange={setColor} /></div>}
                      <p className="drol-ayuda">Las personas muestran el color de su rol en la lista de usuarios.</p>
                    </form>
                  </>
                )}

                {paso === 2 && (
                  <>
                    <h2 className="drol-asis__titulo">Configurar permisos</h2>
                    <p className="drol-asis__texto">¿Cuánto poder debería tener este rol? Siempre puedes cambiar los permisos más adelante.</p>
                    <CarruselNiveles puedeAdmin={puedeAdmin} onElegir={elegirNivel} />
                  </>
                )}

                {paso === 3 && (
                  <>
                    <h2 className="drol-asis__titulo">Añadir miembros</h2>
                    <p className="drol-asis__texto">
                      Asigna este rol a tu equipo. Cada persona tiene un solo rol: al añadirla aquí deja el que tenía. Puedes añadir hasta 30 a la vez.
                    </p>
                    <SelectorMiembros usuarios={usuarios} elegidos={elegidos} onCambiar={setElegidos} />
                  </>
                )}
              </motion.div>
            </AnimatePresence>

            <footer className="drol-asis__pie">
              {error && <Notice tone="error">{error}</Notice>}
              {paso === 1 && (
                <button type="button" className="drol-boton drol-boton--primario drol-boton--ancho" disabled={!nombreValido}
                  onClick={() => setPaso(2)}>
                  Siguiente
                </button>
              )}
              {paso === 2 && (
                <button type="button" className="drol-boton drol-boton--primario drol-boton--ancho" onClick={() => elegirNivel(null)}>
                  Omitir este paso
                </button>
              )}
              {paso === 3 && (
                <>
                  <button type="button" className="drol-boton drol-boton--primario drol-boton--ancho" disabled={!elegidos.size || enviando}
                    onClick={() => crear(true)}>
                    {enviando ? 'Creando…' : elegidos.size ? `Finalizar · ${elegidos.size}` : 'Finalizar'}
                  </button>
                  <button type="button" className="drol-boton drol-boton--primario drol-boton--ancho" disabled={enviando}
                    onClick={() => crear(false)}>
                    Omitir este paso
                  </button>
                </>
              )}
              {paso > 1 && !enviando && (
                <button type="button" className="drol-enlace" onClick={() => setPaso(p => (p - 1) as Paso)}>Volver al paso anterior</button>
              )}
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronLeft, Plus, Search, Sparkles, Trash2, UserRoundPlus } from 'lucide-react';
import { Button } from '../../core/ui/Button';
import { Notice } from '../../core/ui/Display';
import { ConfirmSheet, Sheet } from '../../core/ui/Sheet';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { useToast } from '../../core/ui/Toast';
import { api, errorMessage } from '../../core/api/client';
import { haptic } from '../../core/lib/haptics';
import { spring, springSnappy } from '../../core/lib/motion';
import { useMediaQuery } from '../../core/lib/useMediaQuery';
import { COLORES_ROL, MODULOS_PERMISO, type ModuloPermiso } from './permisosCatalogo';
import { CrearRolAsistente } from './CrearRolAsistente';
import { Avatar, CarruselNiveles, PildoraRol, SelectorColor, SelectorMiembros } from './rolesUi';
import {
  ETIQUETA_ACCION, accionesDe, aplicarNivel, armarPermisos, asignarRol, etiquetaGrupo, idDeUsuario, leerPermisos,
  modulosConAcceso, nombreDeUsuario, plural, type Accion, type Borrador, type RolFila, type UsuarioRol,
} from './rolesLogica';
import './roles.css';
import './roles-matriz.css';

export type { RolFila } from './rolesLogica';

// Roles en tres columnas: lista de roles, índice de grupos con su conteo y los módulos del rol.
// Cada módulo lleva sus acciones como botones (Crear, Editar, Eliminar y Aprobar si aplica) y un interruptor «Leer».
// Mismo formato de siempre en el servidor: POST/PUT/DELETE /api/roles con permisos_json {modulo: {l, c, e, d, a}}.

type Pestana = 'permisos' | 'miembros' | 'ajustes';

const aBorrador = (r: RolFila): Borrador => ({
  nombre: r.nombre,
  color: r.color || COLORES_ROL[0],
  esAdmin: !!r.es_admin,
  marcas: leerPermisos(r.permisos_json),
});

const idGrupo = (g: string) => `rm-grupo-${g.normalize('NFD').replace(/[^\w]/g, '')}`;

function Interruptor({ on, disabled, onChange, label }: { on: boolean; disabled?: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} title={label} disabled={disabled}
      className="rm-sw" onClick={() => { haptic('selection'); onChange(!on); }}>
      <motion.span className="rm-sw__pulgar" layout transition={springSnappy} />
    </button>
  );
}

export function RolesPanel({ roles, usuarios, canEdit = true, puedeAdmin = false, onPantallaCompleta }: {
  roles: RolFila[];
  usuarios: UsuarioRol[];
  canEdit?: boolean;
  /** Solo un administrador crea, edita o da acceso de administrador */
  puedeAdmin?: boolean;
  /** Teléfono: avisa cuando un rol ocupa la pantalla, para ocultar el encabezado de la página */
  onPantallaCompleta?: (activa: boolean) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const isNarrow = useMediaQuery('(max-width: 899px)');
  const sinMovimiento = useReducedMotion();
  const resorte = sinMovimiento ? { duration: 0.01 } : spring;

  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [draft, setDraft] = useState<Borrador | null>(null);
  const [pestana, setPestana] = useState<Pestana>('permisos');
  const [qRoles, setQRoles] = useState('');
  const [qPermisos, setQPermisos] = useState('');
  const [qMiembros, setQMiembros] = useState('');
  const [grupoActivo, setGrupoActivo] = useState<string | null>(null);
  const [pendiente, setPendiente] = useState<{ id: number | null } | null>(null);
  const [creando, setCreando] = useState(false);
  const [plantillas, setPlantillas] = useState(false);
  const [anadiendo, setAnadiendo] = useState(false);
  const [elegidos, setElegidos] = useState<Set<string>>(new Set());
  const [asignando, setAsignando] = useState(false);
  const [confirmBorrar, setConfirmBorrar] = useState(false);
  const [borrando, setBorrando] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modsRef = useRef<HTMLDivElement>(null);
  // Tras un clic en el índice, el grupo elegido queda marcado aunque no llegue arriba (el último grupo es corto)
  const clicGrupo = useRef(0);

  const selected = roles.find(r => r.id === selectedId) ?? null;

  // Teléfono: el rol abierto ocupa la pantalla y empieza arriba
  const pantallaCompleta = isNarrow && selectedId != null;
  useEffect(() => {
    onPantallaCompleta?.(pantallaCompleta);
    if (pantallaCompleta) window.scrollTo({ top: 0 });
  }, [pantallaCompleta, onPantallaCompleta]);
  useEffect(() => () => onPantallaCompleta?.(false), [onPantallaCompleta]);

  // Escritorio: se abre el primer rol. Teléfono: se empieza por la lista.
  useEffect(() => {
    if (selectedId == null && roles.length && !isNarrow) setSelectedId(roles[0].id);
  }, [roles, selectedId, isNarrow]);

  // El borrador se reinicia solo al cambiar de rol (no al recargar datos, para no perder cambios sin guardar)
  useEffect(() => {
    const r = roles.find(x => x.id === selectedId);
    setDraft(r ? aBorrador(r) : null);
    setError(null);
    setQPermisos(''); setQMiembros('');
    modsRef.current?.scrollTo({ top: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  const cuerpoGuardado = useMemo(() => (selected ? armarPermisos(aBorrador(selected)) : ''), [selected]);
  const dirty = !!(draft && selected && (
    draft.nombre !== selected.nombre || draft.color !== (selected.color || COLORES_ROL[0]) ||
    draft.esAdmin !== !!selected.es_admin || armarPermisos(draft) !== cuerpoGuardado
  ));
  const readOnly = !canEdit || (!!selected?.es_admin && !puedeAdmin);
  const bloqueado = readOnly || !!draft?.esAdmin;

  const rolesVisibles = useMemo(() => {
    const q = qRoles.trim().toUpperCase();
    return q ? roles.filter(r => r.nombre.toUpperCase().includes(q)) : roles;
  }, [roles, qRoles]);

  const grupos = useMemo(() => {
    const q = qPermisos.trim().toUpperCase();
    const m = new Map<string, ModuloPermiso[]>();
    MODULOS_PERMISO.forEach(mod => {
      if (q && !`${mod.nombre} ${mod.desc} ${mod.grupo}`.toUpperCase().includes(q)) return;
      m.set(mod.grupo, [...(m.get(mod.grupo) ?? []), mod]);
    });
    return [...m];
  }, [qPermisos]);

  const miembros = useMemo(() => {
    if (!selected) return [];
    const q = qMiembros.trim().toUpperCase();
    return usuarios
      .filter(u => String(u.rol_id ?? '') === String(selected.id))
      .filter(u => !q || `${u.nombre ?? ''} ${u.correo ?? ''} ${u.cargo ?? ''}`.toUpperCase().includes(q))
      .sort((a, b) => nombreDeUsuario(a).localeCompare(nombreDeUsuario(b), 'es'));
  }, [usuarios, selected, qMiembros]);

  // Grupo visible en la lista de módulos: se marca en el índice mientras se desplaza
  useEffect(() => {
    if (pestana !== 'permisos' || !grupos.length) return;
    const raiz = isNarrow ? null : modsRef.current;
    const obs = new IntersectionObserver(entradas => {
      const visible = entradas.filter(e => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (visible && Date.now() - clicGrupo.current > 900) setGrupoActivo((visible.target as HTMLElement).dataset.grupo ?? null);
    }, { root: raiz, rootMargin: '0px 0px -75% 0px' });
    grupos.forEach(([g]) => { const el = document.getElementById(idGrupo(g)); if (el) obs.observe(el); });
    // Al llegar al final, el último grupo no sube hasta arriba: se marca igual
    const alFinal = () => {
      const fin = raiz ? raiz.scrollTop + raiz.clientHeight >= raiz.scrollHeight - 4 : window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4;
      if (fin && Date.now() - clicGrupo.current > 900) setGrupoActivo(grupos[grupos.length - 1][0]);
    };
    const objetivo: HTMLElement | Window = raiz ?? window;
    objetivo.addEventListener('scroll', alFinal, { passive: true });
    return () => { obs.disconnect(); objetivo.removeEventListener('scroll', alFinal); };
  }, [grupos, isNarrow, pestana, selectedId]);

  function irAGrupo(g: string) {
    haptic('selection');
    clicGrupo.current = Date.now();
    setGrupoActivo(g);
    document.getElementById(idGrupo(g))?.scrollIntoView({ behavior: sinMovimiento ? 'auto' : 'smooth', block: 'start' });
  }

  function elegir(id: number | null) {
    if (dirty && id !== selectedId) { setPendiente({ id }); return; }
    haptic('selection');
    setSelectedId(id);
    if (id != null) setPestana('permisos');
  }

  const marcado = (key: string, a: Accion) => !!draft?.esAdmin || !!draft?.marcas[key]?.[a];
  const conteo = (mods: ModuloPermiso[]) => mods.filter(m => marcado(m.key, 'l')).length;

  function fijarLeer(key: string, valor: boolean) {
    setDraft(d => d && ({ ...d, marcas: { ...d.marcas, [key]: valor ? { ...d.marcas[key], l: true } : {} } }));
  }
  function alternar(key: string, a: Accion) {
    haptic('selection');
    setDraft(d => d && ({ ...d, marcas: { ...d.marcas, [key]: { ...d.marcas[key], l: true, [a]: !d.marcas[key]?.[a] } } }));
  }
  const grupoCompleto = (mods: ModuloPermiso[]) => mods.every(m => accionesDe(m).every(a => marcado(m.key, a)));
  function fijarGrupo(mods: ModuloPermiso[], valor: boolean) {
    haptic('selection');
    setDraft(d => {
      if (!d) return d;
      const marcas = { ...d.marcas };
      mods.forEach(m => { marcas[m.key] = valor ? Object.fromEntries(accionesDe(m).map(a => [a, true])) : {}; });
      return { ...d, marcas };
    });
  }

  async function guardar() {
    if (!selected || !draft) return;
    if (draft.nombre.trim().length < 2) { setError('El nombre del rol es obligatorio.'); setPestana('ajustes'); return; }
    setGuardando(true); setError(null);
    try {
      await api(`/roles/${selected.id}`, {
        method: 'PUT',
        body: { nombre: draft.nombre.trim(), color: draft.color, permisos_json: armarPermisos(draft), es_admin: draft.esAdmin ? 1 : 0, orden: selected.orden ?? 0 },
      });
      haptic('success');
      toast('Rol actualizado.');
      await qc.invalidateQueries({ queryKey: ['sistema'] });
    } catch (err) { setError(errorMessage(err)); haptic('warning'); }
    finally { setGuardando(false); }
  }

  async function borrar() {
    if (!selected) return;
    setBorrando(true); setError(null);
    try {
      await api(`/roles/${selected.id}`, { method: 'DELETE' });
      haptic('success');
      toast('Rol eliminado.');
      setConfirmBorrar(false);
      setSelectedId(null);
      await qc.invalidateQueries({ queryKey: ['sistema'] });
    } catch (err) {
      setConfirmBorrar(false);
      setError(errorMessage(err)); haptic('warning');
    } finally { setBorrando(false); }
  }

  async function anadirMiembros() {
    if (!selected || !elegidos.size) return;
    setAsignando(true);
    try {
      const lista = usuarios.filter(u => elegidos.has(idDeUsuario(u)));
      const { ok, fallos } = await asignarRol(lista, selected.id);
      if (fallos.length) toast(`${ok} añadidos. No se pudo con ${fallos.join(', ')}.`, 'error');
      else { haptic('success'); toast(`${plural(ok, 'miembro añadido', 'miembros añadidos')} a ${selected.nombre}.`); }
      setAnadiendo(false);
      setElegidos(new Set());
      await qc.invalidateQueries({ queryKey: ['sistema'] });
    } finally { setAsignando(false); }
  }

  const mostrarLista = !isNarrow || selectedId == null;
  const mostrarDetalle = !isNarrow || selectedId != null;
  const totalMiembros = selected ? usuarios.filter(u => String(u.rol_id ?? '') === String(selected.id)).length : 0;

  return (
    <>
      <div className="rm">
        {mostrarLista && (
          <aside className="rm-roles" aria-label="Roles">
            <div className="rm-barra">
              <label className="rm-buscar">
                <Search size={15} aria-hidden />
                <input type="search" value={qRoles} placeholder="Buscar rol" aria-label="Buscar rol" onChange={e => setQRoles(e.target.value)} />
              </label>
              {canEdit && (
                <button type="button" className="rm-icono" aria-label="Crear rol" title="Crear rol" onClick={() => setCreando(true)}>
                  <Plus size={18} />
                </button>
              )}
            </div>
            <div className="rm-titulo">Roles · {roles.length}</div>
            {rolesVisibles.length === 0 ? (
              <p className="rm-vacio">Ningún rol coincide con «{qRoles}».</p>
            ) : (
              <ul className="rm-lista">
                {rolesVisibles.map(r => (
                  <li key={r.id}>
                    <button type="button" className="rm-rol" aria-current={r.id === selectedId} onClick={() => elegir(r.id)}
                      style={{ '--rol': r.color || 'var(--label-3)' } as CSSProperties}>
                      {r.id === selectedId && !isNarrow && <motion.span layoutId="rm-rol-sel" className="rm-rol__sel" transition={springSnappy} />}
                      <span className="rm-punto" aria-hidden />
                      <span className="rm-rol__nombre">{r.nombre}</span>
                      {!!r.es_admin && <span className="rm-tag">Admin</span>}
                      <span className="rm-rol__n" title={plural(r.miembros ?? 0, 'miembro', 'miembros')}>{r.miembros ?? 0}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        {mostrarDetalle && (
          <section className="rm-det" aria-live="polite">
            {!selected || !draft ? (
              <p className="rm-vacio">Elige un rol para ver sus permisos y sus miembros.</p>
            ) : (
              <motion.div key={selected.id} className="rm-det__contenido"
                initial={{ opacity: 0, x: isNarrow && !sinMovimiento ? 24 : 0, y: !isNarrow && !sinMovimiento ? 4 : 0 }}
                animate={{ opacity: 1, x: 0, y: 0 }} transition={resorte}>
                <header className="rm-cab">
                  {isNarrow && (
                    <button type="button" className="rm-icono rm-icono--plano" aria-label="Volver a los roles" onClick={() => elegir(null)}>
                      <ChevronLeft size={22} />
                    </button>
                  )}
                  <span className="rm-punto rm-punto--grande" style={{ '--rol': draft.color } as CSSProperties} aria-hidden />
                  <div className="rm-cab__titulo">
                    <b>{draft.nombre.trim() || 'Sin nombre'}</b>
                    <small>
                      {draft.esAdmin ? 'Acceso a todo el sistema' : `${modulosConAcceso(draft.marcas)} de ${MODULOS_PERMISO.length} módulos`}
                      {readOnly && canEdit ? ' · solo un administrador puede editarlo' : ''}
                    </small>
                  </div>
                  <SegmentedControl<Pestana> label="Sección del rol" value={pestana} onChange={setPestana}
                    options={[
                      { value: 'permisos', label: 'Permisos' },
                      { value: 'miembros', label: `Miembros · ${totalMiembros}` },
                      { value: 'ajustes', label: 'Ajustes' },
                    ]} />
                </header>

                {error && <Notice tone="error">{error}</Notice>}

                {pestana === 'permisos' && (
                  <>
                    <div className="rm-barra">
                      <label className="rm-buscar">
                        <Search size={15} aria-hidden />
                        <input type="search" value={qPermisos} placeholder="Buscar permiso" aria-label="Buscar permiso" onChange={e => setQPermisos(e.target.value)} />
                      </label>
                      {!readOnly && (
                        <button type="button" className="rm-enlace" onClick={() => setPlantillas(true)}>
                          <Sparkles size={14} aria-hidden /> Plantillas
                        </button>
                      )}
                    </div>
                    {draft.esAdmin && (
                      <p className="rm-aviso">Rol administrador: tiene todos los permisos. Desactívalo en Ajustes para elegirlos uno por uno.</p>
                    )}

                    <div className="rm-cuerpo">
                      <nav className="rm-grupos" aria-label="Grupos de permisos">
                        {grupos.map(([g, mods]) => (
                          <button key={g} type="button" className="rm-grupo-link" aria-current={grupoActivo === g} onClick={() => irAGrupo(g)}>
                            <span>{etiquetaGrupo(g)}</span>
                            <small>{conteo(mods)}/{mods.length}</small>
                          </button>
                        ))}
                      </nav>

                      <div className="rm-mods" ref={modsRef}>
                        {grupos.length === 0 && <p className="rm-vacio">Ningún permiso coincide con «{qPermisos}».</p>}
                        {grupos.map(([g, mods]) => {
                          const n = conteo(mods);
                          const completo = grupoCompleto(mods);
                          return (
                            <section key={g} id={idGrupo(g)} data-grupo={g} className="rm-grupo">
                              <div className="rm-grupo__cab">
                                <b>{etiquetaGrupo(g)}</b>
                                <span className="rm-barra-avance" aria-hidden>
                                  <motion.span animate={{ width: `${(n / mods.length) * 100}%` }} transition={resorte} />
                                </span>
                                <small>{n}/{mods.length}</small>
                                {!bloqueado && (
                                  <button type="button" className="rm-enlace" onClick={() => fijarGrupo(mods, !completo)}>
                                    {completo ? 'Quitar todo' : 'Dar todo'}
                                  </button>
                                )}
                              </div>
                              <ul className="rm-lista rm-lista--mods">
                                {mods.map(mod => {
                                  const leer = marcado(mod.key, 'l');
                                  const extra = accionesDe(mod).filter(a => a !== 'l');
                                  return (
                                    <li key={mod.key} className={`rm-mod${leer ? '' : ' rm-mod--off'}`}>
                                      <span className="rm-mod__texto" title={mod.desc}>
                                        <b>{mod.nombre}</b>
                                        <small>{mod.desc}</small>
                                      </span>
                                      <span className="rm-mod__acciones" role="group" aria-label={`Acciones en ${mod.nombre}`}>
                                        {extra.length === 0 ? (
                                          <span className="rm-solo">{leer ? 'Solo ver' : 'Sin acceso'}</span>
                                        ) : extra.map(a => (
                                          <button key={a} type="button" className="rm-accion" aria-pressed={marcado(mod.key, a)}
                                            disabled={bloqueado} onClick={() => alternar(mod.key, a)}>
                                            {ETIQUETA_ACCION[a]}
                                          </button>
                                        ))}
                                      </span>
                                      <Interruptor on={leer} disabled={bloqueado} onChange={v => fijarLeer(mod.key, v)} label={`Leer ${mod.nombre}`} />
                                    </li>
                                  );
                                })}
                              </ul>
                            </section>
                          );
                        })}
                      </div>
                    </div>
                  </>
                )}

                {pestana === 'miembros' && (
                  <div className="rm-panel">
                    <div className="rm-barra">
                      <label className="rm-buscar">
                        <Search size={15} aria-hidden />
                        <input type="search" value={qMiembros} placeholder="Buscar miembro" aria-label="Buscar miembro" onChange={e => setQMiembros(e.target.value)} />
                      </label>
                      {canEdit && !readOnly && (
                        <Button size="sm" variant="primary" icon={<UserRoundPlus size={15} />} onClick={() => { setElegidos(new Set()); setAnadiendo(true); }}>
                          Añadir
                        </Button>
                      )}
                    </div>
                    {miembros.length === 0 ? (
                      <p className="rm-vacio">{qMiembros ? 'Nadie coincide con la búsqueda.' : 'Este rol todavía no tiene miembros.'}</p>
                    ) : (
                      <ul className="rm-lista rm-lista--miembros">
                        {miembros.map(u => {
                          const nombre = nombreDeUsuario(u);
                          const activo = String(u.estado ?? 'Activo').toLowerCase() === 'activo';
                          return (
                            <li key={idDeUsuario(u)} className={`rm-miembro${activo ? '' : ' rm-miembro--off'}`}>
                              <Avatar nombre={nombre} size={30} />
                              <span className="rm-mod__texto">
                                <b>{nombre.toLowerCase()}</b>
                                <small>{[u.cargo, u.correo].filter(Boolean).join(' · ') || '—'}{activo ? '' : ' · sin acceso'}</small>
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    <p className="rm-ayuda">Para quitar a alguien de este rol, añádelo a otro rol o cámbialo desde su ficha en Usuarios.</p>
                  </div>
                )}

                {pestana === 'ajustes' && (
                  <div className="rm-panel rm-ajustes">
                    <label className="rm-campo">
                      <span>Nombre del rol</span>
                      <input value={draft.nombre} maxLength={60} disabled={readOnly}
                        onChange={e => setDraft(d => d && { ...d, nombre: e.target.value })} />
                    </label>
                    <div className="rm-campo">
                      <span>Color <PildoraRol nombre={draft.nombre.trim() || 'Sin nombre'} color={draft.color} /></span>
                      <SelectorColor value={draft.color} disabled={readOnly} onChange={c => setDraft(d => d && { ...d, color: c })} />
                    </div>
                    <div className="rm-lista">
                      <div className="rm-mod">
                        <span className="rm-mod__texto">
                          <b>Administrador</b>
                          <small>Tiene todos los permisos, incluso ver información sensible y cambiar usuarios y roles. Dalo solo a personas de confianza.</small>
                        </span>
                        <Interruptor on={draft.esAdmin} disabled={readOnly || !puedeAdmin} label="Administrador"
                          onChange={v => setDraft(d => d && { ...d, esAdmin: v })} />
                      </div>
                    </div>
                    {!puedeAdmin && canEdit && <p className="rm-ayuda">Solo un administrador puede dar este permiso.</p>}
                    {canEdit && !readOnly && (
                      <button type="button" className="rm-peligro" disabled={(selected.miembros ?? 0) > 0} onClick={() => setConfirmBorrar(true)}>
                        <Trash2 size={16} />
                        <span>
                          <b>Eliminar rol</b>
                          <small>{(selected.miembros ?? 0) > 0
                            ? `Primero pasa a sus ${plural(selected.miembros ?? 0, 'miembro', 'miembros')} a otro rol.`
                            : 'Desaparece de la lista. No se puede deshacer.'}</small>
                        </span>
                      </button>
                    )}
                  </div>
                )}
              </motion.div>
            )}
          </section>
        )}
      </div>

      {/* En el body: la página animada tiene transform y una barra fija dentro quedaría atrapada al final */}
      {createPortal(<AnimatePresence>
        {dirty && !readOnly && selected && (
          <motion.div className="save-bar drol-guardar" role="status"
            initial={{ opacity: 0, y: sinMovimiento ? 0 : 24, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: sinMovimiento ? 0 : 24, scale: 0.98 }} transition={resorte}>
            <span className="save-bar__texto">{isNarrow ? 'Sin guardar' : 'Tienes cambios sin guardar'}</span>
            <div className="save-bar__acciones">
              <Button size="sm" variant="plain" onClick={() => setDraft(aBorrador(selected))}>Restablecer</Button>
              <Button size="sm" variant="primary" onClick={guardar} loading={guardando} disabled={(draft?.nombre ?? '').trim().length < 2}>
                {isNarrow ? 'Guardar' : 'Guardar cambios'}
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>, document.body)}

      <ConfirmSheet
        open={!!pendiente}
        onClose={() => setPendiente(null)}
        onConfirm={() => { setSelectedId(pendiente?.id ?? null); setPendiente(null); }}
        title="¿Descartar los cambios?"
        message="Hiciste cambios en este rol que todavía no guardaste."
        confirmLabel="Descartar"
      />

      <ConfirmSheet
        open={confirmBorrar}
        onClose={() => setConfirmBorrar(false)}
        onConfirm={borrar}
        loading={borrando}
        title={`¿Eliminar el rol ${selected?.nombre ?? ''}?`}
        message="El rol desaparecerá de la lista. Solo se puede si no tiene miembros."
        confirmLabel="Eliminar"
      />

      <Sheet open={plantillas} onClose={() => setPlantillas(false)} title="Plantillas de permisos">
        <p className="drol-ayuda" style={{ marginTop: 0 }}>Reemplaza los permisos de este rol por los de un nivel. Puedes ajustarlos después y nada se guarda hasta que pulses «Guardar cambios».</p>
        <CarruselNiveles puedeAdmin={puedeAdmin} onElegir={n => {
          const p = aplicarNivel(n);
          setDraft(d => d && { ...d, ...p });
          setPlantillas(false);
          toast('Plantilla aplicada. Revisa y guarda.');
        }} />
      </Sheet>

      <Sheet open={anadiendo} onClose={() => !asignando && setAnadiendo(false)} title={`Añadir a ${selected?.nombre ?? 'este rol'}`}
        footer={<>
          <Button variant="plain" onClick={() => setAnadiendo(false)} disabled={asignando}>Cancelar</Button>
          <Button variant="primary" onClick={anadirMiembros} loading={asignando} disabled={!elegidos.size}>
            {elegidos.size ? `Añadir ${elegidos.size}` : 'Añadir'}
          </Button>
        </>}>
        <p className="drol-ayuda" style={{ marginTop: 0 }}>Cada persona tiene un solo rol: al añadirla aquí deja el que tenía.</p>
        {selected && <SelectorMiembros usuarios={usuarios} rolId={selected.id} elegidos={elegidos} onCambiar={setElegidos} />}
      </Sheet>

      <CrearRolAsistente open={creando} onClose={() => setCreando(false)} usuarios={usuarios} puedeAdmin={puedeAdmin}
        onCreado={id => { setSelectedId(id); setPestana('permisos'); }} />
    </>
  );
}

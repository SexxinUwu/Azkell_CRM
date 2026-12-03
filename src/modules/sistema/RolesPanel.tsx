import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, Plus, Trash2, UserRoundPlus } from 'lucide-react';
import { Button } from '../../core/ui/Button';
import { Notice } from '../../core/ui/Display';
import { ConfirmSheet, Sheet } from '../../core/ui/Sheet';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { Switch } from '../../core/ui/Switch';
import { useToast } from '../../core/ui/Toast';
import { api, errorMessage } from '../../core/api/client';
import { haptic } from '../../core/lib/haptics';
import { spring } from '../../core/lib/motion';
import { useMediaQuery } from '../../core/lib/useMediaQuery';
import { COLORES_ROL, MODULOS_PERMISO, type ModuloPermiso } from './permisosCatalogo';
import { CrearRolAsistente } from './CrearRolAsistente';
import { Avatar, Buscador, CarruselNiveles, IconoRol, PildoraRol, SelectorColor, SelectorMiembros } from './rolesUi';
import {
  ETIQUETA_ACCION, accionesDe, aplicarNivel, armarPermisos, asignarRol, etiquetaGrupo, idDeUsuario, leerPermisos,
  modulosConAcceso, nombreDeUsuario, plural, type Accion, type Borrador, type RolFila, type UsuarioRol,
} from './rolesLogica';
import './roles.css';

export type { RolFila } from './rolesLogica';

// Roles con el lenguaje de Discord: lista de roles con escudo de color, y al entrar a uno,
// sus permisos como interruptores agrupados, sus miembros y su apariencia.
// Mismo formato de siempre en el servidor: POST/PUT/DELETE /api/roles con permisos_json {modulo: {l, c, e, d, a}}.

type Pestana = 'permisos' | 'miembros' | 'apariencia';

const aBorrador = (r: RolFila): Borrador => ({
  nombre: r.nombre,
  color: r.color || COLORES_ROL[0],
  esAdmin: !!r.es_admin,
  marcas: leerPermisos(r.permisos_json),
});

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

  const selected = roles.find(r => r.id === selectedId) ?? null;

  // Teléfono: el rol abierto ocupa la pantalla (como en Discord) y empieza arriba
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  const cuerpoGuardado = useMemo(() => (selected ? armarPermisos(aBorrador(selected)) : ''), [selected]);
  const dirty = !!(draft && selected && (
    draft.nombre !== selected.nombre || draft.color !== (selected.color || COLORES_ROL[0]) ||
    draft.esAdmin !== !!selected.es_admin || armarPermisos(draft) !== cuerpoGuardado
  ));
  const readOnly = !canEdit || (!!selected?.es_admin && !puedeAdmin);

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

  function elegir(id: number | null) {
    if (dirty && id !== selectedId) { setPendiente({ id }); return; }
    haptic('selection');
    setSelectedId(id);
    if (id != null) setPestana('permisos');
  }

  const marcado = (key: string, a: Accion) => !!draft?.marcas[key]?.[a];

  function fijarVer(key: string, valor: boolean) {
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
    if (draft.nombre.trim().length < 2) { setError('El nombre del rol es obligatorio.'); setPestana('apariencia'); return; }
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
      <div className="drol">
        {mostrarLista && (
          <aside className="drol-lista" aria-label="Roles">
            <div className="drol-lista__buscar">
              <Buscador value={qRoles} onChange={setQRoles} placeholder="Buscar" />
              {canEdit && (
                <button type="button" className="drol-icono-boton drol-icono-boton--borde" aria-label="Crear rol" onClick={() => setCreando(true)}>
                  <Plus size={22} />
                </button>
              )}
            </div>
            <p className="drol-lista__intro">Usa roles para agrupar a tu equipo y asignarle permisos.</p>
            <div className="drol-seccion drol-seccion--fila">
              <span>Roles: {roles.length}</span>
            </div>
            {rolesVisibles.length === 0 ? (
              <p className="drol-vacio">Ningún rol coincide con «{qRoles}».</p>
            ) : (
              <ul className="drol-tarjeta">
                {rolesVisibles.map(r => (
                  <li key={r.id}>
                    <button type="button" className="drol-item" aria-current={r.id === selectedId} onClick={() => elegir(r.id)}>
                      <IconoRol color={r.color} />
                      <span className="drol-item__texto">
                        <b>{r.nombre}</b>
                        <small>{plural(r.miembros ?? 0, 'miembro', 'miembros')}{r.es_admin ? ' · Administrador' : ''}</small>
                      </span>
                      <ChevronRight size={22} className="drol-item__chev" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </aside>
        )}

        {mostrarDetalle && (
          <section className="drol-det" aria-live="polite">
            {!selected || !draft ? (
              <div className="drol-det__vacio">
                <IconoRol size={56} />
                <p>Elige un rol para ver sus permisos y sus miembros.</p>
              </div>
            ) : (
              <motion.div key={selected.id} className="drol-det__contenido"
                initial={{ opacity: 0, x: isNarrow && !sinMovimiento ? 24 : 0 }} animate={{ opacity: 1, x: 0 }} transition={resorte}>
                <header className="drol-det__cab">
                  {isNarrow ? (
                    <button type="button" className="drol-icono-boton" aria-label="Volver a los roles" onClick={() => elegir(null)}>
                      <ArrowLeft size={26} />
                    </button>
                  ) : <IconoRol color={draft.color} size={44} />}
                  <div className="drol-det__titulo">
                    <b style={{ '--rol': draft.color } as CSSProperties}>{draft.nombre.trim() || 'Sin nombre'}</b>
                    <small>Rol{readOnly && canEdit ? ' · solo un administrador puede editarlo' : ''}</small>
                  </div>
                  {isNarrow && <span className="drol-icono-boton" aria-hidden />}
                </header>

                <SegmentedControl<Pestana> label="Sección del rol" block value={pestana} onChange={setPestana}
                  options={[
                    { value: 'permisos', label: 'Permisos' },
                    { value: 'miembros', label: `Miembros · ${totalMiembros}` },
                    { value: 'apariencia', label: 'Apariencia' },
                  ]} />

                {error && <Notice tone="error">{error}</Notice>}

                {pestana === 'permisos' && (
                  <div className="drol-permisos">
                    <Buscador value={qPermisos} onChange={setQPermisos} placeholder="Buscar" />
                    {!readOnly && (
                      <p className="drol-ayuda drol-ayuda--grande">
                        ¿Necesitas ayuda? <button type="button" className="drol-enlace" onClick={() => setPlantillas(true)}>Empieza con una de nuestras plantillas</button>
                      </p>
                    )}

                    {draft.esAdmin && (
                      <p className="drol-aviso">Este rol es administrador: tiene todos los permisos. Desactiva «Administrador» al final para elegirlos uno por uno.</p>
                    )}

                    {grupos.length === 0 && <p className="drol-vacio">Ningún permiso coincide con «{qPermisos}».</p>}

                    {grupos.map(([grupo, mods]) => {
                      const completo = draft.esAdmin || grupoCompleto(mods);
                      return (
                        <section key={grupo} className={`drol-grupo${draft.esAdmin ? ' drol-grupo--admin' : ''}`}>
                          <div className="drol-seccion drol-seccion--fila">
                            <h3>Permisos de {etiquetaGrupo(grupo).toLowerCase()}</h3>
                            {!readOnly && !draft.esAdmin && (
                              <button type="button" className="drol-enlace" onClick={() => fijarGrupo(mods, !completo)}>
                                {completo ? 'Quitar todos' : 'Activar todos'}
                              </button>
                            )}
                          </div>
                          <div className="drol-tarjeta">
                            {mods.map(mod => {
                              const ver = draft.esAdmin || marcado(mod.key, 'l');
                              const extra = accionesDe(mod).filter(a => a !== 'l');
                              return (
                                <div key={mod.key} className="drol-perm">
                                  <div className="drol-perm__texto">
                                    <b>{mod.nombre}</b>
                                    <small>{mod.desc}</small>
                                    {ver && extra.length > 0 && (
                                      <div className="drol-perm__acciones" role="group" aria-label={`Qué más puede hacer en ${mod.nombre}`}>
                                        {extra.map(a => {
                                          const on = draft.esAdmin || marcado(mod.key, a);
                                          return (
                                            <button key={a} type="button" className="drol-accion" aria-pressed={on}
                                              disabled={readOnly || draft.esAdmin} onClick={() => alternar(mod.key, a)}>
                                              {ETIQUETA_ACCION[a]}
                                            </button>
                                          );
                                        })}
                                      </div>
                                    )}
                                  </div>
                                  <Switch checked={ver} disabled={readOnly || draft.esAdmin} onChange={v => fijarVer(mod.key, v)}
                                    label={`Ver ${mod.nombre}`} />
                                </div>
                              );
                            })}
                          </div>
                        </section>
                      );
                    })}

                    {!qPermisos && (
                      <section className="drol-grupo">
                        <div className="drol-seccion"><h3>Permisos avanzados</h3></div>
                        <div className="drol-tarjeta">
                          <div className="drol-perm">
                            <div className="drol-perm__texto">
                              <b>Administrador</b>
                              <small>
                                Las personas con este permiso tienen todos los permisos y pueden ignorar cualquier restricción,
                                incluso ver la información sensible y cambiar usuarios y roles. <strong>Es peligroso otorgar este permiso.</strong>
                              </small>
                            </div>
                            <Switch checked={draft.esAdmin} disabled={readOnly || !puedeAdmin}
                              onChange={v => setDraft(d => d && { ...d, esAdmin: v })} label="Administrador" />
                          </div>
                        </div>
                        {!puedeAdmin && canEdit && <p className="drol-ayuda">Solo un administrador puede dar este permiso.</p>}
                      </section>
                    )}

                    {!qPermisos && canEdit && !readOnly && (
                      <button type="button" className="drol-tarjeta drol-peligro" disabled={(selected.miembros ?? 0) > 0}
                        onClick={() => setConfirmBorrar(true)}>
                        <Trash2 size={20} />
                        <span>
                          <b>Eliminar rol</b>
                          <small>{(selected.miembros ?? 0) > 0
                            ? `Primero pasa a sus ${plural(selected.miembros ?? 0, 'miembro', 'miembros')} a otro rol.`
                            : 'Desaparece de la lista. No se puede deshacer.'}</small>
                        </span>
                      </button>
                    )}
                    <p className="drol-ayuda">{draft.esAdmin ? 'Acceso a todo el sistema.' : `${modulosConAcceso(draft.marcas)} de ${MODULOS_PERMISO.length} módulos con acceso.`}</p>
                  </div>
                )}

                {pestana === 'miembros' && (
                  <div className="drol-permisos">
                    {canEdit && !readOnly && (
                      <button type="button" className="drol-tarjeta drol-anadir" onClick={() => { setElegidos(new Set()); setAnadiendo(true); }}>
                        <span className="drol-anadir__icono"><UserRoundPlus size={20} /></span>
                        <b>Añadir miembros</b>
                        <ChevronRight size={22} className="drol-item__chev" aria-hidden />
                      </button>
                    )}
                    <Buscador value={qMiembros} onChange={setQMiembros} placeholder="Buscar miembros" />
                    <div className="drol-seccion"><span>Miembros · {miembros.length}</span></div>
                    {miembros.length === 0 ? (
                      <p className="drol-vacio">{qMiembros ? 'Nadie coincide con la búsqueda.' : 'Este rol todavía no tiene miembros.'}</p>
                    ) : (
                      <ul className="drol-tarjeta">
                        {miembros.map(u => {
                          const nombre = nombreDeUsuario(u);
                          const activo = String(u.estado ?? 'Activo').toLowerCase() === 'activo';
                          return (
                            <li key={idDeUsuario(u)} className={`drol-miembro drol-miembro--fijo${activo ? '' : ' drol-miembro--inactivo'}`}>
                              <Avatar nombre={nombre} />
                              <span className="drol-miembro__texto">
                                <b style={{ '--rol': draft.color } as CSSProperties}>{nombre.toLowerCase()}</b>
                                <small>{[u.cargo, u.correo].filter(Boolean).join(' · ') || '—'}{activo ? '' : ' · sin acceso'}</small>
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                    <p className="drol-ayuda">Para quitar a alguien de este rol, añádelo a otro rol o cámbialo desde su ficha en Usuarios.</p>
                  </div>
                )}

                {pestana === 'apariencia' && (
                  <div className="drol-permisos">
                    <div className="drol-seccion"><h3>Nombre del rol <span className="drol-req">*</span></h3></div>
                    <input className="drol-campo drol-campo--grande" value={draft.nombre} maxLength={60} disabled={readOnly}
                      aria-label="Nombre del rol" onChange={e => setDraft(d => d && { ...d, nombre: e.target.value })} />
                    <div className="drol-seccion"><h3>Color del rol</h3></div>
                    <div className="drol-tarjeta drol-tarjeta--relleno">
                      <SelectorColor value={draft.color} disabled={readOnly} onChange={c => setDraft(d => d && { ...d, color: c })} />
                    </div>
                    <p className="drol-ayuda">Así se verá en la lista de usuarios:</p>
                    <div className="drol-tarjeta drol-vista-previa">
                      <Avatar nombre={draft.nombre || 'Rol'} />
                      <span className="drol-miembro__texto">
                        <b style={{ '--rol': draft.color } as CSSProperties}>persona de ejemplo</b>
                        <small>Cargo · correo@empresa.com</small>
                      </span>
                      <PildoraRol nombre={draft.nombre.trim() || 'Sin nombre'} color={draft.color} />
                    </div>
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
            <span className="save-bar__texto">{isNarrow ? '¡Sin guardar!' : '¡Cuidado! Tienes cambios sin guardar'}</span>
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

import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, SearchX, Trash2 } from 'lucide-react';
import { Button, PageLoader } from '../../core/ui/Button';
import { EmptyState, Notice, Page, PageHeader } from '../../core/ui/Display';
import { Field, PasswordInput, SearchField, TextInput } from '../../core/ui/Field';
import { useAuth } from '../../core/auth/AuthProvider';
import { ADMIN, SISTEMAS } from '../../core/auth/permisos';
import { haptic } from '../../core/lib/haptics';
import { ConfirmSheet, Sheet } from '../../core/ui/Sheet';
import { useToast } from '../../core/ui/Toast';
import { api, errorMessage } from '../../core/api/client';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { RolesPanel } from './RolesPanel';
import { AccesosPanel } from './AccesosPanel';
import { UsuarioFila } from './UsuarioFila';
import { SelectorRol } from './rolesUi';
import './sistema.css';

// ─── Tipos ───────────────────────────────────────────────────────────────────

interface Usuario {
  id?: string | number;
  idUsuario?: string;
  correo?: string;
  email?: string;
  nombre?: string;
  nombre_completo?: string;
  dni?: string;
  cargo?: string;
  rol?: string;
  rol_id?: number | string | null;
  empresa?: string;
  empresa_tenants?: string;
  activo?: boolean | number | string;
  estado?: string;
  ultimo_acceso?: string;
  creado_en?: string;
  [key: string]: unknown;
}

interface Rol {
  id: number;
  nombre: string;
  color?: string;
  es_admin?: number;
  orden?: number | null;
  permisos_json?: string | null;
  miembros?: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function usuarioId(u: Usuario): string {
  return String(u.idUsuario ?? u.id ?? '');
}

function usuarioActivo(u: Usuario): boolean {
  if (u.estado) return u.estado.toLowerCase() === 'activo';
  return u.activo === true || u.activo === 1 || u.activo === '1';
}

// ─── Hooks ───────────────────────────────────────────────────────────────────

function useUsuarios() {
  return useQuery<Usuario[]>({
    queryKey: ['sistema', 'usuarios'],
    queryFn: async () => {
      const r = await api<unknown>('/usuarios-v2');
      const filas = Array.isArray(r) ? r : (r as { data?: unknown } | null)?.data;
      if (!Array.isArray(filas)) {
        throw new Error(typeof filas === 'string' ? filas : 'No se pudieron cargar los usuarios.');
      }
      return filas as Usuario[];
    },
    staleTime: 60_000,
  });
}

function useRoles() {
  return useQuery<Rol[]>({
    queryKey: ['sistema', 'roles'],
    queryFn: () =>
      api('/roles').then((r: unknown) => {
        const obj = r as { data?: Rol[] };
        return obj.data ?? (Array.isArray(r) ? r as Rol[] : []);
      }),
    staleTime: 120_000,
  });
}

// ─── Formulario vacío ────────────────────────────────────────────────────────

const FORM_VACIO = { nombre: '', cargo: '', correo: '', dni: '', password: '', estado: 'Activo', rol_id: '' };
type FormUsuario = typeof FORM_VACIO;

// ─── Componente principal ─────────────────────────────────────────────────────

const TABS = ['Usuarios', 'Roles', 'Accesos'] as const;

export function UsuariosPage() {
  const qc    = useQueryClient();
  const toast = useToast();
  const { can } = useAuth();
  const puedeCrear = can('usuarios.crear', SISTEMAS);
  const puedeEditar = can('usuarios.editar', SISTEMAS);
  const puedeEliminar = can('usuarios.eliminar', SISTEMAS);
  const puedeAdmin = can(ADMIN);
  const { data, isLoading, isError, error } = useUsuarios();
  const { data: roles = [] } = useRoles();

  const [tab, setTab]             = useState<typeof TABS[number]>('Usuarios');
  const [rolAbierto, setRolAbierto] = useState(false);
  const ocultarCabecera = tab === 'Roles' && rolAbierto;
  const [busqueda, setBusqueda]   = useState('');
  const [form, setForm]           = useState<FormUsuario>(FORM_VACIO);
  const [editando, setEditando]   = useState<Usuario | null>(null);
  const [modalAbierto, setModal]  = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [toggling, setToggling]   = useState<string | null>(null);
  const [confirmToggle, setConfirmToggle] = useState<Usuario | null>(null);

  const lista = data ?? [];
  const admins = roles.filter(r => r.es_admin).reduce((n, r) => n + (r.miembros ?? 0), 0);
  const activos = lista.filter(usuarioActivo).length;

  const visibles = useMemo(() => {
    if (!busqueda) return lista;
    const q = busqueda.toUpperCase();
    return lista.filter(u =>
      String(u.correo ?? u.email ?? '').toUpperCase().includes(q) ||
      String(u.nombre ?? u.nombre_completo ?? '').toUpperCase().includes(q) ||
      String(u.rol ?? '').toUpperCase().includes(q) ||
      String(u.cargo ?? '').toUpperCase().includes(q)
    );
  }, [lista, busqueda]);

  // ─── Abrir modal crear ──────────────────────────────────────────────────────
  function abrirCrear() {
    setErrs({});
    setEditando(null);
    setForm(FORM_VACIO);
    setModal(true);
  }

  // ─── Abrir modal editar ─────────────────────────────────────────────────────
  function abrirEditar(u: Usuario) {
    setErrs({});
    setEditando(u);
    setForm({
      nombre:   String(u.nombre ?? u.nombre_completo ?? ''),
      cargo:    String(u.cargo ?? ''),
      correo:   String(u.correo ?? u.email ?? ''),
      dni:      String(u.dni ?? ''),
      password: '',
      estado:   String(u.estado ?? (usuarioActivo(u) ? 'Activo' : 'Inactivo')),
      rol_id:   String(u.rol_id ?? ''),
    });
    setModal(true);
  }

  // ─── Guardar (crear o editar) ───────────────────────────────────────────────
  const [errs, setErrs] = useState<Record<string, string>>({});

  async function guardar() {
    const nuevos: Record<string, string> = {};
    if (!form.nombre.trim()) nuevos.nombre = 'Escribe el nombre completo.';
    const acceso = form.correo.trim();
    if (!acceso) nuevos.correo = 'Escribe el correo o el DNI.';
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(acceso) && !/^\d{8}$/.test(acceso)) nuevos.correo = 'Escribe un correo (usuario@empresa.com) o un DNI de 8 dígitos.';
    if (!editando && !form.password.trim()) nuevos.password = 'Escribe una contraseña para el primer acceso.';
    if (!form.rol_id) nuevos.rol = 'Elige el rol del usuario.';
    setErrs(nuevos);
    if (Object.keys(nuevos).length) { haptic('warning'); return; }
    setGuardando(true);
    try {
      const payload = {
        nombre:   form.nombre,
        cargo:    form.cargo,
        correo:   form.correo.trim().toLowerCase(),
        dni:      form.dni,
        estado:   form.estado,
        rol_id:   form.rol_id || null,
        ...(form.password.trim() ? { password: form.password } : {}),
      };
      if (editando) {
        await api(`/usuarios-v2/${usuarioId(editando)}`, { method: 'PUT', body: payload });
        toast('Usuario actualizado');
      } else {
        await api('/usuarios-v2', { method: 'POST', body: payload });
        toast('Usuario creado');
      }
      setModal(false);
      qc.invalidateQueries({ queryKey: ['sistema', 'usuarios'] });
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setGuardando(false);
    }
  }

  // ─── Toggle activo/inactivo ────────────────────────────────────────────────
  async function toggleEstado(u: Usuario) {
    const id = usuarioId(u);
    setToggling(id);
    setConfirmToggle(null);
    try {
      const nuevoEstado = usuarioActivo(u) ? 'Inactivo' : 'Activo';
      await api(`/usuarios-v2/${id}`, {
        method: 'PUT',
        body: {
          nombre: String(u.nombre ?? u.nombre_completo ?? ''),
          cargo:  String(u.cargo ?? ''),
          correo: String(u.correo ?? u.email ?? ''),
          dni:    String(u.dni ?? ''),
          estado: nuevoEstado,
          rol_id: u.rol_id ?? null,
        },
      });
      toast(`Usuario ${nuevoEstado.toLowerCase()}`);
      qc.invalidateQueries({ queryKey: ['sistema', 'usuarios'] });
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setToggling(null);
    }
  }

  const [confirmEliminar, setConfirmEliminar] = useState<Usuario | null>(null);
  const [eliminando, setEliminando] = useState(false);

  async function eliminarUsuario() {
    if (!confirmEliminar) return;
    setEliminando(true);
    try {
      await api(`/usuarios-v2/${usuarioId(confirmEliminar)}`, { method: 'DELETE' });
      toast('Usuario eliminado');
      setConfirmEliminar(null);
      setModal(false);
      qc.invalidateQueries({ queryKey: ['sistema', 'usuarios'] });
    } catch (e) {
      setConfirmEliminar(null);
      toast(errorMessage(e), 'error');
    } finally {
      setEliminando(false);
    }
  }

  // Segmentado por rol: una sección por rol en el orden de Roles; dentro, primero quienes tienen acceso
  const porRol = useMemo(() => {
    const secciones = new Map<string, { clave: string; nombre: string; color: string | null; personas: Usuario[] }>();
    roles.forEach(r => secciones.set(`id:${r.id}`, { clave: `id:${r.id}`, nombre: r.nombre, color: r.color ?? null, personas: [] }));
    visibles.forEach(u => {
      const rol = roles.find(r => String(r.id) === String(u.rol_id ?? ''));
      const nombre = rol?.nombre ?? (String(u.rol ?? '').trim() || 'Sin rol');
      const clave = rol ? `id:${rol.id}` : `nombre:${nombre}`;
      if (!secciones.has(clave)) secciones.set(clave, { clave, nombre, color: typeof u.rol_color === 'string' ? u.rol_color : null, personas: [] });
      secciones.get(clave)!.personas.push(u);
    });
    const porNombre = (a: Usuario, b: Usuario) => String(a.nombre ?? a.correo ?? '').localeCompare(String(b.nombre ?? b.correo ?? ''), 'es');
    return [...secciones.values()]
      .filter(s => s.personas.length > 0)
      .map(s => ({ ...s, personas: [...s.personas].sort((a, b) => Number(usuarioActivo(b)) - Number(usuarioActivo(a)) || porNombre(a, b)) }));
  }, [visibles, roles]);

  // RENIEC: al escribir un DNI de 8 dígitos se completa el nombre, como en la versión actual.
  // Si el correo está vacío, sugiere el DNI como usuario de acceso.
  const dniConsultado = useRef('');
  useEffect(() => {
    if (!modalAbierto) { dniConsultado.current = ''; return; }
    const dni = form.dni.replace(/\D/g, '');
    if (dni.length !== 8 || dni === dniConsultado.current || form.nombre.trim()) return;
    dniConsultado.current = dni;
    let vigente = true;
    api<Record<string, string | undefined>>(`/proxy/documento?tipo=DNI&numero=${dni}`)
      .then(d => {
        if (!vigente) return;
        const nombre = [d.nombres, d.apellidoPaterno ?? d.apellido_paterno, d.apellidoMaterno ?? d.apellido_materno]
          .filter(Boolean).join(' ').trim() || (d.nombre ?? '').trim();
        if (!nombre) return;
        setForm(f => ({ ...f, nombre: nombre.toUpperCase(), correo: f.correo.trim() ? f.correo : dni }));
      })
      .catch(() => { /* sin RENIEC: el nombre se escribe a mano */ });
    return () => { vigente = false; };
  }, [form.dni, modalAbierto]);

  // ─── Render ───────────────────────────────────────────────────────────────

  // Escritorio: la página ocupa la ventana como Documentos de flota; el encabezado y las pestañas quedan fijos
  // y solo se desplaza la zona de abajo, que termina a la altura del final de la barra lateral.
  return (
    <Page wide fill>
      {!ocultarCabecera && <PageHeader
        eyebrow="Sistema"
        title="Usuarios y roles"
        subtitle={lista.length > 0 ? `${lista.length} usuarios · ${activos} activos · ${admins} admins` : undefined}
        actions={
          <div className="sis-acciones">
            <SegmentedControl<typeof TABS[number]> label="Sección" value={tab} onChange={setTab}
              options={[{ value: 'Usuarios', label: `Usuarios · ${lista.length}` }, { value: 'Roles', label: `Roles · ${roles.length}` }, { value: 'Accesos', label: 'Accesos' }]} />
            {tab === 'Usuarios' && puedeCrear && (
              <Button variant="primary" size="sm" icon={<Plus size={15} />} onClick={abrirCrear}>
                Nuevo usuario
              </Button>
            )}
          </div>
        }
      />}

      {isError && <Notice tone="error">{errorMessage(error)}</Notice>}

      {isLoading ? <PageLoader /> : (
        <div className={`sis-area sis-area--${tab.toLowerCase()}`}>
          {/* ── TAB: USUARIOS ── */}
          {tab === 'Usuarios' && (
            <>
              <SearchField value={busqueda} onChange={setBusqueda} placeholder="Correo, nombre, cargo o rol…" />

              <div className="sis-scroll">
              {visibles.length === 0 ? (
                <EmptyState icon={<SearchX size={22} />} title="Sin resultados">
                  <button type="button" className="placas-limpiar" onClick={() => setBusqueda('')}>Limpiar búsqueda</button>
                </EmptyState>
              ) : (
              <div>
                {porRol.map(s => {
                  const sinAcceso = s.personas.filter(u => !usuarioActivo(u)).length;
                  return (
                    <section key={s.clave} className="usr-seccion" style={{ '--rol': s.color ?? 'var(--label-3)' } as CSSProperties}>
                      <div className="usr-seccion__cab">
                        <span className="usr-seccion__punto" aria-hidden />
                        <b>{s.nombre}</b>
                        <small>{s.personas.length}{sinAcceso ? ` · ${sinAcceso} sin acceso` : ''}</small>
                      </div>
                      <div className="list">
                        {s.personas.map((u, i) => {
                          const id = usuarioId(u);
                          const correo = String(u.correo ?? u.email ?? '—');
                          const nombre = String(u.nombre ?? u.nombre_completo ?? correo);
                          return (
                            <UsuarioFila key={id || i} nombre={nombre} correo={correo} cargo={String(u.cargo ?? '')}
                              rol={String(u.rol ?? '')} rolColor={s.color} activo={usuarioActivo(u)} ocupado={toggling === id}
                              mostrarRol={String(u.rol ?? '') !== s.nombre}
                              onEditar={() => abrirEditar(u)} onCambiarEstado={() => setConfirmToggle(u)} />
                          );
                        })}
                      </div>
                    </section>
                  );
                })}
              </div>
              )}
              </div>
            </>
          )}

          {tab === 'Roles' && <RolesPanel roles={roles} usuarios={lista} canEdit={puedeEditar} puedeAdmin={puedeAdmin} onPantallaCompleta={setRolAbierto} />}
          {tab === 'Accesos' && <div className="sis-scroll"><AccesosPanel usuarios={lista} roles={roles} /></div>}
        </div>
      )}

      {/* ── Modal crear / editar ── */}
      <Sheet
        open={modalAbierto}
        onClose={() => setModal(false)}
        title={editando ? 'Editar usuario' : 'Nuevo usuario'}
        footer={
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            {editando && puedeEliminar && (
              <Button variant="danger" icon={<Trash2 size={15} />} onClick={() => setConfirmEliminar(editando)} disabled={guardando} style={{ marginRight: 'auto' }}>Eliminar</Button>
            )}
            <Button variant="plain" onClick={() => setModal(false)} disabled={guardando}>Cancelar</Button>
            <Button variant="primary" type="submit" form="form-usuario" loading={guardando} disabled={editando ? !puedeEditar : !puedeCrear}>
              {editando ? 'Guardar cambios' : 'Crear usuario'}
            </Button>
          </div>
        }
      >
        <form id="form-usuario" onSubmit={e => { e.preventDefault(); guardar(); }} style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s-3)' }}>
          <Field label="Nombre completo" error={errs.nombre}>
            {props => (
              <TextInput {...props} value={form.nombre}
                onChange={e => setForm(f => ({ ...f, nombre: e.target.value }))}
                placeholder="Ej. Juan Pérez" />
            )}
          </Field>
          <Field label="Usuario de acceso (correo o DNI)" error={errs.correo} hint={editando ? 'Si lo cambias, el usuario entra con el nuevo dato.' : 'Puede ser un correo o un DNI de 8 dígitos.'}>
            {props => (
              <TextInput {...props} type="text" inputMode="email" autoCapitalize="none" autoCorrect="off" value={form.correo}
                onChange={e => setForm(f => ({ ...f, correo: e.target.value }))}
                placeholder="usuario@empresa.com o 12345678" />
            )}
          </Field>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--s-2)' }}>
            <Field label="Cargo">
              {props => (
                <TextInput {...props} value={form.cargo}
                  onChange={e => setForm(f => ({ ...f, cargo: e.target.value }))}
                  placeholder="Ej. Técnico" />
              )}
            </Field>
            <Field label="DNI" hint="Al escribirlo se completa el nombre.">
              {props => (
                <TextInput {...props} value={form.dni}
                  onChange={e => setForm(f => ({ ...f, dni: e.target.value }))}
                  placeholder="12345678" maxLength={8} />
              )}
            </Field>
          </div>
          <Field label={editando ? 'Nueva contraseña (dejar en blanco para no cambiar)' : 'Contraseña'} error={errs.password}>
            {props => (
              <PasswordInput {...props} autoComplete="new-password" value={form.password}
                onChange={e => setForm(f => ({ ...f, password: e.target.value }))}
                placeholder={editando ? 'Sin cambios' : 'Mínimo 8 caracteres'} />
            )}
          </Field>
          <Field label="Rol" error={errs.rol}>
            {() => <SelectorRol roles={roles} value={form.rol_id} onChange={v => setForm(f => ({ ...f, rol_id: v }))} />}
          </Field>
          <Field label="Estado">
            {() => <SegmentedControl label="Estado" block value={form.estado} onChange={v => setForm(f => ({ ...f, estado: v }))}
              options={[{ value: 'Activo', label: 'Activo' }, { value: 'Inactivo', label: 'Inactivo' }]} />}
          </Field>
        </form>
      </Sheet>

      <ConfirmSheet
        open={!!confirmEliminar}
        onClose={() => setConfirmEliminar(null)}
        onConfirm={eliminarUsuario}
        loading={eliminando}
        title="Eliminar usuario"
        message={`¿Eliminar definitivamente a ${String(confirmEliminar?.nombre ?? confirmEliminar?.correo ?? '')}? No se puede deshacer. Si solo quieres quitarle el acceso, mejor desactívalo.`}
        confirmLabel="Eliminar"
      />

      <ConfirmSheet
        open={!!confirmToggle}
        onClose={() => setConfirmToggle(null)}
        onConfirm={() => confirmToggle && toggleEstado(confirmToggle)}
        title={confirmToggle && usuarioActivo(confirmToggle) ? 'Desactivar usuario' : 'Activar usuario'}
        message={confirmToggle
          ? `¿${usuarioActivo(confirmToggle) ? 'Desactivar' : 'Activar'} a ${String(confirmToggle.nombre ?? confirmToggle.correo ?? '')}? ${usuarioActivo(confirmToggle) ? 'No podrá iniciar sesión.' : 'Podrá volver a iniciar sesión.'}`
          : ''}
        confirmLabel={confirmToggle && usuarioActivo(confirmToggle) ? 'Desactivar' : 'Activar'}
      />
    </Page>
  );
}

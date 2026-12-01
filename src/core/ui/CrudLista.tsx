import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CircleAlert, Plus, SearchX, Trash2 } from 'lucide-react';
import { FileSpreadsheet } from './IconosArchivo';
import { Button, PageLoader } from './Button';
import { EmptyState, Notice, Page, PageHeader } from './Display';
import { Field, SearchField, SelectInput, TextInput } from './Field';
import { FiltrosColumnas, valoresDe } from './FiltrosColumnas';
import { MenuOtros } from './MenuOtros';
import { AccionesCabecera } from './AccionesCabecera';
import { Celda, TablaRedimensionable, type ColumnaTabla } from './TablaRedimensionable';
import { ConfirmSheet, Sheet } from './Sheet';
import { useToast } from './Toast';
import { errorMessage } from '../api/client';
import { exportarExcel } from '../lib/excel';
import { haptic } from '../lib/haptics';

export interface CampoCrud {
  clave: string;
  label: string;
  tipo?: 'text' | 'textarea' | 'number' | 'date' | 'select' | 'bool';
  opciones?: Array<string | { value: string; label: string }>;
  requerido?: boolean;
  wide?: boolean;
  ayuda?: string;
  /** Valor inicial al crear */
  inicial?: string | number | boolean;
  /** Solo se escribe al crear (no se edita después) */
  soloCrear?: boolean;
  /** Transforma el texto antes de guardar (p. ej. mayúsculas) */
  normalizar?: (v: string) => string;
  /** Regla de formato: devuelve el mensaje de error o undefined si el valor es correcto */
  validar?: (v: string) => string | undefined;
  /**
   * Consulta externa mientras se escribe este campo (p. ej. RUC en SUNAT).
   * Espera 500 ms de pausa, rellena otros campos sin pisar lo que la persona ya escribió y muestra el estado.
   */
  consultaAlEscribir?: {
    /** Si el valor (sin espacios) merece consultarse */
    valido: (valor: string) => boolean;
    /** Devuelve los valores a rellenar (vacíos se ignoran) y el texto de estado; lanza error si falla */
    consultar: (valor: string) => Promise<{ campos: Record<string, string>; resumen: string }>;
  };
}

type Valores = Record<string, string | number | boolean>;

type EstadoConsulta = { clave: string; estado: 'cargando' | 'ok' | 'error'; texto: string } | null;

export interface CrudListaProps<T> {
  eyebrow: string;
  titulo: string;
  singular: string;
  icono: ReactNode;
  datos: T[];
  cargando: boolean;
  error?: unknown;
  idDe: (t: T) => string | number;
  campos: CampoCrud[];
  /** Línea principal de cada fila */
  principal: (t: T) => string;
  secundaria?: (t: T) => string;
  /** Texto corto a la derecha (estado, monto…) */
  derecha?: (t: T) => { texto: string; tono?: 'green' | 'amber' | 'red' | 'blue' | 'neutral' } | null;
  buscarEn: (t: T) => string;
  crear?: (v: Valores) => Promise<unknown>;
  editar?: (t: T, v: Valores) => Promise<unknown>;
  eliminar?: (t: T) => Promise<unknown>;
  exportar?: { nombre: string; encabezados: string[]; fila: (t: T) => Array<string | number | null | undefined> };
  /** Extras en el menú Otros */
  extras?: Array<{ label: string; icon?: ReactNode; onSelect: () => void }>;
  /** Contenido arriba de la lista (filtros, KPIs) */
  arriba?: ReactNode;
  mensajeVacio?: string;
  /** Vista en tabla (en lugar de tarjetas): columnas y celdas de cada fila. Las acciones pasan a iconos con su nombre al pasar el mouse. */
  /** Un filtro por columna (se abre desde el botón de filtros): título y valor de cada fila */
  filtros?: Array<{ id: string; titulo: string; valor: (t: T) => string | null | undefined }>;
  tabla?: { id: string; columnas: ColumnaTabla[]; celdas: (t: T) => ReactNode[]; className?: string };
}

const TONO_FILA = { green: 'var(--green-ink)', amber: 'var(--amber-ink)', red: 'var(--red-ink)', blue: 'var(--accent-ink)', neutral: 'var(--label-2)' };

/**
 * Lista con alta, edición, eliminación y Excel a partir de una descripción de campos.
 * Sirve para catálogos y maestros simples (centros de costos, motivos, clientes…).
 */
export function CrudLista<T>(p: CrudListaProps<T>) {
  const toast = useToast();
  const [busqueda, setBusqueda] = useState('');
  const [editando, setEditando] = useState<{ item: T | null } | null>(null);
  const [porEliminar, setPorEliminar] = useState<T | null>(null);
  const [eliminando, setEliminando] = useState(false);

  const [elegidos, setElegidos] = useState<Record<string, string>>({});

  const visibles = useMemo(() => {
    const q = busqueda.trim().toUpperCase();
    return p.datos.filter(t => {
      if (q && !p.buscarEn(t).toUpperCase().includes(q)) return false;
      return (p.filtros ?? []).every(f => !elegidos[f.id] || String(f.valor(t) ?? '').trim() === elegidos[f.id]);
    });
  }, [p.datos, p.buscarEn, p.filtros, busqueda, elegidos]); // eslint-disable-line react-hooks/exhaustive-deps

  const hayFiltro = busqueda.trim() !== '' || Object.values(elegidos).some(Boolean);

  async function confirmarEliminar() {
    if (!porEliminar || !p.eliminar) return;
    setEliminando(true);
    try {
      await p.eliminar(porEliminar);
      haptic('success'); toast(`${p.singular} eliminado`); setPorEliminar(null);
    } catch (err) { toast(errorMessage(err), 'error'); haptic('warning'); }
    finally { setEliminando(false); }
  }

  async function exportar() {
    if (!p.exportar) return;
    try { await exportarExcel(p.exportar.nombre, p.titulo, p.exportar.encabezados, visibles.map(p.exportar.fila)); haptic('success'); }
    catch (err) { toast(errorMessage(err), 'error'); }
  }

  return (
    <Page>
      <PageHeader
        eyebrow={p.eyebrow}
        title={p.titulo}
        subtitle={p.cargando ? 'Cargando…' : `${p.datos.length} registros`}
        actions={
          <>
            {p.tabla ? (
              <AccionesCabecera etiqueta={`Acciones de ${p.titulo.toLowerCase()}`} acciones={[
                p.exportar ? { label: 'Exportar Excel', icon: <FileSpreadsheet size={17} />, tono: 'verde', onClick: exportar } : null,
                ...(p.extras ?? []).map(x => ({ label: x.label, icon: x.icon, tono: 'azul' as const, onClick: x.onSelect })),
              ]} />
            ) : (
              <MenuOtros opciones={[
                p.exportar ? { label: 'Exportar Excel', detalle: `${visibles.length} registros`, icon: <FileSpreadsheet size={17} />, onSelect: exportar } : null,
                ...(p.extras ?? []),
              ]} />
            )}
            {p.crear && <Button variant="primary" icon={<Plus size={16} />} onClick={() => setEditando({ item: null })}>Nuevo</Button>}
          </>
        }
      />

      {p.cargando ? <PageLoader /> : p.error ? (
        <Notice tone="error">{errorMessage(p.error)}</Notice>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s-3)' }}>
          {p.arriba}
          {p.datos.length > 0 && (p.filtros?.length ? (
            <FiltrosColumnas busqueda={busqueda} onBusqueda={setBusqueda} placeholder="Buscar en todas las columnas…"
              filtros={p.filtros.map(f => ({ id: f.id, titulo: f.titulo, opciones: valoresDe(p.datos, f.valor) }))}
              valores={elegidos} onValores={setElegidos} resultado={visibles.length} unidad="registro" />
          ) : <SearchField value={busqueda} onChange={setBusqueda} placeholder="Buscar…" />)}

          {visibles.length === 0 ? (
            <EmptyState icon={hayFiltro ? <SearchX size={22} /> : p.icono} title={hayFiltro ? 'Sin coincidencias' : `Sin ${p.titulo.toLowerCase()}`}>
              {hayFiltro
                ? <button type="button" className="placas-limpiar" onClick={() => { setBusqueda(''); setElegidos({}); }}>Quitar búsqueda y filtros</button>
                : p.mensajeVacio ?? (p.crear ? <>Crea el primero con <strong>Nuevo</strong>.</> : 'Aún no hay registros.')}
            </EmptyState>
          ) : p.tabla ? (
            <TablaRedimensionable id={p.tabla.id} columnas={p.tabla.columnas} ariaLabel={p.titulo} className={p.tabla.className}>
              {visibles.map(t => (
                <tr key={String(p.idDe(t))} className={p.editar ? 'tabla-redim__fila--click' : undefined}
                  onClick={p.editar ? () => { haptic('selection'); setEditando({ item: t }); } : undefined}>
                  {p.tabla!.celdas(t).map((c, i) => <Celda key={i}>{c}</Celda>)}
                  {p.eliminar && (
                    <Celda>
                      <button type="button" className="acciones-iconos__boton acciones-iconos__boton--libre acciones-iconos__boton--rojo" style={{ width: 32, height: 32 }}
                        aria-label={`Eliminar ${p.principal(t)}`} onClick={e => { e.stopPropagation(); setPorEliminar(t); }}>
                        <Trash2 size={16} />
                      </button>
                    </Celda>
                  )}
                </tr>
              ))}
            </TablaRedimensionable>
          ) : (
            <div className="tarjeta__lista">
              {visibles.map(t => {
                const d = p.derecha?.(t);
                return (
                  <div key={String(p.idDe(t))} className={`mov-fila${p.editar ? ' pressable' : ''}`} style={{ cursor: p.editar ? 'pointer' : undefined }}
                    onClick={p.editar ? () => { haptic('selection'); setEditando({ item: t }); } : undefined}>
                    <div className="mov-fila__icon" style={{ background: 'var(--fill)', color: 'var(--label-2)' }}>{p.icono}</div>
                    <div className="mov-fila__cuerpo">
                      <span className="mov-fila__titulo">{p.principal(t)}</span>
                      {p.secundaria && <span className="mov-fila__sub">{p.secundaria(t)}</span>}
                    </div>
                    {d && (
                      <div className="mov-fila__derecha">
                        <span style={{ fontSize: '0.75rem', fontWeight: 700, color: TONO_FILA[d.tono ?? 'neutral'] }}>{d.texto}</span>
                      </div>
                    )}
                    {p.eliminar && (
                      <button type="button" className="placas-limpiar" style={{ color: 'var(--red-ink)', marginLeft: 'var(--s-2)' }}
                        aria-label={`Eliminar ${p.principal(t)}`} onClick={e => { e.stopPropagation(); setPorEliminar(t); }}>
                        <Trash2 size={16} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <FormularioCrud<T>
        abierto={editando}
        singular={p.singular}
        campos={p.campos}
        onClose={() => setEditando(null)}
        onGuardar={async v => {
          if (editando?.item && p.editar) await p.editar(editando.item, v);
          else if (p.crear) await p.crear(v);
        }}
      />

      <ConfirmSheet
        open={!!porEliminar}
        onClose={() => !eliminando && setPorEliminar(null)}
        onConfirm={confirmarEliminar}
        loading={eliminando}
        title={`¿Eliminar ${p.singular.toLowerCase()}?`}
        message={porEliminar ? p.principal(porEliminar) : ''}
        confirmLabel="Eliminar"
      />
    </Page>
  );
}

function FormularioCrud<T>({ abierto, singular, campos, onClose, onGuardar }: {
  abierto: { item: T | null } | null; singular: string; campos: CampoCrud[]; onClose: () => void; onGuardar: (v: Valores) => Promise<void>;
}) {
  const toast = useToast();
  const [v, setV] = useState<Valores>({});
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errs, setErrs] = useState<Record<string, string | undefined>>({});
  const [consulta, setConsulta] = useState<EstadoConsulta>(null);
  const item = abierto?.item as Record<string, unknown> | null | undefined;
  const editando = !!item;

  // Consulta automática (CampoCrud.consultaAlEscribir): temporizador, orden de respuestas y campos tocados por la persona
  const valoresRef = useRef<Valores>(v);
  const tocados = useRef(new Set<string>());
  const autoRellenos = useRef<Record<string, string>>({});
  const temporizador = useRef<number | undefined>(undefined);
  const turno = useRef(0);

  function cancelarConsulta() {
    window.clearTimeout(temporizador.current);
    turno.current += 1;
  }

  useEffect(() => { valoresRef.current = v; }, [v]);
  useEffect(() => () => { window.clearTimeout(temporizador.current); turno.current += 1; }, []);

  useEffect(() => {
    cancelarConsulta(); setConsulta(null);
    if (!abierto) return;
    const ini: Valores = {};
    for (const c of campos) {
      const raw = item ? item[c.clave] : c.inicial;
      if (c.tipo === 'bool') ini[c.clave] = raw === true || raw === 1 || raw === '1';
      else ini[c.clave] = raw == null ? '' : c.tipo === 'date' ? String(raw).split('T')[0] : (raw as string | number);
    }
    setV(ini); setError(null); setErrs({});
    tocados.current = new Set(); autoRellenos.current = {};
  }, [abierto]); // eslint-disable-line react-hooks/exhaustive-deps

  function programarConsulta(clave: string, valor: string, cfg: NonNullable<CampoCrud['consultaAlEscribir']>) {
    cancelarConsulta();
    setConsulta(null);
    const limpio = valor.trim();
    if (!cfg.valido(limpio)) return;
    const mio = turno.current;
    temporizador.current = window.setTimeout(async () => {
      setConsulta({ clave, estado: 'cargando', texto: 'Consultando…' });
      try {
        const r = await cfg.consultar(limpio);
        if (mio !== turno.current) return; // se cambió el valor o se cerró el formulario
        const previo = valoresRef.current;
        const rellenos: Valores = {};
        for (const [k, val] of Object.entries(r.campos)) {
          if (!val) continue;
          const actual = String(previo[k] ?? '');
          // Solo rellena campos vacíos o con lo que ya se autocompletó antes; nunca lo que la persona escribió
          if (!tocados.current.has(k) && (actual.trim() === '' || actual === autoRellenos.current[k])) {
            rellenos[k] = val; autoRellenos.current[k] = val;
          }
        }
        if (Object.keys(rellenos).length) setV(a => ({ ...a, ...rellenos }));
        setConsulta({ clave, estado: 'ok', texto: r.resumen });
      } catch (err) {
        if (mio !== turno.current) return;
        setConsulta({ clave, estado: 'error', texto: errorMessage(err) });
      }
    }, 500);
  }

  async function guardar() {
    const faltan: Record<string, string> = {};
    for (const c of campos) {
      if (c.requerido && !String(v[c.clave] ?? '').trim()) faltan[c.clave] = `${c.label} es obligatorio.`;
      else if (c.validar && String(v[c.clave] ?? '').trim()) { const msg = c.validar(String(v[c.clave]).trim()); if (msg) faltan[c.clave] = msg; }
    }
    setErrs(faltan);
    if (Object.keys(faltan).length) { haptic('warning'); return; }
    const salida: Valores = {};
    for (const c of campos) {
      const x = v[c.clave];
      salida[c.clave] = typeof x === 'string' ? (c.normalizar ? c.normalizar(x.trim()) : x.trim()) : x;
    }
    setEnviando(true); setError(null);
    try {
      await onGuardar(salida);
      haptic('success'); toast(editando ? `${singular} actualizado` : `${singular} creado`);
      onClose();
    } catch (err) { setError(errorMessage(err)); haptic('warning'); }
    finally { setEnviando(false); }
  }

  return (
    <Sheet open={!!abierto} onClose={() => !enviando && onClose()} title={editando ? `Editar ${singular.toLowerCase()}` : `Nuevo ${singular.toLowerCase()}`}
      footer={<><Button variant="secondary" onClick={onClose} disabled={enviando}>Cancelar</Button>
        <Button variant="primary" onClick={guardar} loading={enviando}>Guardar</Button></>}>
      <div className="form-grid">
        {error && <div className="field field--wide"><Notice tone="error" icon={<CircleAlert size={16} />}>{error}</Notice></div>}
        {campos.map(c => {
          const enCurso = consulta?.clave === c.clave ? consulta : null;
          const hint = enCurso?.estado === 'cargando'
            ? <><span className="spinner spinner--xs" aria-hidden /> {enCurso.texto}</>
            : enCurso?.estado === 'ok' ? enCurso.texto : c.ayuda;
          const msgError = errs[c.clave] ?? (enCurso?.estado === 'error' ? enCurso.texto : undefined);
          return (
          <Field key={c.clave} label={c.label + (c.requerido ? ' *' : '')} wide={c.wide || c.tipo === 'textarea'} hint={hint} error={msgError}>
            {pp => {
              const val = v[c.clave];
              const set = (x: string | number | boolean) => {
                tocados.current.add(c.clave);
                setV(a => ({ ...a, [c.clave]: x })); setErrs(e => ({ ...e, [c.clave]: undefined }));
                if (c.consultaAlEscribir) programarConsulta(c.clave, String(x), c.consultaAlEscribir);
              };
              const bloqueado = editando && c.soloCrear;
              if (c.tipo === 'select') {
                return (
                  <SelectInput {...pp} value={String(val ?? '')} onChange={e => set(e.target.value)} disabled={bloqueado}>
                    {!c.requerido && <option value="">—</option>}
                    {(c.opciones ?? []).map(o => typeof o === 'string'
                      ? <option key={o} value={o}>{o}</option>
                      : <option key={o.value} value={o.value}>{o.label}</option>)}
                  </SelectInput>
                );
              }
              if (c.tipo === 'bool') {
                return (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 'var(--s-2)', minHeight: '2.75rem' }}>
                    <input type="checkbox" checked={!!val} onChange={e => set(e.target.checked)} /> Sí
                  </label>
                );
              }
              return (
                <TextInput {...pp}
                  type={c.tipo === 'number' ? 'number' : c.tipo === 'date' ? 'date' : 'text'}
                  value={String(val ?? '')} disabled={bloqueado} onChange={e => set(e.target.value)} />
              );
            }}
          </Field>
          );
        })}
      </div>
    </Sheet>
  );
}

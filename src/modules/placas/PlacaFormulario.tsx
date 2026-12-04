import { useEffect, useMemo, useState, type ChangeEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useQueryClient } from '@tanstack/react-query';
import { Sheet } from '../../core/ui/Sheet';
import { Button } from '../../core/ui/Button';
import { Field, TextInput } from '../../core/ui/Field';
import { Combobox } from '../../core/ui/Combobox';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { SwitchRow } from '../../core/ui/forms';
import { LicensePlate } from '../../core/ui/LicensePlate';
import { useToast } from '../../core/ui/Toast';
import { api, errorMessage } from '../../core/api/client';
import { Plus, ScanText, Search } from 'lucide-react';
import { NuevoClienteSheet } from './NuevoClienteSheet';
import { formatPlateInput, normalizePlate } from '../../core/lib/peru';
import { spring } from '../../core/lib/motion';
import { haptic } from '../../core/lib/haptics';
import { actualizarPlaca, crearPlaca, sumaTanques, useMetricas, useNombresWialon, type Placa } from './api';
import { COMBUSTIBLES, UTS_OPCIONES, normalizarCombustible, opcionesUnicas, valorExistente } from './valoresPlaca';
import { normalizarTipo, TIPOS_UNIDAD } from './tiposUnidad';

const VACIA: Placa = {
  placa: '', cliente: '', ruc: '', marca: '', modelo: '', tipo: '', subTipo: '', color: '', nroMotor: '', nroCaja: '',
  nroCorona: '', vin: '', configuracion: '', anio: '', combustible: 'Diésel', cargaUtil: '', pesoNeto: '', pesoBruto: '',
  estado: 'Activa', uts: '', motora: true, llantas: '', enUso: true, wialon: '', tanque1: '', tanque2: '', tanque3: '',
  capacidadTanque: '', tara: '', modeloMotor: '', tuc: '', autorizacionMtc: '',
};

type Campo = keyof Placa;
const NUMERICOS: Campo[] = ['tanque1', 'tanque2', 'tanque3', 'cargaUtil', 'pesoNeto', 'pesoBruto', 'tara'];
const sinGuion = (s: string) => s.replace(/[-\s]/g, '').toUpperCase();

// Respuesta de /api/proxy/placa (SUNARP/MTC o la base): solo se usan los campos que llegan con valor
interface DatosPlacaServidor {
  placa?: string; encontrado?: boolean; cliente?: string; ruc_dni?: string; marca?: string; modelo?: string; tipo?: string;
  sub_tipo?: string; color?: string; nro_motor?: string; nro_caja?: string; nro_corona?: string; nro_vin?: string;
  configuracion?: string; anio?: string | number; combustible?: string; carga_util?: string | number; peso_neto?: string | number; peso_bruto?: string | number;
}

/** Empresa dueña de un RUC: el cliente que más se repite con ese RUC en las demás unidades */
function empresaDelRuc(ruc: string, existentes: Placa[], placaActual: string): string | null {
  const cuenta = new Map<string, number>();
  for (const x of existentes) {
    if (x.ruc !== ruc || !x.cliente || sinGuion(x.placa) === sinGuion(placaActual)) continue;
    cuenta.set(x.cliente, (cuenta.get(x.cliente) ?? 0) + 1);
  }
  let mejor: string | null = null, n = 0;
  for (const [c, k] of cuenta) if (k > n) { mejor = c; n = k; }
  return mejor;
}

function validar(p: Placa, modo: 'crear' | 'editar', existentes: Placa[], clienteOriginal: string): Partial<Record<Campo, string>> {
  const e: Partial<Record<Campo, string>> = {};
  // Una unidad no cambia de empresa solo con el cliente: el RUC (dueño) también debe cambiar
  if (p.cliente && p.ruc && (modo === 'crear' || p.cliente !== clienteOriginal)) {
    const duena = empresaDelRuc(p.ruc, existentes, p.placa);
    if (duena && duena.trim().toUpperCase() !== p.cliente.trim().toUpperCase())
      e.cliente = `El RUC ${p.ruc} es de ${duena}. Si la unidad es de ${duena}, deja ese cliente; si cambió de dueño, cambia también el RUC.`;
  }
  if (modo === 'crear') {
    if (!p.placa) e.placa = 'Escribe la placa.';
    else if (!normalizePlate(p.placa)) e.placa = 'Escribe la placa completa. Ejemplo: ABC-123';
    else if (existentes.some(x => sinGuion(x.placa) === sinGuion(p.placa))) e.placa = 'Ya existe una unidad con esta placa.';
  }
  if (!p.tipo) e.tipo = 'Elige el tipo de unidad.';
  if (p.ruc && !/^(\d{8}|\d{11})$/.test(p.ruc)) e.ruc = 'El RUC tiene 11 dígitos y el DNI 8.';
  if (p.anio) {
    const n = Number(p.anio), max = new Date().getFullYear() + 1;
    if (!/^\d{4}$/.test(p.anio) || n < 1950 || n > max) e.anio = `Escribe un año entre 1950 y ${max}.`;
  }
  for (const c of NUMERICOS) {
    const v = String(p[c] ?? '');
    if (v && !/^\d+([.,]\d+)?$/.test(v)) e[c] = 'Escribe solo números.';
  }
  return e;
}

// Crear o editar una placa. Mismos endpoints y reglas que la versión actual (ver api.ts).
export function PlacaFormulario({ modo, placa, existentes, open, onClose, onGuardada }: {
  modo: 'crear' | 'editar';
  placa: Placa | null;
  existentes: Placa[];
  open: boolean;
  onClose: () => void;
  onGuardada: (p: Placa) => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const metricas = useMetricas();
  const [p, setP] = useState<Placa>(placa ?? VACIA);
  const [tocados, setTocados] = useState<Set<Campo>>(new Set());
  const [intento, setIntento] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [consultandoPlaca, setConsultandoPlaca] = useState(false);
  const [leyendo, setLeyendo] = useState(false);
  const [nuevoCliente, setNuevoCliente] = useState(false);

  // Datos de la placa (consultarDatosPlaca de la versión actual): SUNARP/MTC o la base; llena la ficha con lo que llega
  async function consultarPlaca() {
    const num = p.placa.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!num) { toast('Ingresa el número de placa', 'error'); return; }
    setConsultandoPlaca(true);
    try {
      const d = await api<DatosPlacaServidor>('/proxy/placa', { query: { numero: num } });
      if (d.placa) setP(x => ({ ...x, placa: d.placa as string }));
      if (d.encontrado === false) { toast(`Placa formateada como ${d.placa || num}. Lista para registrar.`); return; }
      setP(x => ({
        ...x,
        ...(d.cliente ? { cliente: d.cliente } : {}),
        ...(d.ruc_dni ? { ruc: d.ruc_dni } : {}),
        ...(d.marca ? { marca: d.marca } : {}),
        ...(d.modelo ? { modelo: d.modelo } : {}),
        ...(d.tipo ? { tipo: normalizarTipo(d.tipo) } : {}),
        ...(d.sub_tipo ? { subTipo: d.sub_tipo } : {}),
        ...(d.color ? { color: d.color } : {}),
        ...(d.nro_motor ? { nroMotor: d.nro_motor } : {}),
        ...(d.nro_caja ? { nroCaja: d.nro_caja } : {}),
        ...(d.nro_corona ? { nroCorona: d.nro_corona } : {}),
        ...(d.nro_vin ? { vin: d.nro_vin } : {}),
        ...(d.configuracion ? { configuracion: d.configuracion } : {}),
        ...(d.anio ? { anio: String(d.anio) } : {}),
        ...(d.combustible ? { combustible: normalizarCombustible(d.combustible) } : {}),
        ...(d.carga_util ? { cargaUtil: String(d.carga_util) } : {}),
        ...(d.peso_neto ? { pesoNeto: String(d.peso_neto) } : {}),
        ...(d.peso_bruto ? { pesoBruto: String(d.peso_bruto) } : {}),
      }));
      toast('Ficha técnica obtenida');
    } catch {
      toast('No hay datos automáticos para esta placa. Usa el botón de leer captura de SUNARP.', 'error');
    } finally { setConsultandoPlaca(false); }
  }

  // Captura de "Consulta Vehicular" de SUNARP: la IA lee la imagen y llena la ficha (nada se guarda hasta registrar)
  async function leerCaptura(ev: ChangeEvent<HTMLInputElement>) {
    const archivo = ev.target.files?.[0];
    ev.target.value = '';
    if (!archivo) return;
    setLeyendo(true);
    try {
      const imagen = await new Promise<string>((ok, mal) => {
        const r = new FileReader();
        r.onload = () => ok(String(r.result).split(',')[1] ?? '');
        r.onerror = () => mal(new Error('No se pudo abrir la imagen.'));
        r.readAsDataURL(archivo);
      });
      const d = await api<DatosPlacaServidor>('/asistente/leer-sunarp', { method: 'POST', body: { imagen, mime: archivo.type } });
      setP(x => ({
        ...x,
        ...(modo === 'crear' && d.placa ? { placa: normalizePlate(d.placa) ?? d.placa } : {}),
        ...(d.marca ? { marca: d.marca } : {}),
        ...(d.modelo ? { modelo: d.modelo } : {}),
        ...(d.color ? { color: d.color } : {}),
        ...(d.nro_motor ? { nroMotor: d.nro_motor } : {}),
        ...(d.nro_vin ? { vin: d.nro_vin } : {}),
        ...(d.anio ? { anio: String(d.anio) } : {}),
      }));
      toast('Datos leídos de SUNARP. Revísalos antes de guardar.');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally { setLeyendo(false); }
  }

  // Cada vez que se abre, parte de la placa (o vacía)
  useEffect(() => {
    if (open) { setP(placa ?? VACIA); setTocados(new Set()); setIntento(false); }
  }, [open, placa]);

  const errores = useMemo(() => validar(p, modo, existentes, placa?.cliente ?? ''), [p, modo, existentes, placa?.cliente]);
  const error = (c: Campo) => ((intento || tocados.has(c)) ? errores[c] : undefined) ?? null;
  const tocar = (c: Campo) => () => setTocados(s => new Set(s).add(c));
  const set = <K extends Campo>(c: K, v: Placa[K]) => setP(x => ({ ...x, [c]: v }));
  const texto = (c: Campo, transformar?: (v: string) => string) => ({
    value: String(p[c] ?? ''),
    onChange: (ev: ChangeEvent<HTMLInputElement>) => set(c, (transformar ? transformar(ev.target.value) : ev.target.value) as never),
    onBlur: tocar(c),
  });

  // Opciones a partir de lo que ya existe (escribir algo nuevo también se permite)
  const unicos = (f: (x: Placa) => string) => opcionesUnicas(existentes.map(f));
  const clientes = useMemo(() => unicos(x => x.cliente).map(c => ({
    value: c, label: c, description: existentes.find(x => x.cliente === c && x.ruc)?.ruc,
  })), [existentes]); // eslint-disable-line react-hooks/exhaustive-deps
  const marcas = useMemo(() => unicos(x => x.marca).map(m => ({ value: m, label: m })), [existentes]); // eslint-disable-line react-hooks/exhaustive-deps
  // Solo la lista oficial, sin repetidos: lo que ya está en la base se muestra con el mismo nombre
  const tipos = useMemo(() => TIPOS_UNIDAD.map(t => ({ value: t, label: t })), []);
  const sugerencias = useMemo(() => ({
    subTipo: unicos(x => x.subTipo), color: unicos(x => x.color), configuracion: unicos(x => x.configuracion),
    modeloMotor: unicos(x => x.modeloMotor), combustible: unicos(x => x.combustible),
  }), [existentes]); // eslint-disable-line react-hooks/exhaustive-deps
  // Modelos de la marca elegida (todos si aún no hay marca): lo que se agregue queda para los próximos registros
  const modelos = useMemo(() => {
    const m = (p.marca || '').trim().toUpperCase();
    const lista = existentes.filter(x => !m || (x.marca || '').trim().toUpperCase() === m).map(x => (x.modelo || '').trim()).filter(Boolean);
    return opcionesUnicas(lista);
  }, [existentes, p.marca]);
  const { data: nombresWialon = [] } = useNombresWialon();

  const total = sumaTanques(p.tanque1, p.tanque2, p.tanque3);
  const cambiado = !placa || JSON.stringify(placa) !== JSON.stringify(p);

  async function guardar() {
    setIntento(true);
    if (Object.keys(errores).length) { haptic('warning'); return; }
    setGuardando(true);
    const final: Placa = { ...p, tipo: normalizarTipo(p.tipo), capacidadTanque: total || p.capacidadTanque,...(modo === 'crear' ? { placa: normalizePlate(p.placa) ?? p.placa } : {}) };
    try {
      if (modo === 'editar') {
        const metrica = metricas.data?.get(final.placa) ?? 'km';
        const r = await actualizarPlaca(final, metrica);
        toast(r.cambios ? `Placa ${final.placa} actualizada (${r.cambios} ${r.cambios === 1 ? 'cambio' : 'cambios'})` : 'No había cambios que guardar');
      } else {
        await crearPlaca(final);
        toast(`Placa ${final.placa} registrada`);
      }
      haptic('success');
      await qc.invalidateQueries({ queryKey: ['placas'] });
      onGuardada(final);
    } catch (err) {
      haptic('warning');
      toast(errorMessage(err), 'error');
    } finally {
      setGuardando(false);
    }
  }

  // Lista desplegable con búsqueda. Lo que se escribe y no existe se agrega (creable); las listas fijas no.
  // Vacío se permite: al quitar el valor (X) el campo queda en blanco.
  const campoLista = (c: Campo, label: string, lista: string[], opts: { creable?: boolean; placeholder?: string } = {}) => {
    const valores = [...new Set([...lista, ...(p[c] ? [String(p[c])] : [])])];
    const creable = opts.creable !== false;
    return (
      <Field label={label} error={error(c)}>
        {props => (
          <Combobox {...props} options={valores.map(v => ({ value: v, label: v }))} value={String(p[c] ?? '') || null}
            onChange={v => { set(c, (v ?? '') as never); tocar(c)(); }}
            placeholder={opts.placeholder ?? 'Elige o escribe…'}
            onCreate={creable ? (t => set(c, valorExistente(t, lista) as never)) : undefined} createLabel="Usar" />
        )}
      </Field>
    );
  };

  return (
    <>
    <Sheet
      open={open}
      onClose={onClose}
      title={modo === 'crear' ? 'Nueva placa' : `Editar ${placa?.placa ?? ''}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={guardando}>Cancelar</Button>
          <Button variant="primary" onClick={guardar} loading={guardando} disabled={!cambiado}>
            {modo === 'crear' ? 'Registrar placa' : 'Guardar cambios'}
          </Button>
        </>
      }
    >
      <div className="placa-form">
        {/* La placa se dibuja mientras se escribe */}
        <motion.div className="placa-form__preview" layout transition={spring}>
          <LicensePlate plate={modo === 'crear' ? (normalizePlate(p.placa) ?? p.placa) : p.placa} size="xl" />
          <AnimatePresence initial={false}>
            {(p.marca || p.modelo) && (
              <motion.span className="placa-form__preview-texto" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring}>
                {[p.marca, p.modelo].filter(Boolean).join(' ')}
              </motion.span>
            )}
          </AnimatePresence>
        </motion.div>

        <section className="form-section">
          <h3 className="form-section__title">Identificación</h3>
          <div className="form-grid">
            <Field label="Placa" error={error('placa')} hint={modo === 'editar' ? 'La placa no se puede cambiar.' : undefined} wide>
              {props => (
                <div style={{ display: 'flex', gap: 'var(--s-2)', alignItems: 'center' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <TextInput {...props} {...texto('placa', formatPlateInput)}
                      disabled={modo === 'editar'} placeholder="ABC-123" className="plate-input" autoComplete="off"
                      autoCapitalize="characters" spellCheck={false} autoFocus={modo === 'crear'}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); consultarPlaca(); } }} />
                  </div>
                  <Button variant="secondary" icon={<Search size={16} />} aria-label="Buscar ficha técnica" title="Buscar Ficha Técnica"
                    loading={consultandoPlaca} onClick={consultarPlaca}>{''}</Button>
                  <label style={{ display: 'contents' }}>
                    <input type="file" accept="image/png,image/jpeg,image/webp" hidden onChange={leerCaptura} />
                    <Button variant="secondary" icon={<ScanText size={16} />} aria-label="Leer captura de SUNARP" title="Leer captura de SUNARP"
                      loading={leyendo} onClick={e => (e.currentTarget.previousElementSibling as HTMLInputElement | null)?.click()}>{''}</Button>
                  </label>
                </div>
              )}
            </Field>
            <Field label="Cliente" wide error={errores.cliente ?? null}>
              {props => (
                <div style={{ display: 'flex', gap: 'var(--s-2)', alignItems: 'center' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Combobox {...props} options={p.cliente && !clientes.some(c => c.value === p.cliente) ? [{ value: p.cliente, label: p.cliente, description: undefined }, ...clientes] : clientes} value={p.cliente || null} placeholder="Busca o escribe el cliente"
                      onChange={v => {
                        const ruc = clientes.find(c => c.value === v)?.description;
                        setP(x => ({ ...x, cliente: v ?? '', ruc: ruc && !x.ruc ? ruc : x.ruc }));
                      }}
                      onCreate={t => set('cliente', t.trim().toUpperCase())} createLabel="Usar" />
                  </div>
                  <Button variant="secondary" icon={<Plus size={16} />} aria-label="Nuevo cliente" title="Nuevo Cliente" onClick={() => setNuevoCliente(true)}>{''}</Button>
                </div>
              )}
            </Field>
            <Field label="RUC o DNI" error={error('ruc')}>
              {props => <TextInput {...props} {...texto('ruc', v => v.replace(/\D/g, '').slice(0, 11))} inputMode="numeric" />}
            </Field>
            <Field label="Año" error={error('anio')}>
              {props => <TextInput {...props} {...texto('anio', v => v.replace(/\D/g, '').slice(0, 4))} inputMode="numeric" placeholder="2024" />}
            </Field>
          </div>
        </section>

        <section className="form-section">
          <h3 className="form-section__title">Vehículo</h3>
          <div className="form-grid">
            <Field label="Tipo" error={error('tipo')}>
              {props => <Combobox {...props} options={tipos} value={p.tipo || null} onChange={v => { set('tipo', v ?? ''); tocar('tipo')(); }}
                placeholder="Tracto, Carreta…" onCreate={t => set('tipo', t.trim())} createLabel="Usar" />}
            </Field>
            {campoLista('subTipo', 'Sub tipo', sugerencias.subTipo)}
            <Field label="Marca">
              {props => <Combobox {...props} options={p.marca && !marcas.some(m => m.value === p.marca) ? [{ value: p.marca, label: p.marca }, ...marcas] : marcas} value={p.marca || null} onChange={v => set('marca', v ?? '')}
                placeholder="Busca la marca" onCreate={t => set('marca', t.trim().toUpperCase())} createLabel="Usar" />}
            </Field>
            {campoLista('modelo', 'Modelo', modelos, { placeholder: p.marca ? `Modelos de ${p.marca}` : 'Elige o escribe el modelo' })}
            {campoLista('color', 'Color', sugerencias.color)}
            {campoLista('configuracion', 'Configuración', sugerencias.configuracion)}
          </div>
        </section>

        <section className="form-section">
          <h3 className="form-section__title">Técnico</h3>
          <div className="form-grid">
            {campoLista('modeloMotor', 'Modelo de motor', sugerencias.modeloMotor)}
            <Field label="N.º de motor">{props => <TextInput {...props} {...texto('nroMotor')} className="input--mono" />}</Field>
            <Field label="N.º de caja">{props => <TextInput {...props} {...texto('nroCaja')} className="input--mono" />}</Field>
            <Field label="N.º de corona">{props => <TextInput {...props} {...texto('nroCorona')} className="input--mono" />}</Field>
            <Field label="VIN" wide>{props => <TextInput {...props} {...texto('vin', v => v.toUpperCase())} className="input--mono" />}</Field>
            <Field label="Llantas">{props => <TextInput {...props} {...texto('llantas')} inputMode="numeric" />}</Field>
          </div>
          <details style={{ marginTop: 'var(--s-3)' }}>
            <summary className="t-footnote c-secondary" style={{ cursor: 'pointer' }}>TUC y autorización para guías de remisión (opcional)</summary>
            <div className="form-grid" style={{ marginTop: 'var(--s-3)' }}>
              <Field label="TUC / CHV">{props => <TextInput {...props} {...texto('tuc', v => v.toUpperCase())} className="input--mono" />}</Field>
              <Field label="Autorización especial">{props => <TextInput {...props} {...texto('autorizacionMtc')} className="input--mono" />}</Field>
            </div>
          </details>
        </section>

        <section className="form-section">
          <h3 className="form-section__title">Capacidad</h3>
          <div className="form-grid">
            {campoLista('combustible', 'Combustible', [...COMBUSTIBLES, ...sugerencias.combustible], { creable: false })}
            <div className="placa-form__total" aria-live="polite">
              <span className="placa-form__total-label">Capacidad total</span>
              <motion.span key={total || p.capacidadTanque} className="placa-form__total-valor t-numeric" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={spring}>
                {total || p.capacidadTanque || '—'}
              </motion.span>
            </div>
            {(['tanque1', 'tanque2', 'tanque3'] as const).map((c, i) => (
              <Field key={c} label={`Tanque ${i + 1}`} error={error(c)}>
                {props => <TextInput {...props} {...texto(c, v => v.replace(/[^\d.,]/g, ''))} inputMode="decimal" />}
              </Field>
            ))}
            <Field label="Carga útil" error={error('cargaUtil')}>{props => <TextInput {...props} {...texto('cargaUtil', v => v.replace(/[^\d.,]/g, ''))} inputMode="decimal" />}</Field>
            <Field label="Peso neto" error={error('pesoNeto')}>{props => <TextInput {...props} {...texto('pesoNeto', v => v.replace(/[^\d.,]/g, ''))} inputMode="decimal" />}</Field>
            <Field label="Peso bruto" error={error('pesoBruto')}>{props => <TextInput {...props} {...texto('pesoBruto', v => v.replace(/[^\d.,]/g, ''))} inputMode="decimal" />}</Field>
            <Field label="Tara" error={error('tara')}>{props => <TextInput {...props} {...texto('tara', v => v.replace(/[^\d.,]/g, ''))} inputMode="decimal" />}</Field>
          </div>
        </section>

        <section className="form-section">
          <h3 className="form-section__title">Operación</h3>
          <div className="form-grid">
            <div className="field field--wide">
              <span className="field__label">Estado</span>
              <SegmentedControl block label="Estado" value={p.estado === 'Activa' ? 'Activa' : 'Inactiva'} onChange={v => set('estado', v)}
                options={[{ value: 'Activa', label: 'Activa' }, { value: 'Inactiva', label: 'Inactiva' }]} />
            </div>
            <div className="field field--wide">
              <span className="field__label">Clase</span>
              <SegmentedControl block label="Clase" value={p.motora ? 'motora' : 'no'} onChange={v => set('motora', v === 'motora')}
                options={[{ value: 'motora', label: 'Motora' }, { value: 'no', label: 'No motora' }]} />
            </div>
            {campoLista('uts', 'UTS', [...UTS_OPCIONES], { creable: false, placeholder: 'Local, nacional o vacío' })}
            {campoLista('wialon', 'Nombre en Wialon (GPS)', nombresWialon, { creable: false, placeholder: 'Búsqueda automática' })}
          </div>
          <div className="list">
            <SwitchRow title="En uso" subtitle="La unidad está operando en la flota" checked={p.enUso} onChange={v => set('enUso', v)} />
          </div>
        </section>
      </div>
    </Sheet>
    <NuevoClienteSheet open={nuevoCliente} onClose={() => setNuevoCliente(false)}
      onAgregar={c => { setP(x => ({ ...x, cliente: c.nombre, ruc: c.ruc || x.ruc })); setNuevoCliente(false); }} />
    </>
  );
}

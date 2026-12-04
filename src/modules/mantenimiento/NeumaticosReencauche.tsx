// Orden de servicio de reencauche: generar la orden de compra con las llantas "Enviar para reforma" y despacharlas a la reformadora.
//   POST /almacen/entradas/generar-oc-reencauche   { codigos, proveedor_nombre, bandas: { codigo: banda }, precios: { 'medida|banda': precio }, condicion_pago }
//   GET  /neumaticos/ordenes-reencauche            órdenes abiertas
//   POST /neumaticos/despachar-reformadora         { oc_id, guia }
// La orden sigue su aprobación normal; solo una orden aprobada se puede despachar. Las llantas vuelven al recepcionar la orden.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Paperclip, X } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../core/api/client';
import { haptic } from '../../core/lib/haptics';
import { formatDolares, formatSoles } from '../../core/lib/format';
import { Button, PageLoader } from '../../core/ui/Button';
import { Notice } from '../../core/ui/Display';
import { Field, SelectInput, TextInput } from '../../core/ui/Field';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { Sheet } from '../../core/ui/Sheet';
import { useToast } from '../../core/ui/Toast';
import { useDetraccionTipos, useProveedores, useTipoCambioSunat } from '../almacen/api';
import { SelectorReformadora } from './ntl-reformadora';
import { CampoGuiaGre } from './ntl-guia-gre';
import './NeumaticosReencauche.css';

const num = (s: string) => {
  const n = parseFloat(s.replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
};

interface LlantaOrden { codigo: string; medida: string | null }

/** Bandas frecuentes (solo sugerencias: se puede escribir otra) */
const BANDAS_SUGERIDAS = ['PBD61 240', 'PBD61 250', 'PBA60 225', 'PBA60 250', 'VT510 250'];
const normBanda = (s: string) => s.replace(/\s+/g, ' ').trim().toUpperCase();

/** Genera la orden de compra de reencauche: una línea de servicio por medida y banda, con su precio por llanta */
export function GenerarOrdenReencaucheSheet({ open, onClose, llantas, onHecho, reformadora }: {
  open: boolean; onClose: () => void; llantas: LlantaOrden[]; onHecho: () => void;
  /** Aptas de una evaluación: la orden va con la reformadora que las evaluó (ya están allá) */
  reformadora?: { id: string | null; nombre: string } | null;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const proveedores = useProveedores();
  const [proveedorId, setProveedorId] = useState<string | null>(null);
  const [precios, setPrecios] = useState<Record<string, string>>({});
  const [bandas, setBandas] = useState<Record<string, string>>({});
  const [condicion, setCondicion] = useState<'contado' | 'credito'>('credito');
  const [dias, setDias] = useState('30');
  const [obs, setObs] = useState('');
  const [moneda, setMoneda] = useState<'PEN' | 'USD'>('PEN');
  const [tc, setTc] = useState('');
  const [igv, setIgv] = useState<'sin_igv' | 'incluido' | 'mas_igv'>('sin_igv');
  const [cotizacion, setCotizacion] = useState('');
  // PDF o foto de la cotización: se sube a la orden recién generada (Gerencia la ve al aprobar)
  const [archivo, setArchivo] = useState<File | null>(null);
  const inputArchivo = useRef<HTMLInputElement>(null);
  const [detCodigo, setDetCodigo] = useState('');
  const [detPct, setDetPct] = useState('');
  const [detTc, setDetTc] = useState('');
  const [detFecha, setDetFecha] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tipos = useDetraccionTipos();
  const sunat = useTipoCambioSunat(open && moneda === 'USD' && !detFecha);
  const sunatDet = useTipoCambioSunat(open && moneda === 'USD' && !!detFecha, detFecha || undefined);

  useEffect(() => {
    if (!open) return;
    setProveedorId(null); setPrecios({}); setBandas({}); setCondicion('credito'); setDias('30'); setObs(''); setError(null);
    setMoneda('PEN'); setTc(''); setIgv('sin_igv'); setCotizacion(''); setArchivo(null); setDetCodigo(''); setDetPct(''); setDetTc(''); setDetFecha('');
  }, [open]);

  // Escape, el fondo o arrastrar la hoja no borran lo escrito sin preguntar
  const escrito = Object.values(precios).some(v => v.trim() !== '') || !!obs.trim() || !!cotizacion.trim() || !!archivo || !!detCodigo;
  function cerrar() {
    if (enviando) return;
    if (escrito && !window.confirm('Se perderá lo escrito en la orden. ¿Cerrar de todas formas?')) return;
    onClose();
  }

  // Con aptas de una evaluación, la reformadora viene elegida (por id o, si no, por nombre)
  useEffect(() => {
    if (!open || !reformadora) return;
    const lista = proveedores.data ?? [];
    const p = lista.find(x => reformadora.id != null && String(x.id) === String(reformadora.id))
      ?? lista.find(x => x.nombre.trim().toUpperCase() === reformadora.nombre.trim().toUpperCase());
    if (p) setProveedorId(String(p.id));
  }, [open, reformadora, proveedores.data]);

  // El reencauche es un servicio de neumáticos: la detracción sugerida es la del tipo 020 (12 %), editable
  function elegirDetraccion(codigo: string) {
    setDetCodigo(codigo);
    const t = (tipos.data ?? []).find(x => x.codigo === codigo);
    setDetPct(t ? String(t.porcentaje) : '');
  }

  // Cada medida + banda es una línea de la orden, con su precio; las llantas quedan enlazadas a su línea
  const lineas = useMemo(() => {
    const m = new Map<string, { clave: string; medida: string; banda: string; codigos: string[] }>();
    for (const l of llantas) {
      const medida = l.medida?.trim() || 'SIN MEDIDA';
      const banda = normBanda(bandas[l.codigo] ?? '');
      if (!banda) continue;
      const clave = `${medida}|${banda}`;
      if (!m.has(clave)) m.set(clave, { clave, medida, banda, codigos: [] });
      m.get(clave)!.codigos.push(l.codigo);
    }
    return [...m.values()].sort((a, b) => a.clave.localeCompare(b.clave, 'es'));
  }, [llantas, bandas]);
  const sinBanda = llantas.filter(l => !normBanda(bandas[l.codigo] ?? ''));
  const base = lineas.reduce((s, L) => s + L.codigos.length * (num(precios[L.clave] ?? '') || 0), 0);
  // Los importes de la orden siempre llevan IGV: «+ IGV» suma el 18 %
  const factor = igv === 'mas_igv' ? 1.18 : 1;
  const total = Math.round(base * factor * 100) / 100;
  const igvMonto = igv === 'sin_igv' ? 0 : igv === 'mas_igv' ? Math.round((total - base) * 100) / 100 : Math.round((total - total / 1.18) * 100) / 100;
  const usd = moneda === 'USD';
  const money = (n: number) => (usd ? formatDolares(n) : formatSoles(n));
  const tcNum = num(tc);
  const detTcNum = num(detTc) || (detFecha ? sunatDet.data?.venta : sunat.data?.venta) || tcNum;
  const detPctNum = num(detPct);
  const detTipo = (tipos.data ?? []).find(x => x.codigo === detCodigo) ?? null;
  const detBaseSoles = usd ? total * (Number.isFinite(detTcNum) ? detTcNum : 0) : total;
  const detAplica = !!detTipo && detPctNum > 0 && detBaseSoles > (detTipo.monto_minimo ?? 0);
  const detMonto = detAplica ? Math.round(detBaseSoles * detPctNum / 100) : 0;
  const proveedor = (proveedores.data ?? []).find(p => String(p.id) === proveedorId) ?? null;

  async function generar() {
    if (!proveedor) { setError('Elige la reformadora (proveedor).'); return; }
    if (sinBanda.length) { setError(`Escribe la banda de ${sinBanda.map(l => l.codigo).join(', ')} (la de la cotización).`); return; }
    const precioPorLinea: Record<string, number> = {};
    for (const L of lineas) {
      const v = num(precios[L.clave] ?? '');
      if (!Number.isFinite(v) || v < 0) { setError(`Escribe el precio por llanta de ${L.medida} con banda ${L.banda}.`); return; }
      precioPorLinea[L.clave] = v;
    }
    if (usd && !(tcNum > 0)) { setError('Escribe el tipo de cambio de la orden en dólares.'); return; }
    if (detCodigo && !(detPctNum > 0)) { setError('Escribe el porcentaje de la detracción.'); return; }
    if (detCodigo && usd && !(detTcNum > 0)) { setError('Escribe el tipo de cambio de la detracción.'); return; }
    setEnviando(true); setError(null);
    try {
      const r = await api<{ ok?: boolean; id?: string; error?: string }>('/almacen/entradas/generar-oc-reencauche', {
        method: 'POST',
        body: {
          codigos: llantas.map(l => l.codigo), proveedor_nombre: proveedor.nombre, proveedor_id: proveedor.id, proveedor_ruc: proveedor.ruc,
          precios: precioPorLinea, bandas: Object.fromEntries(llantas.map(l => [l.codigo, normBanda(bandas[l.codigo] ?? '')])), condicion_pago: condicion === 'credito' ? 'Crédito' : 'Al contado', dias_credito: condicion === 'credito' ? Number(dias) || 30 : 0,
          observaciones: obs.trim(), moneda, tipo_cambio: usd ? tcNum : undefined, tipo_igv: igv, documento_referencia: cotizacion.trim(),
          ...(detCodigo ? { detraccion_codigo: detCodigo, detraccion_pct: detPctNum, detraccion_tc: usd ? detTcNum : undefined } : {}),
        },
      });
      if (r.ok === false) throw new Error(r.error ?? 'No se pudo generar la orden');
      haptic('success');
      let sinArchivo = false;
      if (archivo && r.id) {
        try {
          const fd = new FormData();
          fd.append('archivo', archivo);
          await api(`/almacen/entradas/${encodeURIComponent(r.id)}/archivo/cotizacion`, { method: 'POST', body: fd });
        } catch { sinArchivo = true; }
      }
      toast(sinArchivo
        ? `Orden ${r.id} generada, pero no se pudo adjuntar la cotización: súbela desde el detalle de la orden en Almacén`
        : `Orden ${r.id ?? ''} generada: queda pendiente de aprobación`, sinArchivo ? 'error' : undefined);
      await qc.invalidateQueries({ queryKey: ['mant', 'neumaticos'] });
      await qc.invalidateQueries({ queryKey: ['almacen'] });
      onHecho();
    } catch (err) {
      setError(errorMessage(err)); haptic('warning');
    } finally {
      setEnviando(false);
    }
  }

  return (
    <Sheet open={open} onClose={cerrar} title="Generar orden de reencauche"
      footer={
        <>
          <Button variant="secondary" onClick={cerrar} disabled={enviando}>Cancelar</Button>
          <Button variant="primary" onClick={generar} loading={enviando} disabled={!proveedor}>Generar orden</Button>
        </>
      }>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s-4)' }}>
        {error && <Notice tone="error">{error}</Notice>}
        <p className="t-callout c-secondary" style={{ margin: 0 }}>
          {llantas.length} {llantas.length === 1 ? 'llanta' : 'llantas'} en una orden de compra del servicio de reencauche: una línea por medida y banda,
          con cada llanta enlazada a su línea.{' '}
          {reformadora
            ? 'Las llantas ya están en la reformadora (aptas en la evaluación): no se vuelven a despachar. La orden pasa por la aprobación normal de Gerencia y vuelven al recepcionarla.'
            : 'La orden pasa por la aprobación normal de Gerencia; después se despachan a la reformadora.'}
        </p>
        <SelectorReformadora label="Reformadora (proveedor)" value={proveedorId} onChange={setProveedorId} disabled={!!reformadora && !!proveedorId} />
        <Field label="Moneda de la cotización">
          {() => (
            <SegmentedControl<'PEN' | 'USD'> label="Moneda" value={moneda} onChange={setMoneda} block
              options={[{ value: 'PEN', label: 'Soles' }, { value: 'USD', label: 'Dólares' }]} />
          )}
        </Field>
        {usd && (
          <Field label="Tipo de cambio de la orden">
            {p => <TextInput {...p} inputMode="decimal" placeholder="Ej. 3.40" value={tc} onChange={e => setTc(e.target.value)} />}
          </Field>
        )}
        <Field label="IGV del precio">
          {() => (
            <SegmentedControl<'sin_igv' | 'incluido' | 'mas_igv'> label="IGV" value={igv} onChange={setIgv} block
              options={[{ value: 'sin_igv', label: 'Sin IGV' }, { value: 'incluido', label: 'IGV incluido' }, { value: 'mas_igv', label: '+ IGV 18 %' }]} />
          )}
        </Field>
        <Field label="N° de cotización (opcional)">
          {p => <TextInput {...p} value={cotizacion} placeholder="Ej. NP/CL-01-540_2026" onChange={e => setCotizacion(e.target.value)} />}
        </Field>
        <input ref={inputArchivo} type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/*" hidden
          onChange={e => { const f = e.target.files?.[0]; if (f) setArchivo(f); e.target.value = ''; }} />
        <div className="gor-archivo">
          <Paperclip size={16} aria-hidden />
          <span className="gor-archivo__txt">
            <strong>{archivo ? archivo.name : 'Cotización de la reformadora'}</strong>
            <small className="c-secondary">{archivo ? 'Se adjunta a la orden al generarla' : 'PDF o foto: Gerencia la ve al aprobar'}</small>
          </span>
          <Button size="sm" variant="secondary" onClick={() => inputArchivo.current?.click()} disabled={enviando}>{archivo ? 'Cambiar' : 'Adjuntar'}</Button>
          {archivo && <button type="button" className="gor-archivo__quitar" aria-label="Quitar la cotización" onClick={() => setArchivo(null)}><X size={16} /></button>}
        </div>
        <div className="gor-bloque">
          <div className="gor-bloque__cab">
            <span className="gor-bloque__titulo">Banda de cada llanta</span>
            <span className="c-secondary t-footnote">La que dice la cotización</span>
          </div>
          <datalist id="gor-bandas">{BANDAS_SUGERIDAS.map(b => <option key={b} value={b} />)}</datalist>
          <ul className="gor-llantas">
            {llantas.map(l => (
              <li key={l.codigo} className="gor-llanta">
                <span className="nla-codigo">{l.codigo}</span>
                <span className="gor-llanta__medida c-secondary">{l.medida ?? 'Sin medida'}</span>
                <TextInput aria-label={`Banda de ${l.codigo}`} list="gor-bandas" placeholder="Ej. PBD61 240" maxLength={40}
                  value={bandas[l.codigo] ?? ''} onChange={e => setBandas(x => ({ ...x, [l.codigo]: e.target.value }))} />
              </li>
            ))}
          </ul>
          {llantas.length > 1 && (bandas[llantas[0].codigo] ?? '').trim() && sinBanda.length > 0 && (
            <Button variant="plain" size="sm" onClick={() => setBandas(x => ({ ...Object.fromEntries(llantas.map(l => [l.codigo, (x[l.codigo] ?? '').trim() ? x[l.codigo] : x[llantas[0].codigo]])) }))}>
              Poner {normBanda(bandas[llantas[0].codigo] ?? '')} a las {sinBanda.length} sin banda
            </Button>
          )}
        </div>
        {lineas.length > 0 && (
          <div className="gor-bloque">
            <div className="gor-bloque__cab">
              <span className="gor-bloque__titulo">Líneas de la orden</span>
              <span className="c-secondary t-footnote">Precio por llanta {igv === 'mas_igv' ? 'sin IGV' : igv === 'incluido' ? 'con IGV' : ''}</span>
            </div>
            {lineas.map(L => (
              <div key={L.clave} className="gor-linea">
                <div className="gor-linea__txt">
                  <span className="gor-linea__nombre">Reencauche {L.medida} · banda {L.banda}</span>
                  <span className="gor-linea__llantas">
                    {L.codigos.length} {L.codigos.length === 1 ? 'llanta' : 'llantas'}: {L.codigos.join(', ')}
                  </span>
                </div>
                <TextInput aria-label={`Precio por llanta de ${L.medida} banda ${L.banda}`} inputMode="decimal" placeholder="0.00" className="gor-linea__precio"
                  value={precios[L.clave] ?? ''} onChange={e => setPrecios(x => ({ ...x, [L.clave]: e.target.value }))} />
                <span className="gor-linea__importe t-numeric">{money(Math.round(L.codigos.length * (num(precios[L.clave] ?? '') || 0) * factor * 100) / 100)}</span>
              </div>
            ))}
          </div>
        )}
        <Field label="Condición de pago">
          {() => (
            <SegmentedControl<'contado' | 'credito'> label="Condición de pago" value={condicion} onChange={setCondicion} block
              options={[{ value: 'contado', label: 'Al contado' }, { value: 'credito', label: 'A crédito' }]} />
          )}
        </Field>
        {condicion === 'credito' && (
          <Field label="Días de crédito">
            {p => <TextInput {...p} inputMode="numeric" value={dias} onChange={e => setDias(e.target.value.replace(/\D/g, '').slice(0, 3))} />}
          </Field>
        )}
        <Field label="Observaciones">
          {p => <TextInput {...p} value={obs} placeholder="Opcional" onChange={e => setObs(e.target.value)} />}
        </Field>
        <Field label="Detracción (SPOT)">
          {p => (
            <SelectInput {...p} value={detCodigo} onChange={e => elegirDetraccion(e.target.value)}>
              <option value="">Sin detracción</option>
              {(tipos.data ?? []).map(t => <option key={t.codigo} value={t.codigo}>{t.codigo} · {t.descripcion} ({t.porcentaje} %)</option>)}
            </SelectInput>
          )}
        </Field>
        {detCodigo && (
          <div style={{ display: 'grid', gridTemplateColumns: usd ? '1fr 1fr 1fr' : '1fr', gap: 'var(--s-3)' }}>
            <Field label="% de detracción">
              {p => <TextInput {...p} inputMode="decimal" value={detPct} onChange={e => setDetPct(e.target.value)} />}
            </Field>
            {usd && (
              <Field label="Fecha de la factura">
                {p => <TextInput {...p} type="date" max={new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' })} value={detFecha} onChange={e => { setDetFecha(e.target.value); setDetTc(''); }} />}
              </Field>
            )}
            {usd && (
              <Field label="T.C. de la detracción">
                {p => <TextInput {...p} inputMode="decimal" placeholder={(detFecha ? sunatDet.data?.venta : sunat.data?.venta) ? String(detFecha ? sunatDet.data?.venta : sunat.data?.venta) : (tc || 'Ej. 3.4555')} value={detTc} onChange={e => setDetTc(e.target.value)} />}
              </Field>
            )}
          </div>
        )}
        <div className="t-numeric" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {igv !== 'sin_igv' && <div style={{ display: 'flex', justifyContent: 'space-between' }} className="c-secondary"><span>IGV 18 %</span><span>{money(igvMonto)}</span></div>}
          <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700 }}>
            <span>Total de la orden</span><span>{money(total)}</span>
          </div>
          {usd && tcNum > 0 && <div style={{ display: 'flex', justifyContent: 'space-between' }} className="c-secondary"><span>Equivale en soles</span><span>{formatSoles(Math.round(total * tcNum * 100) / 100)}</span></div>}
          {detCodigo && (detAplica
            ? <div style={{ display: 'flex', justifyContent: 'space-between' }} className="c-secondary"><span>Detracción {detPct} % (se deposita en soles)</span><span>{formatSoles(detMonto)}</span></div>
            : <div className="c-secondary">La detracción no aplica: el total no supera el monto mínimo del tipo.</div>)}
        </div>
      </div>
    </Sheet>
  );
}

interface OrdenReencauche {
  oc_id: string; proveedor: string; estado_oc: string; aprobada: boolean; pendientes: number; en_reformadora: number;
}

function useOrdenesReencauche(enabled: boolean) {
  return useQuery<OrdenReencauche[]>({
    queryKey: ['mant', 'neumaticos', 'ordenes-reencauche'],
    enabled,
    staleTime: 0,
    queryFn: async () => {
      const r = await api<{ ok?: boolean; error?: string; data?: OrdenReencauche[] }>('/neumaticos/ordenes-reencauche');
      if (r.ok === false) throw new Error(r.error ?? 'No se pudieron cargar las órdenes');
      return r.data ?? [];
    },
  });
}

/** Despacha a la reformadora las llantas pendientes de una orden aprobada, con la guía de remisión */
export function DespacharReformadoraSheet({ open, onClose, onHecho }: { open: boolean; onClose: () => void; onHecho: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const ordenes = useOrdenesReencauche(open);
  const proveedores = useProveedores();
  const [ocId, setOcId] = useState('');
  const [guia, setGuia] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (open) { setOcId(''); setGuia(''); setError(null); } }, [open]);

  const lista = ordenes.data ?? [];
  const listas = lista.filter(o => o.aprobada && o.pendientes > 0);
  const esperando = lista.filter(o => !o.aprobada && o.pendientes > 0);
  const elegida = listas.find(o => o.oc_id === ocId) ?? null;
  // RUC de la reformadora de la orden (por su nombre), para sugerir sus GRE
  const rucElegida = elegida ? (proveedores.data ?? []).find(x => x.nombre.trim().toUpperCase() === elegida.proveedor.trim().toUpperCase())?.ruc ?? null : null;

  async function despachar() {
    if (!elegida) { setError('Elige una orden aprobada.'); return; }
    if (!guia.trim()) { setError('Escribe el número de la guía de remisión.'); return; }
    setEnviando(true); setError(null);
    try {
      const r = await api<{ ok?: boolean; error?: string; data?: { despachadas: number } }>('/neumaticos/despachar-reformadora', {
        method: 'POST', body: { oc_id: elegida.oc_id, guia: guia.trim() },
      });
      if (r.ok === false) throw new Error(r.error ?? 'No se pudo despachar');
      haptic('success');
      toast(`${r.data?.despachadas ?? elegida.pendientes} llantas despachadas a la reformadora`);
      await qc.invalidateQueries({ queryKey: ['mant', 'neumaticos'] });
      onHecho();
    } catch (err) {
      setError(errorMessage(err)); haptic('warning');
    } finally {
      setEnviando(false);
    }
  }

  return (
    <Sheet open={open} onClose={() => !enviando && onClose()} title="Despachar a la reformadora"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={enviando}>Cancelar</Button>
          <Button variant="primary" onClick={despachar} loading={enviando} disabled={!elegida}>
            {elegida ? `Despachar ${elegida.pendientes} ${elegida.pendientes === 1 ? 'llanta' : 'llantas'}` : 'Despachar'}
          </Button>
        </>
      }>
      {ordenes.isLoading ? <PageLoader /> : ordenes.isError ? <Notice tone="error">{errorMessage(ordenes.error)}</Notice> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s-4)' }}>
          {error && <Notice tone="error">{error}</Notice>}
          <p className="t-callout c-secondary" style={{ margin: 0 }}>
            Solo se despachan las llantas de una orden de reencauche ya aprobada. Al despacharlas pasan a «En la reformadora»
            y vuelven al recepcionar la orden en Almacén &gt; Recepción de compras.
          </p>
          {listas.length === 0 ? (
            <Notice tone="neutral">No hay órdenes aprobadas con llantas pendientes de despacho.</Notice>
          ) : (
            <Field label="Orden de reencauche">
              {p => (
                <SelectInput {...p} value={ocId} onChange={e => setOcId(e.target.value)}>
                  <option value="">Elige una orden…</option>
                  {listas.map(o => <option key={o.oc_id} value={o.oc_id}>{o.oc_id} · {o.proveedor} · {o.pendientes} {o.pendientes === 1 ? 'llanta' : 'llantas'}</option>)}
                </SelectInput>
              )}
            </Field>
          )}
          <CampoGuiaGre value={guia} onChange={setGuia} ruc={rucElegida} nombre={elegida?.proveedor} />
          {esperando.length > 0 && (
            <p className="t-callout c-secondary" style={{ margin: 0 }}>
              Esperando aprobación: {esperando.map(o => `${o.oc_id} (${o.pendientes})`).join(', ')}.
            </p>
          )}
        </div>
      )}
    </Sheet>
  );
}

// Evaluación de reencauche antes de la orden: la reformadora revisa la carcasa y solo cotiza las que sirven.
//   POST /neumaticos/despachar-evaluacion  { codigos, proveedor_id, proveedor_nombre, guia, observacion }
//   POST /neumaticos/resultado-evaluacion  { resultados: [{ codigo, resultado: 'apta' | 'no_apta', motivo }] }
// Las aptas esperan su orden (Generar orden de reencauche, con la misma reformadora); las no aptas pasan a Esperando descarte.
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../core/api/client';
import { haptic } from '../../core/lib/haptics';
import { Button } from '../../core/ui/Button';
import { Combobox } from '../../core/ui/Combobox';
import { Notice } from '../../core/ui/Display';
import { Field, TextInput } from '../../core/ui/Field';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { Sheet } from '../../core/ui/Sheet';
import { useProveedores } from '../almacen/api';

interface LlantaEval { codigo: string; medida: string | null }

const invalidar = (qc: ReturnType<typeof useQueryClient>) => Promise.all([
  qc.invalidateQueries({ queryKey: ['mant', 'neumaticos'] }),
  qc.invalidateQueries({ queryKey: ['mant', 'neumaticos-tablero'] }),
]);

/** Despacha a la reformadora, con guía y sin orden, las llantas del Retén marcadas para reforma */
export function DespacharEvaluacionSheet({ open, onClose, llantas, onHecho }: {
  open: boolean; onClose: () => void; llantas: LlantaEval[]; onHecho: (mensaje: string) => void;
}) {
  const qc = useQueryClient();
  const proveedores = useProveedores();
  const [proveedorId, setProveedorId] = useState<string | null>(null);
  const [guia, setGuia] = useState('');
  const [obs, setObs] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { if (open) { setProveedorId(null); setGuia(''); setObs(''); setError(null); } }, [open]);
  const proveedor = (proveedores.data ?? []).find(p => String(p.id) === proveedorId) ?? null;

  async function despachar() {
    if (!proveedor) { setError('Elige la reformadora.'); return; }
    if (!guia.trim()) { setError('Escribe el número de la guía de remisión.'); return; }
    setEnviando(true); setError(null);
    try {
      const r = await api<{ ok?: boolean; error?: string; data?: { despachadas: number } }>('/neumaticos/despachar-evaluacion', {
        method: 'POST',
        body: { codigos: llantas.map(l => l.codigo), proveedor_id: proveedor.id, proveedor_nombre: proveedor.nombre, guia: guia.trim(), observacion: obs.trim() || undefined },
      });
      if (r.ok === false) throw new Error(r.error ?? 'No se pudo despachar');
      haptic('success');
      await invalidar(qc);
      const n = r.data?.despachadas ?? llantas.length;
      onHecho(`${n} ${n === 1 ? 'llanta enviada' : 'llantas enviadas'} a evaluación en ${proveedor.nombre}`);
    } catch (err) {
      setError(errorMessage(err)); haptic('warning');
    } finally {
      setEnviando(false);
    }
  }

  return (
    <Sheet open={open} onClose={() => !enviando && onClose()} title="Despachar a evaluación"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={enviando}>Cancelar</Button>
          <Button variant="primary" onClick={despachar} loading={enviando} disabled={!proveedor || !guia.trim()}>
            Despachar {llantas.length} {llantas.length === 1 ? 'llanta' : 'llantas'}
          </Button>
        </>
      }>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s-4)' }}>
        {error && <Notice tone="error">{error}</Notice>}
        <p className="t-callout c-secondary" style={{ margin: 0 }}>
          Salen del Retén con la guía y sin orden de compra. La reformadora revisa cada carcasa y dice cuáles son aptas;
          la orden se genera después, solo por las aptas.
        </p>
        <div className="nla-codigos" aria-label="Llantas a despachar">
          {llantas.map(l => <span key={l.codigo} className="nla-codigo">{l.codigo}</span>)}
        </div>
        <Field label="Reformadora">
          {p => (
            <Combobox {...p} loading={proveedores.isLoading} value={proveedorId} onChange={setProveedorId} placeholder="Busca la reformadora"
              options={(proveedores.data ?? []).map(x => ({ value: String(x.id), label: x.nombre, description: x.ruc ?? undefined }))} />
          )}
        </Field>
        <Field label="Guía de remisión">
          {p => <TextInput {...p} value={guia} maxLength={100} placeholder="Ej: T001-00045" onChange={e => setGuia(e.target.value)} />}
        </Field>
        <Field label="Observación (opcional)">
          {p => <TextInput {...p} value={obs} maxLength={200} onChange={e => setObs(e.target.value)} />}
        </Field>
      </div>
    </Sheet>
  );
}

type Resultado = 'apta' | 'no_apta';

/** Registra lo que respondió la reformadora: cada llanta apta o no apta (con motivo) */
export function ResultadoEvaluacionSheet({ open, onClose, llantas, onHecho }: {
  open: boolean; onClose: () => void; llantas: (LlantaEval & { proveedor: string | null })[]; onHecho: (mensaje: string) => void;
}) {
  const qc = useQueryClient();
  const [res, setRes] = useState<Record<string, { resultado: Resultado; motivo: string }>>({});
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setRes(Object.fromEntries(llantas.map(l => [l.codigo, { resultado: 'apta' as Resultado, motivo: '' }])));
    setError(null);
  // Al abrir: todas aptas por defecto; se marcan las que la reformadora rechazó
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const valores = llantas.map(l => res[l.codigo] ?? { resultado: 'apta' as Resultado, motivo: '' });
  const aptas = valores.filter(v => v.resultado === 'apta').length;
  const noAptas = valores.length - aptas;
  const poner = (codigo: string, cambio: Partial<{ resultado: Resultado; motivo: string }>) =>
    setRes(x => ({ ...x, [codigo]: { ...(x[codigo] ?? { resultado: 'apta', motivo: '' }), ...cambio } }));

  async function guardar() {
    const falta = llantas.find(l => (res[l.codigo]?.resultado === 'no_apta') && (res[l.codigo]?.motivo.trim().length ?? 0) < 3);
    if (falta) { setError(`Escribe por qué ${falta.codigo} no es apta.`); return; }
    setEnviando(true); setError(null);
    try {
      const r = await api<{ ok?: boolean; error?: string; data?: { aptas: number; no_aptas: number } }>('/neumaticos/resultado-evaluacion', {
        method: 'POST',
        body: { resultados: llantas.map(l => ({ codigo: l.codigo, resultado: res[l.codigo]?.resultado ?? 'apta', motivo: res[l.codigo]?.motivo.trim() || undefined })) },
      });
      if (r.ok === false) throw new Error(r.error ?? 'No se pudo guardar el resultado');
      haptic('success');
      await invalidar(qc);
      const a = r.data?.aptas ?? aptas;
      const na = r.data?.no_aptas ?? noAptas;
      onHecho([a && `${a} ${a === 1 ? 'apta' : 'aptas'}`, na && `${na} no ${na === 1 ? 'apta' : 'aptas'} (a descarte)`].filter(Boolean).join(' · '));
    } catch (err) {
      setError(errorMessage(err)); haptic('warning');
    } finally {
      setEnviando(false);
    }
  }

  return (
    <Sheet open={open} onClose={() => !enviando && onClose()} title="Resultado de la evaluación"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={enviando}>Cancelar</Button>
          <Button variant="primary" onClick={guardar} loading={enviando}>Guardar resultado</Button>
        </>
      }>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s-3)' }}>
        {error && <Notice tone="error">{error}</Notice>}
        <p className="t-callout c-secondary" style={{ margin: 0 }}>
          Marca las que la reformadora no aceptó. Las aptas esperan su orden de reencauche; las no aptas vuelven al Retén esperando descarte.
        </p>
        <ul className="nle-lista">
          {llantas.map(l => {
            const v = res[l.codigo] ?? { resultado: 'apta' as Resultado, motivo: '' };
            return (
              <li key={l.codigo} className={`nle-item${v.resultado === 'no_apta' ? ' is-no' : ''}`}>
                <div className="nle-item__cab">
                  <span className="nle-item__txt">
                    <span className="nla-codigo">{l.codigo}</span>
                    <span className="nle-item__sub">{[l.medida, l.proveedor].filter(Boolean).join(' · ')}</span>
                  </span>
                  <SegmentedControl<Resultado> label={`Resultado de ${l.codigo}`} value={v.resultado} onChange={x => poner(l.codigo, { resultado: x })}
                    options={[{ value: 'apta', label: 'Apta' }, { value: 'no_apta', label: 'No apta' }]} />
                </div>
                {v.resultado === 'no_apta' && (
                  <TextInput aria-label={`Motivo de ${l.codigo}`} value={v.motivo} maxLength={200} placeholder="Motivo: corte lateral, carcasa dañada…"
                    onChange={e => poner(l.codigo, { motivo: e.target.value })} />
                )}
              </li>
            );
          })}
        </ul>
        <p className="nl-conteo" style={{ margin: 0 }}>{aptas} {aptas === 1 ? 'apta' : 'aptas'} · {noAptas} no {noAptas === 1 ? 'apta' : 'aptas'}</p>
      </div>
    </Sheet>
  );
}

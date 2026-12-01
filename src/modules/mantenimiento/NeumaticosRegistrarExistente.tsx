import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../core/api/client';
import { Button } from '../../core/ui/Button';
import { Notice } from '../../core/ui/Display';
import { Field, TextInput } from '../../core/ui/Field';
import { useToast } from '../../core/ui/Toast';
import { CampoRemanente, type Grupo } from './NeumaticosAltaUnidad';

// Una posición de la unidad sin llanta registrada. Antes las inspecciones se llenaban con libertad y eso dejó unidades con menos
// llantas de las que llevan. Hay dos caminos: instalar una llanta disponible (almacén) o registrar la que ya estaba montada y nunca se cargó.
// POST /api/neumaticos/alta-unidad-nueva: crea la llanta ya montada en esa posición, con su código de fuego (y completa una provisional si existía).

/** Aviso general: se muestra mientras la unidad tenga posiciones sin llanta registrada */
export function AvisoPosicionesSinLlanta({ posiciones, puedeMover }: { posiciones: string[]; puedeMover: boolean }) {
  if (!posiciones.length) return null;
  return (
    <Notice tone="accent">
      <strong>{posiciones.length === 1 ? 'Hay 1 posición sin llanta registrada' : `Hay ${posiciones.length} posiciones sin llanta registrada`}: {posiciones.join(', ')}.</strong>{' '}
      Si la unidad lleva una llanta ahí, tienes dos caminos: <b>(1)</b> si es una llanta del almacén, instálala desde «Disponible para uso» (o «Ver otras del almacén»);
      <b> (2)</b> si ya estaba montada y nunca se cargó al sistema, toca la posición y regístrala con su marca, medida, modelo y remanente actual.
      Antes las inspecciones se llenaban con libertad y por eso faltaban llantas; ahora cada llanta debe quedar registrada para poder medirla y seguirla.
      {!puedeMover && ' No tienes permiso para registrar llantas: pídelo a quien administra los roles.'}
    </Notice>
  );
}

/** Formulario para registrar la llanta que ya estaba en una posición libre */
export function RegistrarLlantaExistente({ placa, posicion, km, onHecho, onCerrar }: {
  placa: string; posicion: string; km: number; onHecho: () => void; onCerrar: () => void;
}) {
  const toast = useToast();
  const qc = useQueryClient();
  const [g, setG] = useState<Grupo>({ uso: 'Existente', posiciones: posicion, marca: '', modelo: '', medida: '', remanente: '' });
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cambiar = (campo: keyof Grupo, v: string) => setG(x => ({ ...x, [campo]: v }));
  const rem = Number(g.remanente.replace(',', '.'));
  const completo = g.marca.trim() && g.medida.trim() && Number.isFinite(rem) && rem > 0 && rem <= 40;

  async function guardar() {
    setGuardando(true); setError(null);
    try {
      const r = await api<{ ok?: boolean; error?: string; data: { llantas: { posicion: string; codigo: string | null }[] } }>('/neumaticos/alta-unidad-nueva', {
        method: 'POST',
        body: { placa, km: Math.max(0, Math.trunc(km) || 0), generar_codigo: true, llantas: [{ posicion, marca: g.marca.trim(), modelo: g.modelo.trim(), medida: g.medida.trim(), remanente: rem }] },
      });
      if (r.ok === false) throw new Error(r.error ?? 'No se pudo registrar la llanta');
      const codigo = r.data.llantas[0]?.codigo;
      toast(`Llanta registrada en la posición ${posicion}${codigo ? ` · código ${codigo}` : ''}`, 'success');
      await qc.invalidateQueries({ queryKey: ['mant', 'neumaticos-tablero'] });
      await qc.invalidateQueries({ queryKey: ['mant', 'neumaticos'] });
      onHecho();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setGuardando(false);
    }
  }

  return (
    <section className="card" aria-label={`Registrar llanta en la posición ${posicion}`} style={{ display: 'grid', gap: 'var(--s-3)', padding: 'var(--s-4)' }}>
      <div>
        <h3 className="t-headline" style={{ margin: 0 }}>Posición {posicion} · {placa}</h3>
        <p className="t-footnote c-secondary" style={{ margin: '4px 0 0' }}>
          Esta posición no tiene llanta registrada. <b>Si es una llanta del almacén</b>, instálala desde «Disponible para uso».{' '}
          <b>Si la unidad ya la tenía montada y nunca se cargó al sistema</b>, regístrala aquí con los datos que ves en la llanta.
        </p>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      <Field label="Marca">{p => <TextInput {...p} value={g.marca} placeholder="MICHELIN" onChange={e => cambiar('marca', e.target.value)} />}</Field>
      <Field label="Medida">{p => <TextInput {...p} value={g.medida} placeholder="295/80R22.5" onChange={e => cambiar('medida', e.target.value)} />}</Field>
      <Field label="Modelo">{p => <TextInput {...p} value={g.modelo} placeholder="X WORKS Z" onChange={e => cambiar('modelo', e.target.value)} />}</Field>
      <CampoRemanente g={g} onCambiar={v => cambiar('remanente', v)} />
      <p className="t-footnote c-secondary" style={{ margin: 0 }}>
        El remanente es el que mide la llanta <b>hoy</b>. Queda registrada como montada en esta posición, sin costo de compra y con su código de fuego; desde ahí se mide en cada inspección.
      </p>
      <div style={{ display: 'flex', gap: 'var(--s-2)', justifyContent: 'flex-end' }}>
        <Button variant="secondary" onClick={onCerrar} disabled={guardando}>Cancelar</Button>
        <Button variant="primary" loading={guardando} disabled={!completo} onClick={() => { void guardar(); }}>Registrar en la posición {posicion}</Button>
      </div>
    </section>
  );
}

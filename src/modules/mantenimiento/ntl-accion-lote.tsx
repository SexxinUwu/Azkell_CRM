// Confirmación de una acción sobre varias llantas del listado (enviar a reforma, a descarte o desactivar).
// El servidor mueve una llanta por llamada, cada una en su transacción y con su fila en el kardex: aquí se recorren en orden
// y se informa cuáles no se pudieron mover y por qué.
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../core/api/client';
import { Button } from '../../core/ui/Button';
import { Notice } from '../../core/ui/Display';
import { Field, TextInput } from '../../core/ui/Field';
import { Sheet } from '../../core/ui/Sheet';

export interface AccionLote {
  titulo: string;
  /** Qué pasa con las llantas (una o dos frases) */
  texto: string;
  ruta: string;
  boton: string;
  peligro?: boolean;
  /** Motivo obligatorio (queda en el kardex de cada llanta) */
  pideMotivo?: boolean;
  hecho: (n: number) => string;
}

const MINIMO_MOTIVO = 5;

export function AccionLoteSheet({ accion, codigos, onClose, onHecho }: {
  accion: AccionLote | null; codigos: string[]; onClose: () => void; onHecho: (mensaje: string) => void;
}) {
  const [motivo, setMotivo] = useState('');
  const [errorMotivo, setErrorMotivo] = useState<string | null>(null);
  const [avance, setAvance] = useState<number | null>(null);
  const [fallas, setFallas] = useState<{ codigo: string; error: string }[]>([]);

  useEffect(() => { if (accion) { setMotivo(''); setErrorMotivo(null); setAvance(null); setFallas([]); } }, [accion]);

  const trabajando = avance !== null;

  async function ejecutar() {
    if (!accion) return;
    const obs = motivo.trim();
    if (accion.pideMotivo && obs.length < MINIMO_MOTIVO) { setErrorMotivo('Escribe el motivo (por ejemplo: banda rota, corte lateral)'); return; }
    setFallas([]);
    const errores: { codigo: string; error: string }[] = [];
    let ok = 0;
    for (let i = 0; i < codigos.length; i++) {
      setAvance(i);
      try {
        const r = await api<{ ok?: boolean; error?: string }>(accion.ruta, { method: 'POST', body: { codigo: codigos[i], observacion: obs || undefined } });
        if (r.ok === false) throw new Error(r.error ?? 'No se pudo mover');
        ok += 1;
      } catch (e) {
        errores.push({ codigo: codigos[i], error: errorMessage(e) });
      }
    }
    setAvance(null);
    if (ok > 0) onHecho(accion.hecho(ok));
    if (errores.length) setFallas(errores);
    else onClose();
  }

  return (
    <Sheet open={!!accion} onClose={() => { if (!trabajando) onClose(); }} title={accion?.titulo ?? ''}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={trabajando}>{fallas.length ? 'Cerrar' : 'Cancelar'}</Button>
          {!fallas.length && (
            <Button variant={accion?.peligro ? 'danger' : 'primary'} loading={trabajando} onClick={() => { void ejecutar(); }}>
              {trabajando ? `${(avance ?? 0) + 1} de ${codigos.length}…` : `${accion?.boton ?? ''} (${codigos.length})`}
            </Button>
          )}
        </>
      }>
      {accion && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s-3)' }}>
          <p className="nl-conteo" style={{ margin: 0 }}>{accion.texto}</p>
          <div className="nla-codigos" aria-label="Llantas elegidas">
            {codigos.map(c => <span key={c} className={`nla-codigo${fallas.some(f => f.codigo === c) ? ' is-falla' : ''}`}>{c}</span>)}
          </div>
          {!fallas.length && (
            <Field label={accion.pideMotivo ? 'Motivo' : 'Observación (opcional)'} error={errorMotivo ?? undefined}>
              {p => <TextInput {...p} value={motivo} maxLength={200} disabled={trabajando}
                placeholder={accion.pideMotivo ? 'Banda rota, corte lateral, sin reencauche posible…' : ''}
                onChange={e => { setMotivo(e.target.value); setErrorMotivo(null); }} />}
            </Field>
          )}
          {fallas.length > 0 && (
            <Notice tone="error">
              {fallas.length === 1 ? 'Una llanta no se pudo mover:' : `${fallas.length} llantas no se pudieron mover:`}
              <ul className="nla-fallas">{fallas.map(f => <li key={f.codigo}><b>{f.codigo}</b> · {f.error}</li>)}</ul>
            </Notice>
          )}
        </div>
      )}
    </Sheet>
  );
}

// Guía de remisión del despacho a la reformadora, enlazada con su GRE (tabla gre_guias de Operaciones).
// Sugiere las GRE recientes de esa reformadora y, si el número escrito coincide con una, la muestra enlazada
// con un acceso a su ficha (GET /neumaticos/guias-gre). Sin GRE registrada el número se guarda igual, como hasta ahora.
import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CircleCheck, ExternalLink } from 'lucide-react';
import { api } from '../../core/api/client';
import { useAuth } from '../../core/auth/AuthProvider';
import { Field, TextInput } from '../../core/ui/Field';

interface GuiaGre {
  id: number; origen: string; tipo: string; numero_completo: string; fecha: string | null;
  remitente_nombre: string | null; destinatario_nombre: string | null;
}

const normal = (s: string) => s.toUpperCase().replace(/\s+/g, '');
const fecha = (f: string | null) => (f ? f.split('-').reverse().join('/') : '');

async function traer(params: Record<string, string>): Promise<GuiaGre[]> {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
  return (await api<{ data?: GuiaGre[] }>(`/neumaticos/guias-gre?${qs}`)).data ?? [];
}

export function CampoGuiaGre({ value, onChange, ruc, nombre, disabled }: {
  value: string; onChange: (v: string) => void;
  /** RUC y razón social de la reformadora: sus GRE se sugieren primero */
  ruc?: string | null; nombre?: string | null; disabled?: boolean;
}) {
  const { can } = useAuth();
  // El número exacto se busca cuando se deja de escribir
  const [numero, setNumero] = useState('');
  useEffect(() => { const t = setTimeout(() => setNumero(normal(value)), 350); return () => clearTimeout(t); }, [value]);
  const sugeridas = useQuery({
    queryKey: ['mant', 'neumaticos', 'guias-gre', ruc ?? '', nombre ?? ''],
    queryFn: () => traer({ ruc: ruc ?? '', nombre: nombre ?? '' }),
    enabled: !!(ruc || nombre),
    staleTime: 60_000,
  });
  const exacta = useQuery({
    queryKey: ['mant', 'neumaticos', 'guias-gre', 'numero', numero],
    queryFn: () => traer({ numero }),
    enabled: numero.length >= 6,
    staleTime: 60_000,
  });
  const enlazada = (sugeridas.data ?? []).find(g => normal(g.numero_completo) === normal(value)) ?? exacta.data?.[0] ?? null;
  const opciones = (sugeridas.data ?? []).filter(g => normal(g.numero_completo) !== normal(value)).slice(0, 4);
  const verGuias = can('op_guias_remision.ver');

  return (
    <Field label="Guía de remisión" hint={enlazada ? undefined : 'Escribe el número o elige una GRE registrada de la reformadora.'}>
      {p => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <TextInput {...p} value={value} maxLength={100} placeholder="Ej: T001-00045" disabled={disabled}
            onChange={e => onChange(e.target.value)} />
          {enlazada && normal(value) !== '' && (
            <div className="t-footnote" style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--green-ink)' }}>
              <CircleCheck size={15} aria-hidden />
              <span>
                Enlazada con la GRE {enlazada.origen === 'EMITIDA' ? 'emitida' : 'recibida'} del {fecha(enlazada.fecha)}
                {enlazada.destinatario_nombre ? ` · para ${enlazada.destinatario_nombre}` : ''}
              </span>
              {verGuias && (
                <a href={`/app/operaciones/guias?abrir=${enlazada.id}`} target="_blank" rel="noreferrer"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 3, marginLeft: 'auto', whiteSpace: 'nowrap' }}>
                  Ver guía <ExternalLink size={13} aria-hidden />
                </a>
              )}
            </div>
          )}
          {!disabled && opciones.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }} aria-label="GRE de la reformadora">
              {opciones.map(g => (
                <button key={g.id} type="button" className="chip" onClick={() => onChange(g.numero_completo)}
                  title={`${g.origen === 'EMITIDA' ? 'Emitida' : 'Recibida'} el ${fecha(g.fecha)}`}>
                  {g.numero_completo} · {fecha(g.fecha)}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </Field>
  );
}

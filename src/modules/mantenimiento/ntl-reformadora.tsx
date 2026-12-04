// Selector de reformadora: ofrece primero los proveedores que ya trabajan el reencauche (GET /neumaticos/reformadoras);
// el resto de proveedores queda detrás de «Ver todos los proveedores» (para una reformadora nueva).
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../core/api/client';
import { Button } from '../../core/ui/Button';
import { Combobox } from '../../core/ui/Combobox';
import { Field } from '../../core/ui/Field';
import { useProveedores, type ProveedorInv } from '../almacen/api';

interface ReformadoraConocida { proveedor_id: string | null; nombre: string; usos: number }

function useReformadorasConocidas() {
  return useQuery<ReformadoraConocida[]>({
    queryKey: ['mant', 'neumaticos', 'reformadoras'],
    queryFn: async () => (await api<{ data?: ReformadoraConocida[] }>('/neumaticos/reformadoras')).data ?? [],
    staleTime: 300_000,
  });
}

const norm = (s: string) => s.trim().toUpperCase();

export function SelectorReformadora({ label = 'Reformadora', value, onChange, disabled }: {
  label?: string; value: string | null; onChange: (id: string | null) => void; disabled?: boolean;
}) {
  const proveedores = useProveedores();
  const conocidas = useReformadorasConocidas();
  const [verTodos, setVerTodos] = useState(false);

  const todos = proveedores.data ?? [];
  const lista = conocidas.data ?? [];
  const ids = new Set(lista.map(r => r.proveedor_id).filter(Boolean) as string[]);
  const nombres = new Set(lista.map(r => norm(r.nombre)));
  const esReformadora = (p: ProveedorInv) => ids.has(String(p.id)) || nombres.has(norm(p.nombre));
  const reformadoras = todos.filter(esReformadora);
  // Sin reformadoras conocidas (empresa nueva) se muestran todos; la elegida siempre está en la lista
  const filtrar = !verTodos && reformadoras.length > 0;
  const visibles = filtrar ? todos.filter(p => esReformadora(p) || String(p.id) === value) : todos;

  return (
    <Field label={label} hint={filtrar ? 'Solo las reformadoras con las que ya se trabajó.' : undefined}>
      {p => (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'stretch' }}>
          <Combobox {...p} loading={proveedores.isLoading || conocidas.isLoading} value={value} onChange={onChange} disabled={disabled}
            placeholder="Busca la reformadora"
            options={visibles.map(x => ({ value: String(x.id), label: x.nombre, description: x.ruc ?? undefined }))} />
          {reformadoras.length > 0 && !disabled && (
            <Button variant="plain" size="sm" style={{ alignSelf: 'flex-start' }} onClick={() => setVerTodos(v => !v)}>
              {verTodos ? 'Ver solo reformadoras' : 'Ver todos los proveedores'}
            </Button>
          )}
        </div>
      )}
    </Field>
  );
}

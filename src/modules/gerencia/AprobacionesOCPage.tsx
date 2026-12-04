// Gerencia › Aprobación de compras: solo las órdenes por aprobar (pendientes y devueltas), en la bandeja de decisión.
// Celular: lista y hoja que sube; tablet y computadora: lista y orden lado a lado (BandejaAprobacionMovil).
import '../mantenimiento/mant.css';
import './gerencia.css';
import './gerencia-oc.css';
import { useMemo } from 'react';
import { ClipboardCheck, RefreshCw } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { Button, PageLoader } from '../../core/ui/Button';
import { EmptyState, Notice, Page } from '../../core/ui/Display';
import { errorMessage } from '../../core/api/client';
import { useAuth } from '../../core/auth/AuthProvider';
import { CLAVE_OC, useOrdenesCompra } from './api';
import { BandejaAprobacionMovil } from './BandejaAprobacionMovil';

export function AprobacionesOCPage() {
  const qc = useQueryClient();
  const { can } = useAuth();
  // Sin este permiso se ve la bandeja, pero no hay botones de decisión
  const puedeAccionar = can('gerencia_aprobaciones_oc.aprobar');
  const { data, isLoading, isError, error, isFetching } = useOrdenesCompra();
  const lista = useMemo(() => data ?? [], [data]);

  return (
    <Page>
      <div className="ga-page">
        <header className="ga-cab bam-pagina-cab">
          <h1 className="ga-titulo bam-titulo">Aprobación de compras</h1>
          <Button variant="secondary" icon={<RefreshCw size={15} />} loading={isFetching && !isLoading}
            onClick={() => { void qc.invalidateQueries({ queryKey: CLAVE_OC }); }}>
            Actualizar
          </Button>
        </header>
        {isError && <Notice tone="error">{errorMessage(error)}</Notice>}
        {isLoading ? <PageLoader /> : lista.length === 0 && !isError ? (
          <EmptyState icon={<ClipboardCheck size={28} />} title="Sin órdenes de compra">No hay registros disponibles.</EmptyState>
        ) : (
          <BandejaAprobacionMovil ordenes={lista} puedeAccionar={puedeAccionar} />
        )}
      </div>
    </Page>
  );
}

import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { Lock } from 'lucide-react';
import { useAuth } from './AuthProvider';
import { CambioClaveObligatorio } from './CambioClaveObligatorio';
import { EmptyState, Page } from '../ui/Display';
import { PageLoader } from '../ui/Button';

// Requiere sesión iniciada; si no, va al login y vuelve luego a donde estaba.
export function RequireSession({ children }: { children: ReactNode }) {
  const { status, user } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <PageLoader />;
  if (status === 'anonymous') return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  // Cuenta con el cambio de clave pendiente: nada de la app se abre hasta que la persona cree su contraseña
  if (user?.debeCambiarClave) return <CambioClaveObligatorio />;
  return <>{children}</>;
}

// Requiere al menos uno de los permisos indicados.
export function RequirePermission({ any, children }: { any: string[]; children: ReactNode }) {
  const { can } = useAuth();
  if (!can(...any)) {
    return (
      <Page>
        <EmptyState icon={<Lock size={22} />} title="No tienes acceso a esta sección">
          Si lo necesitas, pide a Sistemas que ajuste los permisos de tu rol.
        </EmptyState>
      </Page>
    );
  }
  return <>{children}</>;
}

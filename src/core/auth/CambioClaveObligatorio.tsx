import { useState } from 'react';
import { CircleAlert, LogOut } from 'lucide-react';
import { Button } from '../ui/Button';
import { Notice } from '../ui/Display';
import { Field, PasswordInput } from '../ui/Field';
import { api, errorMessage } from '../api/client';
import { haptic } from '../lib/haptics';
import { useAuth } from './AuthProvider';

const LARGO_MIN = 8; // igual que el servidor (services/politica_clave.js), que vuelve a validar todo

type Campo = 'actual' | 'nueva' | 'confirmar';

/**
 * Pantalla que reemplaza a toda la app mientras la cuenta tenga el cambio de clave pendiente (usuarios.debe_cambiar_password).
 * La persona escribe la clave con la que entró (la actual) y elige la suya. El servidor también bloquea todo lo demás hasta que la cambie.
 */
export function CambioClaveObligatorio() {
  const { user, refresh, logout } = useAuth();
  const [actual, setActual] = useState('');
  const [nueva, setNueva] = useState('');
  const [confirmar, setConfirmar] = useState('');
  const [enviando, setEnviando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errs, setErrs] = useState<Partial<Record<Campo, string>>>({});
  const quitar = (c: Campo) => setErrs(e => ({ ...e, [c]: undefined }));

  async function guardar() {
    const nuevos: Partial<Record<Campo, string>> = {};
    if (!actual) nuevos.actual = 'Escribe la contraseña con la que entraste.';
    if (nueva.length < LARGO_MIN) nuevos.nueva = `Debe tener al menos ${LARGO_MIN} caracteres.`;
    else if (nueva === actual) nuevos.nueva = 'Debe ser distinta de la actual.';
    if (nueva !== confirmar) nuevos.confirmar = 'Las contraseñas nuevas no coinciden.';
    setErrs(nuevos);
    if (Object.values(nuevos).some(Boolean)) { haptic('warning'); return; }
    setEnviando(true); setError(null);
    try {
      await api('/perfil/password', { method: 'PUT', body: { actual, nueva } });
      haptic('success');
      await refresh(); // el servidor ya quitó la marca: la app se abre
    } catch (err) { setError(errorMessage(err)); haptic('warning'); }
    finally { setEnviando(false); }
  }

  return (
    <main style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: 'var(--s-4)' }}>
      <form className="card" onSubmit={e => { e.preventDefault(); void guardar(); }} style={{ width: 'min(440px, 100%)', display: 'grid', gap: 'var(--s-3)', padding: 'var(--s-5)' }}>
        <div>
          <h1 className="t-title" style={{ margin: 0 }}>Cambia tu contraseña</h1>
          <p className="t-callout c-secondary" style={{ margin: '6px 0 0' }}>
            {user?.name ? `${user.name}, ` : ''}antes de usar el sistema debes crear tu propia contraseña. Escribe la que te entregaron y elige una nueva que solo tú conozcas.
          </p>
        </div>
        {error && <Notice tone="error" icon={<CircleAlert size={16} />}>{error}</Notice>}
        <Field label="Contraseña actual (la que te entregaron)" error={errs.actual}>
          {p => <PasswordInput {...p} autoComplete="current-password" value={actual} onChange={e => { setActual(e.target.value); quitar('actual'); }} />}
        </Field>
        <Field label="Contraseña nueva" error={errs.nueva} hint={`Mínimo ${LARGO_MIN} caracteres. Evita una que ya se haya filtrado.`}>
          {p => <PasswordInput {...p} autoComplete="new-password" value={nueva} onChange={e => { setNueva(e.target.value); quitar('nueva'); }} />}
        </Field>
        <Field label="Repite la contraseña nueva" error={errs.confirmar}>
          {p => <PasswordInput {...p} autoComplete="new-password" value={confirmar} onChange={e => { setConfirmar(e.target.value); quitar('confirmar'); }} />}
        </Field>
        <div style={{ display: 'flex', gap: 'var(--s-2)', justifyContent: 'space-between' }}>
          <Button variant="plain" type="button" icon={<LogOut size={16} />} onClick={() => { void logout(); }} disabled={enviando}>Salir</Button>
          <Button variant="primary" type="submit" loading={enviando}>Guardar contraseña</Button>
        </div>
      </form>
    </main>
  );
}

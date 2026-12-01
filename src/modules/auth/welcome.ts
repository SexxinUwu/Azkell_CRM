// Estado de la transición de bienvenida (después de iniciar sesión).
// La inicia LoginPage y la dibuja <WelcomeTransition/> por encima de todo, de modo que la
// pantalla principal ya se monta por debajo mientras se anima (y sus datos ya van cargando).
//
// Arranca en el mismo clic de "Iniciar sesión", sin esperar al servidor: mientras la animación
// corre, el inicio de sesión se confirma (confirmWelcome) o se cancela (cancelWelcome) y la
// bienvenida se desvanece sobre el login, que sigue debajo con su mensaje de error.
import { useSyncExternalStore } from 'react';

export interface WelcomeState {
  id: number;
  /** Dónde estaba la tarjeta del login: desde ahí se transforma en el ícono */
  from: { x: number; y: number; width: number; height: number };
  name: string;
  /** esperando: el servidor aún no responde · listo: sesión iniciada · cancelado: falló */
  estado: 'esperando' | 'listo' | 'cancelado';
}

let current: WelcomeState | null = null;
let seq = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach(l => l());

export function startWelcome(from: WelcomeState['from'], name: string, estado: WelcomeState['estado'] = 'listo') {
  current = { id: ++seq, from, name, estado };
  emit();
}

export function confirmWelcome(name: string) {
  if (!current) return;
  current = { ...current, name: name || current.name, estado: 'listo' };
  emit();
}

export function cancelWelcome() {
  if (!current || current.estado === 'cancelado') return;
  current = { ...current, estado: 'cancelado' };
  emit();
}

export function endWelcome() {
  current = null;
  emit();
}

export function useWelcome() {
  return useSyncExternalStore(
    cb => { listeners.add(cb); return () => listeners.delete(cb); },
    () => current,
    () => null,
  );
}

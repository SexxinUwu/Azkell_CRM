import type { CSSProperties } from 'react';
import { Switch } from '../../core/ui/Switch';
import { haptic } from '../../core/lib/haptics';
import { Avatar, PildoraRol } from './rolesUi';

// Fila de persona al estilo de la lista de miembros de Discord: iniciales neutras, el nombre con el color
// de su rol y la píldora del rol. Tocar la fila abre la edición; el interruptor pide confirmación.

interface UsuarioFilaProps {
  nombre: string;
  correo: string;
  cargo: string;
  rol: string;
  rolColor: string | null;
  activo: boolean;
  ocupado: boolean;
  onEditar: () => void;
  onCambiarEstado: () => void;
  /** En la lista agrupada por rol la píldora sobra: el rol ya está en el título de la sección */
  mostrarRol?: boolean;
}

export function UsuarioFila({ nombre, correo, cargo, rol, rolColor, activo, ocupado, onEditar, onCambiarEstado, mostrarRol = true }: UsuarioFilaProps) {
  const subtitulo = [cargo, correo].filter(Boolean).join(' · ');
  return (
    <div className={`row usr-fila${activo ? '' : ' usr-fila--inactivo'}`}>
      <button type="button" className="usr-fila__main pressable" onClick={() => { haptic('selection'); onEditar(); }} aria-label={`Editar a ${nombre}`}>
        <Avatar nombre={nombre} size={34} />
        <span className="usr-fila__texto">
          <span className="usr-fila__nombre" style={{ '--rol': rolColor ?? 'var(--label)' } as CSSProperties}>{nombre.toLowerCase()}</span>
          <span className="usr-fila__sub">{subtitulo || '—'}</span>
          {rol && mostrarRol && <span className="usr-fila__rol-movil"><PildoraRol nombre={rol} color={rolColor} /></span>}
        </span>
        {rol && mostrarRol && <span className="usr-rol"><PildoraRol nombre={rol} color={rolColor} /></span>}
      </button>
      <Switch checked={activo} onChange={onCambiarEstado} disabled={ocupado}
        label={`${activo ? 'Desactivar' : 'Activar'} el acceso de ${nombre}`} />
    </div>
  );
}

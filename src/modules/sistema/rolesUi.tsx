import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Check, Search, ShieldUser } from 'lucide-react';
import { haptic } from '../../core/lib/haptics';
import { COLORES_ROL } from './permisosCatalogo';
import {
  NIVELES_ROL, iniciales, idDeUsuario, nombreDeUsuario, type NivelRol, type UsuarioRol,
} from './rolesLogica';

// Piezas visuales de Roles con el lenguaje de Discord: escudo de color por rol, píldora de rol,
// buscador redondeado, lista de miembros con casillas, selector de color y carrusel de niveles.

export function IconoRol({ color, size = 40 }: { color?: string | null; size?: number }) {
  return (
    <span className="drol-icono" style={{ '--rol': color || 'var(--label-3)', width: size, height: size } as CSSProperties} aria-hidden>
      <ShieldUser size={Math.round(size * 0.52)} strokeWidth={2.2} />
    </span>
  );
}

export function PildoraRol({ nombre, color }: { nombre: string; color?: string | null }) {
  return (
    <span className="drol-pildora" style={{ '--rol': color || 'var(--label-3)' } as CSSProperties}>
      <span className="drol-pildora__punto" aria-hidden />
      <span className="drol-pildora__texto">{nombre}</span>
    </span>
  );
}

export function Avatar({ nombre, size = 40 }: { nombre: string; size?: number }) {
  return <span className="drol-avatar" style={{ width: size, height: size, fontSize: size * 0.34 }} aria-hidden>{iniciales(nombre)}</span>;
}

export function Buscador({ value, onChange, placeholder, autoFocus }: { value: string; onChange: (v: string) => void; placeholder: string; autoFocus?: boolean }) {
  return (
    <label className="drol-buscar">
      <Search size={18} aria-hidden />
      <input type="search" value={value} placeholder={placeholder} aria-label={placeholder} autoFocus={autoFocus}
        onChange={e => onChange(e.target.value)} />
    </label>
  );
}

/** Lista de personas con casillas (paso 3 del asistente y "Añadir miembros") */
export function SelectorMiembros({ usuarios, elegidos, onCambiar, rolId, max = 30 }: {
  usuarios: UsuarioRol[];
  elegidos: Set<string>;
  onCambiar: (s: Set<string>) => void;
  /** Rol que se está editando: sus miembros actuales no se listan */
  rolId?: number | null;
  max?: number;
}) {
  const [q, setQ] = useState('');
  const visibles = useMemo(() => {
    const t = q.trim().toUpperCase();
    return usuarios
      .filter(u => rolId == null || String(u.rol_id ?? '') !== String(rolId))
      // La cuenta fundadora siempre es administradora: no se mueve de rol
      .filter(u => u.rol !== 'Fundador')
      .filter(u => !t || `${u.nombre ?? ''} ${u.correo ?? ''} ${u.cargo ?? ''} ${u.rol ?? ''}`.toUpperCase().includes(t))
      .sort((a, b) => nombreDeUsuario(a).localeCompare(nombreDeUsuario(b), 'es'));
  }, [usuarios, q, rolId]);

  function alternar(id: string) {
    const s = new Set(elegidos);
    if (s.has(id)) s.delete(id);
    else if (s.size < max) s.add(id);
    else { haptic('warning'); return; }
    haptic('selection');
    onCambiar(s);
  }

  return (
    <div className="drol-miembros">
      <Buscador value={q} onChange={setQ} placeholder="Buscar miembros" />
      {visibles.length === 0 ? (
        <p className="drol-vacio">{q ? 'Nadie coincide con la búsqueda.' : 'No hay más personas para añadir.'}</p>
      ) : (
        <ul className="drol-tarjeta drol-miembros__lista">
          {visibles.map(u => {
            const id = idDeUsuario(u);
            const nombre = nombreDeUsuario(u);
            const marcado = elegidos.has(id);
            return (
              <li key={id}>
                <button type="button" className="drol-miembro" role="checkbox" aria-checked={marcado} onClick={() => alternar(id)}>
                  <Avatar nombre={nombre} />
                  <span className="drol-miembro__texto">
                    <b>{nombre.toLowerCase()}</b>
                    <small>{u.rol ? `Hoy: ${u.rol}` : (u.correo ?? '')}</small>
                  </span>
                  <span className="drol-casilla" aria-hidden>{marcado && <Check size={16} strokeWidth={3} />}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** Elegir el rol de una persona (ficha del usuario): lista de roles con su escudo, como la de Roles */
export function SelectorRol({ roles, value, onChange }: {
  roles: Array<{ id: number; nombre: string; color?: string | null; es_admin?: number | boolean; miembros?: number }>;
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <ul className="drol-tarjeta drol-selector-rol" role="radiogroup" aria-label="Rol">
      {roles.map(r => {
        const marcado = String(r.id) === value;
        return (
          <li key={r.id}>
            <button type="button" role="radio" aria-checked={marcado} className="drol-item drol-item--compacto"
              onClick={() => { haptic('selection'); onChange(String(r.id)); }}>
              <IconoRol color={r.color} size={32} />
              <span className="drol-item__texto">
                <b>{r.nombre}</b>
                {r.es_admin ? <small>Administrador · acceso a todo</small> : null}
              </span>
              <span className="drol-radio" aria-hidden />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

const HEX = /^#[0-9a-f]{6}$/i;

/** Muestras de color, código hex y selector del sistema */
export function SelectorColor({ value, onChange, disabled }: { value: string; onChange: (c: string) => void; disabled?: boolean }) {
  const [texto, setTexto] = useState(value);
  useEffect(() => setTexto(value), [value]);
  return (
    <div className="drol-color">
      <div className="drol-color__muestras" role="group" aria-label="Colores sugeridos">
        {COLORES_ROL.map(c => (
          <button key={c} type="button" className="drol-color__muestra" style={{ '--c': c } as CSSProperties}
            aria-label={`Color ${c}`} aria-pressed={value.toLowerCase() === c.toLowerCase()} disabled={disabled}
            onClick={() => { haptic('selection'); onChange(c); }}>
            {value.toLowerCase() === c.toLowerCase() && <Check size={16} strokeWidth={3} />}
          </button>
        ))}
      </div>
      <div className="drol-color__hex">
        <label className="drol-color__propio" style={{ '--c': HEX.test(value) ? value : '#99aab5' } as CSSProperties}>
          <input type="color" value={HEX.test(value) ? value : '#99aab5'} disabled={disabled}
            aria-label="Elegir otro color" onChange={e => onChange(e.target.value)} />
        </label>
        <input className="drol-campo drol-color__texto" value={texto} maxLength={7} disabled={disabled} aria-label="Código del color"
          spellCheck={false} autoCapitalize="none"
          onChange={e => {
            const v = e.target.value.startsWith('#') ? e.target.value : `#${e.target.value}`;
            setTexto(v);
            if (HEX.test(v)) onChange(v.toLowerCase());
          }} />
      </div>
    </div>
  );
}

/**
 * Niveles de permiso deslizables: una tarjeta por nivel, la regla de arriba avanza con el color del nivel.
 * Con el dedo se desliza; en escritorio se toca el nombre del nivel.
 */
export function CarruselNiveles({ onElegir, puedeAdmin }: { onElegir: (n: NivelRol) => void; puedeAdmin: boolean }) {
  const pista = useRef<HTMLDivElement>(null);
  const [actual, setActual] = useState(0);

  function irA(i: number) {
    const el = pista.current?.children[i] as HTMLElement | undefined;
    el?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }

  function alDeslizar() {
    const p = pista.current;
    if (!p) return;
    const centro = p.scrollLeft + p.clientWidth / 2;
    let mejor = 0, dist = Infinity;
    Array.from(p.children).forEach((c, i) => {
      const el = c as HTMLElement;
      const d = Math.abs(el.offsetLeft + el.offsetWidth / 2 - centro);
      if (d < dist) { dist = d; mejor = i; }
    });
    if (mejor !== actual) { setActual(mejor); haptic('selection'); }
  }

  const nivel = NIVELES_ROL[actual];
  const avance = NIVELES_ROL.length > 1 ? actual / (NIVELES_ROL.length - 1) : 0;

  return (
    <div className="drol-niveles">
      <div className="drol-niveles__regla" style={{ '--n': NIVELES_ROL.length, '--color': nivel.color, '--avance': avance } as CSSProperties}>
        <span className="drol-niveles__linea" aria-hidden />
        <span className="drol-niveles__punto" aria-hidden />
        {NIVELES_ROL.map((n, i) => (
          <button key={n.id} type="button" className="drol-niveles__etiqueta" aria-current={i === actual} onClick={() => irA(i)}>
            {n.nombre}
          </button>
        ))}
      </div>

      <div className="drol-niveles__pista" ref={pista} onScroll={alDeslizar}>
        {NIVELES_ROL.map(n => {
          const bloqueado = n.id === 'admin' && !puedeAdmin;
          return (
            <section key={n.id} className="drol-nivel" aria-label={n.nombre}>
              <h3 className="drol-nivel__titulo">{n.nombre}</h3>
              <p className="drol-nivel__resumen">{n.resumen}</p>
              {n.previo && <p className="drol-nivel__resumen">{n.previo}</p>}
              <ul className="drol-nivel__lista">
                {n.incluye.map(t => <li key={t}><Check size={20} strokeWidth={2.4} aria-hidden />{t}</li>)}
              </ul>
              <div className="drol-nivel__pie">
                {bloqueado && <p className="drol-nota">Solo un administrador puede crear un rol de administrador.</p>}
                <button type="button" className="drol-boton drol-boton--primario" disabled={bloqueado}
                  onClick={() => { haptic('selection'); onElegir(n.id); }}>
                  Seleccionar
                </button>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

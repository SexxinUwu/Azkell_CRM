import { memo, type KeyboardEvent } from 'react';
import { Check, MapPin, Package } from 'lucide-react';
import { formatSoles } from '../../core/lib/format';
import { costoUnitarioSoles, fotoMini, stockTono, valorEnStock, type ArticuloInv } from './api';

/** Marcas de vehículo compatibles (marca_unidad guarda un JSON con la lista) */
export function marcasCompatibles(a: ArticuloInv): string[] {
  try {
    const v = JSON.parse(a.marca_unidad ?? '[]');
    return Array.isArray(v) ? v.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}

const cantidad = (n: number) => (n % 1 === 0 ? n.toLocaleString('es-PE') : n.toLocaleString('es-PE', { maximumFractionDigits: 2 }));

/** Marca útil para mostrar: "— SIN MARCA —", "—" o vacío no dicen nada */
export function marcaVisible(m?: string | null): string {
  const t = (m ?? '').replace(/[—-]/g, ' ').trim();
  return !t || /^sin marca$/i.test(t) ? '' : titulo(t);
}

/** "GENERICO" → "Generico": los datos vienen en mayúsculas y así se leen mejor */
export const titulo = (t: string) => t.toLowerCase().replace(/(^|[\s/(-])(\S)/g, (_, a: string, b: string) => a + b.toUpperCase());

/** Texto del stock: el número manda; "Sin stock" y "reponer" solo cuando hace falta avisar */
export function textoStock(a: ArticuloInv): string {
  if (a.estado_art && a.estado_art !== 'Activo') return a.estado_art;
  const stock = Number(a.stock_actual);
  const unidad = (a.unidad ?? 'Unidades').toLowerCase();
  if (stock <= 0) return 'Sin stock';
  return `${cantidad(stock)} ${unidad}${stockTono(a) === 'warning' ? ' · reponer' : ''}`;
}

interface Props {
  a: ArticuloInv;
  onAbrir: (a: ArticuloInv) => void;
  /** Modo selección: el clic marca la tarjeta en lugar de abrirla */
  seleccionando?: boolean;
  marcado?: boolean;
  onMarcar?: (a: ArticuloInv) => void;
}

/**
 * Tarjeta de producto: foto, nombre, marca y familia, y abajo el costo y el stock.
 * El estado del stock es un punto de color junto a la cantidad (no una pastilla sobre la foto):
 * con cientos de artículos sin stock, la grilla se lee tranquila y lo que importa resalta igual.
 */
export const ProductoCard = memo(function ProductoCard({ a, onAbrir, seleccionando = false, marcado = false, onMarcar }: Props) {
  const tono = stockTono(a);
  const inactivo = !!a.estado_art && a.estado_art !== 'Activo';
  const costo = costoUnitarioSoles(a);
  const valor = valorEnStock(a);
  const marcas = marcasCompatibles(a);
  const marca = marcaVisible(a.marca);
  const sub = [marca, a.familia ? titulo(a.familia) : ''].filter(Boolean).join(' · ');
  const ubicacion = a.anaquel ? `Anaquel ${a.anaquel}` : (a.ubicacion ?? '');

  const pulsar = () => {
    if (seleccionando && onMarcar) onMarcar(a);
    else onAbrir(a);
  };

  const alTeclear = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pulsar(); }
  };

  return (
    <article className={`prod prod--${inactivo ? 'inactivo' : tono}${marcado ? ' prod--marcado' : ''}`}>
      <div className="prod__tarjeta" role="button" tabIndex={0} onClick={pulsar} onKeyDown={alTeclear}
        aria-pressed={seleccionando ? marcado : undefined}
        aria-label={`${seleccionando ? 'Marcar' : 'Ver'} ${a.descripcion || a.articulo}`}>
        <div className={`prod__imagen${a.imagen_url ? '' : ' prod__imagen--vacia'}`}>
          {a.imagen_url
            ? <img src={fotoMini(a.imagen_url) ?? undefined} alt="" loading="lazy" decoding="async" />
            : <Package size={26} strokeWidth={1.4} />}
          {seleccionando && (
            <span className={`prod__check${marcado ? ' prod__check--on' : ''}`} aria-hidden="true">
              {marcado && <Check size={14} strokeWidth={3} />}
            </span>
          )}
        </div>

        <div className="prod__cuerpo">
          <div className="prod__meta">
            <span className="prod__codigo">{a.id}</span>
            {a.codigo_articulo && <span className="prod__codigo">· {a.codigo_articulo}</span>}
            {ubicacion && <span className="prod__ubicacion"><MapPin size={11} /> {ubicacion}</span>}
          </div>
          <h3 className="prod__titulo">{a.descripcion || a.articulo}</h3>
          {sub && <p className="prod__sub">{sub}</p>}
          {marcas.length > 0 && (
            <div className="prod__compat">
              {marcas.slice(0, 2).map(m => <span key={m} className="prod__compat-chip">{m}</span>)}
              {marcas.length > 2 && <span className="prod__compat-chip prod__compat-chip--mas">+{marcas.length - 2}</span>}
            </div>
          )}
        </div>

        <footer className="prod__pie">
          <div className="prod__precio">
            <strong>{formatSoles(costo)}</strong>
            <span>{valor > 0 ? `Valor ${formatSoles(valor)}` : 'Costo ref.'}</span>
          </div>
          <span className="prod__stock"><i aria-hidden="true" />{textoStock(a)}</span>
        </footer>
      </div>
    </article>
  );
});

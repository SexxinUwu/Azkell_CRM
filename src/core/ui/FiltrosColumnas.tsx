import { useState } from 'react';
import { Combobox } from './Combobox';
import { BarraFiltros, GrupoFiltro, HojaFiltros } from './FiltrosListado';

export interface FiltroColumna {
  id: string;
  /** Nombre de la columna */
  titulo: string;
  /** Valores que existen hoy en esa columna (sin repetir) */
  opciones: string[];
}

/** Valores distintos y ordenados de una columna, para armar las opciones de su filtro */
export const valoresDe = <T,>(datos: T[], leer: (t: T) => string | null | undefined): string[] =>
  [...new Set(datos.map(t => String(leer(t) ?? '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'es', { numeric: true }));

/**
 * Búsqueda libre y un filtro por cada columna de la tabla (se abren desde el botón de filtros).
 * `valores` guarda lo elegido en cada columna; vacío = sin filtro.
 */
export function FiltrosColumnas({ busqueda, onBusqueda, placeholder, filtros, valores, onValores, resultado, unidad }: {
  busqueda: string;
  onBusqueda: (v: string) => void;
  placeholder: string;
  filtros: FiltroColumna[];
  valores: Record<string, string>;
  onValores: (v: Record<string, string>) => void;
  resultado: number;
  unidad: string;
}) {
  const [abierto, setAbierto] = useState(false);
  const activos = filtros.filter(f => valores[f.id]).length;
  return (
    <>
      <BarraFiltros busqueda={busqueda} onBusqueda={onBusqueda} placeholder={placeholder} activos={activos} onAbrirFiltros={() => setAbierto(true)} />
      <HojaFiltros open={abierto} onClose={() => setAbierto(false)} activos={activos} resultado={resultado} unidad={unidad} onLimpiar={() => onValores({})}>
        {filtros.map(f => (
          <GrupoFiltro key={f.id} titulo={f.titulo}>
            <Combobox options={f.opciones.map(v => ({ value: v, label: v }))} value={valores[f.id] || null}
              onChange={v => onValores({ ...valores, [f.id]: v ?? '' })}
              enHoja compacta placeholder={`Todos (${f.titulo.toLowerCase()})`} tituloHoja={f.titulo} />
          </GrupoFiltro>
        ))}
      </HojaFiltros>
    </>
  );
}

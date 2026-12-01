import '../mantenimiento/mant.css';
import './centros-costos.css';
import { useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Boxes, Network, Tags } from 'lucide-react';
import { Badge } from '../../core/ui/Display';
import type { ColumnaTabla } from '../../core/ui/TablaRedimensionable';
import { CrudLista } from '../../core/ui/CrudLista';
import { useAuth } from '../../core/auth/AuthProvider';
import { CcMotivosGasto } from './cc-MotivosGasto';
import {
  eliminarCentroCosto, guardarCentroCosto, useCentrosCostos, type CentroCosto,
} from './api';

type Vista = 'centros' | 'motivos';

// Niveles y valores del clásico (modulos/tesoreria/centros-costos/vista.html)
const NIVELES = [
  { value: 'Principal', label: 'Principal (categoría mayor)' },
  { value: 'Subcentro', label: 'Subcentro (línea operativa)' },
  { value: 'Auxiliar', label: 'Auxiliar / proyecto específico' },
];
const ESTADOS = [{ value: 'ACTIVO', label: 'Activo' }, { value: 'INACTIVO', label: 'Inactivo' }];
const conPlaca = (c: CentroCosto) => c.requiere_placa === true || Number(c.requiere_placa) === 1;

const COLUMNAS_CENTROS: ColumnaTabla[] = [
  { id: 'codigo', titulo: 'Código', ancho: 90, minimo: 80 },
  { id: 'nombre', titulo: 'Nombre', ancho: 220, minimo: 120 },
  { id: 'nivel', titulo: 'Nivel', ancho: 100, minimo: 84 },
  { id: 'cuenta', titulo: 'Cuenta contable', ancho: 130, minimo: 100 },
  { id: 'placa', titulo: 'Placa', ancho: 100, minimo: 84 },
  { id: 'desc', titulo: 'Descripción', ancho: 260, minimo: 120 },
  { id: 'estado', titulo: 'Estado', ancho: 84, minimo: 76 },
];

// Tarjetas de resumen del clásico (modulos/tesoreria/centros-costos/vista.html): textos fijos, mismos colores e iconos
const TARJETAS_AREA = [
  { etiqueta: 'Administración (CC-100)', valor: 'Cuenta 91 · Administración', icono: 'bi-buildings', fondo: '#e0e7ff', color: '#4338ca' },
  { etiqueta: 'Ventas & Comercial (CC-200)', valor: 'Cuenta 91 · Ventas', icono: 'bi-megaphone', fondo: '#fef3c7', color: '#b45309' },
  { etiqueta: 'Operaciones de Ruta (CC-300)', valor: 'Cuenta 91 · Operaciones de ruta', icono: 'bi-truck', fondo: '#dcfce7', color: '#15803d' },
  { etiqueta: 'Taller & Mantenimiento (CC-400)', valor: 'Cuenta 91 · Mantenimiento', icono: 'bi-tools', fondo: '#f3e8ff', color: '#7e22ce' },
];

// Tesorería › Centros de costos y conceptos de gasto
export function CentrosCostosPage() {
  const [vista, setVista] = useState<Vista>('centros');
  // Selector de vista: dos opciones en un control segmentado (sin pestañas de Bootstrap)
  const toggle = (
    <div className="cc-seg" role="tablist" aria-label="Vista">
      <button type="button" role="tab" aria-selected={vista === 'centros'} className={`cc-seg__op${vista === 'centros' ? ' cc-seg__op--on' : ''}`} onClick={() => setVista('centros')}>
        <Network size={15} /> Centros de costos
      </button>
      <button type="button" role="tab" aria-selected={vista === 'motivos'} className={`cc-seg__op${vista === 'motivos' ? ' cc-seg__op--on' : ''}`} onClick={() => setVista('motivos')}>
        <Tags size={15} /> Conceptos de gasto
      </button>
    </div>
  );
  return vista === 'centros' ? <Centros arriba={toggle} /> : <CcMotivosGasto arriba={toggle} />;
}

function Centros({ arriba }: { arriba: ReactNode }) {
  const q = useCentrosCostos();
  const qc = useQueryClient();
  const { can } = useAuth();
  const refrescar = () => qc.invalidateQueries({ queryKey: ['tesoreria', 'centros-costos'] });
  const w = can('tesoreria_centros_costos.crear', 'tesoreria_caja.crear');
  const d = can('tesoreria_centros_costos.eliminar', 'tesoreria_caja.eliminar');
  const lista: CentroCosto[] = q.data ?? [];

  return (
    <CrudLista<CentroCosto>
      eyebrow="Tesorería" titulo="Centros de costos" singular="Centro de costos" icono={<Boxes size={16} />}
      datos={lista} cargando={q.isLoading} error={q.isError ? q.error : undefined} idDe={c => c.id}
      arriba={<>
        {arriba}
        <div className="cc-bs" style={{ margin: '0 var(--s-2)' }}>
          <div className="cc-kpis-grid">
            {TARJETAS_AREA.map(t => (
              <div key={t.etiqueta} className="cc-kpi-card">
                <div className="cc-kpi-icon" style={{ background: t.fondo, color: t.color }}><i className={`bi ${t.icono}`}></i></div>
                <div>
                  <span className="text-muted small fw-semibold d-block">{t.etiqueta}</span>
                  <span className="fw-bolder text-dark fs-6">{t.valor}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </>}
      filtros={[
        { id: 'nivel', titulo: 'Nivel', valor: c => c.nivel },
        { id: 'cuenta', titulo: 'Cuenta contable', valor: c => c.cuenta_contable },
        { id: 'placa', titulo: 'Placa', valor: c => (conPlaca(c) ? 'Exige placa' : 'No exige') },
        { id: 'estado', titulo: 'Estado', valor: c => (c.estado === 'ACTIVO' ? 'Activo' : 'Inactivo') },
      ]}
      tabla={{
        id: 'centros-costos', className: 'tabla-redim--compacta',
        columnas: [...COLUMNAS_CENTROS, ...(d ? [{ id: 'borrar', titulo: '', ancho: 48, minimo: 44, alinear: 'center' as const }] : [])],
        celdas: c => [
          <strong className="cc-codigo">{c.codigo}</strong>,
          <span className="cc-nombre">{c.nombre}</span>,
          <Badge tone={c.nivel === 'Principal' ? 'accent' : c.nivel === 'Subcentro' ? 'gray' : 'amber'}>{c.nivel}</Badge>,
          c.cuenta_contable || '—',
          conPlaca(c) ? <Badge tone="accent">Exige placa</Badge> : <span className="cc-tenue">No</span>,
          <span className="cc-tenue">{c.descripcion || '—'}</span>,
          <Badge tone={c.estado === 'ACTIVO' ? 'green' : 'gray'}>{c.estado === 'ACTIVO' ? 'Activo' : 'Inactivo'}</Badge>,
        ],
      }}
      principal={c => `${c.codigo} · ${c.nombre}`}
      secundaria={c => [c.nivel, c.cuenta_contable && `Cuenta ${c.cuenta_contable}`, conPlaca(c) ? 'Exige placa' : ''].filter(Boolean).join(' · ')}
      derecha={c => ({ texto: c.estado === 'ACTIVO' ? 'Activo' : 'Inactivo', tono: c.estado === 'ACTIVO' ? 'green' : 'neutral' })}
      buscarEn={c => `${c.codigo} ${c.nombre} ${c.descripcion ?? ''} ${c.cuenta_contable ?? ''}`}
      campos={[
        { clave: 'codigo', label: 'Código', requerido: true, normalizar: v => v.toUpperCase(), soloCrear: true,
          ayuda: 'Ej.: CC-300. Se guarda en mayúsculas y no se cambia después: los gastos lo usan como referencia.' },
        { clave: 'nombre', label: 'Nombre', requerido: true },
        { clave: 'nivel', label: 'Nivel jerárquico', tipo: 'select', opciones: NIVELES, requerido: true, inicial: 'Principal' },
        { clave: 'cuenta_contable', label: 'Cuenta contable (PCGE / SUNAT)', ayuda: 'PCGE 2026, Elemento 9: 91 Gastos de operación, 92 Gastos de inversión o 93 Gastos de financiamiento. Puedes agregar la función, por ejemplo: 91 - Gastos de operación · Ventas.' },
        { clave: 'requiere_placa', label: 'Exige placa en los gastos', tipo: 'bool',
          ayuda: 'La caja pedirá la placa del vehículo al registrar un gasto con este centro.' },
        { clave: 'estado', label: 'Estado', tipo: 'select', opciones: ESTADOS, requerido: true, inicial: 'ACTIVO' },
        { clave: 'descripcion', label: 'Descripción', wide: true, ayuda: 'Qué tipo de gastos o compras se imputan a este centro.' },
      ]}
      crear={w ? async v => { await guardarCentroCosto(null, v); await refrescar(); } : undefined}
      editar={w ? async (c, v) => { await guardarCentroCosto(c.id, v); await refrescar(); } : undefined}
      eliminar={d ? async c => { await eliminarCentroCosto(c.id); await refrescar(); } : undefined}
      exportar={{
        nombre: 'Centros-de-costos',
        encabezados: ['Código', 'Nombre', 'Nivel', 'Cuenta contable', 'Exige placa', 'Estado', 'Descripción'],
        fila: c => [c.codigo, c.nombre, c.nivel, c.cuenta_contable, conPlaca(c) ? 'Sí' : 'No', c.estado, c.descripcion],
      }}
    />
  );
}

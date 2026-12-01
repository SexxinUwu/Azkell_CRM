import './estadoFlota.css';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { SearchX } from 'lucide-react';
import { api, errorMessage } from '../../core/api/client';
import { exportarExcel } from '../../core/lib/excel';
import { PageLoader, Button } from '../../core/ui/Button';
import { EmptyState, Notice, Page, PageHeader } from '../../core/ui/Display';
import { BarraFiltros, GrupoFiltro, HojaFiltros, ListaEleccion } from '../../core/ui/FiltrosListado';
import { Celda, TablaRedimensionable, type ColumnaTabla } from '../../core/ui/TablaRedimensionable';
import { LogoArchivo } from './NeumaticosRequerimiento';

// Estado de flota: una fila por placa (activa y en uso) con sus mantenimientos preventivos próximos o vencidos
// y su backlog abierto. Datos de GET /api/mantenimiento/estado-flota (services/estado_flota.js), la misma fuente de la hoja de Google.

type EstadoPrev = 'vencido' | 'por_vencer' | 'al_dia' | 'sin_datos';
interface Mp { tipo_mp: string; estado: 'vencido' | 'por_vencer'; faltan: number; unidad: string }
interface Pendiente { backlog_id: string; tema: string; tarea: string; estado: string }
interface Insp { dias: number | null; estado: 'sin_registro' | 'vencida' | 'por_vencer' | 'vigente'; texto: string }
interface Fila { n: number; placa: string; empresa: string; tipo: string; estado_preventivo: EstadoPrev; mps: Mp[]; backlog: Pendiente[]; insp_mecanica?: Insp; insp_neumatica?: Insp }

/** Inspección con su plazo: rojo si venció, ámbar si vence en 7 días o menos, gris si no hay registro */
function CeldaInsp({ i }: { i?: Insp }) {
  if (!i) return <Celda><span className="ef-vacio">Sin registro</span></Celda>;
  const clase = i.estado === 'vencida' ? 'ef-vencido' : i.estado === 'por_vencer' ? 'ef-porvencer' : i.estado === 'sin_registro' ? 'ef-vacio' : '';
  return <Celda><span className={clase}>{i.texto}</span></Celda>;
}

const ESTADO_TEXTO: Record<EstadoPrev, string> = { vencido: 'Vencido', por_vencer: 'Por vencer', al_dia: 'Al día', sin_datos: 'Sin datos' };

const cantidad = (n: number) => Math.round(Math.abs(n)).toLocaleString('es-PE');
const textoMp = (m: Mp) => `${m.tipo_mp} · ${m.estado === 'vencido' ? 'VENCIDO' : 'POR VENCER'} (${m.faltan >= 0 ? 'faltan' : 'pasado'} ${cantidad(m.faltan)} ${m.unidad})`;
const textoPend = (b: Pendiente) => `${[b.tema, b.tarea].filter(Boolean).join(': ')}${b.estado && b.estado !== 'Pendiente' ? ` [${b.estado}]` : ''}`;

/** Lista numerada, una por línea */
function Lista({ items, vacio }: { items: { texto: string; clase?: string }[]; vacio?: string }) {
  if (!items.length) return <span className="ef-vacio">{vacio ?? '—'}</span>;
  return <ol className="ef-lista">{items.map((it, i) => <li key={i} className={it.clase}>{it.texto}</li>)}</ol>;
}

const COLUMNAS: ColumnaTabla[] = [
  { id: 'n', titulo: '#', ancho: 56, minimo: 44, alinear: 'center' },
  { id: 'placa', titulo: 'Placa', ancho: 100, minimo: 80 },
  { id: 'empresa', titulo: 'Empresa', ancho: 190, minimo: 120 },
  { id: 'tipo', titulo: 'Tipo de unidad', ancho: 130, minimo: 100 },
  { id: 'mec', titulo: 'Inspección mecánica', ancho: 170, minimo: 130 },
  { id: 'neu', titulo: 'Inspección neumática', ancho: 170, minimo: 130 },
  { id: 'mp', titulo: 'Mantenimiento preventivo', ancho: 340, minimo: 220 },
  { id: 'backlog', titulo: 'Backlog', ancho: 460, minimo: 260 },
];

export function EstadoFlotaPage() {
  const q = useQuery({
    queryKey: ['mant', 'estado-flota'],
    queryFn: async () => (await api<{ data: Fila[] }>('/mantenimiento/estado-flota')).data ?? [],
    staleTime: 60_000,
  });
  const [busqueda, setBusqueda] = useState('');
  const [fEmpresa, setFEmpresa] = useState('');
  const [fTipo, setFTipo] = useState('');
  const [fEstado, setFEstado] = useState<'' | EstadoPrev>('');
  const [fBacklog, setFBacklog] = useState<'' | 'con' | 'sin'>('');
  const [filtrando, setFiltrando] = useState(false);

  const todas = useMemo(() => q.data ?? [], [q.data]);
  const activos = [fEmpresa, fTipo, fEstado, fBacklog].filter(Boolean).length;
  const filas = useMemo(() => {
    const t = busqueda.trim().toUpperCase();
    return todas.filter(f => (!t || f.placa.toUpperCase().includes(t) || f.empresa.toUpperCase().includes(t))
      && (!fEmpresa || f.empresa === fEmpresa) && (!fTipo || f.tipo === fTipo) && (!fEstado || f.estado_preventivo === fEstado)
      && (!fBacklog || (fBacklog === 'con' ? f.backlog.length > 0 : f.backlog.length === 0)))
      .map((f, i) => ({ ...f, n: i + 1 }));
  }, [todas, busqueda, fEmpresa, fTipo, fEstado, fBacklog]);

  const opcionesDe = (extraer: (f: Fila) => string, todos: string) => {
    const m = new Map<string, number>();
    todas.forEach(f => { const v = extraer(f); if (v) m.set(v, (m.get(v) ?? 0) + 1); });
    return [{ value: '', label: todos, count: todas.length }, ...[...m.entries()].sort((a, b) => a[0].localeCompare(b[0], 'es')).map(([value, count]) => ({ value, label: value, count }))];
  };
  const cuenta = (e: EstadoPrev) => todas.filter(f => f.estado_preventivo === e).length;
  const opcionesEstado: { value: '' | EstadoPrev; label: string; count: number }[] = [
    { value: '', label: 'Todos', count: todas.length },
    { value: 'vencido', label: 'Vencido', count: cuenta('vencido') },
    { value: 'por_vencer', label: 'Por vencer', count: cuenta('por_vencer') },
    { value: 'al_dia', label: 'Al día', count: cuenta('al_dia') },
    { value: 'sin_datos', label: 'Sin datos', count: cuenta('sin_datos') },
  ];
  const opcionesBacklog: { value: '' | 'con' | 'sin'; label: string; count: number }[] = [
    { value: '', label: 'Todas', count: todas.length },
    { value: 'con', label: 'Con backlog', count: todas.filter(f => f.backlog.length > 0).length },
    { value: 'sin', label: 'Sin backlog', count: todas.filter(f => f.backlog.length === 0).length },
  ];

  async function exportar() {
    await exportarExcel('Estado-de-flota', 'Estado de flota',
      ['#', 'Placa', 'Empresa', 'Tipo de unidad', 'Estado preventivo', 'Inspección mecánica', 'Inspección neumática', 'Mantenimiento preventivo', 'Backlog'],
      filas.map(f => [f.n, f.placa, f.empresa, f.tipo, ESTADO_TEXTO[f.estado_preventivo], f.insp_mecanica?.texto ?? 'Sin registro', f.insp_neumatica?.texto ?? 'Sin registro',
        f.mps.map((m, i) => `${i + 1}. ${textoMp(m)}`).join('\n') || (f.estado_preventivo === 'al_dia' ? 'Al día' : ''),
        f.backlog.map((b, i) => `${i + 1}. ${textoPend(b)}`).join('\n')]));
  }

  return (
    <Page wide>
      <PageHeader title="Estado de flota" subtitle="Preventivos próximos o vencidos y backlog abierto de cada unidad activa"
        actions={<Button variant="secondary" icon={<LogoArchivo tipo="excel" />} disabled={!filas.length} onClick={exportar}>Excel</Button>} />
      {q.isError && <Notice tone="error">{errorMessage(q.error)}</Notice>}
      <BarraFiltros busqueda={busqueda} onBusqueda={setBusqueda} placeholder="Placa o empresa…" activos={activos} onAbrirFiltros={() => setFiltrando(true)}>
        {!q.isLoading && !q.isError && <span className="nl-conteo">{filas.length.toLocaleString('es-PE')} {filas.length === 1 ? 'unidad' : 'unidades'}</span>}
      </BarraFiltros>
      <HojaFiltros open={filtrando} onClose={() => setFiltrando(false)} activos={activos} resultado={filas.length} unidad="unidad"
        onLimpiar={() => { setFEmpresa(''); setFTipo(''); setFEstado(''); setFBacklog(''); }}>
        <GrupoFiltro titulo="Empresa"><ListaEleccion value={fEmpresa} onChange={setFEmpresa} opciones={opcionesDe(f => f.empresa, 'Todas las empresas')} /></GrupoFiltro>
        <GrupoFiltro titulo="Tipo de unidad"><ListaEleccion value={fTipo} onChange={setFTipo} opciones={opcionesDe(f => f.tipo, 'Todos los tipos')} /></GrupoFiltro>
        <GrupoFiltro titulo="Estado del preventivo"><ListaEleccion value={fEstado} onChange={setFEstado} opciones={opcionesEstado} /></GrupoFiltro>
        <GrupoFiltro titulo="Backlog"><ListaEleccion value={fBacklog} onChange={setFBacklog} opciones={opcionesBacklog} /></GrupoFiltro>
      </HojaFiltros>
      {q.isLoading ? <PageLoader /> : !filas.length ? (
        !q.isError && <EmptyState icon={<SearchX size={22} />} title="Sin unidades">Ninguna unidad coincide con la búsqueda o los filtros.</EmptyState>
      ) : (
        <TablaRedimensionable id="estado-flota-v1" columnas={COLUMNAS} ariaLabel="Estado de flota" altoMax="72vh" className="tabla-redim--compacta ef-tabla" fijas={2}>
          {filas.map(f => (
            <tr key={f.placa}>
              <Celda alinear="center">{f.n}</Celda>
              <Celda mono><strong>{f.placa}</strong></Celda>
              <Celda>{f.empresa || '—'}</Celda>
              <Celda>{f.tipo || '—'}</Celda>
              <CeldaInsp i={f.insp_mecanica} />
              <CeldaInsp i={f.insp_neumatica} />
              <Celda className="ef-celda">
                <Lista items={f.mps.map(m => ({ texto: textoMp(m), clase: m.estado === 'vencido' ? 'ef-vencido' : 'ef-porvencer' }))}
                  vacio={f.estado_preventivo === 'al_dia' ? 'Al día' : 'Sin datos'} />
              </Celda>
              <Celda className="ef-celda"><Lista items={f.backlog.map(b => ({ texto: textoPend(b) }))} /></Celda>
            </tr>
          ))}
        </TablaRedimensionable>
      )}
    </Page>
  );
}

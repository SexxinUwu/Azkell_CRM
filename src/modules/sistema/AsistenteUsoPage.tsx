import './api-desarrolladores.css';
import './asistente-uso.css';
import { useMemo, useState } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Activity, Bot, ChevronLeft, ChevronRight, CircleDollarSign, Clock, Search, ShieldAlert, Users } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { api, errorMessage } from '../../core/api/client';
import { exportarExcel } from '../../core/lib/excel';
import { formatFechaHoraPe } from '../../core/lib/format';
import { Button, PageLoader } from '../../core/ui/Button';
import { Badge, EmptyState, Notice, Page, PageHeader } from '../../core/ui/Display';
import { Field, SelectInput, TextInput } from '../../core/ui/Field';
import { Sheet } from '../../core/ui/Sheet';
import { LogoArchivo } from '../mantenimiento/NeumaticosRequerimiento';

// Sistema › Uso de la IA (solo Administrador y Sistemas): qué se le pregunta al asistente y quién lo usa bien o mal.
// Datos de /api/sistema/asistente-uso (routes/asistente-uso-admin.js). Cada interacción queda registrada al detalle.

type Categoria = 'consulta_datos' | 'duda_sistema' | 'reporte' | 'lectura_documento' | 'fuera_de_tema' | 'abuso' | 'error' | 'limite';
type Tono = 'gray' | 'accent' | 'green' | 'amber' | 'red' | 'ink';

const CATEGORIA: Record<Categoria, { texto: string; tono: Tono; util: boolean }> = {
  consulta_datos: { texto: 'Consulta de datos', tono: 'green', util: true },
  duda_sistema: { texto: 'Duda del sistema', tono: 'green', util: true },
  reporte: { texto: 'Reporte', tono: 'green', util: true },
  lectura_documento: { texto: 'Lectura de documento', tono: 'green', util: true },
  fuera_de_tema: { texto: 'Fuera de tema', tono: 'amber', util: false },
  abuso: { texto: 'Posible abuso', tono: 'red', util: false },
  error: { texto: 'Error', tono: 'gray', util: false },
  limite: { texto: 'Llegó al límite', tono: 'gray', util: false },
};
const CATEGORIAS = Object.keys(CATEGORIA) as Categoria[];

interface Totales {
  n: number; personas: number; con_alerta: number; tokens_entrada: number; tokens_salida: number; tokens_pensamiento: number;
  tokens: number; costo: number | string | null; ms: number | null;
}
type Conteos = Record<Categoria, number | string | null>;
interface Persona extends Conteos {
  usuario_id: string; nombre: string | null; correo: string | null; rol: string | null; n: number; con_alerta: number; tokens: number;
  costo: number | string | null; ms: number | null; dias_activos: number; primera: string; ultima: string;
}
interface Resumen {
  desde: string; hasta: string; precio: { entrada_por_millon: number; salida_por_millon: number; nota: string };
  totales: Totales & Conteos; personas: Persona[];
  dias: { dia: string; n: number; tokens: number; costo: number | string; mal_uso: number; errores: number }[];
  horas: { hora: number; n: number }[];
  repetidas: { pregunta: string; n: number; personas: number; categoria: Categoria; ultima: string }[];
  modelos: { modelo: string; n: number; tokens: number; costo: number | string; ms: number }[];
  herramientas: { herramientas: string; n: number }[];
  proveedor_ia: string;
  respuestas_de_ia: number;
  ias: { modelo: string; configurado: boolean; orden: number | null; intentos: number; respondio: number; cuota_agotada: number; otros_errores: number; porcentaje: number; ms: number | null; tokens: number }[];
  funciones: { origen: string; nombre: string; usa_ia: boolean; n: number; personas: number; tokens: number; costo: number | string | null; ok: number; ms: number | null }[];
}
interface Registro {
  id: number; creado_en: string; usuario_id: string; usuario_nombre: string | null; usuario_correo: string | null; rol: string | null;
  origen: string; pregunta: string | null; respuesta: string | null; pregunta_enviada?: string | null; estado: string; categoria: Categoria;
  subcategoria: string | null; alerta: string | null; modelo: string | null; rondas: number; tokens_entrada: number; tokens_salida: number;
  tokens_pensamiento: number; tokens_total: number; costo_usd: number | string; duracion_ms: number; http_status: number | null;
  error_mensaje: string | null; reporte_tipo: string | null; reporte_formato: string | null; reporte_desde: string | null; reporte_hasta: string | null;
  consultas_dia: number | null; ip: string | null;
}
interface Herramienta { nombre: string; args: unknown; ronda: number; ms: number; ok: boolean; bytes?: number; resultado?: string; error?: string }
interface Llamada { modelo: string; estado: number | string; ms: number; tokens_entrada?: number; tokens_salida?: number; tokens_pensamiento?: number; error?: string }
interface Detalle extends Registro { user_agent: string | null; historial_n: number; herramientas: Herramienta[]; llamadas: Llamada[] }

const n0 = (v: unknown) => Number(v) || 0;
const entero = (v: unknown) => n0(v).toLocaleString('es-PE');
const usd = (v: unknown) => `US$ ${n0(v).toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 })}`;
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 0);
const ms = (v: unknown) => (n0(v) >= 1000 ? `${(n0(v) / 1000).toFixed(1)} s` : `${n0(v)} ms`);

const hoy = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
const restar = (iso: string, dias: number) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - dias); return d.toISOString().slice(0, 10); };

const utiles = (c: Conteos) => n0(c.consulta_datos) + n0(c.duda_sistema) + n0(c.reporte) + n0(c.lectura_documento);

/** Cómo usa la persona el asistente, según lo que preguntó */
function veredicto(p: Persona): { texto: string; tono: Tono } {
  const mal = n0(p.fuera_de_tema) + n0(p.abuso);
  if (n0(p.abuso) > 0) return { texto: 'Revisar: posible abuso', tono: 'red' };
  if (p.n >= 5 && pct(mal, p.n) >= 25) return { texto: 'Revisar: mucho fuera de tema', tono: 'amber' };
  if (utiles(p) === 0) return { texto: 'Sin consultas útiles', tono: 'gray' };
  return { texto: 'Uso correcto', tono: 'green' };
}

function BadgeCategoria({ c }: { c: Categoria }) {
  const k = CATEGORIA[c] ?? { texto: c, tono: 'gray' as Tono };
  return <Badge tone={k.tono}>{k.texto}</Badge>;
}

// ── Las IAs del sistema ──────────────────────────────────────────────────────

/** Qué modelos de IA tiene el sistema, cuánto responde cada uno y para qué se usa la IA */
function PanelIas({ r }: { r: Resumen }) {
  const total = r.funciones.reduce((a, f) => a + n0(f.n), 0);
  const top = r.ias.find(m => m.respondio > 0);
  return (
    <section className="au-tarjeta au-ias">
      <div className="au-ias__cab">
        <div>
          <h3>Las IAs del sistema</h3>
          <p className="au-nota">Proveedor: {r.proveedor_ia}. Los modelos se prueban en orden; si uno agota su cuota del día o falla, responde el siguiente.</p>
        </div>
        {top && (
          <div className="au-ias__top">
            <span>La que más usas</span>
            <strong>{top.modelo}</strong>
            <em>{top.porcentaje}% de las respuestas</em>
          </div>
        )}
      </div>
      <div className="au-dos">
        <div>
          <h4 className="au-sub-titulo">Modelos ({r.ias.length}) · {entero(r.respuestas_de_ia)} respuestas</h4>
          {r.ias.length ? (
            <ul className="au-modelos">
              {r.ias.map(m => (
                <li key={m.modelo}>
                  <div className="au-modelo__fila">
                    <strong>{m.modelo}</strong>
                    {m.orden && <Badge tone="gray">{m.orden}.º en la cadena</Badge>}
                    {!m.configurado && <Badge tone="amber">ya no configurado</Badge>}
                    {top && m.modelo === top.modelo && <Badge tone="green">más usada</Badge>}
                    <span className="au-modelo__pct">{m.porcentaje}%</span>
                  </div>
                  <div className="au-modelo__barra"><span style={{ width: `${Math.max(m.porcentaje, m.respondio ? 1.5 : 0)}%` }} /></div>
                  <div className="au-sub">
                    {entero(m.respondio)} respuestas · {entero(m.intentos)} intentos
                    {m.cuota_agotada ? ` · ${entero(m.cuota_agotada)} sin cuota` : ''}
                    {m.otros_errores ? ` · ${entero(m.otros_errores)} con error` : ''}
                    {m.ms != null ? ` · ${ms(m.ms)} de media` : ''}
                    {m.tokens ? ` · ${entero(m.tokens)} tokens` : ''}
                  </div>
                </li>
              ))}
            </ul>
          ) : <p className="au-vacio">No hay modelos configurados.</p>}
        </div>
        <div>
          <h4 className="au-sub-titulo">Para qué se usa · {entero(total)} usos</h4>
          {r.funciones.length ? (
            <ul className="au-modelos">
              {r.funciones.map(f => {
                const porc = total ? Math.round((n0(f.n) / total) * 1000) / 10 : 0;
                return (
                  <li key={f.origen}>
                    <div className="au-modelo__fila">
                      <strong>{f.nombre}</strong>
                      {!f.usa_ia && <Badge tone="gray">sin IA</Badge>}
                      <span className="au-modelo__pct">{porc}%</span>
                    </div>
                    <div className="au-modelo__barra au-modelo__barra--funcion"><span style={{ width: `${Math.max(porc, 1.5)}%` }} /></div>
                    <div className="au-sub">{entero(f.n)} usos · {entero(f.personas)} personas{f.usa_ia ? ` · ${usd(f.costo)}` : ''}{f.ms != null ? ` · ${ms(f.ms)} de media` : ''}</div>
                  </li>
                );
              })}
            </ul>
          ) : <p className="au-vacio">Sin usos en el período.</p>}
        </div>
      </div>
    </section>
  );
}

// ── Resumen ───────────────────────────────────────────────────────────────────

function Barras({ datos, etiqueta, valor, color }: { datos: { k: string; v: number }[]; etiqueta: (k: string) => string; valor: (v: number) => string; color?: string }) {
  const max = Math.max(1, ...datos.map(d => d.v));
  return (
    <div className="au-barras" role="img" aria-label="Gráfico de barras">
      {datos.map(d => (
        <div key={d.k} className="au-barra" title={`${etiqueta(d.k)}: ${valor(d.v)}`}>
          <span className="au-barra__fill" style={{ height: `${Math.max(3, (d.v / max) * 100)}%`, background: color }} />
          <span className="au-barra__txt">{etiqueta(d.k)}</span>
        </div>
      ))}
    </div>
  );
}

function PanelResumen({ r, alAbrirPersona }: { r: Resumen; alAbrirPersona: (id: string) => void }) {
  const t = r.totales;
  const bien = utiles(t);
  const horasCompletas = Array.from({ length: 24 }, (_, h) => ({ k: String(h), v: n0(r.horas.find(x => x.hora === h)?.n) }));
  return (
    <div className="au-bloques">
      <div className="apigw-metricas">
        <div className="apigw-metrica"><span className="apigw-metrica__icono"><Bot size={16} /></span><span>Consultas</span><strong>{entero(t.n)}</strong></div>
        <div className="apigw-metrica"><span className="apigw-metrica__icono"><Users size={16} /></span><span>Personas que lo usan</span><strong>{entero(t.personas)}</strong></div>
        <div className="apigw-metrica"><span className="apigw-metrica__icono"><Activity size={16} /></span><span>Uso útil</span><strong>{pct(bien, n0(t.n))}%</strong></div>
        <div className="apigw-metrica"><span className="apigw-metrica__icono"><ShieldAlert size={16} /></span><span>Fuera de tema o abuso</span><strong>{entero(n0(t.fuera_de_tema) + n0(t.abuso))}</strong></div>
        <div className="apigw-metrica"><span className="apigw-metrica__icono"><CircleDollarSign size={16} /></span><span>Costo estimado</span><strong>{usd(t.costo)}</strong></div>
        <div className="apigw-metrica"><span className="apigw-metrica__icono"><Clock size={16} /></span><span>Tiempo medio</span><strong>{ms(t.ms)}</strong></div>
      </div>

      <PanelIas r={r} />

      <section className="au-tarjeta">
        <h3>Qué se le pregunta</h3>
        <div className="au-categorias">
          {CATEGORIAS.map(c => {
            const cantidad = n0(t[c]);
            return (
              <div key={c} className="au-categoria">
                <BadgeCategoria c={c} />
                <strong>{entero(cantidad)}</strong>
                <span>{pct(cantidad, n0(t.n))}%</span>
              </div>
            );
          })}
        </div>
      </section>

      <div className="au-dos">
        <section className="au-tarjeta">
          <h3>Consultas por día</h3>
          {r.dias.length ? <Barras datos={r.dias.map(d => ({ k: d.dia, v: n0(d.n) }))} etiqueta={k => k.slice(8) + '/' + k.slice(5, 7)} valor={v => `${v} consultas`} /> : <p className="au-vacio">Sin consultas en el período.</p>}
        </section>
        <section className="au-tarjeta">
          <h3>Por hora del día (Lima)</h3>
          <Barras datos={horasCompletas} etiqueta={k => `${k}h`} valor={v => `${v} consultas`} color="var(--accent)" />
        </section>
      </div>

      <section className="au-tarjeta">
        <h3>Preguntas que más se repiten</h3>
        {r.repetidas.length ? (
          <div className="apigw-tabla-caja">
            <table className="apigw-tabla">
              <thead><tr><th>Pregunta</th><th>Veces</th><th>Personas</th><th>Tipo</th><th>Última</th></tr></thead>
              <tbody>
                {r.repetidas.map((q, i) => (
                  <tr key={i}><td className="au-texto">{q.pregunta}</td><td>{q.n}</td><td>{q.personas}</td><td><BadgeCategoria c={q.categoria} /></td><td>{formatFechaHoraPe(q.ultima)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <p className="au-vacio">Todavía no hay preguntas repetidas.</p>}
      </section>

      <div className="au-dos">
        <section className="au-tarjeta">
          <h3>Datos que más consultan</h3>
          {r.herramientas.length ? (
            <ul className="au-lista">{r.herramientas.map((h, i) => <li key={i}><span>{h.herramientas}</span><strong>{h.n}</strong></li>)}</ul>
          ) : <p className="au-vacio">Sin consultas de datos.</p>}
        </section>
        <section className="au-tarjeta">
          <h3>Modelos usados</h3>
          {r.modelos.length ? (
            <ul className="au-lista">{r.modelos.map((m, i) => <li key={i}><span>{m.modelo} · {ms(m.ms)} · {usd(m.costo)}</span><strong>{m.n}</strong></li>)}</ul>
          ) : <p className="au-vacio">Sin llamadas al modelo.</p>}
          <p className="au-nota">{r.precio.nota} Precios usados: US$ {r.precio.entrada_por_millon} por millón de tokens de entrada y US$ {r.precio.salida_por_millon} de salida.</p>
        </section>
      </div>

      <section className="au-tarjeta">
        <h3>Quién lo usa</h3>
        <TablaPersonas personas={r.personas.slice(0, 5)} alAbrirPersona={alAbrirPersona} />
        {r.personas.length > 5 && <p className="au-nota">Las demás personas están en la pestaña «Personas».</p>}
      </section>
    </div>
  );
}

// ── Personas ──────────────────────────────────────────────────────────────────

function TablaPersonas({ personas, alAbrirPersona }: { personas: Persona[]; alAbrirPersona: (id: string) => void }) {
  if (!personas.length) return <p className="au-vacio">Nadie usó el asistente en este período.</p>;
  return (
    <div className="apigw-tabla-caja">
      <table className="apigw-tabla au-tabla-personas">
        <thead>
          <tr><th>Persona</th><th>Consultas</th><th>Datos</th><th>Dudas</th><th>Reportes</th><th>Fuera de tema</th><th>Abuso</th><th>Errores</th><th>Uso útil</th><th>Tokens</th><th>Costo</th><th>Última vez</th><th>Valoración</th></tr>
        </thead>
        <tbody>
          {personas.map(p => {
            const v = veredicto(p);
            return (
              <tr key={p.usuario_id} className="au-fila" onClick={() => alAbrirPersona(p.usuario_id)} tabIndex={0}
                onKeyDown={e => { if (e.key === 'Enter') alAbrirPersona(p.usuario_id); }}>
                <td><strong>{p.nombre || p.correo || p.usuario_id}</strong><div className="au-sub">{p.rol || '—'}</div></td>
                <td>{entero(p.n)}</td>
                <td>{entero(p.consulta_datos)}</td>
                <td>{entero(p.duda_sistema)}</td>
                <td>{entero(p.reporte)}</td>
                <td>{entero(p.fuera_de_tema)}</td>
                <td>{entero(p.abuso)}</td>
                <td>{entero(n0(p.error) + n0(p.limite))}</td>
                <td>{pct(utiles(p), p.n)}%</td>
                <td>{entero(p.tokens)}</td>
                <td>{usd(p.costo)}</td>
                <td>{formatFechaHoraPe(p.ultima)}</td>
                <td><Badge tone={v.tono}>{v.texto}</Badge></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ── Registro (cada interacción) ───────────────────────────────────────────────

const POR_PAGINA = 50;

function bloqueJson(v: unknown) {
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

function DetalleSheet({ id, onClose }: { id: number | null; onClose: () => void }) {
  const q = useQuery({
    queryKey: ['sistema', 'asistente-uso', 'detalle', id],
    enabled: id != null,
    queryFn: async () => (await api<{ data: Detalle }>(`/sistema/asistente-uso/registros/${id}`)).data,
  });
  const d = q.data;
  return (
    <Sheet open={id != null} onClose={onClose} title={d ? `Consulta ${d.id}` : 'Consulta'} ancho>
      {q.isLoading ? <PageLoader /> : q.isError ? <Notice tone="error">{errorMessage(q.error)}</Notice> : d && (
        <div className="au-detalle">
          <div className="au-chips">
            <BadgeCategoria c={d.categoria} />
            {d.subcategoria && <Badge tone="gray">{d.subcategoria}</Badge>}
            <Badge tone={d.estado === 'ok' ? 'green' : d.estado === 'fuera_tema' ? 'amber' : 'red'}>{d.estado}</Badge>
            {d.alerta && <Badge tone="red">Alerta: {d.alerta}</Badge>}
          </div>
          <dl className="au-datos">
            <div><dt>Cuándo</dt><dd>{formatFechaHoraPe(d.creado_en)}</dd></div>
            <div><dt>Persona</dt><dd>{d.usuario_nombre || '—'} · {d.usuario_correo || d.usuario_id} · {d.rol || 'sin rol'}</dd></div>
            <div><dt>Origen</dt><dd>{d.origen}</dd></div>
            <div><dt>Modelo</dt><dd>{d.modelo || '—'} · {d.rondas} ronda(s) de herramientas</dd></div>
            <div><dt>Tokens</dt><dd>{entero(d.tokens_entrada)} entrada · {entero(d.tokens_salida)} salida · {entero(d.tokens_pensamiento)} razonamiento = {entero(d.tokens_total)}</dd></div>
            <div><dt>Costo estimado</dt><dd>{usd(d.costo_usd)}</dd></div>
            <div><dt>Duración</dt><dd>{ms(d.duracion_ms)}{d.http_status ? ` · HTTP ${d.http_status}` : ''}</dd></div>
            <div><dt>Consultas ese día</dt><dd>{d.consultas_dia ?? '—'}</dd></div>
            <div><dt>Historial enviado</dt><dd>{d.historial_n} mensaje(s) anteriores</dd></div>
            <div><dt>IP</dt><dd>{d.ip || '—'}</dd></div>
            <div><dt>Navegador</dt><dd className="au-texto">{d.user_agent || '—'}</dd></div>
            {d.reporte_tipo && <div><dt>Reporte</dt><dd>{d.reporte_tipo} {d.reporte_formato ? `(${d.reporte_formato})` : ''} {d.reporte_desde ? `del ${d.reporte_desde} al ${d.reporte_hasta || d.reporte_desde}` : ''}</dd></div>}
            {d.error_mensaje && <div><dt>Error</dt><dd>{d.error_mensaje}</dd></div>}
          </dl>

          <h4>Lo que escribió</h4>
          <pre className="au-pre">{d.pregunta || '—'}</pre>
          {d.pregunta_enviada && d.pregunta_enviada !== d.pregunta && (
            <>
              <h4>Lo que se envió a la IA (con datos personales ocultos)</h4>
              <pre className="au-pre">{d.pregunta_enviada}</pre>
            </>
          )}
          <h4>Lo que respondió</h4>
          <pre className="au-pre">{d.respuesta || '—'}</pre>

          <h4>Herramientas que usó ({d.herramientas.length})</h4>
          {d.herramientas.length ? d.herramientas.map((h, i) => (
            <details key={i} className="au-herramienta">
              <summary>
                <strong>{h.nombre}</strong> · ronda {h.ronda} · {ms(h.ms)} · {h.ok ? 'bien' : 'con error'}{h.bytes != null ? ` · ${entero(h.bytes)} caracteres` : ''}
              </summary>
              <div className="au-sub">Argumentos</div>
              <pre className="au-pre">{bloqueJson(h.args)}</pre>
              <div className="au-sub">Resultado</div>
              <pre className="au-pre">{h.error || h.resultado || '—'}</pre>
            </details>
          )) : <p className="au-vacio">No consultó datos.</p>}

          <h4>Intentos con modelos ({d.llamadas.length})</h4>
          {d.llamadas.length ? (
            <div className="apigw-tabla-caja">
              <table className="apigw-tabla">
                <thead><tr><th>Modelo</th><th>Respuesta</th><th>Tiempo</th><th>Entrada</th><th>Salida</th><th>Razonamiento</th></tr></thead>
                <tbody>
                  {d.llamadas.map((l, i) => (
                    <tr key={i}><td>{l.modelo}</td><td>{String(l.estado)}{l.error ? ` — ${l.error}` : ''}</td><td>{ms(l.ms)}</td><td>{entero(l.tokens_entrada)}</td><td>{entero(l.tokens_salida)}</td><td>{entero(l.tokens_pensamiento)}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="au-vacio">No llamó a ningún modelo.</p>}
        </div>
      )}
    </Sheet>
  );
}

function PanelRegistro({ desde, hasta, personas, usuarioInicial, onUsuario }: {
  desde: string; hasta: string; personas: Persona[]; usuarioInicial: string; onUsuario: (id: string) => void;
}) {
  const [categoria, setCategoria] = useState('');
  const [estado, setEstado] = useState('');
  const [soloAlertas, setSoloAlertas] = useState(false);
  const [texto, setTexto] = useState('');
  const [busqueda, setBusqueda] = useState('');
  const [pagina, setPagina] = useState(1);
  const [abierto, setAbierto] = useState<number | null>(null);
  const [exportando, setExportando] = useState(false);

  const parametros = useMemo(() => ({
    desde, hasta, usuario: usuarioInicial || undefined, categoria: categoria || undefined, estado: estado || undefined,
    alerta: soloAlertas ? '1' : undefined, q: busqueda || undefined,
  }), [desde, hasta, usuarioInicial, categoria, estado, soloAlertas, busqueda]);

  const q = useQuery({
    queryKey: ['sistema', 'asistente-uso', 'registros', parametros, pagina],
    placeholderData: keepPreviousData,
    queryFn: () => api<{ total: number; data: Registro[] }>('/sistema/asistente-uso/registros', { query: { ...parametros, pagina, por_pagina: POR_PAGINA } }),
  });
  const total = q.data?.total ?? 0;
  const paginas = Math.max(1, Math.ceil(total / POR_PAGINA));

  async function exportar() {
    setExportando(true);
    try {
      const r = await api<{ data: Registro[] }>('/sistema/asistente-uso/registros', { query: { ...parametros, completo: '1', por_pagina: 5000, pagina: 1 } });
      await exportarExcel('Uso-de-la-IA', 'Uso de la IA',
        ['Fecha', 'Persona', 'Correo', 'Rol', 'Origen', 'Categoría', 'Detalle', 'Alerta', 'Estado', 'Pregunta', 'Respuesta', 'Modelo', 'Rondas', 'Tokens entrada', 'Tokens salida', 'Tokens razonamiento', 'Costo US$', 'Duración ms', 'HTTP', 'Error', 'IP'],
        r.data.map(x => [formatFechaHoraPe(x.creado_en), x.usuario_nombre ?? '', x.usuario_correo ?? '', x.rol ?? '', x.origen, CATEGORIA[x.categoria]?.texto ?? x.categoria, x.subcategoria ?? '',
          x.alerta ?? '', x.estado, x.pregunta ?? '', x.respuesta ?? '', x.modelo ?? '', x.rondas, x.tokens_entrada, x.tokens_salida, x.tokens_pensamiento, n0(x.costo_usd), x.duracion_ms, x.http_status ?? '', x.error_mensaje ?? '', x.ip ?? '']));
    } finally { setExportando(false); }
  }

  return (
    <div className="au-bloques">
      <div className="au-filtros">
        <Field label="Persona">
          {p => (
            <SelectInput {...p} value={usuarioInicial} onChange={e => { onUsuario(e.target.value); setPagina(1); }}>
              <option value="">Todas</option>
              {personas.map(x => <option key={x.usuario_id} value={x.usuario_id}>{x.nombre || x.correo || x.usuario_id} ({x.n})</option>)}
            </SelectInput>
          )}
        </Field>
        <Field label="Tipo">
          {p => (
            <SelectInput {...p} value={categoria} onChange={e => { setCategoria(e.target.value); setPagina(1); }}>
              <option value="">Todos</option>
              {CATEGORIAS.map(c => <option key={c} value={c}>{CATEGORIA[c].texto}</option>)}
            </SelectInput>
          )}
        </Field>
        <Field label="Estado">
          {p => (
            <SelectInput {...p} value={estado} onChange={e => { setEstado(e.target.value); setPagina(1); }}>
              <option value="">Todos</option>
              <option value="ok">Respondió</option>
              <option value="fuera_tema">Fuera de tema</option>
              <option value="error">Error</option>
              <option value="limite">Límite diario</option>
            </SelectInput>
          )}
        </Field>
        <Field label="Buscar en preguntas y respuestas">
          {p => <TextInput {...p} value={texto} onChange={e => setTexto(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { setBusqueda(texto.trim()); setPagina(1); } }} placeholder="Escribe y pulsa Enter" />}
        </Field>
        <label className="au-check"><input type="checkbox" checked={soloAlertas} onChange={e => { setSoloAlertas(e.target.checked); setPagina(1); }} /> Solo con alerta</label>
        <Button variant="secondary" icon={<LogoArchivo tipo="excel" />} loading={exportando} disabled={!total} onClick={exportar}>Excel</Button>
      </div>

      {q.isError && <Notice tone="error">{errorMessage(q.error)}</Notice>}
      {q.isLoading ? <PageLoader /> : !q.data?.data.length ? (
        <EmptyState icon={<Search size={22} />} title="Sin registros">No hay consultas con esos filtros en el período.</EmptyState>
      ) : (
        <>
          <div className="apigw-tabla-caja">
            <table className="apigw-tabla au-tabla-registro">
              <thead><tr><th>Cuándo</th><th>Persona</th><th>Tipo</th><th>Pregunta</th><th>Respuesta</th><th>Modelo</th><th>Tokens</th><th>Costo</th><th>Tiempo</th></tr></thead>
              <tbody>
                {q.data.data.map(x => (
                  <tr key={x.id} className="au-fila" onClick={() => setAbierto(x.id)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setAbierto(x.id); }}>
                    <td>{formatFechaHoraPe(x.creado_en)}</td>
                    <td>{x.usuario_nombre || x.usuario_correo || x.usuario_id}</td>
                    <td><BadgeCategoria c={x.categoria} />{x.alerta && <div className="au-sub au-alerta">⚠ {x.alerta}</div>}</td>
                    <td className="au-texto">{x.pregunta || '—'}</td>
                    <td className="au-texto">{x.respuesta || x.error_mensaje || '—'}</td>
                    <td>{x.modelo || '—'}</td>
                    <td>{entero(x.tokens_total)}</td>
                    <td>{usd(x.costo_usd)}</td>
                    <td>{ms(x.duracion_ms)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="au-paginas">
            <Button variant="secondary" icon={<ChevronLeft size={16} />} disabled={pagina <= 1} onClick={() => setPagina(p => p - 1)}>Anterior</Button>
            <span>Página {pagina} de {paginas} · {entero(total)} consultas</span>
            <Button variant="secondary" disabled={pagina >= paginas} onClick={() => setPagina(p => p + 1)}>Siguiente <ChevronRight size={16} /></Button>
          </div>
        </>
      )}
      <DetalleSheet id={abierto} onClose={() => setAbierto(null)} />
    </div>
  );
}

// ── Página ────────────────────────────────────────────────────────────────────

type Pestana = 'resumen' | 'personas' | 'registro';

export function AsistenteUsoPage() {
  const [hasta, setHasta] = useState(hoy());
  const [desde, setDesde] = useState(restar(hoy(), 29));
  const [pestana, setPestana] = useState<Pestana>('resumen');
  const [usuario, setUsuario] = useState('');
  const sinMovimiento = useReducedMotion();

  const q = useQuery({
    queryKey: ['sistema', 'asistente-uso', 'resumen', desde, hasta],
    queryFn: () => api<Resumen & { ok: boolean }>('/sistema/asistente-uso/resumen', { query: { desde, hasta } }),
  });
  const r = q.data;

  const rapidos: { texto: string; dias: number }[] = [{ texto: 'Hoy', dias: 0 }, { texto: '7 días', dias: 6 }, { texto: '30 días', dias: 29 }, { texto: '90 días', dias: 89 }];
  const pestanas: { id: Pestana; etiqueta: string; n?: number }[] = [
    { id: 'resumen', etiqueta: 'Resumen' }, { id: 'personas', etiqueta: 'Personas', n: r?.personas.length }, { id: 'registro', etiqueta: 'Registro', n: r ? n0(r.totales.n) : undefined },
  ];

  return (
    <Page>
      <PageHeader eyebrow="Sistema" title="Uso de la IA" subtitle="Qué le preguntan al asistente, quién lo usa bien, quién se sale del tema y cuánto cuesta. Solo Administrador y Sistemas." />

      <div className="au-rango">
        <div className="au-rapidos" role="group" aria-label="Período rápido">
          {rapidos.map(x => (
            <button key={x.texto} type="button" className="chip" aria-pressed={hasta === hoy() && desde === restar(hoy(), x.dias)}
              onClick={() => { setHasta(hoy()); setDesde(restar(hoy(), x.dias)); }}>{x.texto}</button>
          ))}
        </div>
        <Field label="Desde">{p => <TextInput {...p} type="date" value={desde} max={hasta} onChange={e => e.target.value && setDesde(e.target.value)} />}</Field>
        <Field label="Hasta">{p => <TextInput {...p} type="date" value={hasta} min={desde} max={hoy()} onChange={e => e.target.value && setHasta(e.target.value)} />}</Field>
      </div>

      <div className="apigw-pestanas" role="tablist" aria-label="Secciones del uso de la IA">
        {pestanas.map(t => (
          <button key={t.id} type="button" role="tab" aria-selected={pestana === t.id}
            className={`apigw-pestana${pestana === t.id ? ' apigw-pestana--on' : ''}`} onClick={() => setPestana(t.id)}>
            {pestana === t.id && (
              <motion.span layoutId="au-pestana-fondo" className="apigw-pestana__fondo"
                transition={sinMovimiento ? { duration: 0 } : { type: 'spring', bounce: 0, duration: 0.35 }} />
            )}
            <span className="apigw-pestana__texto">{t.etiqueta}{t.n != null && <em>{entero(t.n)}</em>}</span>
          </button>
        ))}
      </div>

      {q.isLoading ? <PageLoader /> : q.isError ? <Notice tone="error">{errorMessage(q.error)}</Notice> : r && (
        <>
          {pestana === 'resumen' && <PanelResumen r={r} alAbrirPersona={id => { setUsuario(id); setPestana('registro'); }} />}
          {pestana === 'personas' && <TablaPersonas personas={r.personas} alAbrirPersona={id => { setUsuario(id); setPestana('registro'); }} />}
          {pestana === 'registro' && <PanelRegistro desde={desde} hasta={hasta} personas={r.personas} usuarioInicial={usuario} onUsuario={setUsuario} />}
        </>
      )}
    </Page>
  );
}

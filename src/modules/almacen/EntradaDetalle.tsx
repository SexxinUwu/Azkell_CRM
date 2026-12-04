import '../../core/ui/acciones-iconos.css';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Ban, Check, CircleAlert, Eye, FileText, Package, Paperclip, Plus, Shield, Trash2, X } from 'lucide-react';
import { FilePdf, Pencil } from '../../core/ui/IconosArchivo';
import { Button } from '../../core/ui/Button';
import { BotonTip } from '../../core/ui/BotonTip';
import { formatFechaHoraPe, formatFechaPe, formatMoneda } from '../../core/lib/format';
import { type EntradaInv, type RecepcionOC } from './api';
import {
  codigoLimpio, desgloseIgv, esCredito, etiquetaEstadoOrden, esServicio,
  numeroALetras, recepcionDe, situacionOt, type TonoEstado,
} from './entradaReglas';
import { documentosDe } from './ordenesSeguimiento';
import { ArticulosRecepcion } from './ordenesUi';
import { LlantasDeLinea, useLlantasReencauche } from './LlantasReencaucheOrden';
import { motivoDeSubMotivo } from './motivosCatalogo';
import { useMotivosGastos } from '../tesoreria/api';
import './entradas.css';

interface Props {
  entrada: EntradaInv;
  /** Recepción de la orden (fechas y cantidades de cada entrega), si ya está en Recepciones */
  recepcion?: RecepcionOC;
  /** Lo que llegó de cada línea; null mientras carga */
  recibidos?: Array<number | null> | null;
  onVolver: () => void;
  onEditar?: () => void;
  onAdjuntos?: () => void;
  /** Confirma el pago (Tesorería). Va en el menú: este módulo no paga. */
  onAnular?: () => void;
  onEliminar?: () => void;
  onPdf: () => void;
  onVistaPrevia: () => void;
  generandoPdf: boolean;
  /** Unidad de medida de un artículo (la línea no la guarda) */
  unidadDe: (inventarioId: string | null) => string | null;
}

export type EstadoPaso = 'hecho' | 'actual' | 'alerta' | 'rojo' | 'pendiente';

const TONO_BADGE: Record<TonoEstado, string> = {
  gray: 'oc-estado--gris', green: 'oc-estado--verde', sky: 'oc-estado--azul', teal: 'oc-estado--turquesa', amber: 'badge--amber', red: 'badge--red',
};

/** Saca la nota de gerencia de una observación: "[Nota Gerencia: texto]" → "texto" */
function notaGerencia(texto: string): string {
  const t = texto.trim();
  const m = t.match(/\[Nota Gerencia:\s*([^\]]+)\]/i);
  return (m ? m[1] : t.replace(/\[Nota Gerencia:\s*/gi, '').replace(/\]/g, '')).trim();
}

const fechaCorta = (s: string | null | undefined) => (s ? formatFechaPe(String(s).split(/[T ]/)[0]) : '—');

/** Suma días a una fecha AAAA-MM-DD */
function masDias(iso: string, dias: number): string {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + dias);
  return d.toISOString().slice(0, 10);
}

interface PasoRecorrido { titulo: string; texto: ReactNode; estado: EstadoPaso }

export function EntradaDetalle({
  entrada: e, recepcion, recibidos, onEditar, onAdjuntos, onAnular, onEliminar, onPdf, onVistaPrevia, generandoPdf, unidadDe,
}: Props) {
  const items = useMemo(() => (e.items ?? []).map(it => ({ ...it, item_unidad: it.item_unidad || unidadDe(it.inventario_id) || undefined })), [e.items, unidadDe]);
  const moneda = e.moneda === 'USD' ? 'USD' : 'PEN';
  const tcOrden = Number(e.tipo_cambio) || 0;
  const totalOrdenDetalle = e.total_oc != null ? (Number(e.total_oc) || 0) : (moneda === 'USD' && tcOrden > 0 ? (Number(e.total_pen) || 0) / tcOrden : (Number(e.total_pen) || 0));
  const totalCalc = items.reduce((s, it) => s + (Number(it.importe) || (Number(it.cantidad) || 0) * (Number(it.costo_unitario) || 0)), 0);
  const totalReal = totalCalc > 0 ? totalCalc : totalOrdenDetalle;
  const { gravado, igv, conIgv } = desgloseIgv(totalReal, e.tipo_igv);
  const av = recepcionDe(e);
  // Reencauche: las llantas que cubre cada línea de servicio (aparecen debajo de su línea)
  const llantasReenc = useLlantasReencauche(e.id, items.some(it => /^SERV-/i.test(it.inventario_id ?? ''))).data ?? [];
  const pct = av.pedido > 0 ? Math.min(100, Math.round((av.recibido / av.pedido) * 100)) : 0;

  const est = String(e.estado || 'REGISTRADA').toUpperCase().trim();
  const rechazado = est.includes('RECHAZAD');
  const anulado = est.includes('ANULAD') || rechazado;
  const observado = est.includes('OBSERVAD');
  const aprobado = ['APROBADO', 'APROBADA', 'AUTORIZADO', 'AUTORIZADA'].includes(est);
  const procesado = ['PROCESADO', 'PROCESADA', 'PAGADO', 'PAGADA'].includes(est);
  const aprobadoReal = aprobado || procesado || av.estado === 'COMPLETO';
  const aprobador = e.aprobador_nombre || e.aprobado_por || (aprobadoReal ? (e.autoriza || 'Gerencia') : '');
  const etiqueta = etiquetaEstadoOrden(e);
  const contado = !esCredito(e.condicion_pago);
  const diasCredito = Number(e.dias_credito || e.dias_pagar) || 0;
  const pagoOk = procesado || !!e.fecha_pago;
  const fechaIso = String(e.fecha || e.created_at || '').split(/[T ]/)[0];

  // Aviso solo cuando la orden se detuvo (anulada u observada)
  let aviso: { tono: string; titulo: string; texto: string } | null = null;
  // Rechazada (Gerencia no la aprobó) y anulada (se dio de baja) son cosas distintas: cada una con quién, cuándo y por qué
  const quienRechazo = e.aprobador_nombre || e.aprobado_por || 'Gerencia';
  const fechaRechazo = e.fecha_rechazo || e.fecha_aprobacion || null;
  const motivoRechazo = (e.motivo_rechazo || (/\[Nota Gerencia/i.test(e.observaciones || '') ? notaGerencia(e.observaciones || '') : '') || '').trim();
  const motivoAnulacion = notaGerencia(e.motivo_anulacion || '').trim();
  if (rechazado) {
    aviso = {
      tono: 'oc-banner--rojo', titulo: 'RECHAZADA',
      texto: `Rechazada por ${quienRechazo}${fechaRechazo ? ` el ${formatFechaHoraPe(fechaRechazo)}` : ''} · ${motivoRechazo ? `Motivo: “${motivoRechazo}”` : 'No dejó motivo'}.`,
    };
  } else if (anulado) {
    const quien = e.anulado_por ? `Anulada por ${e.anulado_por}${e.fecha_anulacion ? ` el ${formatFechaHoraPe(e.fecha_anulacion)}` : ''}` : 'No quedó registrado quién la anuló';
    aviso = { tono: 'oc-banner--rojo', titulo: 'ANULADA', texto: `${quien} · ${motivoAnulacion ? `Motivo: “${motivoAnulacion}”` : 'Sin motivo registrado'}.` };
  } else if (observado) {
    const obs = notaGerencia(e.observaciones || '');
    aviso = { tono: 'oc-banner--ambar', titulo: 'OBSERVADA', texto: obs ? `Observación${aprobador ? ` (${aprobador})` : ''}: “${obs}”` : 'Requiere subsanación o visto bueno de Gerencia.' };
  }

  // Entregas de la recepción, agrupadas por fecha de recepción
  const entregas = useMemo(() => {
    const m = new Map<string, { fecha: string; usuario: string; unidades: number }>();
    (recepcion?.historial_recepciones ?? []).forEach(h => {
      const k = String(h.recepcion_id);
      const x = m.get(k) ?? { fecha: h.fecha_recepcion, usuario: h.usuario || '', unidades: 0 };
      x.unidades += Number(h.cantidad_recibida) || 0;
      m.set(k, x);
    });
    return [...m.values()].sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)));
  }, [recepcion]);

  // Recorrido de la orden (solo para ver: aprobar, recibir y pagar se hacen en sus módulos)
  const f = (n: number) => n.toLocaleString('es-PE', { maximumFractionDigits: 2 });
  const recorrido: PasoRecorrido[] = [
    { titulo: 'Registrada', estado: 'hecho', texto: <>{e.created_at ? formatFechaHoraPe(e.created_at) : fechaCorta(e.fecha)}{(e.creador_nombre || e.creado_por) ? <> · por {e.creador_nombre || e.creado_por}</> : null}</> },
    rechazado ? { titulo: 'Rechazada por Gerencia', estado: 'rojo', texto: `${quienRechazo}${fechaRechazo ? ` · ${formatFechaHoraPe(fechaRechazo)}` : ''}${motivoRechazo ? ` · “${motivoRechazo}”` : ''}` }
      : anulado ? { titulo: 'Anulada', estado: 'rojo', texto: e.anulado_por ? `${e.anulado_por}${e.fecha_anulacion ? ` · ${formatFechaHoraPe(e.fecha_anulacion)}` : ''}${motivoAnulacion ? ` · “${motivoAnulacion}”` : ''}` : 'Sin registro de quién la anuló' }
      : observado ? { titulo: 'Observada por Gerencia', estado: 'alerta', texto: aprobador || 'Requiere subsanación' }
      : aprobadoReal ? { titulo: 'Aprobada por Gerencia', estado: 'hecho', texto: `${aprobador}${e.fecha_aprobacion ? ` · ${fechaCorta(e.fecha_aprobacion)}` : ''}` }
      : { titulo: 'Espera aprobación', estado: 'actual', texto: e.autoriza ? `La autoriza ${e.autoriza}` : 'En Gerencia' },
  ];
  if (!anulado && av.estado !== 'SIN_ITEMS') {
    recorrido.push({
      titulo: av.estado === 'COMPLETO' ? 'Recepcionada' : av.estado === 'PARCIAL' ? `Recepción en almacén · ${pct} %` : 'Recepción en almacén',
      estado: av.estado === 'COMPLETO' ? 'hecho' : av.estado === 'PARCIAL' ? 'actual' : 'pendiente',
      texto: entregas.length
        ? <span className="ocd-entregas">{entregas.map((x, i) => <span key={i}>{fechaCorta(x.fecha)}: {f(x.unidades)} {x.unidades === 1 ? 'unidad' : 'unidades'}{x.usuario ? ` · ${x.usuario}` : ''}</span>)}</span>
        : av.estado === 'COMPLETO' ? `Llegaron ${f(av.recibido)} de ${f(av.pedido)}` : av.estado === 'PARCIAL' ? `Llegaron ${f(av.recibido)} de ${f(av.pedido)}`
        : contado && !pagoOk ? 'Al contado: se recibe después del pago' : 'Aún no llega nada',
    });
  }
  if (!anulado) {
    const vence = !contado && diasCredito && fechaIso ? masDias(fechaIso, diasCredito) : null;
    recorrido.push({
      titulo: pagoOk ? 'Pagada por Tesorería' : 'Pago por Tesorería',
      estado: pagoOk ? 'hecho' : 'pendiente',
      texto: pagoOk ? `${e.pagado_por || 'Tesorería'}${e.fecha_pago ? ` · ${fechaCorta(e.fecha_pago)}` : ''}${e.numero_operacion ? ` · Op. ${e.numero_operacion}` : ''}`
        : vence ? `Vence el ${formatFechaPe(vence)} (crédito ${diasCredito} días)` : 'Al contado',
    });
  }

  const d = documentosDe(e);
  // El voucher solo se ve: lo carga Tesorería desde su módulo al pagar
  const docs: Array<{ nombre: string; url: string | null; nota: string; subible: boolean }> = [
    { nombre: 'Cotización', url: d.cotizacion, nota: 'Del proveedor, antes de aprobar', subible: true },
    { nombre: 'Factura', url: d.factura, nota: 'Llega con la mercadería', subible: true },
    { nombre: 'Voucher', url: d.voucher, nota: 'Lo carga Tesorería al pagar', subible: false },
  ];
  const listos = docs.filter(x => x.url).length;

  // Motivos: los mismos campos del formulario
  const motivosQ = useMotivosGastos();
  const naturaleza = motivoDeSubMotivo(motivosQ.data ?? [], e.sub_motivo);
  const esSrv = esServicio(e.tipo_orden);
  const tituloTipo = esSrv ? 'Orden de servicio' : 'Orden de compra';
  const ot = situacionOt(e);
  const pagoTexto = contado ? 'Al contado' : `Crédito${diasCredito ? ` ${diasCredito} días` : ''}`;

  // Acciones como iconos de color: con mouse, el nombre sale al pasar; en pantallas táctiles va debajo del icono
  const acciones: Array<{ tip: string; corto: string; tono: string; icono: ReactNode; onClick: () => void; ocupado?: boolean } | false> = [
    { tip: 'Descargar PDF', corto: 'PDF', tono: 'rojo', icono: <FilePdf size={17} />, onClick: onPdf, ocupado: generandoPdf },
    { tip: 'Vista previa', corto: 'Vista', tono: 'azul', icono: <Eye size={17} />, onClick: onVistaPrevia },
    !!onEditar && { tip: 'Editar orden', corto: 'Editar', tono: 'naranja', icono: <Pencil size={17} />, onClick: () => onEditar?.() },
    !!onAnular && { tip: 'Anular orden', corto: 'Anular', tono: 'ambar', icono: <Ban size={17} />, onClick: () => onAnular?.() },
    !!onEliminar && { tip: 'Eliminar orden', corto: 'Eliminar', tono: 'rojo', icono: <Trash2 size={17} />, onClick: () => onEliminar?.() },
  ];

  return (
    <div className="ocd">
      <header className="ocd-cab">
        <div className="ocd-cab__izq">
          <div className="ocd-cab__chips">
            <span className="ocd-cab__codigo oc-mono">{esSrv ? 'OS' : 'OC'} {codigoLimpio(e.id)}</span>
            <span className={`badge ${TONO_BADGE[etiqueta.tono]}`.trim()}>{etiqueta.texto}</span>
            {av.estado === 'PARCIAL' && <span className="badge badge--amber">RECEPCIÓN PARCIAL {pct} %</span>}
          </div>
          <h2 className="ocd-cab__titulo">{e.proveedor_nombre || e.motivo_entrada || 'Sin proveedor'}</h2>
          <span className="ocd-cab__meta">
            {[e.proveedor_ruc ? `RUC ${e.proveedor_ruc}` : null, tituloTipo, fechaCorta(e.fecha), e.prioridad && e.prioridad !== 'Normal' ? `Prioridad ${e.prioridad.toLowerCase()}` : null].filter(Boolean).join(' · ')}
          </span>
        </div>
        <div className="ocd-cab__total">
          <span className="ocd-k">Total neto</span>
          <strong className="t-numeric">{formatMoneda(totalReal, moneda)}</strong>
          {conIgv && <span className="ocd-cab__igv t-numeric">Gravado {formatMoneda(gravado, moneda)} · IGV {formatMoneda(igv, moneda)}</span>}
          {moneda === 'USD' && tcOrden > 0 && <span className="ocd-cab__igv t-numeric">≈ {formatMoneda(totalReal * tcOrden, 'PEN')} (T/C {tcOrden})</span>}
        </div>
      </header>

      <div className="ocd-acciones">
        {onAdjuntos && <Button variant="primary" icon={<Paperclip size={16} />} onClick={onAdjuntos}>Adjuntar documento</Button>}
        {acciones.map(a => a && (
          <BotonTip key={a.tip} tip={a.ocupado ? 'Generando…' : a.tip} disabled={a.ocupado} onClick={a.onClick}
            className={`btn btn--secondary btn--icon btn-tip btn-tip--${a.tono} oc-cab-btn`}>
            {a.icono}<span className="oc-cab-btn__rotulo" aria-hidden="true">{a.corto}</span>
          </BotonTip>
        ))}
      </div>

      {aviso && (
        <div className={`oc-banner ${aviso.tono}`} role="status">
          <strong>{aviso.titulo}</strong>
          <span>{aviso.texto}</span>
        </div>
      )}

      <div className="ocd-cuerpo">
        <div className="ocd-principal">
          <section className="ocd-tarjeta ocd-datos">
            <div><span className="ocd-k">Pago</span><strong>{pagoTexto}</strong><small>{moneda === 'USD' ? 'Dólares' : 'Soles'}{conIgv ? ' · con IGV' : ''}</small></div>
            {/* Solo si la orden va a un vehículo o a una OT; si no, no se muestra nada */}
            {(e.placa || e.ot_id) && (
              <div><span className="ocd-k">Vehículo</span><strong>{e.placa || 'Sin placa'}</strong>
                {e.ot_id && <small>{ot === 'vinculada' ? `OT ${e.ot_id} · por asignar` : `OT ${e.ot_id}`}</small>}</div>
            )}
            <div><span className="ocd-k">Autoriza</span><strong>{e.autoriza || e.solicitante || '—'}</strong><small>Creó {e.creador_nombre || e.creado_por || '—'}</small></div>
            <div><span className="ocd-k">Motivo</span><strong>{naturaleza || e.motivo_entrada || '—'}</strong><small>{e.sub_motivo || (naturaleza ? e.motivo_entrada : '') || '—'}</small></div>
            {e.cuenta_bancaria_proveedor && <div className="ocd-dato--ancho"><span className="ocd-k">Cuenta del proveedor</span><strong className="ocd-cuenta">{e.cuenta_bancaria_proveedor}</strong></div>}
          </section>

          <section className="ocd-tarjeta">
            <div className="ocd-tarjeta__cab">
              <h3>{esSrv ? 'Servicios y artículos' : 'Artículos y recepción'}</h3>
              {av.estado !== 'SIN_ITEMS'
                ? <span>Llegaron <strong className="t-numeric">{f(av.recibido)} de {f(av.pedido)}</strong> {av.pedido === 1 ? 'unidad' : 'unidades'}{entregas.length ? ` · última recepción ${fechaCorta(entregas[entregas.length - 1].fecha)}` : ''}</span>
                : <span>Solo servicios: no pasan por recepción</span>}
            </div>
            {items.length === 0 ? <p className="t-footnote c-secondary">No hay artículos en esta orden.</p>
              : <ArticulosRecepcion orden={{ ...e, items }} recibidos={recibidos ?? null} q=""
                  debajo={llantasReenc.length ? it => <LlantasDeLinea moneda={moneda} cantidad={Number(it.cantidad) || 0}
                    llantas={llantasReenc.filter(l => l.inventario_id === it.inventario_id)} /> : undefined} />}
            <p className="ocd-son">SON: {numeroALetras(totalReal)} {moneda === 'USD' ? 'DÓLARES AMERICANOS' : 'SOLES'}</p>
          </section>

          {e.observaciones && !observado && (
            <section className="ocd-tarjeta">
              <div className="ocd-tarjeta__cab"><h3>Observaciones</h3></div>
              <p className="oc-texto">{e.observaciones}</p>
            </section>
          )}

          {(e.nc_aplicadas ?? []).length > 0 && (
            <Grupo titulo="Trazabilidad del pago (notas de crédito)" ancho>
              <Dato etiqueta="Costo de la orden (stock y contabilidad)" valor={formatMoneda(totalOrdenDetalle, moneda)} extra={moneda === 'USD' ? `≈ ${formatMoneda(Number(e.total_pen) || 0, 'PEN')}` : undefined} />
              {(e.nc_aplicadas ?? []).map((n, i) => (
                <Dato key={i} etiqueta={`Compensado con la nota ${n.codigo}`} valor={`− ${formatMoneda(n.monto, moneda)}`} extra={`Documento del proveedor ${n.serie}-${n.numero}`} />
              ))}
              <Dato etiqueta="Se pagó realmente (sale del banco)" valor={formatMoneda(Math.max(0, Math.round((totalOrdenDetalle - (Number(e.nc_aplicado) || 0)) * 100) / 100), moneda)} extra="El egreso en Caja es solo esta diferencia; el costo de los artículos no cambia." ancho />
            </Grupo>
          )}
          {e.detraccion_codigo && (
            <Grupo titulo="Detracción (SUNAT)" ancho>
              <Dato etiqueta={`Detracción ${Number(e.detraccion_pct) || 0} %`} valor={formatMoneda(Number(e.detraccion_monto_pen) || 0, 'PEN')}
                extra={`Tipo ${e.detraccion_codigo}${moneda === 'USD' && Number(e.detraccion_tc) > 0 ? ` · T/C ${Number(e.detraccion_tc)}` : ''}`} />
              {e.detraccion_constancia && <Dato etiqueta="Constancia del depósito" valor={e.detraccion_constancia} extra={e.detraccion_pagada_en ? `Pagada el ${formatFechaPe(String(e.detraccion_pagada_en).split(/[T ]/)[0])}` : undefined} />}
            </Grupo>
          )}
        </div>

        <aside className="ocd-lado">
          <section className="ocd-tarjeta">
            <div className="ocd-tarjeta__cab"><h3>Recorrido</h3></div>
            <ol className="ocd-recorrido">
              {recorrido.map((p, i) => (
                <li key={i} className={`ocd-paso ocd-paso--${p.estado}`}>
                  <span className="ocd-paso__nodo" aria-hidden>
                    {p.estado === 'hecho' ? <Check size={14} strokeWidth={3} /> : p.estado === 'rojo' ? <X size={14} strokeWidth={3} /> : p.estado === 'alerta' ? <CircleAlert size={14} /> : p.estado === 'actual' ? (i === 1 ? <Shield size={13} /> : <Package size={13} />) : null}
                  </span>
                  <span className="ocd-paso__texto"><strong>{p.titulo}</strong><span>{p.texto}</span></span>
                </li>
              ))}
            </ol>
            <p className="ocd-nota">Aprobar, recibir y pagar se hacen en sus módulos; aquí solo se sigue la orden.</p>
          </section>

          <section className="ocd-tarjeta">
            <div className="ocd-tarjeta__cab"><h3>Documentos</h3><span className="t-numeric">{listos} de {docs.length}</span></div>
            <div className="ocd-docs">
              {docs.map(x => x.url ? (
                <a key={x.nombre} className="ocd-doc ocd-doc--ok" href={x.url} target="_blank" rel="noreferrer">
                  <span className="ocd-doc__icono"><FileText size={17} /></span>
                  <span className="ocd-doc__texto"><strong>{x.nombre}</strong><small>Toca para verla</small></span>
                  <Check size={16} strokeWidth={3} className="ocd-doc__ok" />
                </a>
              ) : onAdjuntos && x.subible ? (
                <button key={x.nombre} type="button" className="ocd-doc ocd-doc--falta" onClick={onAdjuntos}>
                  <span className="ocd-doc__icono"><Plus size={17} /></span>
                  <span className="ocd-doc__texto"><strong>{x.nombre}</strong><small>{x.nota} · toca para subir</small></span>
                </button>
              ) : (
                <span key={x.nombre} className="ocd-doc ocd-doc--falta">
                  <span className="ocd-doc__icono"><Plus size={17} /></span>
                  <span className="ocd-doc__texto"><strong>{x.nombre}</strong><small>{x.nota}</small></span>
                </span>
              ))}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

/** Línea de vida: la barra crece al abrir y los pasos aparecen uno a uno; el paso actual pulsa */
export function LineaDeVida({ pasos, fraccion }: { pasos: Array<{ titulo: string; texto: string; estado: EstadoPaso; icono: ReactNode }>; fraccion: number }) {
  const [listo, setListo] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setListo(true), 60);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <div className="oc-linea" aria-label="Línea de vida de la orden">
      <div className="oc-linea__pista">
        <div className="oc-linea__relleno" style={{ transform: `scaleX(${listo ? fraccion : 0})` }} />
      </div>
      <div className="oc-linea__pasos">
        {pasos.map((p, i) => (
          <div key={p.titulo} className={`oc-linea__paso oc-linea__paso--${p.estado}`} style={{ animationDelay: `${i * 140}ms` }}>
            <span className="oc-linea__nodo">{p.icono}</span>
            <span className="oc-linea__titulo">{p.titulo}</span>
            <span className="oc-linea__texto">{p.texto}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function Grupo({ titulo, ancho, children }: { titulo: string; ancho?: boolean; children: ReactNode }) {
  return (
    <section className={`oc-grupo${ancho ? ' oc-grupo--ancho' : ''}`}>
      <h3 className="oc-grupo__titulo">{titulo}</h3>
      <div className="oc-grupo__datos">{children}</div>
    </section>
  );
}

export function Dato({ etiqueta, valor, extra, ancho }: { etiqueta: string; valor: string; extra?: string; ancho?: boolean }) {
  return (
    <div className={`oc-dato${ancho ? ' oc-dato--ancho' : ''}`}>
      <span className="oc-dato__etiqueta">{etiqueta}</span>
      <span className="oc-dato__valor">{valor}</span>
      {extra && <span className="oc-dato__extra">{extra}</span>}
    </div>
  );
}

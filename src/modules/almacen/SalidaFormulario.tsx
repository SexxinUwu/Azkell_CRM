import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { ArrowLeft, Camera, Check, FileText, Minus, Plus, ScanLine, Trash2, Wrench, X } from 'lucide-react';
import { Sheet } from '../../core/ui/Sheet';
import { Button } from '../../core/ui/Button';
import { Field, SelectInput, TextInput } from '../../core/ui/Field';
import { Combobox } from '../../core/ui/Combobox';
import { PlacaPicker } from '../../core/ui/PlacaPicker';
import { useToast } from '../../core/ui/Toast';
import { ApiError, errorMessage } from '../../core/api/client';
import { useAuth } from '../../core/auth/AuthProvider';
import { haptic } from '../../core/lib/haptics';
import { formatSoles, hoyLima } from '../../core/lib/format';
import { DESKTOP_QUERY, useMediaQuery } from '../../core/lib/useMediaQuery';
import { useOrdenesTrabajoData } from '../mantenimiento/api';
import {
  costoSolesArticulo, ETIQUETA_DESTINO, guardarSalida, solicitarMateriales, TIPO_ORDEN_AJUSTE, TIPO_ORDEN_SALIDA, TIPOS_DESTINO,
  useInventario, usePlacasSalida, type ArticuloInv, type ItemSalida, type SalidaInv,
} from './api';
import { ArticuloSelector, SolicitanteSelector, usePersonalSolicitante } from './SelectoresSalida';
import { EscanerContinuo } from './EscanerContinuo';
import { usePistola } from './usePistola';
import { pitido } from './pitido';
import { SalidaKitSheet } from './SalidaKitSheet';
import { SalidaOCSheet } from './SalidaOCSheet';
import { SinStockDialogo, sinStockDe, type ArticuloSinStock } from './SinStockDialogo';
import { TicketOrden, type AvisoTicket, type DatosTicket } from './TicketOrden';
import './salidas.css';

// Orden de salida (alta y edición), en dos pasos:
// 1. Artículos: se escanea primero (pistola o cámara) y la lista se arma sola; el último leído sube arriba. Kits y OC suman filas.
// 2. Destino: fecha, tipo de orden, OT, destino, placa, responsable y observaciones.
// Al final, el resumen con forma de ticket (recibo en web, pase con deslizar en teléfono y tableta).
// La salida directa nace despachada: el servidor valida el stock y pone el costo promedio. Una solicitud (desde la OT) no exige stock.

interface Fila extends ItemSalida { uid: number }
type Paso = 'articulos' | 'datos';

interface Props {
  open: boolean;
  salida: SalidaInv | null;
  onClose: () => void;
  onGuardado: () => void;
  /** Desde el detalle de una OT: solo se SOLICITA el repuesto (queda pendiente, sin exigir stock); el almacén lo despacha después */
  comoSolicitud?: boolean;
  /** Valores iniciales de una salida nueva (p. ej. desde una OT); no se aplican al editar */
  preset?: Partial<Pick<SalidaInv, 'placa' | 'ticket_ot' | 'responsable' | 'tipo_destino'>>;
}

const cant = (n: number) => Number(n || 0).toLocaleString('es-PE', { maximumFractionDigits: 3 });
function esTactil() { try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; } }

export function SalidaFormulario({ open, salida: s, onClose, onGuardado, preset, comoSolicitud = false }: Props) {
  const toast = useToast();
  const { user } = useAuth();
  const quieto = useReducedMotion();
  const esEscritorio = useMediaQuery(DESKTOP_QUERY);
  const { data: inventarioTodo } = useInventario();
  // Solo artículos (INV): los servicios (SERV) no se solicitan a almacén
  const inventario: ArticuloInv[] = useMemo(() => (inventarioTodo ?? []).filter(a => !String(a.id ?? '').toUpperCase().startsWith('SERV')), [inventarioTodo]);
  const porId = useMemo(() => new Map(inventario.map(a => [a.id, a])), [inventario]);
  const { data: personal } = usePersonalSolicitante();
  const { data: placas } = usePlacasSalida();
  const { data: ordenes } = useOrdenesTrabajoData();

  const uidRef = useRef(1);
  const nuevoUid = () => uidRef.current++;

  const [paso, setPaso] = useState<Paso>('articulos');
  const [guardando, setGuardando] = useState(false);
  const [generada, setGenerada] = useState(false);
  const [confirmar, setConfirmar] = useState(false);
  const [intento, setIntento] = useState(false);
  const [fecha, setFecha] = useState('');
  const [tipoOrden, setTipoOrden] = useState<string>(TIPO_ORDEN_SALIDA);
  const [tipoDestino, setTipoDestino] = useState<string>('Vehiculo');
  const [placa, setPlaca] = useState('');
  const [responsable, setResponsable] = useState('');
  const [ticketOt, setTicketOt] = useState('');
  const [observaciones, setObservaciones] = useState('');
  const [items, setItems] = useState<Fila[]>([]);
  const [ultimo, setUltimo] = useState<number | null>(null);
  const [abierta, setAbierta] = useState<number | null>(null);
  const [kitAbierto, setKitAbierto] = useState(false);
  const [ocAbierta, setOcAbierta] = useState(false);

  const esAjuste = tipoOrden === TIPO_ORDEN_AJUSTE;
  const mostrarPlaca = !esAjuste && tipoDestino === 'Vehiculo';

  // Abrir: salida nueva (con preset) o edición de la salida
  useEffect(() => {
    if (!open) return;
    setPaso('articulos');
    setIntento(false);
    setConfirmar(false);
    setGenerada(false);
    setKitAbierto(false);
    setOcAbierta(false);
    setUltimo(null);
    setAbierta(null);
    if (s) {
      setFecha(s.fecha?.split('T')[0] ?? '');
      setTipoOrden(s.tipo_orden === TIPO_ORDEN_AJUSTE ? TIPO_ORDEN_AJUSTE : TIPO_ORDEN_SALIDA);
      // Como el clásico: una salida con placa es de vehículo; sin placa, de personal
      setTipoDestino(s.placa ? 'Vehiculo' : 'Personal');
      setPlaca(s.placa ?? '');
      setResponsable(s.responsable ?? '');
      setTicketOt(s.ticket_ot ?? '');
      setObservaciones(s.observaciones ?? '');
      setItems((s.items ?? []).map(i => ({ ...i, uid: nuevoUid(), cantidad: Number(i.cantidad), costo_unitario: Number(i.costo_unitario), importe: Number(i.importe) })));
    } else {
      setFecha(hoyLima());
      setTipoOrden(TIPO_ORDEN_SALIDA);
      setTipoDestino(preset?.tipo_destino ?? 'Vehiculo');
      setPlaca(preset?.placa ?? '');
      setResponsable(preset?.responsable ?? '');
      setTicketOt(preset?.ticket_ot ?? '');
      setObservaciones('');
      setItems([]);
    }
    // `preset` no está en las dependencias: si el padre lo recrea en cada render, se reiniciaría lo que se escribe.
    // Se usa el id y no el objeto: un refresco del listado no debe borrar lo que se está escribiendo.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, s?.id]);

  const otOpciones = useMemo(() => (ordenes ?? [])
    .filter(o => o.id_ot)
    .map(o => ({ value: String(o.id_ot).toUpperCase(), label: String(o.id_ot), description: o.placa ? String(o.placa).toUpperCase() : undefined })), [ordenes]);
  const placaDeOT = (id: string) => (ordenes ?? []).find(o => String(o.id_ot).toUpperCase() === id.toUpperCase())?.placa;

  const placasOpciones = useMemo(() => {
    const m = new Map<string, { placa: string; detalle: string }>();
    for (const p of placas ?? []) {
      const pl = String(p.placa ?? '').trim().toUpperCase();
      if (!pl || m.has(pl)) continue;
      m.set(pl, { placa: pl, detalle: [p.marca, p.modelo || p.modelo_uts].filter(Boolean).join(' ') });
    }
    return [...m.values()].sort((a, b) => a.placa.localeCompare(b.placa));
  }, [placas]);

  // Disponible de un artículo: stock actual; al editar una salida ya despachada, lo que ella descontó vuelve a contar
  function disponibleDe(articuloId: string): number | null {
    const art = porId.get(articuloId);
    if (!art) return null;
    const yaDescontado = s?.estado === 'Despachado'
      ? (s.items ?? []).filter(x => x.inventario_id === articuloId).reduce((acc, x) => acc + (Number(x.cantidad) || 0), 0)
      : 0;
    return Number(art.stock_actual) + yaDescontado;
  }

  const filas = items.filter(i => i.inventario_id);
  const sinArticulos = filas.length === 0;
  const exigeResponsable = !!preset?.ticket_ot && !s;
  const sinResponsable = exigeResponsable && !responsable.trim();
  const mostrar = (msg: string | undefined) => (intento ? msg : undefined);
  const total = filas.reduce((acc, i) => acc + (i.importe || 0), 0);
  const unidades = filas.reduce((acc, i) => acc + (Number(i.cantidad) || 0), 0);
  // Lo que pide más de lo que hay (solo cuenta en una salida directa: la solicitud no exige stock)
  const cortos = comoSolicitud ? [] : filas.filter(i => { const d = disponibleDe(String(i.inventario_id)); return d !== null && Number(i.cantidad) > d + 1e-9; });

  /** Pone una cantidad (0 o menos quita la fila) */
  function ponerCantidad(uid: number, valor: number) {
    setItems(prev => valor <= 0
      ? prev.filter(it => it.uid !== uid)
      : prev.map(it => (it.uid === uid ? { ...it, cantidad: valor, importe: valor * (Number(it.costo_unitario) || 0) } : it)));
  }

  /** Suma un artículo: si ya está, aumenta y sube arriba; si no, entra arriba. Devuelve la cantidad nueva. */
  function sumarArticulo(art: ArticuloInv, cuantas: number): number {
    const ya = items.find(i => i.inventario_id === art.id);
    const nueva = (ya ? Number(ya.cantidad) || 0 : 0) + cuantas;
    const cu = costoSolesArticulo(art);
    const uid = ya?.uid ?? nuevoUid();
    const fila: Fila = ya
      ? { ...ya, cantidad: nueva, importe: nueva * (Number(ya.costo_unitario) || 0) }
      : { uid, inventario_id: art.id, descripcion: art.descripcion || art.articulo, cantidad: nueva, costo_unitario: cu, moneda: 'PEN', importe: nueva * cu };
    setItems(prev => [fila, ...prev.filter(x => x.uid !== uid)]);
    setUltimo(uid);
    return nueva;
  }

  // Escaneo: se escanea o pistolea el código y el artículo entra solo; repetirlo suma 1 (o «5*código» suma 5)
  const [camaraEsc, setCamaraEsc] = useState(false);
  const [manualEsc, setManualEsc] = useState('');
  const [avisoEsc, setAvisoEsc] = useState<{ ok: boolean; texto: string; warn?: boolean } | null>(null);
  const campoEsc = useRef<HTMLInputElement>(null);
  // En computador el cursor queda listo en el campo de código (en el teléfono no, para no abrir el teclado sin pedirlo)
  const conPuntero = typeof window !== 'undefined' && window.matchMedia?.('(pointer: fine)').matches;
  usePistola(open && paso === 'articulos' && !kitAbierto && !ocAbierta && !confirmar && !!conPuntero, campoEsc);
  useEffect(() => { if (open) { setCamaraEsc(false); setManualEsc(''); setAvisoEsc(null); } }, [open, s?.id]);

  function leerRapido(entrada: string) {
    const m = /^\s*(\d+(?:[.,]\d+)?)\s*[*xX]\s*(\S.*)$/.exec(entrada);
    const cuantas = m ? Math.max(1, parseFloat(m[1].replace(',', '.')) || 1) : 1;
    const codigo = (m ? m[2] : entrada).trim().toUpperCase();
    if (!codigo) return;
    const art = inventario.find(a => [a.id, a.codigo_barras, a.codigo_articulo].some(c => String(c ?? '').trim().toUpperCase() === codigo));
    if (!art) { pitido(false); haptic('warning'); setAvisoEsc({ ok: false, texto: `El código ${codigo} no es de ningún artículo.` }); return; }
    const nueva = sumarArticulo(art, cuantas);
    const disp = disponibleDe(art.id);
    pitido(true); haptic('success');
    const corto = !comoSolicitud && disp !== null && nueva > disp + 1e-9;
    setAvisoEsc({ ok: true, warn: corto, texto: `${art.descripcion || art.articulo} · ${cant(nueva)}${corto ? ` · Ojo: solo hay ${cant(Number(disp))} disponibles` : ''}` });
  }

  /** Agrega filas (kit u OC) arriba de la lista; si el artículo ya está, suma */
  function agregarFilas(nuevas: ItemSalida[]) {
    setItems(prev => {
      let lista = [...prev];
      for (const n of [...nuevas].reverse()) {
        const i = lista.findIndex(x => x.inventario_id && x.inventario_id === n.inventario_id);
        if (i >= 0) {
          const c = (Number(lista[i].cantidad) || 0) + (Number(n.cantidad) || 0);
          const f = { ...lista[i], cantidad: c, importe: c * (Number(lista[i].costo_unitario) || 0) };
          lista = [f, ...lista.filter((_, k) => k !== i)];
        } else lista = [{ ...n, uid: nuevoUid() }, ...lista];
      }
      return lista;
    });
  }

  function alElegirOT(id: string | null) {
    if (!id) { setTicketOt(''); return; }
    setTicketOt(id);
    const pl = placaDeOT(id);
    if (pl) { setTipoDestino('Vehiculo'); setPlaca(String(pl).toUpperCase()); }
  }

  function alCambiarOrden(v: string) {
    setTipoOrden(v);
    if (v === TIPO_ORDEN_AJUSTE) { setTicketOt(''); setPlaca(''); }
  }

  function alCambiarDestino(v: string) {
    setTipoDestino(v);
    if (v !== 'Vehiculo') setPlaca('');
  }

  /** Placa para los kits: la de la salida o la de la OT elegida (como el clásico) */
  const placaKit = ((mostrarPlaca ? placa : '') || placaDeOT(ticketOt) || '').trim().toUpperCase();

  function abrirKit() {
    if (!placaKit) {
      toast('Elige primero la placa o la OT (en Destino) para cargar sus kits', 'error');
      return;
    }
    setKitAbierto(true);
  }

  function continuar() {
    if (sinArticulos) { haptic('warning'); toast('Escanea o busca al menos un artículo', 'error'); return; }
    haptic('selection');
    setPaso('datos');
  }

  function revisar() {
    setIntento(true);
    if (!fecha) { haptic('warning'); toast('La fecha es requerida', 'error'); return; }
    if (sinArticulos) { haptic('warning'); setPaso('articulos'); toast('Agrega al menos un artículo', 'error'); return; }
    if (sinResponsable) { haptic('warning'); toast('Elige quién solicita los repuestos', 'error'); return; }
    setGenerada(false);
    setConfirmar(true);
  }

  const [sinStock, setSinStock] = useState<ArticuloSinStock[] | null>(null);

  async function guardar() {
    const cuerpo = {
      fecha,
      tipo_destino: tipoDestino || 'Vehiculo',
      placa: mostrarPlaca ? placa.toUpperCase() || null : null,
      responsable: responsable || null,
      ticket_ot: esAjuste ? null : (ticketOt || null),
      observaciones: observaciones || null,
      moneda: 'PEN',
      tipo_cambio: 1,
      creado_por: user?.email || null,
      total_pen: total,
      // Al servidor va en el orden en que se armó (el primero escaneado, primero)
      items: [...filas].reverse().map(({ uid: _uid, ...i }) => ({ ...i, importe: (Number(i.cantidad) || 0) * (Number(i.costo_unitario) || 0) })),
    };

    setGuardando(true);
    try {
      if (comoSolicitud && !s) await solicitarMateriales(cuerpo);
      else await guardarSalida(cuerpo, s?.id);
      setGenerada(true);
      await new Promise(r => window.setTimeout(r, 1100));
      setConfirmar(false);
      toast(s ? 'Salida actualizada' : comoSolicitud ? 'Solicitud enviada a almacén' : 'Salida registrada');
      onGuardado();
    } catch (err) {
      // Sin existencias: se explica qué falta y, si hay compras sin recepcionar, con sus códigos
      setConfirmar(false);
      const faltantes = err instanceof ApiError ? sinStockDe(err.data) : null;
      if (faltantes) { haptic('warning'); setSinStock(faltantes); } else toast(errorMessage(err), 'error');
    } finally {
      setGuardando(false);
    }
  }

  const destinoTexto = esAjuste ? 'Ajuste de inventario'
    : (mostrarPlaca && placa) ? placa.toUpperCase()
    : responsable || ETIQUETA_DESTINO[tipoDestino as keyof typeof ETIQUETA_DESTINO] || tipoDestino;
  const datosTicket: DatosTicket = {
    codigo: s ? String(s.id) : 'SALIDA NUEVA',
    servicio: false,
    edicion: !!s,
    empresa: user?.companyName || 'Azkell Fleet',
    fecha: new Date(),
    proveedor: 'Almacén',
    origen: 'Desde',
    destino: destinoTexto,
    pago: '',
    cuenta: null,
    moneda: 'PEN',
    tipoCambio: 1,
    filas: filas.map(f => ({ cantidad: Number(f.cantidad) || 0, descripcion: f.descripcion, importe: f.importe || 0 })),
    conIgv: false,
    gravado: total,
    igv: 0,
    total,
    detraccion: null,
    notasCredito: 0,
    neto: total,
    titulo: comoSolicitud ? 'Solicitud de repuestos' : esAjuste ? 'Ajuste de inventario' : 'Orden de salida',
    verbo: comoSolicitud ? 'Enviar solicitud' : 'Generar salida',
    detalles: [
      ['OT', esAjuste ? '—' : ticketOt || 'Sin OT'],
      ['Responsable', responsable || '—'],
      ['Unidades', cant(unidades)],
    ],
  };
  // Avisos que hay que marcar como revisados antes de generar (poka-yoke: lo que suele salir mal se ve antes, no después)
  const avisosTicket: AvisoTicket[] = [
    ...(cortos.length ? [{
      id: 'stock',
      titulo: 'Stock insuficiente',
      texto: cortos.map(i => `${i.descripcion}: pides ${cant(Number(i.cantidad))} y hay ${cant(Number(disponibleDe(String(i.inventario_id))))}`).join(' · ') + '. El almacén no deja salir más de lo que hay.',
    }] : []),
    ...(mostrarPlaca && !placa.trim() ? [{ id: 'placa', titulo: 'Vehículo sin placa', texto: 'El consumo no se cargará a ninguna unidad. Vuelve a Destino si sabes la placa.' }] : []),
    ...(!esAjuste && !responsable.trim() ? [{ id: 'responsable', titulo: 'Sin responsable', texto: 'No quedará anotado quién se llevó el material.' }] : []),
  ];

  const titulo = s ? `Editar salida ${s.id}` : comoSolicitud ? 'Solicitar repuestos' : 'Salida libre';

  return (
    <Sheet open={open} onClose={onClose} ancho title={titulo}
      footer={paso === 'articulos' ? (
        <div className="sal2-pie">
          <div className="sal2-pie__resumen">
            <strong>{filas.length} {filas.length === 1 ? 'artículo' : 'artículos'} · {cant(unidades)} unid.</strong>
            <span>{formatSoles(total)}</span>
          </div>
          <Button variant="secondary" onClick={onClose}>Cancelar</Button>
          <Button variant="primary" onClick={continuar}>Continuar</Button>
        </div>
      ) : (
        <div className="sal2-pie">
          <Button variant="secondary" icon={<ArrowLeft size={16} />} onClick={() => setPaso('articulos')}>Artículos</Button>
          <span style={{ flex: 1 }} />
          <Button variant="primary" loading={guardando} onClick={revisar}>{s ? 'Revisar cambios' : comoSolicitud ? 'Revisar solicitud' : 'Revisar salida'}</Button>
        </div>
      )}>
      <div className="sal2-pasos" aria-hidden="true">
        <span className="sal2-pasos__barra sal2-pasos__barra--on" />
        <span className={`sal2-pasos__barra${paso === 'datos' ? ' sal2-pasos__barra--on' : ''}`} />
      </div>

      {paso === 'articulos' ? (
        <div className="sal2">
          <div className={`sal2-escaner${avisoEsc?.ok === false ? ' sal2-escaner--error' : ''}`}>
            <div className="sal2-escaner__cab">
              <ScanLine size={26} aria-hidden="true" />
              <div>
                <strong>Listo para escanear</strong>
                <span>Pistola o cámara · «5*código» suma 5</span>
              </div>
            </div>
            <form className="sal2-escaner__fila" onSubmit={e => { e.preventDefault(); leerRapido(manualEsc); setManualEsc(''); campoEsc.current?.focus(); }}>
              <input ref={campoEsc} className="input sal2-escaner__campo" value={manualEsc} onChange={e => setManualEsc(e.target.value)}
                placeholder="Código del repuesto" autoCapitalize="characters" autoCorrect="off" aria-label="Código del repuesto" />
              <Button type="button" variant={camaraEsc ? 'primary' : 'secondary'} icon={camaraEsc ? <X size={16} /> : <Camera size={16} />} onClick={() => setCamaraEsc(v => !v)}>
                {camaraEsc ? 'Cerrar' : 'Cámara'}
              </Button>
            </form>
            {camaraEsc && <EscanerContinuo activo={camaraEsc} onLeido={leerRapido} />}
            {avisoEsc && <p className={`sal-escaneo__aviso${avisoEsc.warn ? ' sal-escaneo__aviso--warn' : avisoEsc.ok ? ' sal-escaneo__aviso--ok' : ' sal-escaneo__aviso--error'}`} role="status">{avisoEsc.texto}</p>}
          </div>

          <div className="sal2-buscar">
            <div className="sal2-buscar__campo">
              <ArticuloSelector id="sal2-buscar" value="" articulos={inventario} conEscaner={false}
                onSelect={a => { sumarArticulo(a, 1); haptic('selection'); setAvisoEsc(null); }} />
            </div>
            <Button size="sm" variant="secondary" icon={<Wrench size={14} />} onClick={abrirKit}>Kit</Button>
            <Button size="sm" variant="secondary" icon={<FileText size={14} />} onClick={() => setOcAbierta(true)}>OC</Button>
          </div>

          {sinArticulos ? (
            <p className="sal2-vacio">Lo que escanees aparece aquí. El último leído sube arriba.</p>
          ) : (
            <ul className="sal2-lista">
              <AnimatePresence initial={false}>
                {filas.map(it => {
                  const art = porId.get(String(it.inventario_id));
                  const disp = disponibleDe(String(it.inventario_id));
                  const corto = !comoSolicitud && disp !== null && Number(it.cantidad) > disp + 1e-9;
                  const abiertaFila = abierta === it.uid;
                  return (
                    <motion.li key={it.uid} layout={!quieto}
                      initial={quieto ? false : { opacity: 0, y: -12 }} animate={{ opacity: 1, y: 0 }} exit={quieto ? undefined : { opacity: 0, height: 0 }}
                      className={`sal2-fila${ultimo === it.uid ? ' sal2-fila--nueva' : ''}${corto ? ' sal2-fila--corto' : ''}`}>
                      <div className="sal2-fila__linea">
                        <span className="sal2-fila__ok" aria-hidden="true"><Check size={15} strokeWidth={2.6} /></span>
                        <button type="button" className="sal2-fila__texto" aria-expanded={abiertaFila} onClick={() => setAbierta(abiertaFila ? null : it.uid)}>
                          <strong>{it.descripcion}</strong>
                          <span>
                            {disp !== null && <>Hay {cant(disp)}</>}
                            {art?.ubicacion && <> · {art.ubicacion}</>}
                            {' · '}{formatSoles(it.importe || 0)}
                          </span>
                        </button>
                        <div className="sal2-paso" role="group" aria-label={`Cantidad de ${it.descripcion}`}>
                          <button type="button" aria-label="Uno menos" onClick={() => { haptic('selection'); ponerCantidad(it.uid, (Number(it.cantidad) || 0) - 1); }}>
                            {Number(it.cantidad) <= 1 ? <Trash2 size={16} /> : <Minus size={18} />}
                          </button>
                          <input className="sal2-paso__n" inputMode="decimal" value={it.cantidad}
                            onChange={ev => { const v = parseFloat(ev.target.value.replace(',', '.')); setItems(prev => prev.map(x => (x.uid === it.uid ? { ...x, cantidad: Number.isFinite(v) ? v : 0, importe: (Number.isFinite(v) ? v : 0) * (Number(x.costo_unitario) || 0) } : x))); }}
                            onBlur={() => { if (!(Number(it.cantidad) > 0)) ponerCantidad(it.uid, 0); }}
                            aria-label="Cantidad" />
                          <button type="button" aria-label="Uno más" onClick={() => { haptic('selection'); ponerCantidad(it.uid, (Number(it.cantidad) || 0) + 1); }}><Plus size={18} /></button>
                        </div>
                      </div>
                      {abiertaFila && (
                        <div className="sal2-fila__detalle">
                          <span>Código <b>{it.inventario_id}</b></span>
                          <span>Costo prom. <b>{formatSoles(Number(it.costo_unitario) || 0)}</b> c/u</span>
                          <button type="button" className="sal2-fila__quitar" onClick={() => ponerCantidad(it.uid, 0)}><Trash2 size={14} /> Quitar</button>
                        </div>
                      )}
                      {corto && <p className="sal2-fila__aviso">Solo hay {cant(Number(disp))} disponibles</p>}
                    </motion.li>
                  );
                })}
              </AnimatePresence>
            </ul>
          )}
        </div>
      ) : (
        <div className="sal2">
          <button type="button" className="sal2-resumen" onClick={() => setPaso('articulos')}>
            <span><strong>{filas.length} {filas.length === 1 ? 'artículo' : 'artículos'}</strong> · {cant(unidades)} unid. · {formatSoles(total)}</span>
            <span className="sal2-resumen__editar">Editar</span>
          </button>
          <div className="form-grid">
            <Field label="Fecha de salida *" error={mostrar(!fecha ? 'Selecciona la fecha.' : undefined)}>
              {p => <TextInput {...p} type="date" value={fecha} onChange={ev => setFecha(ev.target.value)} />}
            </Field>
            <Field label="Tipo de orden *">
              {p => (
                <SelectInput {...p} value={tipoOrden} onChange={ev => alCambiarOrden(ev.target.value)}>
                  <option value={TIPO_ORDEN_SALIDA}>Orden de Salida (normal)</option>
                  <option value={TIPO_ORDEN_AJUSTE}>Ajuste de inventario (resta)</option>
                </SelectInput>
              )}
            </Field>

            {!esAjuste && (
              <Field label="N° de OT">
                {p => (
                  <Combobox id={p.id} options={otOpciones} value={ticketOt || null} onChange={alElegirOT} placeholder="Buscar N° OT o placa…" limit={40} />
                )}
              </Field>
            )}
            {!esAjuste && (
              <Field label="Tipo de destino">
                {p => (
                  <SelectInput {...p} value={tipoDestino} onChange={ev => alCambiarDestino(ev.target.value)}>
                    {TIPOS_DESTINO.map(t => <option key={t} value={t}>{ETIQUETA_DESTINO[t]}</option>)}
                  </SelectInput>
                )}
              </Field>
            )}
            {mostrarPlaca && (
              <Field label="Placa destino">
                {p => <PlacaPicker id={p.id} value={placa} onChange={setPlaca} opciones={placasOpciones} placeholder="Buscar placa…" aria-invalid={p['aria-invalid']} />}
              </Field>
            )}

            <Field label={exigeResponsable ? 'Solicitante / responsable *' : 'Solicitante / responsable'} wide
              error={mostrar(sinResponsable ? 'Elige quién solicita los repuestos.' : undefined)}>
              {p => <SolicitanteSelector id={p.id} value={responsable} onChange={setResponsable} opciones={personal ?? []} invalido={intento && sinResponsable} />}
            </Field>

            <Field label="Observaciones / motivo" wide>
              {p => <TextInput {...p} value={observaciones} placeholder="Motivo, referencia, notas…" onChange={ev => setObservaciones(ev.target.value)} />}
            </Field>
          </div>
        </div>
      )}

      <TicketOrden open={confirmar} variante={esEscritorio && !esTactil() ? 'recibo' : 'pase'} datos={datosTicket} avisos={avisosTicket}
        generando={guardando} generada={generada}
        onGenerar={() => { void guardar(); }}
        onEditar={() => setConfirmar(false)}
        onCancelar={() => { setConfirmar(false); onClose(); }} />

      <SalidaKitSheet
        open={kitAbierto}
        onClose={() => setKitAbierto(false)}
        placa={placaKit}
        inventario={inventario}
        onAgregar={(nuevas, tipo) => {
          agregarFilas(nuevas);
          setKitAbierto(false);
          toast(`Se agregaron ${nuevas.length} repuestos del kit ${tipo}`);
        }}
      />

      <SalidaOCSheet
        open={ocAbierta}
        onClose={() => setOcAbierta(false)}
        inventario={inventario}
        onAgregar={(nuevas, codigo) => {
          agregarFilas(nuevas);
          const ref = `Atención según O/C ${codigo}`;
          setObservaciones(prev => (!prev.trim() ? ref : prev.includes(codigo) ? prev : `${prev.trim()} | ${ref}`));
          setOcAbierta(false);
          toast(`Se agregaron ${nuevas.length} productos de la orden de compra ${codigo}`);
        }}
      />

      <SinStockDialogo articulos={sinStock} onClose={() => setSinStock(null)} />
    </Sheet>
  );
}

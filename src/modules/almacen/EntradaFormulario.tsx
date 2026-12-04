import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { useNavigate } from 'react-router-dom';
import { ArticuloSelector } from './SelectoresSalida';
import { useQueryClient } from '@tanstack/react-query';
import { Barcode, Camera, Check, ChevronDown, ChevronRight, Coins, CreditCard, FileText, History, Landmark, Paperclip, Percent, Plus, Receipt, RotateCcw, ScanLine, StickyNote, TriangleAlert, Truck, Wrench, X } from 'lucide-react';
import { CargadorCrow } from '../../core/ui/CargadorCrow';
import { claveDe, emparejar, indexar } from './cotizacionEmparejar';
import { Sheet } from '../../core/ui/Sheet';
import { Button } from '../../core/ui/Button';
import { Field, TextInput } from '../../core/ui/Field';
import { Combobox, type ComboboxOption } from '../../core/ui/Combobox';
import { PlacaPicker } from '../../core/ui/PlacaPicker';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { Switch } from '../../core/ui/Switch';
import { useToast } from '../../core/ui/Toast';
import { errorMessage } from '../../core/api/client';
import { useAuth } from '../../core/auth/AuthProvider';
import { haptic } from '../../core/lib/haptics';
import { EscanerContinuo } from './EscanerContinuo';
import { usePistola } from './usePistola';
import { pitido } from './pitido';
import { formatMoneda } from '../../core/lib/format';
import {
  esVigente, guardarEntrada, leerCotizacion, subirCotizacion, useConfiguracionAlmacen, useCuentasProveedor, useDetraccionTipos, useEmpresaCuentas, useInventario,
  useEntradas, useOrdenesTrabajoLista, usePlacasLista, useProveedores, useProximoCodigoEntrada, useTipoCambioSunat,
  type ArticuloInv, type CotizacionLeida, type EntradaInv, type PayloadEntrada,
} from './api';
import {
  CONDICIONES_PAGO, DIRECTIVOS, MODOS_IGV, TASA_IGV, TIPOS_ORDEN,
  alertaPrecio, calcularLinea, codigoLimpio, esServicio, etiquetaCuentaEmpresa, etiquetaCuentaProveedor,
  hoyLocal, importeLinea, totalesLineas, type CampoLinea, type LineaOC, type ModoIgv,
} from './entradaReglas';
import { centroSugerido, motivoDeSubMotivo, motivosDe, subMotivosDe } from './motivosCatalogo';
import { useMotivosGastos } from '../tesoreria/api';
import { useConfigDetracciones } from '../tesoreria/det-api';
import { EscanerQr } from './EscanerQr';
import { ProveedorFormulario } from './ProveedorFormulario';
import { AvisoSaldoFavor, compensacion } from '../tesoreria/AvisoSaldoFavor';
import { useNcDeProveedor } from '../tesoreria/nc-api';
import { InventarioFormulario } from './InventarioFormulario';
import { TicketOrden, type AvisoTicket, type DatosTicket } from './TicketOrden';
import { DESKTOP_QUERY, useMediaQuery } from '../../core/lib/useMediaQuery';
import './entradas.css';

interface Props {
  open: boolean;
  entrada: EntradaInv | null;
  onClose: () => void;
  onGuardado: () => void;
  /** Orden de servicio nueva desde una OT (clásico: rotAbrirNuevaOrdenServicio) */
  otPreset?: { ot: string; placa: string } | null;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const r4 = (v: number) => Math.round(v * 10000) / 10000;
const num = (s: string) => parseFloat(s) || 0;

let secuenciaLinea = 0;
const nuevaLinea = (): LineaOC => ({
  key: `l${++secuenciaLinea}`, inventario_id: null, descripcion: '', cantidad: '1', vu: '0', pu: '0', igv: '0.00', importe: '0.00', refCosto: null, unidad: null,
});

/** Artículo de servicio: mismo criterio que el clásico (id SERV, familia o tipo Servicio) */
function esArticuloServicio(a: ArticuloInv): boolean {
  const extra = a as ArticuloInv & { es_servicio?: unknown };
  const id = String(a.id ?? '').toUpperCase();
  const fam = String(a.familia ?? '');
  return id.startsWith('SERV')
    || fam === 'Servicio' || fam === 'Servicios'
    || String(a.tipo ?? '').toLowerCase() === 'servicio'
    || extra.es_servicio === 1 || extra.es_servicio === true;
}

/** Costo de referencia del artículo en la moneda de la orden (soles, o dólares si la orden es en USD) */
function costoReferencia(a: ArticuloInv, moneda: string, tc: number): number {
  const soles = Number(a.costo_soles) || Number(a.costo_referencial) || 0;
  if (moneda === 'USD') return tc > 0 ? r4(soles / tc) : 0;
  return r2(soles);
}

/** Borrador automático de una orden nueva (uno por empresa: cada empresa tiene su subdominio y su localStorage) */
const CLAVE_BORRADOR = 'fleet_oc_borrador';
interface Borrador {
  guardado: number;
  proveedorNombre: string | null;
  total: number;
  tipoOrden: string; moneda: 'PEN' | 'USD'; tipoCambio: string; placa: string; otId: string | null; otPlaca: string; conOt: boolean;
  motivo: string; observaciones: string; autoriza: string; centroCosto: string; motivoGasto: string; subMotivo: string;
  proveedorId: string | null; cuentaProv: string; cuentaEmpresa: string; condicion: string; diasCredito: string;
  urlCotizacion: string; nombreCotizacion: string; modoIgv: ModoIgv;
  detActiva: boolean; detTipo: string; detPct: string; detTc: string; detFecha: string;
  lineas: LineaOC[];
}
function leerBorrador(): Borrador | null {
  try {
    const b = JSON.parse(localStorage.getItem(CLAVE_BORRADOR) || 'null') as Borrador | null;
    // Un borrador de más de 7 días ya no se ofrece
    return b && Array.isArray(b.lineas) && Date.now() - b.guardado < 7 * 864e5 ? b : null;
  } catch { return null; }
}
function borrarBorrador() { try { localStorage.removeItem(CLAVE_BORRADOR); } catch { /* sin almacenamiento */ } }
function esTactil() { try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; } }

/** Valor de respaldo del tipo de cambio: el de configuración (3.70 se cambia a 3.40, como el clásico) */
function tcRespaldoDe(valor: string | undefined): number {
  const v = Number(valor);
  return v > 0 && v !== 3.7 ? v : 3.4;
}

/** Tarjeta de una sección del formulario: cabecera con icono pastel, título, separador y cuerpo */
export function Seccion({ tono, icono, titulo, badge, accion, children, id, estado }: {
  tono: 'azul' | 'ambar' | 'violeta' | 'verde' | 'rosa' | 'celeste';
  icono: ReactNode;
  titulo: string;
  badge?: string;
  accion?: ReactNode;
  children: ReactNode;
  /** Ancla para el índice del formulario */
  id?: string;
  /** 'ok' si la sección está completa; un número, cuántos datos faltan */
  estado?: 'ok' | number;
}) {
  return (
    <section id={id} className={`oc-card oc-card--${tono}`}>
      <header className="oc-card__cabecera">
        <span className="oc-card__icono">{icono}</span>
        <h3 className="oc-card__titulo">{titulo}</h3>
        {estado === 'ok' && <span className="oc-card__estado oc-card__estado--ok"><Check size={12} strokeWidth={3} /> Listo</span>}
        {typeof estado === 'number' && estado > 0 && <span className="oc-card__estado oc-card__estado--falta">Falta {estado}</span>}
        {badge && <span className="oc-card__badge">{badge}</span>}
        {accion && <span className="oc-card__accion">{accion}</span>}
      </header>
      <div className="oc-card__cuerpo">{children}</div>
    </section>
  );
}

export function EntradaFormulario({ open, entrada: e, onClose, onGuardado, otPreset = null }: Props) {
  const toast = useToast();
  const qc = useQueryClient();
  const { user } = useAuth();
  const inventarioQ = useInventario();
  const inventario = inventarioQ.data ?? [];
  const proveedoresQ = useProveedores(true);
  const proveedores = proveedoresQ.data ?? [];
  const placasQ = usePlacasLista();
  const otsQ = useOrdenesTrabajoLista();
  const cuentasEmpresaQ = useEmpresaCuentas();
  const configQ = useConfiguracionAlmacen();
  const correlativoQ = useProximoCodigoEntrada(open && !e);

  const [guardando, setGuardando] = useState(false);
  const [intento, setIntento] = useState(false);

  const [tipoOrden, setTipoOrden] = useState<string>('Orden de compra');
  const [moneda, setMoneda] = useState<'PEN' | 'USD'>('PEN');
  const [confirmar, setConfirmar] = useState<{ aviso: string | null; sinOt: boolean } | null>(null);
  // Ticket de resumen: la orden ya se generó y se muestra el sello antes de cerrar
  const [generada, setGenerada] = useState(false);
  const esEscritorio = useMediaQuery(DESKTOP_QUERY);
  // Orden de servicio: con OT (por defecto, la OT es obligatoria) o sin OT (servicio general, sin placa)
  const [conOt, setConOt] = useState(true);
  const [tipoCambio, setTipoCambio] = useState('');
  const [placa, setPlaca] = useState('');
  const [otId, setOtId] = useState<string | null>(null);
  const [otPlaca, setOtPlaca] = useState('');
  const [motivo, setMotivo] = useState('');
  const [observaciones, setObservaciones] = useState('');
  const [autoriza, setAutoriza] = useState('');
  const [centroCosto, setCentroCosto] = useState<string>('CC-100');
  // Motivos, sub motivos y centros de costo: del catálogo de Tesorería (el mismo que usa Caja)
  const motivosQ = useMotivosGastos();
  const filasMotivo = motivosQ.data ?? [];
  const [motivoGasto, setMotivoGasto] = useState<string>('');
  const [subMotivo, setSubMotivo] = useState<string>('');
  // Si el valor guardado ya no está en el catálogo, se muestra igual para no perderlo
  const conActual = (lista: string[], actual: string) => (actual && !lista.includes(actual) ? [...lista, actual] : lista);
  const motivoOpciones: ComboboxOption[] = conActual(motivosDe(filasMotivo), motivoGasto).map(m => ({ value: m, label: m }));
  const subOpciones: ComboboxOption[] = conActual(subMotivosDe(filasMotivo, motivoGasto), subMotivo).map(s => ({ value: s, label: s }));
  const listaOpc = (lista: string[]): ComboboxOption[] => lista.map(v => ({ value: v, label: v }));
  const [proveedorId, setProveedorId] = useState<string | null>(null);
  const [ncMarcadas, setNcMarcadas] = useState<number[]>([]);
  const [cuentaProv, setCuentaProv] = useState('');
  const [cuentaEmpresa, setCuentaEmpresa] = useState('');
  const [condicion, setCondicion] = useState<string>('Al contado');
  const [diasCredito, setDiasCredito] = useState('30');
  const [prioridad, setPrioridad] = useState<string>('Normal');
  const [urlCotizacion, setUrlCotizacion] = useState('');
  const [nombreCotizacion, setNombreCotizacion] = useState('');
  const [subiendoCotizacion, setSubiendoCotizacion] = useState(false);
  const [arrastrando, setArrastrando] = useState(false);
  const [modoIgv, setModoIgv] = useState<ModoIgv>('incluido');
  const [lineas, setLineas] = useState<LineaOC[]>([nuevaLinea()]);
  // Orden de reencauche armada a mano (nueva): no enlaza llantas; no se puede generar aquí, se genera desde Neumáticos
  const reencaucheAMano = !e && (/reencauche/i.test(subMotivo) || lineas.some(l => /reencauche/i.test(l.descripcion)));
  const navigate = useNavigate();
  // Detracción (SPOT de SUNAT)
  const detTiposQ = useDetraccionTipos();
  const detTipos = detTiposQ.data ?? [];
  const [detActiva, setDetActiva] = useState(false);
  const [detTipo, setDetTipo] = useState('');
  const [detPct, setDetPct] = useState('');
  const [detTc, setDetTc] = useState('');
  const [detFecha, setDetFecha] = useState('');
  // Retención del 3 % del IGV: solo si la empresa está marcada como agente de retención (Tesorería › Detracciones).
  // Es automática: aplica si la orden no lleva detracción, el proveedor no está exceptuado y el total supera S/ 700.
  // 'no' = la persona la quitó a mano. El servidor la vuelve a calcular al guardar (migración 63).
  const configDetQ = useConfigDetracciones();
  const retencionDisponible = !!configDetQ.data?.retencion_3_activa;
  const [retModo, setRetModo] = useState<'auto' | 'no'>('auto');
  // Tipo sugerido por el detalle del gasto (se aplicó solo; se puede cambiar o quitar)
  const [detSugerida, setDetSugerida] = useState<string | null>(null);

  // Altas rápidas (proveedor o artículo que no está en la lista) y escáner
  const [altaProveedor, setAltaProveedor] = useState<{ nombre?: string; ruc?: string } | null>(null);
  const [altaArticulo, setAltaArticulo] = useState<{ key: string; texto: string; servicio: boolean } | null>(null);
  const [escanerKey, setEscanerKey] = useState<string | null>(null);
  const [enfocarCantidad, setEnfocarCantidad] = useState<string | null>(null);
  const cantidadRefs = useRef<Record<string, HTMLInputElement | null>>({});
  // Orden rápida: puertas de inicio, fila elegida para vincular escaneando, detalles plegados, memoria por proveedor y borrador
  const [inicio, setInicio] = useState<'elegir' | 'repetir' | 'leyendo' | 'formulario'>('formulario');
  // Cotización leída con IA: resumen de lo que se cargó y de lo que falta vincular
  const [lectura, setLectura] = useState<{ numero: string | null; proveedorNombre: string | null; proveedorRuc: string | null; registrado: boolean; filas: number; totalLeido: number | null; recordadas: number } | null>(null);
  const [leyendo, setLeyendo] = useState(false);
  const [soltando, setSoltando] = useState(false);

  const [filaSel, setFilaSel] = useState<string | null>(null);
  // Teléfono: cada artículo es una fila de una línea; se abre una a la vez para editarla (la recién escaneada o agregada se abre sola)
  const [filaAbierta, setFilaAbierta] = useState<string | null>(null);
  const [abrirDe, setAbrirDe] = useState<string | null>(null);
  const [detalleAbierto, setDetalleAbierto] = useState<string | null>(null);
  const [memoria, setMemoria] = useState<string | null>(null);
  const [buscaRepetir, setBuscaRepetir] = useState('');
  const [borrador, setBorrador] = useState<Borrador | null>(null);
  const entradasQ = useEntradas({ enabled: open && !e });
  // El tipo de cambio de la SUNAT se llena una sola vez por apertura (si la persona lo borra, no vuelve a llenarse)
  const tcAutoRef = useRef(false);

  const servicio = tipoOrden === 'Orden de servicio';
  const tc = num(tipoCambio);
  const tcRespaldo = tcRespaldoDe(configQ.data?.tipo_cambio);
  const sunat = useTipoCambioSunat(open && moneda === 'USD');
  // T.C. de la detracción: por defecto el de venta de la SUNAT (no el de la orden); se puede cambiar por el de la factura del proveedor
  const sunatDet = useTipoCambioSunat(open && moneda === 'USD' && !!detFecha, detFecha || undefined);
  const tcDetSunat = (detFecha ? sunatDet.data?.venta : sunat.data?.venta) || tc;

  const proveedor = proveedores.find(p => p.id === proveedorId) ?? null;
  // Saldo a favor del proveedor (notas de crédito aprobadas) en la moneda de la orden: se avisa y se descuenta al pagar
  const saldoFavorQ = useNcDeProveedor(proveedorId, proveedor?.razon_social?.trim() || proveedor?.nombre || null, moneda, open && !servicio);
  const notasFavor = saldoFavorQ.data ?? [];

  /** Carga una orden: para editarla, o como base de una nueva (Repetir una orden) */
  function cargarDesde(o: EntradaInv, comoNueva: boolean) {
    const tipo = esServicio(o.tipo_orden) ? 'Orden de servicio' : 'Orden de compra';
    const modo: ModoIgv = o.tipo_igv === 'incluido' || o.tipo_igv === 'mas_igv' ? o.tipo_igv : 'sin_igv';
    const sub = o.sub_motivo ?? '';
    const naturaleza = motivoDeSubMotivo(filasMotivo, sub) || (o.placa ? 'Mantenimiento y Auxilio' : 'Gastos Administrativos / Oficina');
    const subs = subMotivosDe(filasMotivo, naturaleza);
    setTipoOrden(tipo);
    setMoneda(o.moneda === 'USD' ? 'USD' : 'PEN');
    // Una orden repetida toma el tipo de cambio de hoy, no el de la orden original
    setTipoCambio(!comoNueva && o.tipo_cambio ? String(o.tipo_cambio) : '');
    tcAutoRef.current = !comoNueva;
    setPlaca(esServicio(o.tipo_orden) ? '' : (o.placa ?? ''));
    setOtId(o.ot_id ?? null);
    setConOt(!esServicio(o.tipo_orden) || !!o.ot_id);
    setOtPlaca(esServicio(o.tipo_orden) ? (o.placa ?? '') : '');
    setMotivo(o.motivo_entrada ?? '');
    setObservaciones(o.observaciones ?? '');
    setAutoriza(o.autoriza || o.solicitante || '');
    setCentroCosto(o.centro_costo || 'CC-100');
    setMotivoGasto(naturaleza);
    setSubMotivo(sub && subs.includes(sub) ? sub : (subs[0] ?? ''));
    setProveedorId(o.proveedor_id ?? null);
    if (comoNueva) setNcMarcadas([]);
    else { try { const ids = JSON.parse(o.nc_sugeridas || '[]'); setNcMarcadas(Array.isArray(ids) ? ids.map(Number) : []); } catch { setNcMarcadas([]); } }
    setCuentaProv(o.cuenta_bancaria_proveedor ?? '');
    setCuentaEmpresa(o.cuenta_bancaria_empresa ?? '');
    setCondicion(o.condicion_pago ?? 'Al contado');
    setDiasCredito(String(o.dias_pagar ?? o.dias_credito ?? 30));
    setPrioridad(comoNueva ? 'Normal' : (o.prioridad || 'Normal'));
    // La cotización es de esa orden: en una repetida se adjunta la nueva
    setUrlCotizacion(comoNueva ? '' : (o.url_cotizacion ?? ''));
    setNombreCotizacion(!comoNueva && o.url_cotizacion ? 'Cotización guardada' : '');
    setModoIgv(modo);
    setDetActiva(!!o.detraccion_codigo);
    setRetModo(o.retencion_modo === 'no' ? 'no' : 'auto'); setDetSugerida(null);
    setDetTipo(o.detraccion_codigo ?? '');
    setDetPct(o.detraccion_pct != null && o.detraccion_pct !== '' ? String(Number(o.detraccion_pct)) : '');
    setDetTc(!comoNueva && o.detraccion_tc != null && Number(o.detraccion_tc) > 0 && o.moneda === 'USD' ? String(Number(o.detraccion_tc)) : '');
    setDetFecha('');
    // Mismo cálculo que al cargar la orden en el clásico: el precio guardado va como PU
    setLineas(o.items?.length
      ? o.items.map(it => {
          const base: LineaOC = {
            key: `l${++secuenciaLinea}`, inventario_id: it.inventario_id ?? null, descripcion: it.descripcion ?? '',
            cantidad: String(it.cantidad ?? 0), vu: '0', pu: String(it.costo_unitario ?? 0), igv: '0.00',
            importe: String(it.importe ?? (it.cantidad ?? 0) * (it.costo_unitario ?? 0)), refCosto: null,
            unidad: it.item_unidad ?? null,
          };
          return calcularLinea(base, 'pu', modo);
        })
      : [nuevaLinea()]);
  }

  function limpiar() {
    setTipoOrden(otPreset ? 'Orden de servicio' : 'Orden de compra');
    setMoneda('PEN'); setTipoCambio('');
    setPlaca(''); setOtId(otPreset?.ot ?? null); setOtPlaca(otPreset?.placa ?? ''); setConOt(true);
    setMotivo(''); setObservaciones(''); setAutoriza('');
    setCentroCosto('CC-100'); setMotivoGasto('');
    setSubMotivo('');
    setProveedorId(null); setCuentaProv(''); setCuentaEmpresa(''); setNcMarcadas([]);
    setCondicion('Al contado'); setDiasCredito('30'); setPrioridad('Normal');
    setUrlCotizacion(''); setNombreCotizacion('');
    setModoIgv('incluido');
    setDetActiva(false); setDetTipo(''); setDetPct(''); setDetTc(''); setDetFecha(''); setRetModo('auto'); setDetSugerida(null);
    setLineas([nuevaLinea()]);
  }

  // Inicialización al abrir: edición de una orden, o una nueva (que empieza eligiendo cómo empezar)
  useEffect(() => {
    if (!open) return;
    setIntento(false);
    setSubiendoCotizacion(false);
    setFilaSel(null); setDetalleAbierto(null); setMemoria(null); setBuscaRepetir(''); setLectura(null); setLeyendo(false);
    setAvisoVarios(null); setManualVarios(''); setEscaneoVarios(false);
    tcAutoRef.current = false;
    if (e) {
      cargarDesde(e, false);
      setInicio('formulario');
      setBorrador(null);
    } else {
      limpiar();
      setInicio(otPreset ? 'formulario' : 'elegir');
      setBorrador(otPreset ? null : leerBorrador());
    }
  }, [open, e, otPreset]);

  function empezar(tipo: string) {
    haptic('selection');
    setTipoOrden(tipo);
    setInicio('formulario');
  }

  function restaurarBorrador(b: Borrador) {
    setTipoOrden(b.tipoOrden); setMoneda(b.moneda); setTipoCambio(b.tipoCambio); tcAutoRef.current = !!b.tipoCambio;
    setPlaca(b.placa); setOtId(b.otId); setOtPlaca(b.otPlaca); setConOt(b.conOt);
    setMotivo(b.motivo); setObservaciones(b.observaciones); setAutoriza(b.autoriza); setCentroCosto(b.centroCosto);
    setMotivoGasto(b.motivoGasto); setSubMotivo(b.subMotivo);
    setProveedorId(b.proveedorId); setCuentaProv(b.cuentaProv); setCuentaEmpresa(b.cuentaEmpresa);
    setCondicion(b.condicion); setDiasCredito(b.diasCredito);
    setUrlCotizacion(b.urlCotizacion); setNombreCotizacion(b.nombreCotizacion);
    setModoIgv(b.modoIgv);
    setDetActiva(b.detActiva); setDetTipo(b.detTipo); setDetPct(b.detPct); setDetTc(b.detTc); setDetFecha(b.detFecha);
    setLineas(b.lineas.length ? b.lineas.map(l => ({ ...l, key: `l${++secuenciaLinea}` })) : [nuevaLinea()]);
    setInicio('formulario');
    haptic('success');
  }

  function descartarBorrador() {
    borrarBorrador();
    setBorrador(null);
    haptic('selection');
  }

  const resumenBorrador = (b: Borrador) => {
    const n = b.lineas.filter(l => l.inventario_id || l.descripcion).length;
    const hace = Math.max(1, Math.round((Date.now() - b.guardado) / 60000));
    const cuando = hace < 60 ? `hace ${hace} min` : hace < 1440 ? `hace ${Math.round(hace / 60)} h` : new Date(b.guardado).toLocaleDateString('es-PE');
    return `${b.proveedorNombre || 'Sin proveedor'} · ${n} ${n === 1 ? 'línea' : 'líneas'} · ${formatMoneda(b.total, b.moneda)} · ${cuando}`;
  };

  // Repetir una orden: las más recientes primero, sin anuladas
  const ordenesParaRepetir = useMemo(() => {
    const q = buscaRepetir.trim().toLowerCase();
    return (entradasQ.data ?? [])
      .filter(o => !/anulad/i.test(o.estado ?? ''))
      .filter(o => !q || [o.id, o.proveedor_nombre, ...(o.items ?? []).map(it => it.descripcion)].some(t => String(t ?? '').toLowerCase().includes(q)))
      .sort((a, b) => String(b.fecha ?? b.created_at ?? '').localeCompare(String(a.fecha ?? a.created_at ?? '')))
      .slice(0, 40);
  }, [entradasQ.data, buscaRepetir]);

  // Dato real a la derecha de cada opción de inicio
  const ultimaOrden = ordenesParaRepetir[0] ?? null;
  const ultimaOs = ordenesParaRepetir.find(o => esServicio(o.tipo_orden)) ?? null;
  const nombreCorto = (n: string | null | undefined) => {
    const t = String(n ?? 'Sin proveedor').replace(/\b(S\.?A\.?C?\.?|S\.?R\.?L\.?|E\.?I\.?R\.?L\.?)$/i, '').trim();
    return t.length > 22 ? `${t.slice(0, 21).trim()}…` : t;
  };
  const cuandoFue = (f: string | null | undefined) => {
    const d = String(f ?? '').split('T')[0];
    if (!d) return '';
    const dias = Math.round((new Date(hoyLocal()).getTime() - new Date(d).getTime()) / 864e5);
    return dias <= 0 ? 'hoy' : dias === 1 ? 'ayer' : dias < 7 ? `hace ${dias} días` : d.split('-').reverse().slice(0, 2).join('/');
  };

  function repetirOrden(o: EntradaInv) {
    cargarDesde(o, true);
    setMemoria(null);
    setInicio('formulario');
    haptic('success');
    toast(`Copiada la orden ${codigoLimpio(o.id)}: revisa cantidades y precios`);
  }

  // Tipo de cambio: en dólares se llena con el de la SUNAT del día; si no responde, con el de respaldo
  useEffect(() => {
    if (!open || moneda !== 'USD' || tcAutoRef.current) return;
    if (sunat.data?.venta) {
      setTipoCambio(String(sunat.data.venta));
      tcAutoRef.current = true;
    } else if (sunat.isError) {
      setTipoCambio(String(tcRespaldo));
      tcAutoRef.current = true;
    }
  }, [open, moneda, sunat.data, sunat.isError, tcRespaldo]);

  // Al entrar a la pantalla con la línea enfocada (escáner): va directo a la cantidad
  useEffect(() => {
    if (!enfocarCantidad) return;
    const campo = cantidadRefs.current[enfocarCantidad];
    if (campo) { campo.focus(); campo.select(); }
    setEnfocarCantidad(null);
  }, [enfocarCantidad]);

  // ── Opciones ──────────────────────────────────────────────────────────────

  // Artículos y servicios van juntos. Solo se ofrecen los activos (no inactivos ni descontinuados); uno ya puesto en una línea de esta orden se conserva.
  // Memorizado: el selector no debe recalcular su búsqueda en cada tecla del formulario.
  const idsEnLineas = lineas.map(l => l.inventario_id).filter(Boolean).join('|');
  const articulosOC = useMemo(() => {
    const yaEnLineas = new Set(idsEnLineas.split('|'));
    return inventario.filter(a => esVigente(a) || yaEnLineas.has(a.id));
  }, [inventario, idsEnLineas]);

  const opcionesProveedores: ComboboxOption[] = proveedores.map(p => ({
    value: p.id,
    label: `${p.razon_social || p.nombre}${p.ruc ? ` (${p.ruc})` : ''}`,
    description: p.ruc ? `RUC ${p.ruc}` : undefined,
    keywords: `${p.nombre} ${p.razon_social ?? ''}`,
  }));
  // Un proveedor guardado que ya no aparece en la lista se muestra con su nombre
  if (proveedorId && !proveedor && e?.proveedor_nombre) {
    opcionesProveedores.push({ value: proveedorId, label: e.proveedor_nombre });
  }

  const cuentasProvDeLista = proveedor?.cuentas ?? [];
  const cuentasProvFallback = useCuentasProveedor(proveedorId, !!proveedorId && cuentasProvDeLista.length === 0);
  const cuentasProvEtiquetas = (cuentasProvDeLista.length ? cuentasProvDeLista : (cuentasProvFallback.data ?? [])).map(etiquetaCuentaProveedor);
  if (cuentaProv && !cuentasProvEtiquetas.includes(cuentaProv)) cuentasProvEtiquetas.push(cuentaProv);

  const cuentasEmpresaEtiquetas = (cuentasEmpresaQ.data ?? []).map(etiquetaCuentaEmpresa);
  if (cuentaEmpresa && !cuentasEmpresaEtiquetas.includes(cuentaEmpresa)) cuentasEmpresaEtiquetas.push(cuentaEmpresa);

  const placas = (placasQ.data ?? []).map(p => ({ placa: p.placa, detalle: p.cliente }));
  const otsOpciones: ComboboxOption[] = (otsQ.data ?? []).map(o => ({
    value: o.id_ot, label: o.placa ? `${o.id_ot} — ${o.placa}` : o.id_ot,
  }));

  // ── Cambios de campos con reglas del clásico ──────────────────────────────

  function cambiarMotivo(m: string) {
    setMotivoGasto(m);
    const primerSub = subMotivosDe(filasMotivo, m)[0] ?? '';
    setSubMotivo(primerSub);
    const cc = centroSugerido(filasMotivo, m, primerSub);
    if (cc) setCentroCosto(cc);
  }

  function elegirPlaca(p: string) {
    setPlaca(p);
    if (p) {
      setCentroCosto('CC-400');
      cambiarMotivo('Mantenimiento y Auxilio');
    }
  }

  /** Con OT: se elige la OT y de ella sale la placa. Sin OT: el servicio es general, sin OT y sin placa. */
  function cambiarConOt(v: 'con' | 'sin') {
    setConOt(v === 'con');
    if (v === 'sin') { setOtId(null); setOtPlaca(''); setPlaca(''); }
  }

  function elegirOt(id: string | null) {
    setOtId(id);
    const ot = (otsQ.data ?? []).find(o => o.id_ot === id);
    setOtPlaca(ot?.placa ?? '');
    setPlaca(ot?.placa ?? '');
  }

  function elegirTipoDetraccion(codigo: string | null) {
    const t = detTipos.find(x => x.codigo === codigo);
    setDetSugerida(null);
    setDetTipo(codigo ?? '');
    if (t) setDetPct(String(Number(t.porcentaje)));
  }

  function activarDetraccion(on: boolean) {
    setDetActiva(on);
    if (on && !detTipo && detTipos.length) elegirTipoDetraccion(detTipos.find(x => x.codigo === '020')?.codigo ?? detTipos[0].codigo);
  }

  /**
   * Tipo de detracción que corresponde según el detalle del gasto (SUNAT, anexo 3).
   * Solo servicios; el reencauche también en órdenes de compra. Si no hay una regla clara, no sugiere nada.
   */
  function detraccionSugerida(sub: string, esServ: boolean): string | null {
    const t = sub.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    if (/reencauche/.test(t)) return '020';
    if (!esServ) return null;
    if (/transporte de carga|flete/.test(t)) return '027';
    if (/transporte de personal|movilidad de personal/.test(t)) return '026';
    if (/alquiler|arrendamiento/.test(t)) return '019';
    if (/estiba|carga y descarga|movimiento de carga/.test(t)) return '021';
    if (/construccion|obra civil/.test(t)) return '030';
    if (/mantenimiento|reparacion|frenos|suspension|motor|electric|planchado|pintura|soldadura|torno|tornero|llanta|neumatic|refrigeracion|aire acondicionado|mecanic/.test(t)) return '020';
    return null;
  }

  /** Al elegir el detalle del gasto se sugiere la detracción que le toca (solo si no lleva ninguna; se puede cambiar o quitar) */
  function cambiarSubMotivo(v: string) {
    setSubMotivo(v);
    if (detActiva || retModo === 'no') return;
    const codigo = detraccionSugerida(v, servicio);
    const t = codigo ? detTipos.find(x => x.codigo === codigo) : null;
    if (!t) return;
    setDetActiva(true);
    setDetTipo(t.codigo);
    setDetPct(String(Number(t.porcentaje)));
    setDetSugerida(v);
  }

  /** Tipo de operación: sin detracción ni retención, con detracción (SPOT) o con retención del 3 %. Son excluyentes. */
  function cambiarOperacion(op: 'ninguna' | 'detraccion' | 'retencion') {
    setDetSugerida(null);
    setRetModo(op === 'ninguna' ? 'no' : 'auto');
    activarDetraccion(op === 'detraccion');
  }

  function cambiarTipo(t: string) {
    // Artículos y servicios conviven en las dos clases de orden: las líneas se conservan
    setTipoOrden(t);
  }

  function cambiarModoIgv(nuevo: ModoIgv) {
    const previo = modoIgv;
    setModoIgv(nuevo);
    // Mismo criterio que _entSetIgvMode: el precio escrito pasa a ser la base (+IGV) o el precio con IGV
    setLineas(prev => prev.map(l => {
      let base: LineaOC = { ...l };
      if (previo !== nuevo) {
        if (nuevo === 'mas_igv') base = { ...base, vu: base.pu };
        else if (nuevo === 'incluido' && previo === 'mas_igv') base = { ...base, pu: base.vu };
      }
      return calcularLinea(base, nuevo === 'mas_igv' ? 'vu' : 'pu', nuevo);
    }));
  }

  // Al pasar a dólares, el efecto de tipo de cambio llena el T/C (SUNAT o respaldo)
  function cambiarMoneda(m: 'PEN' | 'USD') {
    setMoneda(m);
  }

  function editarCampo(key: string, campo: CampoLinea, texto: string) {
    setLineas(prev => prev.map(l => {
      if (l.key !== key) return l;
      const nueva: LineaOC = { ...l };
      nueva[campo] = texto;
      return calcularLinea(nueva, campo, modoIgv);
    }));
  }

  /** Asigna un artículo a la línea y trae su costo de referencia (como el clásico) */
  function asignarArticulo(key: string, art: ArticuloInv) {
    setFilaAbierta(key);
    const ref = costoReferencia(art, moneda, tc);
    setLineas(prev => prev.map(l => {
      if (l.key !== key) return l;
      const base: LineaOC = {
        ...l,
        inventario_id: art.id,
        descripcion: art.descripcion || art.articulo || '',
        unidad: art.unidad ?? null,
        refCosto: ref > 0 ? ref : null,
        cantidad: num(l.cantidad) > 0 ? l.cantidad : '1',
      };
      if (modoIgv === 'mas_igv') return calcularLinea({ ...base, vu: (ref / (1 + TASA_IGV)).toFixed(4) }, 'vu', modoIgv);
      return calcularLinea({ ...base, pu: ref.toFixed(2) }, 'pu', modoIgv);
    }));
  }

  function quitarLinea(key: string) {
    setLineas(prev => prev.filter(l => l.key !== key));
    if (filaSel === key) setFilaSel(null);
  }

  /** Vincula una fila con nuestro artículo: toma nuestro nombre y conserva la cantidad y el precio de la fila */
  function vincularFila(key: string, art: ArticuloInv) {
    setFilaAbierta(key);
    const ref = costoReferencia(art, moneda, tc);
    setLineas(prev => prev.map(l => {
      if (l.key !== key) return l;
      const base: LineaOC = { ...l, inventario_id: art.id, descripcion: art.descripcion || art.articulo || '', unidad: art.unidad ?? null, refCosto: ref > 0 ? ref : null, cantidad: num(l.cantidad) > 0 ? l.cantidad : '1', sugerido: null };
      if (num(l.pu) > 0 || num(l.vu) > 0) return base;
      return modoIgv === 'mas_igv'
        ? calcularLinea({ ...base, vu: (ref / (1 + TASA_IGV)).toFixed(4) }, 'vu', modoIgv)
        : calcularLinea({ ...base, pu: ref.toFixed(2) }, 'pu', modoIgv);
    }));
  }

  /** Acepta la sugerencia de una fila leída («¿Es …?») */
  function aceptarSugerencia(l: LineaOC) {
    const art = l.sugerido ? articulosOC.find(a => a.id === l.sugerido?.id) : null;
    if (!art) return;
    vincularFila(l.key, art);
    if (filaSel === l.key) setFilaSel(null);
    haptic('success');
  }

  // ── Leer la cotización con IA ─────────────────────────────────────────────

  /** Llena la orden con lo leído: proveedor por RUC, moneda, pago, IGV y una fila por artículo (vinculada si coincide con el almacén) */
  function aplicarCotizacion(d: CotizacionLeida) {
    const modo: ModoIgv = d.precios_incluyen_igv === false ? 'mas_igv' : 'incluido';
    const prov = d.proveedor_ruc ? proveedores.find(p => String(p.ruc ?? '').replace(/\D/g, '') === d.proveedor_ruc) : null;
    if (prov && !proveedorId) {
      elegirProveedor(prov.id);
      // La moneda y el pago los manda la cotización; de la última orden solo quedan las cuentas y quién autoriza
      setMemoria('Moneda y pago según la cotización; cuentas como su última orden');
    }
    setMoneda(d.moneda);
    if (d.condicion_pago) {
      setCondicion(d.condicion_pago);
      setDiasCredito(d.condicion_pago === 'A crédito' ? String(d.dias_credito || 30) : '0');
    }
    setModoIgv(modo);
    const indice = indexar(articulosOC);
    const porId = new Map(articulosOC.map(a => [a.id, a]));
    const memoriaProv = new Map<string, ArticuloInv>();
    for (const q of d.equivalencias ?? []) { const a = porId.get(q.inventario_id); if (a) memoriaProv.set(q.clave, a); }
    let recordadas = 0;
    const nuevas = d.items.map(it => {
      const m = emparejar(it, indice, memoriaProv);
      if (m.tipo === 'memoria') recordadas++;
      let base: LineaOC = {
        ...nuevaLinea(), cantidad: String(it.cantidad), unidad: it.unidad,
        textoCot: [it.codigo, it.descripcion].filter(Boolean).join(' · ') || null,
        claveCot: claveDe(it), codigoCot: it.codigo,
      };
      if (m.tipo === 'memoria' || m.tipo === 'codigo' || m.tipo === 'nombre') {
        const ref = costoReferencia(m.articulo, d.moneda, tc);
        base = { ...base, inventario_id: m.articulo.id, descripcion: m.articulo.descripcion || m.articulo.articulo || '', unidad: m.articulo.unidad ?? null, refCosto: ref > 0 ? ref : null };
      } else {
        base.descripcion = it.descripcion || it.codigo || '';
        if (m.tipo === 'sugerido') base.sugerido = { id: m.articulo.id, nombre: m.articulo.descripcion || m.articulo.articulo || m.articulo.id };
      }
      const precio = String(it.precio_unitario);
      return modo === 'mas_igv' ? calcularLinea({ ...base, vu: precio }, 'vu', modo) : calcularLinea({ ...base, pu: precio }, 'pu', modo);
    });
    setLineas(prev => {
      const conDatos = prev.filter(l => l.inventario_id || l.descripcion);
      return [...conDatos, ...nuevas].length ? [...conDatos, ...nuevas] : [nuevaLinea()];
    });
    setFilaSel(null);
    setLectura({
      numero: d.numero, proveedorNombre: d.proveedor_nombre, proveedorRuc: d.proveedor_ruc,
      registrado: !!prov || !d.proveedor_ruc, filas: nuevas.length, totalLeido: d.total, recordadas,
    });
  }

  async function leerArchivoCotizacion(archivo: File | undefined) {
    if (!archivo || leyendo) return;
    const desdeInicio = inicio !== 'formulario';
    setLeyendo(true);
    if (desdeInicio) { setTipoOrden('Orden de compra'); setInicio('leyendo'); }
    // La misma cotización queda adjunta a la orden
    if (!urlCotizacion) void subirArchivoCotizacion(archivo);
    try {
      const d = await leerCotizacion(archivo);
      if (!d.items.length) toast('La cotización se leyó, pero no se encontraron artículos. Agrégalos a mano o escaneando.', 'error');
      aplicarCotizacion(d);
      setInicio('formulario');
      haptic('success');
    } catch (err) {
      toast(`No se pudo leer la cotización: ${errorMessage(err)}`, 'error');
      haptic('warning');
      if (desdeInicio) setInicio('elegir');
    } finally {
      setLeyendo(false);
    }
  }

  /** Elige la fila que se vinculará con la próxima lectura del escáner (toca de nuevo para soltarla) */
  function elegirFila(key: string) {
    haptic('selection');
    setFilaSel(s => (s === key ? null : key));
    setAvisoVarios(null);
    if (!esTactil()) campoVarios.current?.focus({ preventScroll: true });
  }
  const numeroFila = (key: string) => lineas.findIndex(l => l.key === key) + 1;

  // Escaneo de varios artículos seguidos (picking rápido de entradas): cada lectura suma 1 al artículo, o «5*código» suma 5.
  // Si el artículo ya está en una línea, se aumenta su cantidad; si no, se agrega una línea nueva con su costo de referencia.
  const [escaneoVarios, setEscaneoVarios] = useState(false);
  const [manualVarios, setManualVarios] = useState('');
  const [avisoVarios, setAvisoVarios] = useState<{ ok: boolean; texto: string } | null>(null);
  const campoVarios = useRef<HTMLInputElement>(null);
  // Escáner siempre activo: lo que se pistolea fuera de un campo va al campo de código (en teléfonos no se enfoca al abrir)
  usePistola(open && inicio === 'formulario' && !altaProveedor && !altaArticulo && escanerKey === null && !confirmar, campoVarios, !esTactil());
  function leerVarios(entrada: string) {
    const m = /^\s*(\d+(?:[.,]\d+)?)\s*[*xX]\s*(\S.*)$/.exec(entrada);
    const cuantas = m ? Math.max(1, parseFloat(m[1].replace(',', '.')) || 1) : 1;
    const codigo = (m ? m[2] : entrada).trim().toUpperCase();
    if (!codigo) return;
    const art = articulosOC.find(a => [a.id, a.codigo_barras, a.codigo_articulo].some(c => String(c ?? '').trim().toUpperCase() === codigo));
    if (!art) { pitido(false); haptic('warning'); setAvisoVarios({ ok: false, texto: `El código ${codigo} no es de ningún artículo${servicio ? ' ni servicio' : ''} de esta orden.` }); return; }
    const ref = costoReferencia(art, moneda, tc);
    const nombre = art.descripcion || art.articulo || '';
    // Fila elegida: se vincula a nuestro artículo con nuestro nombre; la cantidad y el precio de la fila se conservan
    if (filaSel) {
      const n = numeroFila(filaSel);
      vincularFila(filaSel, art);
      setFilaSel(null);
      pitido(true); haptic('success');
      setAvisoVarios({ ok: true, texto: `Fila ${n} vinculada a ${nombre}` });
      return;
    }
    const conArticulo = (l: LineaOC, cant: number): LineaOC => {
      const base: LineaOC = { ...l, inventario_id: art.id, descripcion: art.descripcion || art.articulo || '', unidad: art.unidad ?? null, refCosto: ref > 0 ? ref : null, cantidad: String(cant) };
      return modoIgv === 'mas_igv'
        ? calcularLinea({ ...base, vu: (ref / (1 + TASA_IGV)).toFixed(4) }, 'vu', modoIgv)
        : calcularLinea({ ...base, pu: ref.toFixed(2) }, 'pu', modoIgv);
    };
    let total = cuantas;
    setLineas(prev => {
      const i = prev.findIndex(l => l.inventario_id === art.id);
      if (i >= 0) { total = num(prev[i].cantidad) + cuantas; return prev.map((l, k) => (k === i ? calcularLinea({ ...l, cantidad: String(total) }, 'cantidad', modoIgv) : l)); }
      const vacia = prev.findIndex(l => !l.inventario_id && !l.descripcion);
      if (vacia >= 0) return prev.map((l, k) => (k === vacia ? conArticulo(l, cuantas) : l));
      return [...prev, conArticulo(nuevaLinea(), cuantas)];
    });
    pitido(true); haptic('success');
    setAbrirDe(art.id);
    setAvisoVarios({ ok: true, texto: `${art.descripcion || art.articulo} · +${cuantas}` });
  }

  // La fila del artículo recién escaneado se abre (y la anterior se cierra) para corregir la cantidad al momento
  useEffect(() => {
    if (!abrirDe) return;
    const l = lineas.find(x => x.inventario_id === abrirDe);
    if (l) setFilaAbierta(l.key);
    setAbrirDe(null);
  }, [lineas, abrirDe]);

  /** Resultado del escáner: busca por código (o código de barras) entre los artículos de esta clase */
  function leerCodigo(texto: string) {
    const codigo = texto.trim();
    const art = inventario.find(a => a.id === codigo || (a.codigo_barras ?? '').trim() === codigo);
    const key = escanerKey;
    setEscanerKey(null);
    if (!key) return;
    if (!art) { toast(`Artículo no encontrado: ${codigo}`, 'error'); return; }
    asignarArticulo(key, art);
    setEnfocarCantidad(key);
  }

  // Alta rápida: el artículo nuevo queda seleccionado en la línea que lo pidió
  async function articuloRegistrado(id?: string) {
    const key = altaArticulo?.key;
    setAltaArticulo(null);
    await qc.invalidateQueries({ queryKey: ['almacen', 'inventario'] });
    if (!key || !id) return;
    const art = qc.getQueryData<ArticuloInv[]>(['almacen', 'inventario'])?.find(a => a.id === id);
    if (art) {
      asignarArticulo(key, art);
      toast(`${art.descripcion || art.articulo || 'Artículo'} registrado y seleccionado`);
    }
  }

  /** Al elegir proveedor en una orden nueva: se toman las condiciones de su última orden (moneda, pago, IGV, cuentas) */
  function elegirProveedor(id: string | null) {
    setProveedorId(id);
    setCuentaProv('');
    setNcMarcadas([]);
    setMemoria(null);
    if (e || !id) return;
    const ultima = (entradasQ.data ?? [])
      .filter(o => o.proveedor_id === id && !/anulad/i.test(o.estado ?? ''))
      .sort((a, b) => String(b.fecha ?? b.created_at ?? '').localeCompare(String(a.fecha ?? a.created_at ?? '')))[0];
    const prov = proveedores.find(p => p.id === id);
    if (ultima) {
      setMoneda(ultima.moneda === 'USD' ? 'USD' : 'PEN');
      const cond = ultima.condicion_pago || 'Al contado';
      setCondicion(cond);
      setDiasCredito(cond === 'A crédito' ? String(ultima.dias_pagar ?? ultima.dias_credito ?? 30) : '0');
      const modo: ModoIgv = ultima.tipo_igv === 'incluido' || ultima.tipo_igv === 'mas_igv' ? ultima.tipo_igv : 'sin_igv';
      if (modo !== modoIgv) cambiarModoIgv(modo);
      if (ultima.cuenta_bancaria_proveedor) setCuentaProv(ultima.cuenta_bancaria_proveedor);
      if (!cuentaEmpresa && ultima.cuenta_bancaria_empresa) setCuentaEmpresa(ultima.cuenta_bancaria_empresa);
      if (!autoriza && (ultima.autoriza || ultima.solicitante)) setAutoriza(ultima.autoriza || ultima.solicitante || '');
      if (!motivoGasto && ultima.sub_motivo) {
        const nat = motivoDeSubMotivo(filasMotivo, ultima.sub_motivo);
        if (nat) { setMotivoGasto(nat); setSubMotivo(ultima.sub_motivo); }
      }
      const pago = cond === 'A crédito' ? `crédito ${ultima.dias_pagar ?? ultima.dias_credito ?? 30} días` : cond.toLowerCase();
      setMemoria(`Como su última orden (${codigoLimpio(ultima.id)}): ${ultima.moneda === 'USD' ? 'dólares' : 'soles'}, ${pago}${ultima.cuenta_bancaria_proveedor ? ' y su cuenta' : ''}`);
    } else if (prov?.cuentas?.length === 1) {
      setCuentaProv(etiquetaCuentaProveedor(prov.cuentas[0]));
    }
  }

  async function proveedorRegistrado(id?: string) {
    setAltaProveedor(null);
    await qc.invalidateQueries({ queryKey: ['almacen', 'proveedores'] });
    if (!id) return;
    setProveedorId(id);
    setCuentaProv('');
    setLectura(l => (l ? { ...l, registrado: true } : l));
    toast('Proveedor registrado y seleccionado');
  }

  async function subirArchivoCotizacion(archivo: File | undefined) {
    if (!archivo) return;
    setSubiendoCotizacion(true);
    try {
      const url = await subirCotizacion(archivo);
      setUrlCotizacion(url);
      setNombreCotizacion(archivo.name);
    } catch (err) {
      setUrlCotizacion('');
      setNombreCotizacion('');
      toast(`Error al subir la cotización: ${errorMessage(err)}`, 'error');
    } finally {
      setSubiendoCotizacion(false);
    }
  }

  // ── Validación ────────────────────────────────────────────────────────────

  const usados = lineas.filter(l => l.inventario_id);
  const porVincular = lineas.filter(l => !l.inventario_id && !!l.descripcion.trim()).length;
  const porConfirmar = lineas.filter(l => !l.inventario_id && !!l.sugerido).length;
  const errorLinea = (l: LineaOC): string | null => {
    // Una línea sin artículo y sin precio es una fila vacía: no cuenta
    if (!l.inventario_id) {
      return num(l.pu) > 0 || l.descripcion.trim() ? 'Vincúlala a un artículo nuestro: toca el número y escanea, o elígelo de la lista' : null;
    }
    if (!(num(l.cantidad) > 0)) return 'La cantidad debe ser mayor que cero';
    if (!(num(l.pu) >= 0)) return 'El precio no puede ser negativo';
    return null;
  };
  const errorCab = {
    autoriza: !autoriza ? 'Selecciona quién autoriza la orden.' : undefined,
    proveedor: !proveedorId ? 'Elige el proveedor de la lista.' : undefined,
    tc: moneda === 'USD' && !(tc > 0) ? 'Indica el tipo de cambio del día.' : undefined,
    dias: condicion === 'A crédito' && !(num(diasCredito) > 0) ? 'Indica los días de crédito.' : undefined,
    ot: servicio && conOt && !otId ? 'Debes registrar la OT asociada a este servicio. Si es un pago a un tercero que no tiene relación con una placa, cambia a «Sin OT».' : undefined,
    detraccion: detActiva && !detTipo ? 'Elige el tipo de detracción.' : undefined,
    reencauche: reencaucheAMano ? 'Las órdenes de reencauche se generan desde Neumáticos, no aquí.' : undefined,
    articulos: usados.length === 0 ? (servicio ? 'Agrega al menos un servicio o artículo.' : 'Agrega al menos un artículo o servicio.') : undefined,
  };
  const hayErrores = Object.values(errorCab).some(Boolean) || lineas.some(l => errorLinea(l) !== null);

  // Pasos del formulario: cada uno con lo que le falta (se calcula siempre, no solo al intentar guardar)
  const lineasConError = lineas.filter(l => errorLinea(l) !== null).length;
  const pasos: Array<{ id: string; nombre: string; faltan: number }> = [
    { id: 'ocf-lineas', nombre: servicio ? 'Servicios' : 'Artículos', faltan: (errorCab.articulos ? 1 : 0) + lineasConError + (errorCab.ot ? 1 : 0) + (errorCab.reencauche ? 1 : 0) },
    { id: 'ocf-proveedor', nombre: 'Proveedor y autoriza', faltan: (errorCab.proveedor ? 1 : 0) + (errorCab.autoriza ? 1 : 0) },
    { id: 'ocf-detalles', nombre: 'Detalles', faltan: (errorCab.tc ? 1 : 0) + (errorCab.dias ? 1 : 0) + (errorCab.detraccion ? 1 : 0) },
  ];
  const pendientes = pasos.filter(p => p.faltan > 0);
  const irA = (id: string) => { haptic('selection'); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  const mostrar = (msg: string | undefined) => (intento ? msg : undefined);

  // ── Guardar ───────────────────────────────────────────────────────────────

  /** Moneda de las cuentas del proveedor: la de la cuenta elegida o, si no hay ninguna elegida, las que tiene registradas */
  const normalizarMoneda = (m: string | null | undefined): 'PEN' | 'USD' | null => {
    const t = String(m ?? '').toUpperCase();
    if (t.includes('DOL') || t.includes('USD')) return 'USD';
    if (t.includes('SOL') || t.includes('PEN')) return 'PEN';
    return null;
  };
  const NOMBRE_MONEDA = { PEN: 'soles (S/)', USD: 'dólares (US$)' } as const;

  /** Aviso si la moneda de la orden no coincide con la de la cuenta del proveedor */
  function advertenciaMoneda(): string | null {
    const cuentas = cuentasProvDeLista.length ? cuentasProvDeLista : (cuentasProvFallback.data ?? []);
    if (!cuentas.length) return null;
    const elegida = cuentaProv ? cuentas.find(c => etiquetaCuentaProveedor(c) === cuentaProv) : null;
    const monedaElegida = normalizarMoneda(elegida?.moneda);
    if (elegida && monedaElegida && monedaElegida !== moneda) {
      return `Estás registrando una OC en ${NOMBRE_MONEDA[moneda]}, pero la cuenta elegida del proveedor está en ${NOMBRE_MONEDA[monedaElegida]}.`;
    }
    if (!elegida) {
      const monedas = new Set(cuentas.map(c => normalizarMoneda(c.moneda)).filter(Boolean));
      if (monedas.size && !monedas.has(moneda)) {
        const otra = moneda === 'PEN' ? 'USD' : 'PEN';
        return `Estás registrando una OC en ${NOMBRE_MONEDA[moneda]}, pero el proveedor solo tiene cuentas en ${NOMBRE_MONEDA[otra]}.`;
      }
    }
    return null;
  }

  /** Valida y pide confirmar la moneda antes de generar la orden */
  function guardar() {
    setIntento(true);
    if (hayErrores) {
      haptic('warning');
      // Un dato de los detalles plegados con error: se abre para que se vea
      if (errorCab.tc) setDetalleAbierto('moneda');
      else if (errorCab.dias) setDetalleAbierto('pago');
      else if (errorCab.detraccion) setDetalleAbierto('detraccion');
      // Servicio con OT sin OT elegida: alerta aparte para que no pase desapercibida
      if (errorCab.ot) toast('Debes registrar la OT asociada al servicio.', 'error');
      if (errorCab.reencauche) { toast('Esta orden de reencauche no se puede generar aquí: hazla desde Neumáticos.', 'error'); irA('ocf-lineas'); }
      return;
    }
    const aviso = advertenciaMoneda();
    // Siempre se muestra el ticket de resumen; las alertas (moneda, servicio sin OT) van arriba y hay que marcarlas como revisadas
    const sinOt = servicio && !conOt;
    setGenerada(false);
    setConfirmar({ aviso, sinOt });
  }

  async function enviar() {
    const provSel = proveedor;
    const payload: PayloadEntrada = {
      fecha: e ? (e.fecha?.split('T')[0] ?? hoyLocal()) : hoyLocal(),
      serie: e ? (e.serie ?? undefined) : String(new Date().getFullYear()),
      numero_correlativo: e ? (e.numero_correlativo ?? e.id) : (correlativoQ.data?.codigo ?? undefined),
      tipo_orden: servicio ? 'Orden de servicio' : 'Orden de compra',
      proveedor_id: proveedorId,
      proveedor_nombre: provSel ? (provSel.razon_social || provSel.nombre) : (e?.proveedor_nombre ?? null),
      cuenta_bancaria_proveedor: cuentaProv || null,
      cuenta_bancaria_empresa: cuentaEmpresa || null,
      solicitante: autoriza || null,
      autoriza,
      centro_costo: centroCosto,
      sub_motivo: subMotivo,
      motivo_entrada: motivo,
      placa: (servicio ? (conOt ? otPlaca : '') : placa) || null,
      ot_id: servicio && conOt ? (otId || null) : null,
      documento_referencia: e?.documento_referencia ?? null,
      nc_sugeridas: ncMarcadas.filter(id => notasFavor.some(n => n.id === id)),
      estado_factura: e?.estado_factura ?? 'Factura Pendiente',
      moneda,
      tipo_cambio: tc || null,
      tipo_igv: modoIgv,
      condicion_pago: condicion,
      dias_credito: condicion === 'A crédito' ? num(diasCredito) : 0,
      dias_pagar: condicion === 'A crédito' ? num(diasCredito) : 0,
      prioridad,
      observaciones: observaciones || null,
      creado_por: user?.name ?? null,
      url_cotizacion: urlCotizacion || null,
      // Filas de cotización vinculadas: la próxima cotización de este proveedor las vincula solas
      equivalencias: proveedorId
        ? usados.filter(l => l.claveCot && l.inventario_id).map(l => ({ clave: l.claveCot as string, codigo: l.codigoCot ?? null, texto: l.textoCot ?? null, inventario_id: l.inventario_id as string }))
        : [],
      detraccion_codigo: detActiva ? detTipo : '',
      retencion_modo: retModo,
      ...(detActiva ? { detraccion_pct: num(detPct), ...(moneda === 'USD' ? { detraccion_tc: num(detTc) || tcDetSunat } : {}) } : {}),
      items: usados.map(l => ({
        inventario_id: l.inventario_id,
        descripcion: l.descripcion,
        cantidad: num(l.cantidad),
        costo_unitario: num(l.pu),
        moneda,
        importe: importeLinea(l),
      })),
    };

    setGuardando(true);
    try {
      await guardarEntrada(payload, e?.id);
      if (!e) { borrarBorrador(); setBorrador(null); }
      haptic('success');
      // El sello cae sobre el ticket y luego se cierra todo
      setGenerada(true);
      await new Promise(r => window.setTimeout(r, 1100));
      setConfirmar(null);
      setGenerada(false);
      toast(e ? 'Orden actualizada' : (servicio ? 'Orden de servicio registrada' : 'Orden de compra registrada'));
      onGuardado();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setGuardando(false);
    }
  }

  const { total, igv, gravado } = totalesLineas(lineas);
  const conIgv = modoIgv !== 'sin_igv';
  // Vista previa de la detracción (el servidor es quien la calcula al guardar)
  const detTipoSel = detTipos.find(x => x.codigo === detTipo) ?? null;
  const detTcEfectivo = moneda === 'USD' ? (num(detTc) || tcDetSunat) : 1;
  const detBase = total * detTcEfectivo;
  const detPctNum = num(detPct);
  const detMontoPen = Math.round(detBase * detPctNum / 100);
  const detMontoOrigen = moneda === 'USD' ? Math.round(total * detPctNum) / 100 : detMontoPen;
  const detMinimo = Number(detTipoSel?.monto_minimo) || 0;
  const detAplica = !!detTipoSel && detBase > detMinimo;
  // Retención 3 %: sobre el total con IGV, solo si el comprobante supera S/ 700
  const retBasePen = moneda === 'USD' ? total * (tc || 0) : total;
  const exceptuado = !!(proveedor?.buen_contribuyente || proveedor?.agente_retencion || proveedor?.agente_percepcion);
  const condicionProveedor = proveedor ? [proveedor.buen_contribuyente && 'Buen contribuyente', proveedor.agente_retencion && 'Agente de retención', proveedor.agente_percepcion && 'Agente de percepción'].filter(Boolean) as string[] : [];
  const retAplica = !detActiva && retencionDisponible && retModo === 'auto' && !exceptuado && retBasePen > 700;
  const retMonto = retAplica ? Math.round(total * 3) / 100 : 0;
  const detMontoAplicado = detActiva && detAplica ? detMontoOrigen : 0;
  const descuentoImpuesto = detMontoAplicado + retMonto;
  const operacion: 'ninguna' | 'detraccion' | 'retencion' = detActiva ? 'detraccion' : retencionDisponible && retModo === 'auto' ? 'retencion' : 'ninguna';
  const dinero = (n: number) => formatMoneda(n, moneda);
  const tituloSheet = `${e ? 'Editar' : 'Nueva'} ${servicio ? 'orden de servicio' : 'orden de compra'}`;
  const codigoMostrado = e ? codigoLimpio(e.id) : (correlativoQ.data?.codigo ? codigoLimpio(correlativoQ.data.codigo) : '…');

  const listoTodo = pendientes.length === 0;

  // Detalles como lista tipo ajustes (mismo lenguaje que el menú de acciones): icono de color, nombre y valor; al tocar se despliega debajo
  const textoCuentas = cuentaProv && cuentaEmpresa ? 'Proveedor y empresa'
    : cuentaProv ? 'Solo la del proveedor' : cuentaEmpresa ? 'Solo la de la empresa' : 'Por elegir';
  const ajustes: Array<{ id: string; titulo: string; valor: string; icono: ReactNode; tono: string; error?: boolean; vacio?: boolean }> = [
    { id: 'pago', titulo: 'Pago', valor: condicion === 'A crédito' ? `Crédito · ${num(diasCredito) || '—'} días` : condicion, icono: <CreditCard size={16} />, tono: 'verde', error: !!mostrar(errorCab.dias) },
    { id: 'moneda', titulo: 'Moneda', valor: moneda === 'USD' ? `Dólares${tc > 0 ? ` · T.C. ${tc}` : ''}` : 'Soles', icono: <Coins size={16} />, tono: 'azul', error: !!mostrar(errorCab.tc) },
    { id: 'igv', titulo: 'IGV', valor: modoIgv === 'incluido' ? 'Incluido en el precio' : modoIgv === 'mas_igv' ? 'Se suma 18 %' : 'Sin IGV', icono: <Percent size={16} />, tono: 'violeta' },
    { id: 'detraccion', titulo: retencionDisponible ? 'Detracción / Retención' : 'Detracción',
      valor: operacion === 'detraccion'
        ? (detTipo ? `${detTipo} · ${detPct || 0} %${detAplica && total > 0 ? ` · −${dinero(detMontoOrigen)}` : total > 0 ? ' · bajo el mínimo' : ''}` : 'Tipo por elegir')
        : operacion === 'retencion' ? (exceptuado ? 'Proveedor exceptuado' : `Retención 3 %${retAplica ? ` · −${dinero(retMonto)}` : total > 0 ? ' · bajo S/ 700' : ''}`) : 'No lleva',
      icono: <Receipt size={16} />, tono: 'naranja', error: !!mostrar(errorCab.detraccion), vacio: operacion === 'ninguna' },
    ...(!servicio ? [{ id: 'vehiculo', titulo: 'Placa', valor: placa || 'Ninguna', icono: <Truck size={16} />, tono: 'gris', vacio: !placa }] : []),
    { id: 'cuentas', titulo: 'Cuentas bancarias', valor: textoCuentas, icono: <Landmark size={16} />, tono: 'teal', vacio: !cuentaProv && !cuentaEmpresa },
    { id: 'cotizacion', titulo: 'Cotización', valor: urlCotizacion ? 'Adjunta' : subiendoCotizacion ? 'Subiendo…' : 'Sin adjuntar', icono: <FileText size={16} />, tono: 'rojo', vacio: !urlCotizacion },
    { id: 'notas', titulo: 'Motivo y notas', valor: motivo || observaciones ? (motivo || 'Con notas') : 'Sin notas', icono: <StickyNote size={16} />, tono: 'ambar', vacio: !motivo && !observaciones },
  ];
  // Al abrir un ajuste, su panel queda a la vista (en teléfono suele abrirse bajo el pie de la hoja)
  useEffect(() => {
    if (!detalleAbierto) return;
    const t = window.setTimeout(() => document.querySelector('.ocf-ajuste--abierto')?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 80);
    return () => window.clearTimeout(t);
  }, [detalleAbierto]);

  // Borrador automático de la orden nueva: se guarda mientras se llena y se borra al generarla
  const borradorJson = open && !e && inicio === 'formulario' && (usados.length > 0 || !!proveedorId)
    ? JSON.stringify({
        guardado: 0, proveedorNombre: proveedor ? (proveedor.razon_social || proveedor.nombre) : null, total,
        tipoOrden, moneda, tipoCambio, placa, otId, otPlaca, conOt, motivo, observaciones, autoriza, centroCosto, motivoGasto, subMotivo,
        proveedorId, cuentaProv, cuentaEmpresa, condicion, diasCredito, urlCotizacion, nombreCotizacion, modoIgv,
        detActiva, detTipo, detPct, detTc, detFecha, lineas,
      } satisfies Borrador)
    : '';
  useEffect(() => {
    if (!borradorJson) return;
    const t = window.setTimeout(() => {
      try { localStorage.setItem(CLAVE_BORRADOR, JSON.stringify({ ...JSON.parse(borradorJson), guardado: Date.now() })); } catch { /* sin almacenamiento */ }
    }, 700);
    return () => window.clearTimeout(t);
  }, [borradorJson]);

  // Ctrl + Enter genera la orden desde cualquier campo
  const guardarRef = useRef(guardar);
  guardarRef.current = guardar;
  useEffect(() => {
    if (!open || inicio !== 'formulario') return;
    const tecla = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter' && !confirmar) { ev.preventDefault(); guardarRef.current(); }
    };
    window.addEventListener('keydown', tecla);
    return () => window.removeEventListener('keydown', tecla);
  }, [open, inicio, confirmar]);
  const descuentoNc = ncMarcadas.length > 0 && total > 0 ? compensacion(notasFavor, ncMarcadas, total) : 0;
  const pie = (
    <div className="ocf-pie">
      <div className="ocf-pie__estado" role="status">
        {listoTodo
          ? <span className="ocf-pie__listo"><Check size={14} strokeWidth={3} /> Todo listo para generar</span>
          : <span className="ocf-pie__falta">Falta: {pendientes.map((p, i) => (
              <span key={p.id}>{i > 0 && ' · '}<button type="button" onClick={() => irA(p.id)}>{p.nombre}</button></span>
            ))}</span>}
      </div>
      <div className="ocf-pie__total">
        <span>Total{conIgv ? ' con IGV' : ''}</span>
        <strong>{dinero(total)}</strong>
        {moneda === 'USD' && tc > 0 && <small>≈ {formatMoneda(total * tc, 'PEN')}</small>}
        {descuentoImpuesto + descuentoNc > 0 && <small className="ocf-pie__neto">Neto a pagar {dinero(Math.max(0, r2(total - descuentoImpuesto - descuentoNc)))}</small>}
      </div>
      <div className="ocf-pie__acciones">
        <Button variant="secondary" onClick={onClose} disabled={guardando}>Cancelar</Button>
        <Button variant="primary" loading={guardando} onClick={guardar}>
          {e ? 'Guardar cambios' : (servicio ? 'Generar orden de servicio' : 'Generar orden de compra')}
        </Button>
      </div>
    </div>
  );

  /** Un paso del formulario: riel con número (o ✓ si está completo), título y contenido */
  const paso = (id: string, n: number, titulo: string, sub: string | null, contenido: ReactNode, accion?: ReactNode) => {
    const falta = pasos.find(x => x.id === id)?.faltan ?? 0;
    return (
      <section id={id} className={`ocf-paso${falta ? ' ocf-paso--pendiente' : ' ocf-paso--ok'}`}>
        <div className="ocf-paso__riel" aria-hidden="true">
          <span className="ocf-paso__num">{falta ? n : <Check size={14} strokeWidth={3} />}</span>
        </div>
        <div className="ocf-paso__cuerpo">
          <header className="ocf-paso__cab">
            <div className="ocf-paso__titulos">
              <h3>{titulo}</h3>
              {sub && <p>{sub}</p>}
            </div>
            {falta > 0 && <span className="ocf-paso__falta">Falta {falta}</span>}
            {accion && <div className="ocf-paso__accion">{accion}</div>}
          </header>
          {contenido}
        </div>
      </section>
    );
  };

  const panelDetalle = detalleAbierto ? (
                  <motion.div key={detalleAbierto} className="ocf-detalle"
                    initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }}
                    transition={{ type: 'spring', bounce: 0, duration: 0.32 }}>
                    <div className="ocf-detalle__cuerpo">
                    {detalleAbierto === 'vehiculo' && (
                      <div className="ocf-grid">
                        <Field label="Vehículo / placa">
                          {p => <PlacaPicker id={p.id} value={placa} onChange={elegirPlaca} opciones={placas} placeholder="Elige una placa…" />}
                        </Field>
                      </div>
                    )}
                    {detalleAbierto === 'moneda' && (
                      <div className="ocf-grid">
                        <Field label="Moneda">
                          {() => (
                            <SegmentedControl<'PEN' | 'USD'> block label="Moneda" value={moneda} onChange={cambiarMoneda}
                              options={[{ value: 'PEN', label: 'Soles S/' }, { value: 'USD', label: 'Dólares US$' }]} />
                          )}
                        </Field>
                        {moneda === 'USD' && (
                          <Field label="Tipo de cambio *" error={mostrar(errorCab.tc)}
                            hint={sunat.data?.venta ? `SUNAT venta del ${sunat.data.fecha}: ${sunat.data.venta}` : sunat.isError ? 'SUNAT no respondió: se usa el de respaldo' : 'Consultando la SUNAT…'}>
                            {p => <TextInput {...p} type="number" min={0} step="0.0001" value={tipoCambio} placeholder="SUNAT del día" onChange={ev => setTipoCambio(ev.target.value)} />}
                          </Field>
                        )}
                      </div>
                    )}
                    {detalleAbierto === 'pago' && (
                      <div className="ocf-grid">
                        <Field label="Condición de pago" hint={condicion === 'A crédito' ? undefined : 'Se paga al aprobarla y se recepciona después'}>
                          {() => (
                            <SegmentedControl<string> block label="Condición de pago" value={condicion}
                              options={CONDICIONES_PAGO.map(c => ({ value: c, label: c }))}
                              onChange={v => { setCondicion(v); if (v !== 'A crédito') setDiasCredito('0'); else if (!num(diasCredito)) setDiasCredito('30'); }} />
                          )}
                        </Field>
                        {condicion === 'A crédito' && (
                          <Field label="Días de crédito *" error={mostrar(errorCab.dias)}>
                            {p => (
                              <div className="oc-dias">
                                {[15, 30, 45, 60].map(d => (
                                  <button key={d} type="button" className="oc-dias__chip" aria-pressed={num(diasCredito) === d} onClick={() => { haptic('selection'); setDiasCredito(String(d)); }}>{d}</button>
                                ))}
                                <TextInput {...p} type="number" min={1} value={diasCredito} className="oc-dias__otro" aria-label="Días de crédito (otro)" onChange={ev => setDiasCredito(ev.target.value)} />
                              </div>
                            )}
                          </Field>
                        )}
                      </div>
                    )}
                    {detalleAbierto === 'igv' && (
                      <div className="ocf-igv">
                        <SegmentedControl<ModoIgv> label="Tipo de IGV" value={modoIgv} onChange={cambiarModoIgv} options={MODOS_IGV} />
                        {conIgv && <span className="ocf-igv__desglose">Gravado <strong>{dinero(gravado)}</strong> · IGV <strong>{dinero(igv)}</strong></span>}
                      </div>
                    )}
                    {detalleAbierto === 'cuentas' && (
                      <div className="ocf-grid">
                        <Field label="Cuenta del proveedor">
                          {p => (
                            <Combobox {...p} enHoja tituloHoja="Cuenta bancaria del proveedor" options={listaOpc(cuentasProvEtiquetas)} value={cuentaProv || null}
                              onChange={v => setCuentaProv(v ?? '')} disabled={!proveedorId}
                              placeholder={proveedorId ? 'Elige la cuenta…' : 'Primero elige el proveedor'} />
                          )}
                        </Field>
                        <Field label="Cuenta de la empresa">
                          {p => (
                            <Combobox {...p} enHoja tituloHoja="Cuenta bancaria de la empresa" options={listaOpc(cuentasEmpresaEtiquetas)} value={cuentaEmpresa || null}
                              onChange={v => setCuentaEmpresa(v ?? '')} placeholder="Elige la cuenta de la empresa…" />
                          )}
                        </Field>
                      </div>
                    )}
                    {detalleAbierto === 'detraccion' && (
                      <div className="ocf-grid">
                        <div className="field field--wide">
                          <SegmentedControl<'ninguna' | 'detraccion' | 'retencion'> block label="Tipo de operación" value={operacion} onChange={cambiarOperacion}
                            options={[
                              { value: 'ninguna', label: 'No lleva' },
                              { value: 'detraccion', label: 'Detracción' },
                              ...(retencionDisponible ? [{ value: 'retencion' as const, label: 'Retención 3 %' }] : []),
                            ]} />
                        </div>
                        {operacion === 'ninguna' && (
                          <p className="ocf-imp-ayuda">
                            Elige <strong>Detracción</strong> si parte del pago va a la cuenta del Banco de la Nación del proveedor{retencionDisponible ? <>, o <strong>Retención 3 %</strong> si la empresa le retiene parte del IGV</> : ''}.
                          </p>
                        )}
                        {operacion === 'detraccion' && detSugerida && (
                          <p className="ocf-imp-sugerida">Sugerida por el detalle del gasto «{detSugerida}». Cámbiala o elige No lleva si no corresponde.</p>
                        )}
                        {operacion === 'detraccion' && (
                          <>
                            <Field label="Tipo de detracción *" error={mostrar(errorCab.detraccion)} wide>
                              {p => (
                                <Combobox {...p} enHoja tituloHoja="Tipo de detracción" value={detTipo || null} onChange={elegirTipoDetraccion}
                                  options={detTipos.map(t => ({ value: t.codigo, label: `${t.codigo} · ${t.descripcion} · ${Number(t.porcentaje)} %`, keywords: `${t.codigo} ${t.descripcion}` }))}
                                  loading={detTiposQ.isLoading} placeholder="Elige el tipo de detracción" />
                              )}
                            </Field>
                            <Field label="Porcentaje (%)" hint="El del tipo; puedes cambiarlo">
                              {p => <TextInput {...p} type="number" min={0} max={100} step="0.01" value={detPct} onChange={ev => setDetPct(ev.target.value)} />}
                            </Field>
                            {moneda === 'USD' ? (
                              <Field label="Fecha de la factura" hint={detFecha ? (sunatDet.data?.venta ? `SUNAT venta del ${sunatDet.data.fecha}: ${sunatDet.data.venta}` : sunatDet.isError ? 'No se pudo consultar: escribe el T.C. a mano' : 'Consultando la SUNAT…') : 'Opcional: usa el T.C. SUNAT de ese día'}>
                                {p => <TextInput {...p} type="date" max={new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' })} value={detFecha} onChange={ev => { setDetFecha(ev.target.value); setDetTc(''); }} />}
                              </Field>
                            ) : <div className="ocf-hueco" aria-hidden="true" />}
                            {moneda === 'USD' && (
                              <Field label="T.C. de la detracción" hint={sunat.data?.venta ? `Por defecto SUNAT venta del ${sunat.data.fecha}: ${sunat.data.venta}` : 'Por defecto el de la SUNAT'}>
                                {p => <TextInput {...p} type="number" min={0} step="0.0001" value={detTc} placeholder={tcDetSunat > 0 ? String(tcDetSunat) : ''} onChange={ev => setDetTc(ev.target.value)} />}
                              </Field>
                            )}
                          </>
                        )}
                        {operacion !== 'ninguna' && total > 0 && (
                          <div className="ocf-impuesto" role="status">
                            <div className="ocf-impuesto__celda">
                              <small>Total del comprobante</small>
                              <strong>{dinero(total)}</strong>
                            </div>
                            <div className="ocf-impuesto__celda ocf-impuesto__celda--menos">
                              <small>{operacion === 'retencion' ? 'Retención 3 %' : `Detracción ${detPctNum} %`}</small>
                              <strong>{(operacion === 'retencion' ? retAplica : detAplica) ? `− ${dinero(operacion === 'retencion' ? retMonto : detMontoOrigen)}` : 'No aplica'}</strong>
                            </div>
                            <div className="ocf-impuesto__celda ocf-impuesto__celda--neto">
                              <small>Neto a pagar</small>
                              <strong>{dinero(Math.max(0, r2(total - descuentoImpuesto)))}</strong>
                            </div>
                            <p className="ocf-impuesto__nota">
                              {operacion === 'detraccion'
                                ? (!detTipoSel ? 'Elige el tipo de detracción.'
                                  : detAplica ? <>Se depositan <strong>{formatMoneda(detMontoPen, 'PEN')}</strong> en la cuenta del Banco de la Nación del proveedor{moneda === 'USD' ? ' (en soles, al T.C. de la detracción)' : ''}.</>
                                  : <>El total ({formatMoneda(detBase, 'PEN')}) no supera el mínimo de {formatMoneda(detMinimo, 'PEN')}: no se detrae.</>)
                                : exceptuado ? `No se retiene: el proveedor es ${condicionProveedor.join(' y ').toLowerCase()}.`
                                : retAplica ? 'Se aplicó sola: la empresa es agente de retención y el proveedor no está exceptuado. Se le retiene el 3 % y se declara a la SUNAT.'
                                : moneda === 'USD' && !tc ? 'Falta el tipo de cambio para saber si supera S/ 700.' : 'El comprobante no supera S/ 700: no se retiene.'}
                            </p>
                          </div>
                        )}
                      </div>
                    )}
                    {detalleAbierto === 'cotizacion' && (
                      <div>
                        <input id="oc-cotizacion-archivo" type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/*" className="oc-oculto"
                          onChange={ev => { void subirArchivoCotizacion(ev.target.files?.[0]); ev.target.value = ''; }} />
                        {urlCotizacion ? (
                          <div className="ocf-archivo ocf-archivo--listo">
                            <span className="ocf-archivo__icono"><Paperclip size={18} /></span>
                            <span className="ocf-archivo__texto"><strong>{nombreCotizacion || 'Cotización adjunta'}</strong><small>Cotización del proveedor</small></span>
                            <Button size="sm" variant="secondary" loading={subiendoCotizacion} onClick={() => document.getElementById('oc-cotizacion-archivo')?.click()}>Cambiar</Button>
                            <button type="button" className="ocf-icono ocf-icono--quitar" aria-label="Quitar cotización" onClick={() => { setUrlCotizacion(''); setNombreCotizacion(''); }}><X size={16} /></button>
                          </div>
                        ) : (
                          <button type="button" className={`ocf-archivo${arrastrando ? ' ocf-archivo--encima' : ''}`} disabled={subiendoCotizacion}
                            onClick={() => document.getElementById('oc-cotizacion-archivo')?.click()}
                            onDragOver={ev => { ev.preventDefault(); setArrastrando(true); }}
                            onDragLeave={() => setArrastrando(false)}
                            onDrop={ev => { ev.preventDefault(); setArrastrando(false); void subirArchivoCotizacion(ev.dataTransfer.files?.[0]); }}>
                            <span className="ocf-archivo__icono"><Paperclip size={18} /></span>
                            <span className="ocf-archivo__texto">
                              <strong>{subiendoCotizacion ? 'Subiendo cotización…' : 'Adjuntar cotización'}</strong>
                              <small>Arrastra el PDF o la foto aquí, o toca para elegirlo · opcional, pero recomendada</small>
                            </span>
                          </button>
                        )}
                      </div>
                    )}
                    {detalleAbierto === 'notas' && (
                      <div className="ocf-grid">
                        <Field label="Motivo de compra / ingreso" wide>
                          {p => <TextInput {...p} value={motivo} placeholder="Para qué es la compra" onChange={ev => setMotivo(ev.target.value)} />}
                        </Field>
                        <Field label="Observaciones y condiciones" wide>
                          {p => <textarea {...p} className="textarea" rows={2} value={observaciones} placeholder="Plazos de entrega, garantías, notas…" onChange={ev => setObservaciones(ev.target.value)} />}
                        </Field>
                      </div>
                    )}
                    </div>
                  </motion.div>
  ) : null;

  const avisosTicket: AvisoTicket[] = [
    ...(confirmar?.sinOt ? [{ id: 'sin-ot', titulo: 'Este servicio va sin OT asociada', texto: 'No quedará ligado a ninguna OT ni placa, y no sumará al costo de ninguna OT. Si hace falta, se asigna después desde la pestaña Servicios de la OT.' }] : []),
    ...(confirmar?.aviso ? [{ id: 'moneda', titulo: 'Revisa la moneda', texto: confirmar.aviso }] : []),
  ];
  const datosTicket: DatosTicket = {
    codigo: codigoMostrado,
    servicio,
    edicion: !!e,
    empresa: user?.companyName || 'Azkell Fleet',
    fecha: e?.fecha ? new Date(e.fecha) : new Date(),
    proveedor: proveedor ? (proveedor.razon_social?.trim() || proveedor.nombre) : (e?.proveedor_nombre ?? 'Sin proveedor'),
    destino: servicio
      ? (conOt ? (otId ? `${otId}${otPlaca ? ` · ${otPlaca}` : ''}` : 'OT por elegir') : 'Servicio general')
      : (placa ? `Placa ${placa}` : 'Almacén'),
    pago: condicion === 'A crédito' ? `Crédito · ${num(diasCredito) || '—'} días` : condicion,
    cuenta: cuentaProv || null,
    moneda,
    tipoCambio: moneda === 'USD' ? tc : 0,
    filas: usados.map(l => ({ cantidad: num(l.cantidad), descripcion: l.descripcion || String(l.inventario_id ?? ''), importe: importeLinea(l) })),
    conIgv,
    gravado,
    igv,
    total,
    detraccion: detMontoAplicado > 0 ? { texto: `Detracción ${detPctNum} %${detTipo ? ` (${detTipo})` : ''}`, monto: detMontoAplicado }
      : retMonto > 0 ? { texto: 'Retención 3 %', monto: retMonto } : null,
    notasCredito: descuentoNc,
    neto: Math.max(0, r2(total - descuentoImpuesto - descuentoNc)),
  };
  const ticket = (
    <TicketOrden open={!!confirmar} variante={esEscritorio && !esTactil() ? 'recibo' : 'pase'} datos={datosTicket} avisos={avisosTicket}
      generando={guardando} generada={generada}
      onGenerar={() => { void enviar(); }}
      onEditar={() => setConfirmar(null)}
      onCancelar={() => { setConfirmar(null); onClose(); }} />
  );

  return (
    <>
      {ticket}
      <Sheet open={open} onClose={onClose} title={inicio === 'formulario' ? tituloSheet : inicio === 'repetir' ? 'Repetir una orden' : inicio === 'leyendo' ? 'Leer cotización' : 'Nueva orden'} extra footer={inicio === 'formulario' ? pie : undefined}>
        {inicio === 'elegir' && (
          <div className="ocf-inicio">
            <p className="ocf-inicio__pregunta">¿Cómo quieres empezar?</p>
            <div className="ocf-opciones" role="list">
              {borrador && (
                <div className="ocf-opcion ocf-opcion--borrador" role="listitem">
                  <button type="button" className="ocf-opcion__boton" onClick={() => restaurarBorrador(borrador)}>
                    <span className="ocf-opcion__icono"><RotateCcw size={20} strokeWidth={1.75} /></span>
                    <span className="ocf-opcion__texto"><strong>Continuar la orden sin terminar</strong><small>{resumenBorrador(borrador)}</small></span>
                    <ChevronRight size={18} className="ocf-opcion__flecha" />
                  </button>
                  <button type="button" className="ocf-opcion__descartar" onClick={descartarBorrador}>Descartar</button>
                </div>
              )}
              <button type="button" role="listitem" className="ocf-opcion__boton ocf-opcion" onClick={() => empezar('Orden de compra')}>
                <span className="ocf-opcion__icono"><Barcode size={20} strokeWidth={1.75} /></span>
                <span className="ocf-opcion__texto"><strong>Orden de compra</strong><small>Repuestos y productos. Pistolea y cada lectura suma.</small></span>
                <span className="ocf-opcion__dato">siguiente<b className="oc-mono">OC {codigoMostrado}</b></span>
                <ChevronRight size={18} className="ocf-opcion__flecha" />
              </button>
              <button type="button" role="listitem" className="ocf-opcion__boton ocf-opcion" onClick={() => empezar('Orden de servicio')}>
                <span className="ocf-opcion__icono"><Wrench size={20} strokeWidth={1.75} /></span>
                <span className="ocf-opcion__texto"><strong>Orden de servicio</strong><small>Taller y terceros, con OT o sin OT.</small></span>
                {ultimaOs && <span className="ocf-opcion__dato">última · {cuandoFue(ultimaOs.fecha)}<b>{nombreCorto(ultimaOs.proveedor_nombre)}</b></span>}
                <ChevronRight size={18} className="ocf-opcion__flecha" />
              </button>
              <button type="button" role="listitem" className="ocf-opcion__boton ocf-opcion" onClick={() => { setBuscaRepetir(''); setInicio('repetir'); }}>
                <span className="ocf-opcion__icono"><History size={20} strokeWidth={1.75} /></span>
                <span className="ocf-opcion__texto"><strong>Repetir una orden</strong><small>Copia proveedor, artículos y condiciones. Solo ajustas cantidades.</small></span>
                {ultimaOrden && <span className="ocf-opcion__dato">última · {cuandoFue(ultimaOrden.fecha)} · {formatMoneda(Number(ultimaOrden.total_oc ?? ultimaOrden.total_pen) || 0, ultimaOrden.moneda === 'USD' ? 'USD' : 'PEN')}<b>{nombreCorto(ultimaOrden.proveedor_nombre)}</b></span>}
                <ChevronRight size={18} className="ocf-opcion__flecha" />
              </button>
              <button type="button" role="listitem" className={`ocf-opcion__boton ocf-opcion ocf-opcion--soltar${soltando ? ' ocf-opcion--encima' : ''}`}
                onClick={() => document.getElementById('oc-cotizacion-leer')?.click()}
                onDragOver={ev => { ev.preventDefault(); setSoltando(true); }}
                onDragLeave={() => setSoltando(false)}
                onDrop={ev => { ev.preventDefault(); setSoltando(false); void leerArchivoCotizacion(ev.dataTransfer.files?.[0]); }}>
                <span className="ocf-opcion__icono"><FileText size={20} strokeWidth={1.75} /></span>
                <span className="ocf-opcion__texto"><strong>Desde la cotización</strong><small>Sube el PDF o una foto del proveedor y la orden se llena sola.</small></span>
                <span className="ocf-opcion__dato">{soltando ? 'suéltalo' : 'PDF o foto'}<b>{soltando ? 'aquí' : 'o arrástralo aquí'}</b></span>
                <ChevronRight size={18} className="ocf-opcion__flecha" />
              </button>
            </div>
          </div>
        )}

        <input id="oc-cotizacion-leer" type="file" accept=".pdf,application/pdf,image/*" className="oc-oculto"
          onChange={ev => { void leerArchivoCotizacion(ev.target.files?.[0]); ev.target.value = ''; }} />

        {inicio === 'leyendo' && (
          <div className="ocf-leyendo" role="status">
            <CargadorCrow texto="Leyendo la cotización" />
            <p>Buscando proveedor, condiciones y artículos, y comparándolos con el almacén. Toma unos segundos.</p>
          </div>
        )}

        {inicio === 'repetir' && (
          <div className="ocf-repetir">
            <div className="ocf-repetir__barra">
              <Button size="sm" variant="secondary" onClick={() => setInicio('elegir')}>Volver</Button>
              <TextInput value={buscaRepetir} onChange={ev => setBuscaRepetir(ev.target.value)} placeholder="Busca por proveedor, artículo o N° de orden" autoFocus />
            </div>
            {entradasQ.isLoading && <p className="t-footnote c-secondary">Cargando órdenes…</p>}
            <div className="ocf-repetir__lista">
              {ordenesParaRepetir.map(o => (
                <button key={o.id} type="button" className="ocf-repetir__orden" onClick={() => repetirOrden(o)}>
                  <span className="ocf-repetir__cab">
                    <span className="oc-mono">{esServicio(o.tipo_orden) ? 'OS' : 'OC'} {codigoLimpio(o.id)}</span>
                    <small>{String(o.fecha ?? '').split('T')[0]}</small>
                  </span>
                  <strong>{o.proveedor_nombre || 'Sin proveedor'}</strong>
                  <small className="ocf-repetir__items">{(o.items ?? []).slice(0, 3).map(it => it.descripcion).filter(Boolean).join(' · ')}{(o.items?.length ?? 0) > 3 ? ` · +${(o.items?.length ?? 0) - 3} más` : ''}</small>
                  <span className="ocf-repetir__total">{formatMoneda(Number(o.total_oc ?? o.total_pen) || 0, o.moneda === 'USD' ? 'USD' : 'PEN')}</span>
                </button>
              ))}
              {!entradasQ.isLoading && ordenesParaRepetir.length === 0 && <p className="t-footnote c-secondary">No hay órdenes que coincidan.</p>}
            </div>
          </div>
        )}

        {inicio === 'formulario' && (
        <div className="ocf">
          <div className="ocf-principal">

            <header className="ocf-cab">
              <div className="ocf-cab__meta">
                <span className="ocf-cab__codigo oc-mono">{servicio ? 'OS' : 'OC'} {codigoMostrado}</span>
                <span className="ocf-cab__fecha">{e ? (e.fecha?.split('T')[0] ?? '') : hoyLocal()}</span>
              </div>
              <div className="ocf-cab__tipo">
                <SegmentedControl<string> label="Tipo de orden" value={tipoOrden} onChange={cambiarTipo}
                  options={TIPOS_ORDEN.map(t => ({ value: t, label: t }))} />
              </div>
            </header>

            {paso('ocf-lineas', 1, servicio ? '¿Qué servicio es?' : '¿Qué compras?', `${usados.length} ${usados.length === 1 ? 'línea' : 'líneas'} · ${dinero(total)}`, (
              <>
                {lectura && (
                  <div className="ocf-lectura" role="status">
                    <span className="ocf-lectura__icono"><FileText size={16} /></span>
                    <div className="ocf-lectura__texto">
                      <strong>Cotización{lectura.numero ? ` ${lectura.numero}` : ''} leída · {lectura.filas - porVincular} de {lectura.filas} {lectura.filas === 1 ? 'fila vinculada' : 'filas vinculadas'}{lectura.recordadas > 0 ? ` · ${lectura.recordadas} como la vez anterior` : ''}</strong>
                      <small>
                        {porVincular > 0 ? `${porVincular} por vincular: toca el número de la fila y escanea nuestro artículo${porConfirmar ? `, o confirma ${porConfirmar === 1 ? 'la sugerencia' : `las ${porConfirmar} sugerencias`}` : ''}.` : 'Todas las filas coinciden con el almacén. Revisa cantidades y precios.'}
                        {lectura.totalLeido != null && Math.abs(lectura.totalLeido - total) > 1 && ` El total de la cotización es ${dinero(lectura.totalLeido)} y la orden suma ${dinero(total)}: revisa.`}
                      </small>
                      {!lectura.registrado && (
                        <span className="ocf-lectura__prov">
                          {lectura.proveedorNombre || 'El proveedor'} (RUC {lectura.proveedorRuc}) no está registrado.
                          <button type="button" onClick={() => setAltaProveedor({ ruc: lectura.proveedorRuc ?? undefined, nombre: lectura.proveedorNombre ?? undefined })}>Registrarlo</button>
                        </span>
                      )}
                    </div>
                    <button type="button" className="ocf-icono" aria-label="Ocultar aviso" onClick={() => setLectura(null)}><X size={16} /></button>
                  </div>
                )}
                {reencaucheAMano && (
                  <div className="ocf-lectura ocf-lectura--aviso" role="alert">
                    <span className="ocf-lectura__icono"><TriangleAlert size={16} /></span>
                    <div className="ocf-lectura__texto">
                      <strong>Esta orden no se puede generar aquí: las órdenes de reencauche se generan desde Neumáticos</strong>
                      <small>
                        Hecha a mano, la orden no sabe qué llantas cubre: no aparecen debajo de cada línea y al recepcionar no suben de vida.
                        En Neumáticos › Listado marca las llantas aptas y usa «Generar orden de las aptas»: sale una línea por banda con sus llantas enlazadas.
                      </small>
                      <span className="ocf-lectura__prov">
                        <button type="button" onClick={() => { onClose(); navigate('/app/mantenimiento/neumaticos-listado'); }}>Ir a Neumáticos</button>
                      </span>
                    </div>
                  </div>
                )}
                {servicio && (
                  <div className="ocf-grid">
                    <div className="field field--wide">
                      <label className="ocf-interruptor">
                        <Switch label="Con orden de trabajo" checked={conOt} onChange={on => cambiarConOt(on ? 'con' : 'sin')} />
                        <span>
                          <strong>{conOt ? 'Con OT' : 'Sin OT'}</strong>
                          <small>{conOt ? 'El costo se suma a la OT y a su placa' : 'Pago a un tercero sin relación con una placa'}</small>
                        </span>
                      </label>
                    </div>
                    {conOt && (
                      <>
                        <Field label="OT asociada *" error={mostrar(errorCab.ot)}>
                          {p => <Combobox id={p.id} enHoja tituloHoja="Buscar OT" options={otsOpciones} value={otId} onChange={elegirOt} placeholder="Busca la OT…" loading={otsQ.isLoading} />}
                        </Field>
                        <Field label="Placa de la OT">
                          {p => <TextInput id={p.id} value={otPlaca || ''} placeholder="Se llena al elegir la OT" disabled readOnly />}
                        </Field>
                      </>
                    )}
                  </div>
                )}

                <form className={`ocf-escaner${filaSel ? ' ocf-escaner--vincular' : ''}`}
                  onSubmit={ev => { ev.preventDefault(); leerVarios(manualVarios); setManualVarios(''); }}>
                  <span className="ocf-escaner__icono"><ScanLine size={18} /></span>
                  <input ref={campoVarios} className="ocf-escaner__campo" value={manualVarios} onChange={ev => setManualVarios(ev.target.value)}
                    placeholder={filaSel ? `Escanea el artículo de la fila ${numeroFila(filaSel)}` : 'Escanea o escribe el código'}
                    title="Pistola, cámara o teclado. «5*código» suma 5"
                    autoCapitalize="characters" autoCorrect="off" aria-label="Código del artículo" />
                  {filaSel && <button type="button" className="ocf-escaner__soltar" onClick={() => setFilaSel(null)}>Soltar fila</button>}
                  <button type="button" className={`ocf-escaner__camara${escaneoVarios ? ' ocf-escaner__camara--on' : ''}`} onClick={() => { setEscaneoVarios(v => !v); setAvisoVarios(null); }}
                    aria-pressed={escaneoVarios} aria-label={escaneoVarios ? 'Cerrar cámara' : 'Escanear con la cámara'} title={escaneoVarios ? 'Cerrar cámara' : 'Escanear con la cámara'}>
                    <Camera size={17} />
                  </button>
                </form>
                {escaneoVarios && <div className="rec2-escaneo"><EscanerContinuo activo={escaneoVarios} onLeido={leerVarios} /></div>}
                {avisoVarios && <p className={`pk-aviso ${avisoVarios.ok ? 'pk-aviso--ok' : 'pk-aviso--error'}`} role="status">{avisoVarios.texto}</p>}
                {mostrar(errorCab.articulos) && <p role="alert" className="t-footnote oc-error">{errorCab.articulos}</p>}

                <div className="ocf-lineas">
                  <div className="ocf-linea ocf-linea--cab" aria-hidden="true">
                    <span>#</span><span>{servicio ? 'Servicio o artículo' : 'Artículo'}</span><span>Cant.</span><span>V. unit.</span><span>P. unit.</span><span>Importe</span><span />
                  </div>
                  {lineas.map((l, idx) => {
                    const error = errorLinea(l);
                    const alerta = alertaPrecio(num(l.pu), l.refCosto);
                    const sinVincular = !l.inventario_id && (!!l.descripcion || num(l.pu) > 0);
                    const sel = filaSel === l.key;
                    // Fila vinculada desde una cotización: se muestra cómo la llamó el proveedor, para comparar
                    const verCot = !!l.inventario_id && !!l.textoCot && !l.textoCot.toUpperCase().includes(l.descripcion.toUpperCase());
                    // Teléfono: la fila vacía siempre está abierta; las demás, solo la elegida
                    const abierta = filaAbierta === l.key || (!l.inventario_id && !l.descripcion);
                    return (
                      <div key={l.key}
                        className={`ocf-linea${abierta ? ' ocf-linea--abierta' : ''}${alerta ? (alerta.subio ? ' ocf-linea--sube' : ' ocf-linea--baja') : ''}${sinVincular ? ' ocf-linea--sin' : ''}${sel ? ' ocf-linea--sel' : ''}`}>
                        <button type="button" className="ocf-linea__n" onClick={() => elegirFila(l.key)}
                          aria-pressed={sel} title={sel ? 'Fila seleccionada: escanea para vincularla' : 'Seleccionar la fila para vincularla escaneando'}>
                          {sel ? <ScanLine size={14} /> : idx + 1}
                        </button>
                        <button type="button" className="ocf-linea__resumen" aria-expanded={abierta} onClick={() => setFilaAbierta(abierta ? null : l.key)}>
                          <span className="ocf-linea__resumen-txt">
                            <strong>{l.descripcion || (servicio ? 'Elige el servicio o artículo' : 'Elige el artículo')}</strong>
                            {(l.inventario_id || l.descripcion) && <small>{num(l.cantidad) || 0} × {dinero(num(l.pu))}</small>}
                          </span>
                          {(l.inventario_id || l.descripcion) && <span className="ocf-linea__resumen-imp">{dinero(num(l.importe))}</span>}
                          <ChevronDown size={16} className="ocf-linea__resumen-flecha" aria-hidden="true" />
                        </button>
                        <div className="ocf-linea__art">
                          <ArticuloSelector
                            id={`oc-art-${l.key}`}
                            value={l.descripcion}
                            articulos={articulosOC}
                            onSelect={art => asignarArticulo(l.key, art)}
                            invalido={!!mostrar(error ?? undefined)}
                            conEscaner={false}
                            servicioDe={esArticuloServicio}
                            onCrear={(texto, esSrv) => setAltaArticulo({ key: l.key, texto, servicio: esSrv })}
                          />
                        </div>
                        <label className="ocf-celda">
                          <span>Cant.</span>
                          <input className="input" type="number" min={0} step="0.001" value={l.cantidad}
                            ref={el => { cantidadRefs.current[l.key] = el; }}
                            onChange={ev => editarCampo(l.key, 'cantidad', ev.target.value)} />
                        </label>
                        <label className="ocf-celda">
                          <span>V. unit.</span>
                          <input className="input" type="number" min={0} step="0.0001" value={l.vu} onChange={ev => editarCampo(l.key, 'vu', ev.target.value)} />
                        </label>
                        <label className="ocf-celda">
                          <span>P. unit.</span>
                          <input className="input" type="number" min={0} step="0.0001" value={l.pu} onChange={ev => editarCampo(l.key, 'pu', ev.target.value)} />
                        </label>
                        <label className="ocf-celda ocf-celda--importe">
                          <span>Importe</span>
                          <input className="input" type="number" min={0} step="0.01" value={l.importe} title={conIgv && num(l.igv) > 0 ? `IGV ${l.igv}` : undefined} onChange={ev => editarCampo(l.key, 'importe', ev.target.value)} />
                        </label>
                        <div className="ocf-linea__acc">
                          <button type="button" className="ocf-icono" title="Escanear con la cámara para esta fila" aria-label="Escanear código para esta fila" onClick={() => setEscanerKey(l.key)}><Camera size={16} /></button>
                          <button type="button" className="ocf-icono ocf-icono--quitar" title="Quitar línea" aria-label="Quitar línea" onClick={() => quitarLinea(l.key)}><X size={16} /></button>
                        </div>
                        {(alerta || error || sinVincular || sel || verCot) && (
                          <div className="ocf-linea__nota">
                            {sel && <span className="ocf-alerta ocf-alerta--sel">Escanea nuestro código de barras para vincular esta fila</span>}
                            {!sel && sinVincular && l.sugerido && (
                              <span className="ocf-sugerencia">
                                ¿Es <strong>{l.sugerido.nombre}</strong>?
                                <button type="button" onClick={() => aceptarSugerencia(l)}>Sí, usar</button>
                              </span>
                            )}
                            {!sel && sinVincular && !l.sugerido && <span className="ocf-alerta ocf-alerta--sin">Sin vincular · toca el número y escanea nuestro artículo</span>}
                            {verCot && <span className="ocf-cot" title="Así figura en la cotización">En la cotización: {l.textoCot}</span>}
                            {alerta && (
                              <span className={`ocf-alerta ${alerta.subio ? 'ocf-alerta--sube' : 'ocf-alerta--baja'}`}>
                                {alerta.subio ? 'Sube' : 'Baja'} {alerta.subio ? '+' : ''}{alerta.pct.toFixed(1)} % · antes {formatMoneda(l.refCosto, moneda)}
                              </span>
                            )}
                            {error && !sinVincular && <span className="oc-error t-footnote" role="alert">{error}</span>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  <button type="button" className="ocf-agregar" onClick={() => { const n = nuevaLinea(); setLineas(prev => [...prev, n]); setFilaAbierta(n.key); }}>
                    <Plus size={16} /> Agregar {servicio ? 'servicio o artículo' : 'artículo'}
                  </button>
                </div>
              </>
            ), !e && !servicio ? (
              <Button size="sm" variant="secondary" loading={leyendo} onClick={() => document.getElementById('oc-cotizacion-leer')?.click()}>
                <FileText size={15} /> Desde la cotización
              </Button>
            ) : undefined)}

            {paso('ocf-proveedor', 2, servicio ? '¿Quién presta el servicio?' : '¿A quién le compras?', 'Proveedor y quién autoriza', (
              <div className="ocf-grid">
                <Field label="Proveedor *" error={mostrar(errorCab.proveedor)} hint={<>
                  {memoria ?? (proveedor ? (proveedor.ruc ? `RUC ${proveedor.ruc}` : 'Este proveedor no tiene RUC registrado') : 'Busca por nombre o RUC; si no está, regístralo aquí mismo')}
                  {proveedor && (retencionDisponible || condicionProveedor.length > 0) && (
                    <span className="ocf-condicion">
                      {(['Buen contribuyente', 'Agente de retención', 'Agente de percepción'] as const).map(t => (
                        <span key={t} className={`ocf-condicion__chip${condicionProveedor.includes(t) ? ' ocf-condicion__chip--on' : ''}`}>{condicionProveedor.includes(t) && <Check size={11} strokeWidth={3} />}{t}</span>
                      ))}
                    </span>
                  )}
                </>}>
                  {p => (
                    <Combobox
                      id={p.id}
                      enHoja
                      tituloHoja="Buscar proveedor"
                      options={opcionesProveedores}
                      value={proveedorId}
                      onChange={elegirProveedor}
                      placeholder="Busca por nombre o RUC…"
                      loading={proveedoresQ.isLoading}
                      onCreate={texto => {
                        const digitos = texto.replace(/\D/g, '');
                        setAltaProveedor(digitos.length >= 8 ? { ruc: digitos } : { nombre: texto.trim() });
                      }}
                      createLabel="Registrar proveedor"
                      aria-invalid={!!mostrar(errorCab.proveedor) || undefined}
                    />
                  )}
                </Field>
                <Field label="Autoriza *" error={mostrar(errorCab.autoriza)}>
                  {p => (
                    <Combobox {...p} enHoja tituloHoja="Autoriza / solicitante" options={listaOpc(autoriza && !(DIRECTIVOS as readonly string[]).includes(autoriza) ? [autoriza, ...DIRECTIVOS] : [...DIRECTIVOS])}
                      value={autoriza || null} onChange={v => setAutoriza(v ?? '')} placeholder="Elige al directivo…"
                      aria-invalid={!!mostrar(errorCab.autoriza) || undefined} />
                  )}
                </Field>
                <Field label="Naturaleza del gasto *">
                  {p => <Combobox {...p} enHoja tituloHoja="Motivo (naturaleza del gasto)" options={motivoOpciones} value={motivoGasto || null} placeholder="Elige el motivo" onChange={v => cambiarMotivo(v ?? '')} />}
                </Field>
                <Field label="Detalle del gasto *">
                  {p => <Combobox {...p} enHoja tituloHoja="Sub motivo (detalle)" options={subOpciones} value={subMotivo || null} placeholder="Elige el detalle" onChange={v => cambiarSubMotivo(v ?? '')} />}
                </Field>
                {notasFavor.length > 0 && (
                  <div className="field field--wide"><AvisoSaldoFavor notas={notasFavor} moneda={moneda} total={total} marcadas={ncMarcadas} onToggle={id => setNcMarcadas(m => (m.includes(id) ? m.filter(x => x !== id) : [...m, id]))} /></div>
                )}
              </div>
            ))}

            {paso('ocf-detalles', 3, 'Detalles', 'Ya vienen listos. Toca uno solo si cambia.', (
              <>
                <div className="ocf-ajustes" role="list">
                  {ajustes.map(a => {
                    const abierto = detalleAbierto === a.id;
                    return (
                      <div key={a.id} role="listitem" className={`ocf-ajuste${abierto ? ' ocf-ajuste--abierto' : ''}${a.error ? ' ocf-ajuste--error' : ''}`}>
                        <button type="button" className="ocf-ajuste__fila" aria-expanded={abierto}
                          onClick={() => { haptic('selection'); setDetalleAbierto(d => (d === a.id ? null : a.id)); }}>
                          <span className={`aco-icono aco-icono--${a.tono}`}>{a.icono}</span>
                          <span className="ocf-ajuste__titulo">{a.titulo}</span>
                          <span className={`ocf-ajuste__valor${a.vacio ? ' ocf-ajuste__valor--vacio' : ''}`}>{a.valor}</span>
                          <ChevronRight size={16} className="ocf-ajuste__flecha" />
                        </button>
                        {abierto && panelDetalle}
                      </div>
                    );
                  })}
                </div>

              </>
            ))}
          </div>

          <aside className="ocf-hoja-marco" aria-label="Así quedará la orden">
            <div className="ocf-hoja">
              <div className="ocf-hoja__cab">
                <span>{servicio ? 'Orden de servicio' : 'Orden de compra'}</span>
                <strong className="oc-mono">{codigoMostrado}</strong>
              </div>
              <div className="ocf-hoja__prov">
                {proveedor
                  ? <><strong>{proveedor.razon_social || proveedor.nombre}</strong>{proveedor.ruc && <small>RUC {proveedor.ruc}</small>}</>
                  : <button type="button" className="ocf-hoja__vacio" onClick={() => irA('ocf-proveedor')}>Proveedor por elegir</button>}
              </div>
              <div className="ocf-hoja__lineas">
                {usados.length === 0
                  ? <button type="button" className="ocf-hoja__vacio" onClick={() => irA('ocf-lineas')}>{servicio ? 'Sin servicios todavía' : 'Sin artículos todavía'}</button>
                  : <>
                      {usados.slice(0, 7).map(l => (
                        <div key={l.key} className="ocf-hoja__linea">
                          <span>{l.descripcion || l.inventario_id}</span>
                          <small>× {num(l.cantidad)}</small>
                          <strong>{dinero(importeLinea(l))}</strong>
                        </div>
                      ))}
                      {usados.length > 7 && <small className="c-secondary">y {usados.length - 7} más</small>}
                    </>}
              </div>
              <div className="ocf-hoja__totales">
                {conIgv && <div><span>Gravado</span><span>{dinero(gravado)}</span></div>}
                {conIgv && <div><span>IGV 18 %</span><span>{dinero(igv)}</span></div>}
                {descuentoNc > 0 && <div><span>Notas de crédito</span><span>− {dinero(descuentoNc)}</span></div>}
                <div className="ocf-hoja__total"><span>Total</span><strong>{dinero(total)}</strong></div>
                {descuentoNc > 0 && <div><span>A pagar</span><strong>{dinero(Math.max(0, r2(total - descuentoNc)))}</strong></div>}
              </div>
              <dl className="ocf-hoja__datos">
                <div><dt>Vehículo</dt><dd>{servicio ? (conOt ? (otPlaca || 'OT por elegir') : 'Sin OT') : (placa || '—')}</dd></div>
                <div><dt>Pago</dt><dd>{condicion === 'A crédito' ? `Crédito ${num(diasCredito) || '—'} d` : 'Al contado'}</dd></div>
                <div><dt>Moneda</dt><dd>{moneda === 'USD' ? `US$${tc > 0 ? ` · ${tc}` : ''}` : 'Soles'}</dd></div>
                <div><dt>Autoriza</dt><dd>{autoriza || '—'}</dd></div>
              </dl>
              <p className={`ocf-hoja__estado${listoTodo ? ' ocf-hoja__estado--ok' : ''}`}>
                {listoTodo ? 'Todo listo para generar · Ctrl + Enter' : `Falta: ${pendientes.map(p => p.nombre.toLowerCase()).join(', ')}`}
              </p>
            </div>
          </aside>
        </div>
        )}
      </Sheet>

      <EscanerQr open={escanerKey !== null} onClose={() => setEscanerKey(null)} onLeido={leerCodigo}
        titulo="Escanear artículo o servicio" />

      <ProveedorFormulario
        open={altaProveedor !== null}
        proveedor={null}
        inicial={altaProveedor}
        onClose={() => setAltaProveedor(null)}
        onGuardado={id => { void proveedorRegistrado(id); }}
      />

      <InventarioFormulario
        open={altaArticulo !== null}
        articulo={null}
        inicial={altaArticulo ? { articulo: altaArticulo.texto, servicio: altaArticulo.servicio } : null}
        onClose={() => setAltaArticulo(null)}
        onGuardado={id => { void articuloRegistrado(id); }}
      />
    </>
  );
}

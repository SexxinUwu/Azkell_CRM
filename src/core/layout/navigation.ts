// Navegación de Azkell Fleet. Orden y nombres según el modelo de menú del producto:
// Dashboard, Operaciones, Operaciones Marsisa, Flota, Mantenimiento, Almacén, Gerencia, RRHH,
// Tesorería, Conductor, Seguridad, Directorio y Configuración.
//
// Cada pantalla del menú es una ruta de la app nueva (`to`), registrada en src/App.tsx o en el rutas.ts de su módulo.
// Las guías SUNAT abren su pantalla React; la emisión masiva y la configuración siguen en la versión actual (enlace dentro de esa pantalla).
//
// Un elemento con `children` es un grupo desplegable (submenú). Un elemento con `pronto` todavía no
// existe en la app: se muestra deshabilitado con "Pronto" y solo lo ven los administradores.
//
// Permisos: 'clave.ver' según la matriz de permisos actual (ver core/auth/permisos.ts). Los administradores ven todo.
import {
  Accessibility, Activity, TriangleAlert, Sparkles, TrendingUp, ReceiptText, ArrowLeftRight, Banknote, BarChart3, Bot, Boxes, Building2, Cog, Code, Contact, Disc3, Droplet, FileText, Fuel, Gauge, Gavel, HardHat, History, Hourglass, IdCard, Landmark, Layers, LayoutDashboard, List, MapPin, Package, PackageMinus, PackagePlus, Palette, Percent, Route, ScrollText, Settings, ShieldCheck, Tag, Target, Truck, UserCog, Users, Wallet, Warehouse, Wrench, CalendarDays, ClipboardCheck, ClipboardList, Clock, type LucideIcon, Bell,
} from 'lucide-react';
import { FileStack } from 'lucide-react';
import type { RutaModulo } from '../../modules/personal/rutas.tipos';
import { ADMIN, SISTEMAS } from '../auth/permisos';

export interface NavItem {
  key: string;
  label: string;
  icon: LucideIcon;
  /** Ruta de la app nueva */
  to?: string;
  /** Visible si tiene al menos uno (vacío = cualquiera con sesión) */
  permissions: string[];
  /** Solo en el subdominio de esa empresa (pantallas propias de una empresa) */
  soloEmpresa?: string;
  /** Oculto en estas empresas, separadas por coma (su versión propia está en otra sección) */
  noEmpresa?: string;
  /** Solo para Fundador o admin@azkell.com (misma regla que routes/superadmin.js en el servidor) */
  soloFundador?: boolean;
  /** Submenú: el elemento agrupa estas opciones */
  children?: NavItem[];
  /** Todavía no existe en la app: se muestra deshabilitado con "Pronto" */
  pronto?: boolean;
  /** Contador de pendientes que aparece junto al nombre */
  badge?: 'aprob-oc' | 'aprob-caja' | 'aprob-sol' | 'sal-pend';
  /** Prefijo de ruta con el que cuenta como activo, si es más amplio que `to` (Terceros abre en clientes pero incluye proveedores y estaciones) */
  activoEn?: string;
}

export interface NavSection {
  title: string;
  items: NavItem[];
}

const ver = (...claves: string[]) => claves.map(c => `${c}.ver`);
// Terceros es para quien da de alta y edita clientes, proveedores y estaciones; los demás los consultan en el Directorio
const EDITAN_TERCEROS = ['clientes', 'prov_inv', 'combustible_vales'].flatMap(c => [`${c}.crear`, `${c}.editar`]);

// Opciones de "Otros" de Mantenimiento: la página /mantenimiento/otros las muestra en casillas
export const OTROS_MANTENIMIENTO: NavItem[] = [
        { key: 'planificacion', label: 'Planificación de mantenimientos', to: '/mantenimiento/planificacion', icon: CalendarDays, permissions: ver('otros_mant', 'plan') },
        { key: 'backlog', label: 'Backlog pendientes', to: '/mantenimiento/reportes-ot?tab=backlog', icon: Hourglass, permissions: ver('otros_mant', 'mant_dashboard', 'trabajos_ot') },
        { key: 'kpis', label: 'Métricas y KPIs', to: '/mantenimiento/kpis-taller', icon: Activity, permissions: ver('otros_mant', 'mant_dashboard') },
        { key: 'productividad', label: 'Productividad personal', to: '/mantenimiento/productividad', icon: HardHat, permissions: ver('otros_mant', 'pers_mant', 'mant_dashboard') },
        { key: 'finanzas-taller', label: 'Reporte financiero', to: '/mantenimiento/finanzas-taller', icon: Wallet, permissions: ver('otros_mant', 'mant_dashboard') },
        { key: 'frecuencias-mp', label: 'Frecuencias MP', to: '/mantenimiento/configuracion-mp', icon: Settings, permissions: ver('otros_mant', 'cfg_mant') },
        { key: 'kits-mp', label: 'Kits MP', to: '/mantenimiento/kits-mp', icon: Package, permissions: ver('otros_mant', 'cfg_mant') },
        { key: 'tipos-mp', label: 'Tipos MP', to: '/mantenimiento/tipos-mp', icon: Wrench, permissions: ver('otros_mant', 'cfg_mant') },
        { key: 'fleetrun-config', label: 'Umbrales Fleetrun', to: '/mantenimiento/fleetrun-config', icon: Gauge, permissions: ver('otros_mant', 'cfg_fleetrun') },
        { key: 'config-metrica', label: 'Config. métrica', to: '/mantenimiento/config-metrica', icon: Target, permissions: ver('otros_mant', 'cfg_mant') },
  { key: 'siniestros', label: 'Siniestros y daños', to: '/mantenimiento/siniestros', icon: TriangleAlert, permissions: ver('otros_mant', 'siniestros') },
  { key: 'siniestros-analisis', label: 'Análisis de siniestros', to: '/mantenimiento/siniestros-analisis', icon: BarChart3, permissions: ver('otros_mant', 'siniestros') },
  { key: 'personal-taller', label: 'Personal Taller', to: '/mantenimiento/personal', icon: UserCog, permissions: ver('otros_mant', 'pers_mant') },
  { key: 'situaciones', label: 'Situaciones', to: '/preferencias/situaciones', icon: Tag, permissions: ver('otros_mant', 'cfg_situacion') },
];

const SECCIONES_BASE: NavSection[] = [
  {
    title: 'Dashboard',
    items: [
      { key: 'inicio', label: 'Dashboard principal', to: '/', icon: LayoutDashboard, permissions: [] },
      { key: 'novedades', label: 'Novedades', to: '/novedades', icon: Sparkles, permissions: [] },
    ],
  },
  {
    title: 'Operaciones',
    items: [
      { key: 'programacion', label: 'Programación', to: '/operaciones/programacion', icon: CalendarDays, permissions: ver('op_programacion', 'op_guias_remision'), soloEmpresa: 'trahesa,yoguitransport,rosymarperu' },
      { key: 'ordenes-viaje', label: 'Órdenes de viaje', to: '/operaciones/ordenes-viaje', icon: Route, permissions: ver('op_ordenes_viaje', 'op_programacion', 'op_guias_remision'), soloEmpresa: 'trahesa,yoguitransport,rosymarperu' },
      { key: 'ordenes-servicio', label: 'Órdenes de servicio', to: '/operaciones/ordenes-servicio', icon: ScrollText, permissions: ver('op_ordenes_servicio', 'op_ordenes_viaje', 'op_programacion', 'op_guias_remision'), soloEmpresa: 'trahesa,yoguitransport,rosymarperu' },
      { key: 'ubigeos', label: 'Ubigeos', to: '/operaciones/ubigeos', icon: MapPin, permissions: ver('op_ordenes_servicio', 'op_ordenes_viaje', 'op_programacion', 'op_guias_remision'), soloEmpresa: 'trahesa,yoguitransport,rosymarperu' },
      {
        key: 'facturacion-grupo', label: 'Facturación', icon: ReceiptText, permissions: [], noEmpresa: 'marsisa',
        children: [
          { key: 'facturacion', label: 'Comprobantes', to: '/operaciones/facturacion', icon: ReceiptText, permissions: ver('op_facturacion') },
          { key: 'plantilla-facturacion', label: 'Plantilla de facturación', to: '/operaciones/plantilla-facturacion', icon: Palette, permissions: ver('op_facturacion') },
          { key: 'plantilla-nota-credito', label: 'Plantilla de nota de crédito', to: '/operaciones/plantilla-nota-credito', icon: Palette, permissions: ver('op_facturacion') },
        ],
      },
      { key: 'rentabilidad', label: 'Rentabilidad', to: '/operaciones/rentabilidad', icon: TrendingUp, permissions: ver('op_rentabilidad'), noEmpresa: 'marsisa' },
      { key: 'reporte-viajes', label: 'Reporte de viajes', to: '/operaciones/reporte-viajes', icon: BarChart3, permissions: ver('op_reporte_viajes'), soloEmpresa: 'trahesa,yoguitransport,rosymarperu' },
      {
        key: 'guias-grupo', label: 'Guías de remisión', icon: FileText, permissions: [], soloEmpresa: 'trahesa,yoguitransport,rosymarperu',
        children: [
          { key: 'guias', label: 'Guías', to: '/operaciones/guias', icon: FileText, permissions: ver('op_guias_remision') },
          { key: 'plantilla-guias', label: 'Plantilla de guías', to: '/operaciones/plantilla-guias', icon: Palette, permissions: ver('op_guias_remision') },
        ],
      },
      {
        key: 'combustible-grupo', label: 'Combustible', icon: Fuel, permissions: [], noEmpresa: 'marsisa',
        children: [
          // Trahesa, Yoguitransport y Rosymar registran el vale dentro del viaje (con caja y servicio); Marsisa trae los suyos de su API
          { key: 'vales-viaje', soloEmpresa: 'trahesa,yoguitransport,rosymarperu', label: 'Vales de combustible', to: '/operaciones/vales-viaje', icon: Fuel, permissions: ver('combustible_vales', 'op_ordenes_viaje') },
          { key: 'vales', noEmpresa: 'marsisa,trahesa,yoguitransport,rosymarperu', label: 'Vales de combustible', to: '/operaciones/vales', icon: Fuel, permissions: ver('combustible_vales') },
          { key: 'matriz-combustible', noEmpresa: 'marsisa', label: 'Matriz de combustible (D2)', to: '/operaciones/matriz-combustible', icon: Target, permissions: ver('combustible_analisis') },
          { key: 'analisis-combustible', noEmpresa: 'marsisa', label: 'Análisis de combustible (D2)', to: '/operaciones/analisis-combustible', icon: Gauge, permissions: ver('combustible_analisis') },
          { key: 'urea', noEmpresa: 'marsisa', label: 'Análisis de urea', to: '/operaciones/urea', icon: Droplet, permissions: ver('urea_analisis', 'combustible_analisis') },
        ],
      },
    ],
  },
  {
    title: 'Operaciones Marsisa',
    items: [
      { key: 'marsisa-ordenes-viaje', label: 'Órdenes de viaje (Marsisa)', to: '/operaciones/marsisa-ordenes-viaje', icon: Route, permissions: ver('op_ordenes_viaje', 'op_programacion', 'op_guias_remision', 'op_guias_remision'), soloEmpresa: 'marsisa' },
      { key: 'marsisa-hojas-ruta', label: 'Hojas de ruta', to: '/operaciones/hojas-ruta', icon: MapPin, permissions: ver('op_ordenes_viaje', 'op_programacion'), soloEmpresa: 'marsisa' },
      { key: 'marsisa-docs-flota', label: 'Documentos de flota (API)', to: '/operaciones/docs-marsisa', icon: FileText, permissions: ver('docs_flota'), soloEmpresa: 'marsisa' },
      {
        key: 'marsisa-combustible-grupo', label: 'Combustible Marsisa', icon: Fuel, permissions: [], soloEmpresa: 'marsisa',
        children: [
          { key: 'marsisa-vales', label: 'Vales de combustible', to: '/operaciones/marsisa-vales', icon: Fuel, permissions: ver('combustible_vales'), soloEmpresa: 'marsisa' },
          { key: 'marsisa-matriz', label: 'Matriz de combustible (D2)', to: '/operaciones/matriz-combustible', icon: Target, permissions: ver('combustible_analisis'), soloEmpresa: 'marsisa' },
          { key: 'marsisa-analisis', label: 'Análisis de combustible (D2)', to: '/operaciones/analisis-combustible', icon: Gauge, permissions: ver('combustible_analisis'), soloEmpresa: 'marsisa' },
          { key: 'marsisa-urea', label: 'Análisis de urea', to: '/operaciones/urea', icon: Droplet, permissions: ver('urea_analisis', 'combustible_analisis'), soloEmpresa: 'marsisa' },
          { key: 'marsisa-conduccion-rpm', label: 'Conducción por RPM', to: '/operaciones/conduccion-rpm', icon: Gauge, permissions: ver('combustible_analisis'), soloEmpresa: 'marsisa' },
        ],
      },
    ],
  },
  {
    title: 'Flota',
    items: [
      { key: 'placas', label: 'Placas', to: '/placas', icon: Truck, permissions: ver('placas') },
      { key: 'disponibilidad', label: 'Disponibilidad', to: '/flota/disponibilidad', icon: Gauge, permissions: ver('disponibilidad') },
      { key: 'ubicacion', label: 'GPS', to: '/flota/ubicacion', icon: MapPin, permissions: ver('gps') },
      { key: 'documentos', label: 'Documentos', to: '/flota/documentos', icon: FileText, permissions: ver('docs_flota') },
      { key: 'papeletas', label: 'Papeletas', to: '/flota/papeletas', icon: Gavel, permissions: ver('papeletas') },
      { key: 'entrega', label: 'Inventario de vehículos', to: '/flota/checklist-entrega', icon: ClipboardList, permissions: ver('entrega_vehiculos', 'seguridad_unidades', 'placas') },
      { key: 'almacen-flota', label: 'Almacén', to: '/flota/almacen-flota', icon: Warehouse, permissions: ver('inv', 'sal_inv', 'ent_inv') },
      { key: 'checklist', label: 'Reporte de fallas', to: '/flota/checklist', icon: ClipboardCheck, permissions: ver('checklist') },
    ],
  },
  {
    title: 'Mantenimiento',
    items: [
      { key: 'mant-dashboard', label: 'Dashboard mantenimiento', to: '/mantenimiento/dashboard', icon: LayoutDashboard, permissions: ver('mant_dashboard', 'status_rampa', 'ot', 'trabajos_ot') },
      { key: 'status-rampa', label: 'Estado de rampas', to: '/mantenimiento/status-rampa', icon: Wrench, permissions: ver('status_rampa') },
      { key: 'inspecciones', label: 'Análisis de inspecciones', to: '/inspecciones', icon: ClipboardList, permissions: ver('insp') },
      { key: 'fleetrun', label: 'Mantenimiento preventivo', to: '/mantenimiento/fleetrun', icon: Gauge, permissions: ver('fleet') },
      { key: 'estado-flota', label: 'Estado de flota', to: '/mantenimiento/estado-flota', icon: Gauge, permissions: ver('fleet', 'mant_dashboard') },
      { key: 'reportes-ot', label: 'Reportes OT', to: '/mantenimiento/reportes-ot', icon: ScrollText, permissions: ver('reportes_ot') },
      { key: 'trabajos-ot', label: 'Historial de trabajos', to: '/mantenimiento/trabajos-ot', icon: History, permissions: ver('trabajos_ot') },
      {
        key: 'neumaticos-grupo', label: 'Neumáticos', icon: Disc3, permissions: [],
        children: [
          { key: 'neumaticos-analisis', label: 'Análisis de neumáticos', to: '/mantenimiento/neumaticos-analisis', icon: Disc3, permissions: ver('neumaticos') },
          { key: 'neumaticos', label: 'Últimas inspecciones', to: '/mantenimiento/neumaticos-ultimas', icon: Clock, permissions: ver('neumaticos') },
          { key: 'neumaticos-listado', label: 'Neumáticos', to: '/mantenimiento/neumaticos-listado', icon: List, permissions: ver('neumaticos') },
          { key: 'neumaticos-tablero', label: 'Tablero de movimientos', to: '/mantenimiento/neumaticos-tablero', icon: ArrowLeftRight, permissions: ver('neumaticos') },
        ],
      },
      { key: 'incidencias', label: 'Incidencias en ruta', to: '/mantenimiento/incidencias', icon: ShieldCheck, permissions: ver('incidencias_ruta') },
      { key: 'mant-otros', label: 'Otros', to: '/mantenimiento/otros', icon: Layers, permissions: ver('otros_mant') },
    ],
  },
  {
    title: 'Almacén',
    items: [
      { key: 'almacen-dashboard', label: 'Dashboard', to: '/almacen/dashboard', icon: BarChart3, permissions: ver('inv') },
      { key: 'inventario', label: 'Inventario', to: '/almacen/inventario', icon: Boxes, permissions: ver('inv') },
      { key: 'entradas', label: 'Órdenes de compra', to: '/almacen/entradas', icon: PackagePlus, permissions: ver('ent_inv') },
      { key: 'recepcion', label: 'Recepción de compras', to: '/almacen/recepcion-compras', icon: PackagePlus, permissions: ver('rec_compras', 'ent_inv', 'inv') },
      { key: 'salidas', label: 'Órdenes de salida', to: '/almacen/salidas', icon: PackageMinus, permissions: ver('sal_inv'), badge: 'sal-pend' },
      { key: 'kardex', label: 'Kardex', to: '/almacen/kardex', icon: History, permissions: ver('kardex') },
      { key: 'almacen-notas-credito', label: 'Notas de crédito de proveedores', to: '/almacen/notas-credito', icon: ReceiptText, permissions: ver('alm_nc') },
      { key: 'almacen-otros', label: 'Otros', to: '/almacen/otros', icon: Layers, permissions: ver('almacen_otros') },
    ],
  },
  {
    title: 'Solicitudes',
    items: [
      { key: 'solicitudes', label: 'Solicitudes', to: '/solicitudes', icon: ClipboardCheck, permissions: [] },
    ],
  },
  {
    title: 'Gerencia',
    items: [
      { key: 'aprobaciones-oc', label: 'Aprobación de O/C', to: '/gerencia/aprobaciones-oc', icon: ClipboardCheck, permissions: ver('gerencia_aprobaciones_oc'), badge: 'aprob-oc' },
      { key: 'aprobaciones-caja', label: 'Aprobación de caja', to: '/gerencia/aprobaciones-caja', icon: ClipboardCheck, permissions: ver('gerencia_aprobaciones_caja'), badge: 'aprob-caja' },
      { key: 'aprobaciones-solicitudes', label: 'Aprobación de solicitudes', to: '/gerencia/aprobaciones-solicitudes', icon: ClipboardCheck, permissions: ver('gerencia_aprobaciones_solicitudes'), badge: 'aprob-sol' },
    ],
  },
  {
    title: 'Directorio',
    items: [
      { key: 'directorio', label: 'Directorio', to: '/directorio', icon: IdCard, permissions: ver('rrhh_personal', 'cond', 'clientes', 'prov_inv', 'combustible_vales') },
    ],
  },
  {
    title: 'RRHH',
    items: [
      { key: 'personal', label: 'Personal', to: '/rrhh/personal', icon: Contact, permissions: ver('rrhh_personal', 'cond') },
      { key: 'asistencia', label: 'Asistencia y turnos', to: '/personas/asistencia', icon: ClipboardCheck, permissions: ver('rrhh_asistencia') },
      { key: 'nomina', label: 'Nómina y pagos', to: '/personas/nomina', icon: Banknote, permissions: ver('rrhh_nomina') },
    ],
  },
  {
    title: 'Tesorería',
    items: [
      { key: 'caja', label: 'Caja', to: '/tesoreria/caja', icon: Banknote, permissions: ver('tesoreria_caja') },
      { key: 'pago-requerimientos', label: 'Pago de requerimientos', to: '/tesoreria/pago-requerimientos', icon: Wallet, permissions: ver('tesoreria_caja', 'tesoreria_pago_req') },
      { key: 'notas-credito', label: 'Notas de crédito de proveedores', to: '/tesoreria/notas-credito', icon: ReceiptText, permissions: ver('tesoreria_nc', 'tesoreria_pago_req') },
      { key: 'movimientos', label: 'Movimientos', to: '/tesoreria/movimientos', icon: ArrowLeftRight, permissions: ver('tesoreria_caja', 'tesoreria_movimientos') },
      { key: 'papeletas-tesoreria', label: 'Papeletas', to: '/tesoreria/papeletas', icon: Gavel, permissions: ver('tesoreria_papeletas', 'tesoreria_caja') },
      { key: 'caja-chica', label: 'Caja chica', to: '/tesoreria/caja-chica', icon: Wallet, permissions: ver('tesoreria_caja') },
      { key: 'liquidaciones', label: 'Liquidación de gastos', to: '/tesoreria/liquidaciones', icon: ScrollText, permissions: ver('tesoreria_liquidaciones') },
      { key: 'cuentas', label: 'Cuentas por cobrar y pagar', to: '/tesoreria/cuentas', icon: FileText, permissions: ver('tesoreria_cuentas') },
      { key: 'bancos', label: 'Bancos', to: '/tesoreria/bancos', icon: Landmark, permissions: ver('tesoreria_bancos', 'tesoreria_caja') },
      { key: 'cuentas-proveedores', label: 'Cuentas de proveedores', to: '/tesoreria/cuentas-proveedores', icon: Contact, permissions: ver('tesoreria_bancos', 'tesoreria_caja') },
      { key: 'cuentas-personal', label: 'Cuentas del personal', to: '/tesoreria/cuentas-personal', icon: IdCard, permissions: ver('tesoreria_bancos', 'tesoreria_caja') },
      { key: 'centros-costos', label: 'Centros de costos', to: '/tesoreria/centros-costos', icon: Boxes, permissions: ver('tesoreria_centros_costos', 'tesoreria_caja') },
      { key: 'flujo-caja', label: 'Flujo de caja', to: '/tesoreria/flujo-caja', icon: BarChart3, permissions: ver('tesoreria_caja') },
      { key: 'detracciones', label: 'Detracciones', to: '/tesoreria/detracciones', icon: Percent, permissions: ver('tesoreria_caja', 'tesoreria_pago_req') },
    ],
  },
  {
    title: 'Terceros',
    items: [
      { key: 'terceros', label: 'Clientes, proveedores y estaciones', to: '/terceros/clientes', activoEn: '/terceros', icon: Users, permissions: EDITAN_TERCEROS },
    ],
  },
  {
    title: 'Contabilidad',
    items: [
      { key: 'sire', label: 'SIRE · Ventas y compras', to: '/contabilidad/sire', icon: Landmark, permissions: ver('contabilidad_sire') },
    ],
  },
  {
    title: 'Conductor',
    items: [
      { key: 'conductor-portal', label: 'Mi viaje y rendición', to: '/personas/portal-conductor', icon: IdCard, permissions: ver('conductor_portal') },
    ],
  },
  {
    title: 'Seguridad',
    items: [
      { key: 'seg-unidades', label: 'Checklist "Unidades"', to: '/personas/seg-unidades', icon: ShieldCheck, permissions: ver('seguridad_unidades') },
      { key: 'seg-status', label: 'Status "Unidades en Base"', to: '/seguridad/unidades-base', icon: MapPin, permissions: ver('seguridad_unidades') },
    ],
  },
  {
    title: 'Herramientas',
    items: [
      // Sin permiso especial: las usa cualquiera con sesión. Todo se procesa en el navegador (ver modules/herramientas).
      { key: 'herramientas-pdf', label: 'Herramientas PDF', to: '/herramientas', icon: FileStack, permissions: [] },
    ],
  },
  {
    title: 'Configuración',
    items: [
      // Administrador, Sistemas o quien tenga el permiso del grupo «Sistema» en su rol
      { key: 'usuarios', label: 'Usuarios', to: '/sistema/usuarios', icon: UserCog, permissions: [ADMIN, SISTEMAS, 'usuarios.ver'] },
      { key: 'superadmin', label: 'Empresas SaaS (SuperAdmin)', to: '/sistema/superadmin', icon: Building2, permissions: [], soloFundador: true, soloEmpresa: 'admin' },
      { key: 'auditoria', label: 'Auditoría', to: '/sistema/auditoria', icon: History, permissions: [ADMIN, SISTEMAS, 'mod_auditoria.ver'] },
      { key: 'api-gateway', label: 'API y desarrolladores', to: '/sistema/api', icon: Code, permissions: [ADMIN, SISTEMAS, 'sis_api.ver'] },
      { key: 'asistente-uso', label: 'Uso de la IA', to: '/sistema/asistente-uso', icon: Bot, permissions: [ADMIN, SISTEMAS, 'sis_ia_uso.ver'] },
      { key: 'empresa', label: 'Empresa', to: '/sistema/empresa', icon: Building2, permissions: [ADMIN, SISTEMAS, 'sis_empresa.ver'] },
      { key: 'notificaciones', label: 'Notificaciones', to: '/sistema/notificaciones', icon: Bell, permissions: [ADMIN, SISTEMAS, 'sis_notificaciones.ver'] },
      { key: 'apariencia', label: 'Apariencia', to: '/perfil', icon: Palette, permissions: [] },
      { key: 'accesibilidad', label: 'Accesibilidad e idioma', to: '/sistema/accesibilidad', icon: Accessibility, permissions: [] },
      { key: 'integraciones', label: 'Integraciones', to: '/sistema/integraciones', icon: Cog, permissions: [ADMIN, SISTEMAS, 'sis_integraciones.ver'] },
    ],
  },
];

// Pantallas que declara cada módulo en src/modules/<modulo>/rutas.ts (ver personal/rutas.tipos.ts).
// Si su `key` ya está en el menú, la pantalla pasa de la versión actual a la nueva. Las que no están
// en el modelo no se agregan al menú (siguen accesibles desde sus propios enlaces).
const MODULOS = import.meta.glob<{ RUTAS?: RutaModulo[] }>('../../modules/*/rutas.{ts,tsx}', { eager: true });
export const RUTAS_MODULOS: RutaModulo[] = Object.values(MODULOS).flatMap(m => m.RUTAS ?? []);

function aplanar(items: NavItem[]): NavItem[] {
  return items.flatMap(i => [i, ...(i.children ? aplanar(i.children) : [])]);
}

function conModulos(base: NavSection[]): NavSection[] {
  const secciones = base.map(s => ({ ...s, items: [...s.items] }));
  const todos = aplanar(secciones.flatMap(s => s.items));
  for (const r of RUTAS_MODULOS) {
    const n = r.nav;
    if (!n?.to) continue;
    const existente = todos.find(i => i.key === n.key && !i.children);
    if (!existente) continue;
    existente.to = n.to;
    // El permiso lo define el menú (navigation.ts), no la guarda de la ruta: así el menú y el acceso coinciden
    existente.soloEmpresa = n.soloEmpresa ?? existente.soloEmpresa;
  }
  return secciones;
}

// admin.azkell.com es solo el panel de empresas SaaS: en ese dominio no se muestra ningún otro módulo
export const ES_PANEL_SAAS = typeof window !== 'undefined' && window.location.hostname.toLowerCase().startsWith('admin.');
const TODAS_LAS_SECCIONES = conModulos(SECCIONES_BASE);
export const NAV_SECTIONS: NavSection[] = ES_PANEL_SAAS
  ? [{ title: 'SuperAdmin', items: aplanar(TODAS_LAS_SECCIONES.flatMap(s => s.items)).filter(i => i.key === 'superadmin') }]
  : TODAS_LAS_SECCIONES;

const empresaDelDominio = () => (typeof window === 'undefined' ? '' : window.location.hostname.split('.')[0].toLowerCase());

export const ALL_NAV_ITEMS = aplanar(NAV_SECTIONS.flatMap(s => s.items));

// Quita lo que el usuario no puede ver. Un grupo solo aparece si le queda alguna opción visible.
function filtrarItems(items: NavItem[], can: (...p: string[]) => boolean, empresa: string, esFundador: boolean): NavItem[] {
  return items
    .map(i => (i.children ? { ...i, children: filtrarItems(i.children, can, empresa, esFundador) } : i))
    .filter(i => {
      if (i.children && i.children.length === 0) return false;
      if (i.soloEmpresa && !i.soloEmpresa.split(',').some(e => empresa.includes(e))) return false;
      if (i.noEmpresa && i.noEmpresa.split(',').some(e => empresa.includes(e))) return false;
      if (i.soloFundador && !esFundador) return false;
      return can(...i.permissions);
    });
}

export function visibleSections(can: (...p: string[]) => boolean, esFundador = false): NavSection[] {
  const empresa = empresaDelDominio();
  return NAV_SECTIONS
    .map(s => ({ ...s, items: filtrarItems(s.items, can, empresa, esFundador) }))
    .filter(s => s.items.length > 0);
}

// Pestañas inferiores en el celular: solo pantallas de la app nueva (el resto, en "Más").
export function mobileTabs(can: (...p: string[]) => boolean): NavItem[] {
  // Las pestañas salen de lo que el menú realmente muestra (así no aparece Operaciones donde está oculto)
  return aplanar(visibleSections(can).flatMap(sec => sec.items)).filter(i => i.to).slice(0, 3);
}

/** Primera pantalla de la app nueva a la que puede entrar el usuario */
export function homePath(can: (...p: string[]) => boolean) {
  return ALL_NAV_ITEMS.find(i => i.to && can(...i.permissions))?.to ?? '/perfil';
}

export function findNavItem(pathname: string): NavItem | undefined {
  return ALL_NAV_ITEMS.find(i => i.to && (i.to === '/' ? pathname === '/' : pathname.startsWith(i.to)));
}

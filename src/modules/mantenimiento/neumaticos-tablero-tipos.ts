// Contratos compartidos de la ficha de placa (pestaña Neumáticos), el tablero de movimientos y la línea de tiempo.
// Los endpoints los implementa routes/neumaticos-ciclo.js (agente backend); el frontend solo consume estos tipos.

// Permisos (src/modules/sistema/permisosCatalogo.ts). El servidor debe comprobarlos en cada endpoint de escritura.
export const PERMISO_VER_NEUMATICOS = 'neumaticos.ver';          // consultar tablero, pestaña, mapa y línea de tiempo
export const PERMISO_MOVER_NEUMATICOS = 'neumaticos.mover.crear';  // instalar y retirar llantas de una unidad
export const PERMISO_REENCAUCHE = 'neumaticos.reencauche.crear';   // enviar llantas a reencauche
export const PERMISO_BAJA = 'neumaticos.baja.crear';               // enviar a descarte y desactivar (scrap)

/** Una llanta tal como la muestra el tablero */
export interface LlantaTablero {
  codigo: string;
  marca: string | null;
  modelo: string | null;
  medida: string | null;
  vida: number | null;
  estado_ciclo: string;            // nuevo | en_unidad | en_almacen | en_reencauche | desechado
  almacen: string | null;
  placa_actual: string | null;
  posicion_actual: string | null;
  remanente_mm: number | null;     // última medición conocida
  r1?: number | null;              // franjas de la banda de la última medición (mm): R1 arriba, R2 centro, R3 abajo
  r2?: number | null;
  r3?: number | null;
  fecha_montaje: string | null;    // yyyy-mm-dd
  km_montaje: number | null;
  km_recorridos: number | null;
  /** Despachada por almacén para esta placa (OT y salida): solo en «Disponible para uso» */
  asignacion?: { ot: string | null; salida: string } | null;
}

/** Una posición del vehículo (la lista la define la configuración de la unidad) */
export interface PosicionTablero {
  posicion: string;                // código de posición, p. ej. "1LDI"
  llanta: LlantaTablero | null;    // null = posición vacía
}

/** GET /neumaticos/tablero/:placa */
export interface TableroPlaca {
  ok: boolean;
  placa: string;
  /** La unidad tiene GPS y odómetro (tracto, camión, Thermo King). Carretas y semirremolques no */
  con_gps?: boolean;
  /** Último km conocido de la unidad (GPS o último movimiento de llantas): sirve para avisar de un km fuera de rango */
  km_referencia?: { km: number; fecha: string; fuente: 'gps' | 'movimiento' } | null;
  /** Cuántas llantas disponibles hay: despachadas para esta placa, sin asignar y asignadas a otras placas */
  disponibles_resumen?: { asignadas_a_placa: number; sin_asignar: number; de_otras_placas: number };
  /** Psi con que se deja la llanta por defecto: 110 en tracto y camión, 100 en el resto */
  psi_defecto?: number;
  configuracion: string | null;    // p. ej. "2DD-1L-2L" o "T3"; lo usa el frontend para dibujar el layout
  posiciones: PosicionTablero[];   // montadas en la unidad
  disponibles: LlantaTablero[];    // listas para instalar: Nuevas 100, Reencauche 1142 (ya reencauchadas), Reparadas 1144 y Retén 1146
  reforma: LlantaTablero[];        // en reencauche: por enviar (en el Retén) o ya en la reformadora
  descarte: LlantaTablero[];       // esperando descarte (Retén 1146) o ya desactivadas (Scrap 1148)
}

/** Un evento de la línea de tiempo de una llanta (tabla neumaticos_movimientos) */
export interface EventoLlanta {
  id: number | string;
  fecha: string;                   // yyyy-mm-dd hh:mm
  tipo: string;                    // INSTALACION | RETIRO | REENCAUCHE | DESECHO | ...
  detalle: string;                 // texto legible
  origen: string | null;
  destino: string | null;
  placa: string | null;
  posicion: string | null;
  km: number | null;
  usuario: string | null;
}

/** GET /neumaticos/linea-tiempo/:codigo */
export interface LineaTiempoLlanta {
  ok: boolean;
  codigo: string;
  eventos: EventoLlanta[];
}

/** Respuesta de error de los endpoints de escritura */
export interface RespuestaMovimiento {
  ok: boolean;
  error?: string;
}

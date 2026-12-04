// Ciclo de vida de neumáticos: alta de llantas, instalación y retiro en vehículos,
// baja (desecho) o envío a reencauche, retorno de reencauche y reporte para Excel.
//
// Se monta en server.js con el mismo prefijo que routes/neumaticos.js (/api/neumaticos).
// La auditoría de las mutaciones la registra el middleware de routes/neumaticos.js (log_auditoria).
//
// Tablas:
// - neumaticos_hoja_vida: estado actual de cada llanta (codigo_llanta, vida, almacen_id, estado_ciclo, km y costos).
//   `estado` sigue siendo la condición (NUEVA / RENCAUCHADA) que usan las inspecciones; el ciclo usa `estado_ciclo`.
// - neumaticos_instalaciones: una fila por periodo montada en una posición. Abierta mientras fecha_out es NULL.
// - neumaticos_movimientos: kardex de la llanta. Cada cambio de estado deja una fila.

const express = require('express');
const { htmlAPdf } = require('../services/ot_pdf');
const { htmlMapaPosiciones } = require('../services/neumaticos_mapa_pdf');
const { armarPosicionesUnidad, normalizarPosicion } = require('../services/neumaticos_unidad');

// Almacenes del ciclo de vida: cada uno guarda una sola cosa
//   100  Nuevas      llantas nuevas listas
//   1142 Reencauche  llantas ya reencauchadas, listas para instalar
//   1144 Reparadas   llantas reparadas listas
//   1146 Retén       llantas retiradas de una unidad (a la espera de decidir su destino)
//   1148 Scrap       llantas desactivadas, de forma definitiva
const ALMACEN = { NUEVAS: 100, REENCAUCHE: 1142, REPARADAS: 1144, RETEN: 1146, SCRAP: 1148 };
const ALMACENES_ALTA = [ALMACEN.NUEVAS, ALMACEN.REENCAUCHE, ALMACEN.REPARADAS];
// Una llanta en_almacen de cualquiera de estos almacenes se puede instalar
const ALMACENES_INSTALAR = [ALMACEN.NUEVAS, ALMACEN.REENCAUCHE, ALMACEN.REPARADAS, ALMACEN.RETEN];
const NOMBRE_ALMACEN = { 100: 'Nuevas', 1142: 'Reencauche', 1144: 'Reparadas', 1146: 'Retén', 1148: 'Scrap' };

// Permisos del catálogo (src/modules/sistema/permisosCatalogo.ts)
const PERMISO_VER = 'neumaticos';
const PERMISO_MOVER = 'neumaticos.mover';
const PERMISO_REENCAUCHE = 'neumaticos.reencauche';
const PERMISO_BAJA = 'neumaticos.baja';

// Vida del neumático: R0 nueva; cada reencauche sube un nivel; R3 no admite más
const VIDAS = ['R0', 'R1', 'R2', 'R3'];

// Estado del ciclo (estado_ciclo) y su equivalente en el enum estado_operativo que usa la versión actual
const ESTADO = {
    ALMACEN: { ciclo: 'en_almacen', operativo: 'Stock Taller' },
    MONTADA: { ciclo: 'en_unidad', operativo: 'Montada' },
    EN_REENCAUCHE: { ciclo: 'en_reencauche', operativo: 'En Rencauche' },
    DESECHO: { ciclo: 'desechado', operativo: 'Desecho' },
};

// Tipos de movimiento (kardex). Al retirar de una unidad: RETIRO_RETEN (queda disponible en Retén), RETIRO_REENCAUCHE
// (enviar para reforma) y RETIRO_DESECHO (esperando descarte); los tres dejan la llanta en el almacén 1146.
const MOV = {
    ALTA: 'ALTA',
    INSTALACION: 'INSTALACION',
    RETIRO_RETEN: 'RETIRO_RETEN',
    RETIRO_DESECHO: 'RETIRO_DESECHO',
    RETIRO_REENCAUCHE: 'RETIRO_REENCAUCHE',
    MARCAR_REFORMA: 'MARCAR_REFORMA',
    MARCAR_DESCARTE: 'MARCAR_DESCARTE',
    DEVOLVER_RETEN: 'DEVOLVER_RETEN',
    DESPACHO_REFORMADORA: 'DESPACHO_REFORMADORA',
    DESACTIVACION: 'DESACTIVACION',
    ROTACION: 'ROTACION',
    RETORNO_REENCAUCHE: 'RETORNO_REENCAUCHE',
    RECHAZO_REENCAUCHE: 'RECHAZO_REENCAUCHE',
    DESPACHO_EVALUACION: 'DESPACHO_EVALUACION',
    EVALUACION_APTA: 'EVALUACION_APTA',
};

// Destinos del retiro desde una unidad. 'reencauche' y 'desecho' siguen valiendo por compatibilidad.
const DESTINO_RETIRO = {
    reten: { almacen: ALMACEN.RETEN, estado: { ciclo: 'en_almacen', operativo: 'Stock Taller' }, mov: MOV.RETIRO_RETEN, permiso: PERMISO_MOVER, texto: 'Retén' },
    reforma: { almacen: ALMACEN.RETEN, estado: { ciclo: 'en_reencauche', operativo: 'En Rencauche' }, mov: MOV.RETIRO_REENCAUCHE, permiso: PERMISO_REENCAUCHE, texto: 'reforma (enviar para reforma)' },
    descarte: { almacen: ALMACEN.RETEN, estado: { ciclo: 'desechado', operativo: 'Desecho' }, mov: MOV.RETIRO_DESECHO, permiso: PERMISO_BAJA, texto: 'descarte (esperando descarte)' },
};
const ALIAS_DESTINO = { reencauche: 'reforma', desecho: 'descarte' };

// Error con código HTTP que se devuelve tal cual al usuario (distinto de un fallo del servidor)
const aviso = (status, msg) => Object.assign(new Error(msg), { status, aviso: true });

const txt = v => (v == null ? '' : String(v).trim());
const mayus = v => txt(v).toUpperCase();

// Números: vacío = 0 salvo que sea obligatorio; negativo o no numérico = error
function numeroNoNegativo(v, campo, requerido = false) {
    if (v == null || v === '') {
        if (requerido) throw aviso(400, `${campo} es obligatorio`);
        return 0;
    }
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw aviso(400, `${campo} no es válido`);
    return n;
}

// Fecha YYYY-MM-DD; vacía = hoy (zona Lima)
const hoyLima = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Lima' }).format(new Date());
const ahoraLima = () => new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}).format(new Date());
function fechaDe(v) {
    if (v == null || v === '') return hoyLima();
    const s = String(v).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw aviso(400, 'La fecha no es válida (use AAAA-MM-DD)');
    return s;
}

const usuarioDe = req => {
    const u = (req && req.user) || {};
    return u.nombre || u.correo || null;
};

// Permiso de la acción (c = crear/ejecutar) sobre una clave del catálogo de permisos.
// Misma regla de administrador que globalRBAC: Fundador, Administrador o permisos.admin === true.
function tienePermiso(req, clave, accion = 'c') {
    const rol = String((req && req.user && req.user.rol) || '');
    if (rol === 'Fundador') return true;
    let p = {};
    try {
        const raw = req && req.user ? req.user.permisos : null;
        p = typeof raw === 'string' ? JSON.parse(raw) : (raw || {});
    } catch (e) {}
    if (p.admin === true) return true;
    const m = p[clave];
    return !!m && (m[accion] === 1 || m[accion] === true);
}

// Consulta de llantas: la fila abierta de instalación da la placa y posición actuales
const SQL_LLANTAS = `
    SELECT COALESCE(h.codigo_llanta, h.id_neumatico) AS codigo, h.codigo_llanta AS codigo_fuego, h.id_neumatico, h.marca, h.modelo, h.medida, h.codigo_dot,
           h.estado_ciclo, h.vida, h.contador_reencauches, h.costo_compra, h.costo_reencauches,
           h.km_acumulado, h.almacen_id, h.placa_actual, h.posicion_actual,
           i.placa AS placa_montada, i.posicion AS posicion_montada,
           DATE_FORMAT(i.fecha_in, '%Y-%m-%d') AS fecha_instalacion
    FROM neumaticos_hoja_vida h
    LEFT JOIN neumaticos_instalaciones i ON i.id_neumatico = h.id_neumatico AND i.fecha_out IS NULL`;

function filaLlanta(r) {
    const km = Number(r.km_acumulado) || 0;
    const compra = Number(r.costo_compra) || 0;
    const reencauches = Number(r.costo_reencauches) || 0;
    return {
        codigo: r.codigo,
        codigo_fuego: r.codigo_fuego ? String(r.codigo_fuego).trim() || null : null,
        id_neumatico: r.id_neumatico,
        marca: r.marca,
        modelo: r.modelo,
        medida: r.medida,
        dot: r.codigo_dot ? String(r.codigo_dot).trim() || null : null,
        estado: r.estado_ciclo || null,
        vida: r.vida || 'R0',
        almacen_id: r.almacen_id == null ? null : Number(r.almacen_id),
        placa: r.placa_montada || r.placa_actual || null,
        posicion: r.posicion_montada || r.posicion_actual || null,
        fecha_instalacion: r.fecha_instalacion || null,
        reencauches: Number(r.contador_reencauches) || 0,
        km_acumulado: km,
        costo_compra: compra,
        costo_reencauches: reencauches,
        cpk: km > 0 ? Math.round(((compra + reencauches) / km) * 10000) / 10000 : null,
    };
}

// ── Listado y ficha (sección 9) ─────────────────────────────────

// Claves del listado: "activo" suma las llantas que no están dadas de baja; las demás son situaciones exclusivas
const CLAVES_LISTADO = ['activo', 'disponible', 'en_actividad', 'enviar_reforma', 'en_evaluacion', 'en_reformadora', 'esperando_descarte', 'desactivacion', 'sin_codigo', 'provisional'];

// Texto legible de cada situación
const SITUACION = {
    disponible: 'Disponible',
    en_actividad: 'En actividad',
    enviar_reforma: 'Enviar para reforma',
    en_evaluacion: 'En evaluación',
    en_reformadora: 'En la reformadora',
    esperando_descarte: 'Esperando descarte',
    desactivacion: 'Desactivación',
    sin_codigo: 'Sin código de fuego',
    provisional: 'Código provisional',
};

// Una sola situación por llanta. Sin código de marca de fuego manda sobre el estado del ciclo.
// Estado nuevo o sin estado: se trata como en almacén (igual que la migración al asignar estado_ciclo).
//   en_almacen    100, 1142, 1144 o 1146  → disponible
//   en_unidad     —                       → en_actividad
//   en_reencauche 1146 (en el Retén)      → enviar_reforma;  sin almacén (ya despachada) → en_reformadora
//   desechado     1146 (en el Retén)      → esperando_descarte;  1148 (Scrap) → desactivacion
function situacionLlanta(codigoLlanta, estadoCiclo, almacenId, idNeumatico) {
    // Sin código de fuego: las provisionales (PROV-) tienen su propio estado; las nuevas esperan su secuencia.
    // Una llanta desechada (p. ej. rechazada en el reencauche) sigue su camino al descarte sin necesitar código
    if (!txt(codigoLlanta) && estadoCiclo !== 'desechado') return String(idNeumatico || '').startsWith('PROV-') ? 'provisional' : 'sin_codigo';
    const almacen = almacenId == null ? null : Number(almacenId);
    switch (estadoCiclo) {
        case 'en_unidad': return 'en_actividad';
        case 'en_reencauche': return almacen === ALMACEN.RETEN ? 'enviar_reforma' : 'en_reformadora';
        case 'desechado': return almacen === ALMACEN.SCRAP ? 'desactivacion' : 'esperando_descarte';
        default: return 'disponible';
    }
}

// Presión en PSI; 0 o vacío = sin medición (la columna tiene 0 por defecto)
function psiValido(v) {
    const n = Number(v);
    return v == null || !Number.isFinite(n) || n <= 0 ? null : n;
}

// Promedio de los tres surcos a un decimal
function surcoPromedio(r1, r2, r3) {
    return Math.round(((Number(r1) + Number(r2) + Number(r3)) / 3) * 10) / 10;
}

const { aviso: avisoCodigo, anioLima, formatearCodigo, asignarCodigosFuego } = require('../services/neumaticos_codigo');
const { aplicarRetornoReencauche, sinTabla } = require('../services/neumaticos_retorno');
const asignaciones = require('../services/neumaticos_asignacion');

module.exports = function (db) {
    const router = express.Router();

    function pool(req) {
        const d = (req && req.db) ? req.db : db;
        if (!d) throw new Error('Sin conexión a la base de datos');
        return (typeof d.promise === 'function') ? d.promise() : d;
    }

    // Transacción sobre una conexión dedicada (el pool no garantiza la misma conexión entre consultas)
    async function conTransaccion(p, fn) {
        const conn = await p.getConnection();
        try {
            await conn.beginTransaction();
            const salida = await fn(conn);
            await conn.commit();
            return salida;
        } catch (err) {
            await conn.rollback();
            throw err;
        } finally {
            conn.release();
        }
    }

    // Bloquea la llanta (código o id_neumatico) durante la operación
    async function bloquearLlanta(conn, codigo) {
        const [filas] = await conn.query(
            'SELECT * FROM neumaticos_hoja_vida WHERE (codigo_llanta = ? OR id_neumatico = ?) LIMIT 1 FOR UPDATE',
            [codigo, codigo]);
        if (!filas.length) throw aviso(404, 'Llanta no encontrada');
        return filas[0];
    }

    async function registrarMovimiento(conn, m) {
        await conn.query(
            `INSERT INTO neumaticos_movimientos
             (id_neumatico, tipo, almacen_origen_id, almacen_destino_id, placa, posicion, km, fecha, usuario, observacion)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [m.id_neumatico, m.tipo, m.origen ?? null, m.destino ?? null, m.placa || null, m.posicion || null,
             m.km ?? null, m.fecha, m.usuario || null, m.observacion || null]);
    }

    function responder(res, err) {
        if (err && err.aviso) return res.status(err.status).json({ ok: false, error: err.message });
        console.error('Neumáticos (ciclo de vida):', err);
        return res.status(500).json({ ok: false, error: err.message });
    }

    // ============================================================
    // 1. LISTA DE LLANTAS
    // ============================================================
    router.get('/llantas', async (req, res) => {
        try {
            const [filas] = await pool(req).query(`${SQL_LLANTAS} ORDER BY codigo`);
            res.json({ ok: true, data: filas.map(filaLlanta) });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 1b. ALMACENES DE LLANTAS (solo lectura): la hoja de inspección muestra siempre sus conteos.
    // Grupos disjuntos: cada llanta cae en uno solo (la misma regla de situacionLlanta, con código de fuego).
    //   disponibles.nuevas         → en_almacen, almacén 100
    //   disponibles.reencauchadas  → en_almacen, almacén 1142
    //   disponibles.reparadas      → en_almacen, almacén 1144
    //   disponibles.reten          → en_almacen, almacén 1146
    //   enviar_reforma             → en_reencauche, almacén 1146 (en la reformadora no entra)
    //   esperando_descarte         → desechado, almacén 1146 (en Scrap ya está desactivada)
    // ============================================================
    router.get('/almacenes', async (req, res) => {
        try {
            const [filas] = await pool(req).query(`
                SELECT h.id_neumatico, h.codigo_llanta, h.marca, h.modelo, h.medida, h.estado_ciclo, h.almacen_id
                FROM neumaticos_hoja_vida h
                WHERE h.estado_ciclo IN ('en_almacen', 'en_reencauche', 'desechado')
                ORDER BY h.codigo_llanta, h.id_neumatico`);
            const fila = f => ({
                codigo: txt(f.codigo_llanta) || txt(f.id_neumatico),
                marca: f.marca || null,
                modelo: f.modelo || null,
                medida: f.medida || null,
                estado_ciclo: f.estado_ciclo,
                almacen_id: f.almacen_id == null ? null : Number(f.almacen_id),
            });
            const de = clave => filas.filter(f => situacionLlanta(f.codigo_llanta, f.estado_ciclo, f.almacen_id, f.id_neumatico) === clave);
            const disponibles = de('disponible');
            const enAlmacen = id => disponibles.filter(f => Number(f.almacen_id) === id).map(fila);
            const grupos = {
                disponibles: {
                    nuevas: enAlmacen(ALMACEN.NUEVAS),
                    reencauchadas: enAlmacen(ALMACEN.REENCAUCHE),
                    reparadas: enAlmacen(ALMACEN.REPARADAS),
                    reten: enAlmacen(ALMACEN.RETEN),
                },
                enviar_reforma: de('enviar_reforma').map(fila),
                esperando_descarte: de('esperando_descarte').map(fila),
            };
            const conteos = {
                disponibles: disponibles.length,
                nuevas: grupos.disponibles.nuevas.length,
                reencauchadas: grupos.disponibles.reencauchadas.length,
                reparadas: grupos.disponibles.reparadas.length,
                reten: grupos.disponibles.reten.length,
                enviar_reforma: grupos.enviar_reforma.length,
                esperando_descarte: grupos.esperando_descarte.length,
            };
            res.json({ ok: true, grupos, conteos });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 2. FICHA DE UNA LLANTA: instalaciones, movimientos y mediciones
    // ============================================================
    router.get('/llantas/:codigo', async (req, res) => {
        try {
            const p = pool(req);
            const codigo = mayus(req.params.codigo);
            const [filas] = await p.query(`${SQL_LLANTAS} WHERE (h.codigo_llanta = ? OR h.id_neumatico = ?) LIMIT 1`, [codigo, codigo]);
            if (!filas.length) return res.status(404).json({ ok: false, error: 'Llanta no encontrada' });
            const llanta = filas[0];

            const [instalaciones] = await p.query(
                'SELECT * FROM neumaticos_instalaciones WHERE id_neumatico = ? ORDER BY fecha_in DESC, id DESC',
                [llanta.id_neumatico]);
            const [movimientos] = await p.query(
                'SELECT * FROM neumaticos_movimientos WHERE id_neumatico = ? ORDER BY fecha DESC, id DESC',
                [llanta.id_neumatico]);
            const [mediciones] = await p.query(`
                SELECT i.id_inspeccion, DATE_FORMAT(i.fecha_inspeccion, '%Y-%m-%d') AS fecha, i.placa,
                       i.km_vehiculo AS km, d.posicion, d.r1, d.r2, d.r3, d.remanente_promedio
                FROM neumaticos_inspecciones_det d
                INNER JOIN neumaticos_inspecciones i ON d.id_inspeccion COLLATE utf8mb4_general_ci = i.id_inspeccion COLLATE utf8mb4_general_ci
                WHERE d.id_neumatico = ?
                ORDER BY i.fecha_inspeccion DESC`, [llanta.id_neumatico]);

            res.json({
                ok: true,
                data: { llanta: filaLlanta(llanta), instalaciones, movimientos, mediciones },
            });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 3. CÓDIGO DE FUEGO (reemplaza al alta manual: la llanta recibida recibe su código por secuencia)
    // ============================================================
    router.get('/codigo-fuego', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw avisoCodigo(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const p = pool(req);
            const [cfg] = await p.query('SELECT letra, actualizado_por, actualizado_en FROM neumaticos_codigo_fuego_config WHERE id = 1');
            const anio = anioLima();
            const [sec] = await p.query('SELECT ultimo FROM neumaticos_codigo_fuego_secuencia WHERE anio = ?', [anio]);
            const ultimo = sec.length ? Number(sec[0].ultimo) : 0;
            const letra = cfg.length && cfg[0].letra ? String(cfg[0].letra) : null;
            res.json({
                ok: true,
                letra,
                anio,
                ultimo,
                proximo: letra ? formatearCodigo(letra, anio, ultimo + 1) : null,
                actualizado_por: cfg.length ? cfg[0].actualizado_por : null,
                actualizado_en: cfg.length ? cfg[0].actualizado_en : null,
            });
        } catch (err) {
            responder(res, err);
        }
    });

    router.put('/codigo-fuego/letra', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'e')) throw avisoCodigo(403, `Sin permiso (${PERMISO_VER}) para editar la letra del código de fuego`);
            const letra = txt((req.body || {}).letra).toUpperCase();
            if (!/^[A-Z]$/.test(letra)) throw avisoCodigo(400, 'La letra debe ser una sola letra de la A a la Z');
            await pool(req).query(
                'UPDATE neumaticos_codigo_fuego_config SET letra = ?, actualizado_por = ? WHERE id = 1',
                [letra, usuarioDe(req)]);
            res.json({ ok: true, letra });
        } catch (err) {
            responder(res, err);
        }
    });

    router.post('/codigo-fuego/generar', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_MOVER, 'c')) throw avisoCodigo(403, `Sin permiso (${PERMISO_MOVER}) para generar códigos de fuego`);
            const entrada = Array.isArray((req.body || {}).ids) ? req.body.ids : [];
            const ids = [...new Set(entrada.map(v => txt(v)).filter(Boolean))];
            if (!ids.length) throw avisoCodigo(400, 'Selecciona al menos una llanta');
            if (ids.length > 2000) throw avisoCodigo(400, 'Se pueden generar hasta 2000 códigos por vez');
            const asignados = await conTransaccion(pool(req), conn => asignarCodigosFuego(conn, ids, undefined, { permitirProvisional: true }));
            res.json({ ok: true, asignados, message: `Se generaron ${asignados.length} códigos de fuego` });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // Piezas comunes de los movimientos entre almacenes
    // ============================================================
    const situacionDe = l => situacionLlanta(l.codigo_llanta, l.estado_ciclo, l.almacen_id, l.id_neumatico);

    // Exige que la llanta esté en una de las situaciones permitidas; si no, explica en qué situación está
    function exigirSituacion(llanta, validas, accion) {
        const actual = situacionDe(llanta);
        if (!validas.includes(actual)) {
            throw aviso(409, `La llanta ${txt(llanta.codigo_llanta) || llanta.id_neumatico} está en "${SITUACION[actual]}" y no se puede ${accion}`);
        }
    }

    // Una llanta en R3 ya hizo 3 reencauches y no admite más: solo puede ir a descarte
    function exigirReencauchable(llanta) {
        if (String(llanta.vida || 'R0').trim().toUpperCase() === VIDAS[VIDAS.length - 1]) {
            throw aviso(409, 'Ya tiene 3 reencauches: mándala a descarte');
        }
    }

    // Pasa la llanta a otro almacén y estado, y deja su fila en el kardex (siempre dentro de la transacción de la ruta)
    async function pasarLlanta(conn, req, llanta, { almacen, estado, mov, observacion }) {
        await conn.query(
            `UPDATE neumaticos_hoja_vida SET almacen_id = ?, estado_ciclo = ?, estado_operativo = ? WHERE id_neumatico = ?`,
            [almacen, estado.ciclo, estado.operativo, llanta.id_neumatico]);
        await registrarMovimiento(conn, {
            id_neumatico: llanta.id_neumatico, tipo: mov,
            origen: llanta.almacen_id == null ? null : Number(llanta.almacen_id), destino: almacen,
            fecha: ahoraLima(), usuario: usuarioDe(req), observacion,
        });
    }

    // Ruta de una sola llanta: permiso, bloqueo FOR UPDATE, comprobación de situación, cambio y kardex
    function rutaMovimiento(ruta, { permiso, desde, accion, hacia, mov, texto, validar }) {
        router.post(ruta, async (req, res) => {
            try {
                if (!tienePermiso(req, permiso, 'c')) throw aviso(403, `Sin permiso (${permiso}) para ${texto}`);
                const b = req.body || {};
                const codigo = mayus(b.codigo);
                if (!codigo) throw aviso(400, 'El código de la llanta es obligatorio');
                const observacion = txt(b.observacion) || null;
                await conTransaccion(pool(req), async (conn) => {
                    const llanta = await bloquearLlanta(conn, codigo);
                    exigirSituacion(llanta, desde, accion);
                    if (validar) validar(llanta);
                    await pasarLlanta(conn, req, llanta, { ...hacia, mov, observacion });
                });
                res.json({ ok: true, data: { codigo, almacen_id: hacia.almacen, estado: hacia.estado.ciclo } });
            } catch (err) {
                responder(res, err);
            }
        });
    }

    // ============================================================
    // 4. INSTALAR: llanta de almacén a una posición de una unidad
    // ============================================================
    router.post('/instalar', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_MOVER, 'c')) throw aviso(403, `Sin permiso (${PERMISO_MOVER}) para instalar llantas`);
            const b = req.body || {};
            const codigo = mayus(b.codigo);
            const placa = mayus(b.placa);
            const posicion = mayus(b.posicion);
            if (!codigo) throw aviso(400, 'El código de la llanta es obligatorio');
            if (!placa || !posicion) throw aviso(400, 'Placa y posición son obligatorias');
            const km = Math.trunc(numeroNoNegativo(b.km, 'Kilometraje', true));

            await conTransaccion(pool(req), async (conn) => {
                const llanta = await bloquearLlanta(conn, codigo);
                const almacenPrevio = llanta.almacen_id == null ? null : Number(llanta.almacen_id);
                // Solo las llantas en un almacén (no en reforma, descarte ni montadas) y de un almacén de uso
                if (llanta.estado_ciclo !== ESTADO.ALMACEN.ciclo || !ALMACENES_INSTALAR.includes(almacenPrevio)) {
                    throw aviso(409, 'La llanta no está disponible en un almacén (Nuevas 100, Reencauche 1142, Reparadas 1144 o Retén 1146)');
                }

                const [montada] = await conn.query(
                    'SELECT placa, posicion FROM neumaticos_instalaciones WHERE id_neumatico = ? AND fecha_out IS NULL FOR UPDATE',
                    [llanta.id_neumatico]);
                if (montada.length) throw aviso(409, `La llanta ya está montada en ${montada[0].placa} posición ${montada[0].posicion}`);

                const [ocupada] = await conn.query(
                    'SELECT id_neumatico FROM neumaticos_instalaciones WHERE placa = ? AND posicion = ? AND fecha_out IS NULL FOR UPDATE',
                    [placa, posicion]);
                if (ocupada.length) throw aviso(409, `La posición ${posicion} de ${placa} ya tiene una llanta montada (${ocupada[0].id_neumatico})`);

                // Una llanta despachada por almacén para otra placa no se instala aquí: hay que anular esa solicitud y pedirla de nuevo
                await asignaciones.validarInstalacion(conn, llanta.id_neumatico, placa);

                const fecha = hoyLima();
                await conn.query(
                    `INSERT INTO neumaticos_instalaciones (id_neumatico, placa, posicion, fecha_in, km_in, usuario)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [llanta.id_neumatico, placa, posicion, fecha, km, usuarioDe(req)]);
                await asignaciones.cerrarAlInstalar(conn, llanta.id_neumatico);

                // Montada: ya no está en almacén
                await conn.query(
                    `UPDATE neumaticos_hoja_vida
                     SET placa_actual = ?, posicion_actual = ?, fecha_instalacion = ?, almacen_id = NULL,
                         estado_ciclo = ?, estado_operativo = ?
                     WHERE id_neumatico = ?`,
                    [placa, posicion, fecha, ESTADO.MONTADA.ciclo, ESTADO.MONTADA.operativo, llanta.id_neumatico]);

                await registrarMovimiento(conn, {
                    id_neumatico: llanta.id_neumatico, tipo: MOV.INSTALACION, origen: almacenPrevio, destino: null,
                    placa, posicion, km, fecha: ahoraLima(), usuario: usuarioDe(req),
                });
            });

            res.json({ ok: true, data: { codigo, placa, posicion, km_in: km, estado: ESTADO.MONTADA.ciclo } });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 4b. ALTA DE LLANTAS DE UNIDAD NUEVA: llegan montadas con el vehículo (sin orden de compra).
    // Crea cada llanta ya instalada en su posición (costo 0), con su código de fuego, y deja ALTA + INSTALACION en el kardex.
    // ============================================================
    router.post('/alta-unidad-nueva', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_MOVER, 'c')) throw aviso(403, `Sin permiso (${PERMISO_MOVER}) para dar de alta llantas`);
            const b = req.body || {};
            const placa = mayus(b.placa);
            if (!placa) throw aviso(400, 'La placa es obligatoria');
            const km = Math.trunc(numeroNoNegativo(b.km, 'Kilometraje', true));
            const lista = Array.isArray(b.llantas) ? b.llantas : [];
            if (!lista.length) throw aviso(400, 'Indica al menos una llanta');
            if (lista.length > 30) throw aviso(400, 'Máximo 30 llantas por unidad');
            const generarCodigo = b.generar_codigo !== false;

            const llantas = lista.map((x, i) => {
                const posicion = mayus(x.posicion);
                const marca = txt(x.marca), modelo = txt(x.modelo), medida = txt(x.medida);
                if (!posicion) throw aviso(400, `Llanta ${i + 1}: falta la posición`);
                if (!marca || !medida) throw aviso(400, `Llanta ${i + 1} (posición ${posicion}): marca y medida son obligatorias`);
                const rem = Number(x.remanente);
                if (!Number.isFinite(rem) || rem < 0 || rem > 40) throw aviso(400, `Llanta ${i + 1} (posición ${posicion}): remanente no válido`);
                return { posicion, marca, modelo, medida, rem };
            });
            if (new Set(llantas.map(l => l.posicion)).size !== llantas.length) throw aviso(400, 'Hay posiciones repetidas');

            const resultado = await conTransaccion(pool(req), async (conn) => {
                const [pl] = await conn.query('SELECT placa FROM placas WHERE UPPER(TRIM(placa)) = ? LIMIT 1', [placa]);
                if (!pl.length) throw aviso(404, `La placa ${placa} no existe en la flota`);
                const fecha = hoyLima();
                const creadas = [];
                for (const l of llantas) {
                    const [ocupada] = await conn.query(
                        'SELECT id_neumatico FROM neumaticos_instalaciones WHERE placa = ? AND posicion = ? AND fecha_out IS NULL FOR UPDATE',
                        [placa, l.posicion]);
                    if (ocupada.length) {
                        // Llanta provisional (PROV-, creada por una inspección) sin código de fuego: es la misma llanta física;
                        // se completa con los datos reales y recibe su código, sin duplicarla.
                        const idOcupada = String(ocupada[0].id_neumatico);
                        const [hv] = await conn.query('SELECT codigo_llanta FROM neumaticos_hoja_vida WHERE id_neumatico = ? FOR UPDATE', [idOcupada]);
                        if (!idOcupada.startsWith('PROV-') || !hv.length || txt(hv[0].codigo_llanta)) {
                            throw aviso(409, `La posición ${l.posicion} de ${placa} ya tiene una llanta montada (${idOcupada})`);
                        }
                        const [up] = await conn.query(
                            `UPDATE neumaticos_hoja_vida SET marca = ?, modelo = ?, medida = ?, estado = 'NUEVA', remanente_inicial = ?, remanente_actual = ?, vida = 'R0', contador_reencauches = 0
                             WHERE id_neumatico = ?`,
                            [l.marca, l.modelo || '', l.medida, l.rem, l.rem, idOcupada]);
                        if (up.affectedRows !== 1) throw aviso(500, 'No se pudo completar la llanta provisional');
                        await registrarMovimiento(conn, { id_neumatico: idOcupada, tipo: MOV.ALTA, origen: null, destino: null, placa, posicion: l.posicion,
                            km, fecha: ahoraLima(), usuario: usuarioDe(req), observacion: 'Datos completados con la unidad nueva (era provisional)' });
                        creadas.push({ id_neumatico: idOcupada, posicion: l.posicion, codigo: null });
                        continue;
                    }
                    let id = `ALTA-${placa}-${l.posicion}`;
                    for (let k = 2; k < 50; k += 1) {
                        const [ya] = await conn.query('SELECT 1 FROM neumaticos_hoja_vida WHERE id_neumatico = ? LIMIT 1', [id]);
                        if (!ya.length) break;
                        id = `ALTA-${placa}-${l.posicion}-${k}`;
                    }
                    const [ins] = await conn.query(
                        `INSERT INTO neumaticos_hoja_vida
                         (id_neumatico, marca, modelo, medida, estado, remanente_inicial, remanente_actual, costo_compra,
                          km_acumulado, estado_ciclo, vida, contador_reencauches, costo_reencauches, almacen_id, estado_operativo,
                          placa_actual, posicion_actual, fecha_instalacion)
                         VALUES (?, ?, ?, ?, 'NUEVA', ?, ?, 0, 0, ?, 'R0', 0, 0, NULL, ?, ?, ?, ?)`,
                        [id, l.marca, l.modelo || '', l.medida, l.rem, l.rem, ESTADO.MONTADA.ciclo, ESTADO.MONTADA.operativo, placa, l.posicion, fecha]);
                    if (ins.affectedRows !== 1) throw aviso(500, 'No se pudo crear la llanta');
                    await conn.query(
                        `INSERT INTO neumaticos_instalaciones (id_neumatico, placa, posicion, fecha_in, km_in, usuario) VALUES (?, ?, ?, ?, ?, ?)`,
                        [id, placa, l.posicion, fecha, km, usuarioDe(req)]);
                    await registrarMovimiento(conn, { id_neumatico: id, tipo: MOV.ALTA, origen: null, destino: null, placa, posicion: l.posicion,
                        km, fecha: ahoraLima(), usuario: usuarioDe(req), observacion: 'Alta con unidad nueva' });
                    await registrarMovimiento(conn, { id_neumatico: id, tipo: MOV.INSTALACION, origen: null, destino: null, placa, posicion: l.posicion,
                        km, fecha: ahoraLima(), usuario: usuarioDe(req), observacion: 'Instalada de fábrica' });
                    creadas.push({ id_neumatico: id, posicion: l.posicion, codigo: null });
                }
                if (generarCodigo) {
                    const asignados = await asignarCodigosFuego(conn, creadas.map(c => c.id_neumatico), undefined, { permitirProvisional: true });
                    asignados.forEach((a, i) => { creadas[i].codigo = a.codigo; });
                }
                return creadas;
            });
            res.json({ ok: true, data: { placa, llantas: resultado } });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 5. RETIRAR: cierra la instalación, deja la posición libre y envía la llanta al Retén (almacén 1146).
    // destino: 'reten' (queda disponible), 'reforma' (enviar para reforma) o 'descarte' (esperando descarte).
    // Por compatibilidad, 'reencauche' equivale a 'reforma' y 'desecho' a 'descarte'.
    // ============================================================
    router.post('/retirar', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_MOVER, 'c')) throw aviso(403, `Sin permiso (${PERMISO_MOVER}) para retirar llantas`);
            const b = req.body || {};
            const codigo = mayus(b.codigo);
            const placa = mayus(b.placa);
            const posicion = mayus(b.posicion);
            const pedido = txt(b.destino);
            const destino = ALIAS_DESTINO[pedido] || pedido;
            const dest = DESTINO_RETIRO[destino];
            if (!codigo) throw aviso(400, 'El código de la llanta es obligatorio');
            if (!placa || !posicion) throw aviso(400, 'Placa y posición son obligatorias');
            if (!dest) throw aviso(400, "El destino debe ser 'reten', 'reforma' o 'descarte'");
            if (!tienePermiso(req, dest.permiso, 'c')) {
                throw aviso(403, `Sin permiso (${dest.permiso}) para retirar la llanta a ${dest.texto}`);
            }
            const km = Math.trunc(numeroNoNegativo(b.km, 'Kilometraje', true));
            const observacion = txt(b.observacion) || null;
            // A descarte se va con motivo (como desde Disponible): queda en el kardex y en la salida de la unidad
            if (destino === 'descarte' && (observacion || '').length < 5) throw aviso(400, 'Escribe el motivo del descarte (por ejemplo: banda rota, corte lateral)');

            const resultado = await conTransaccion(pool(req), async (conn) => {
                const llanta = await bloquearLlanta(conn, codigo);
                // A reforma solo van llantas que admiten otro reencauche (una en R3 va a descarte)
                if (destino === 'reforma') exigirReencauchable(llanta);

                const [abiertas] = await conn.query(
                    'SELECT * FROM neumaticos_instalaciones WHERE id_neumatico = ? AND fecha_out IS NULL FOR UPDATE',
                    [llanta.id_neumatico]);
                if (!abiertas.length) throw aviso(409, 'La llanta no está montada en ningún vehículo');
                const inst = abiertas[0];
                if (mayus(inst.placa) !== placa || mayus(inst.posicion) !== posicion) {
                    throw aviso(409, `La llanta está montada en ${inst.placa} posición ${inst.posicion}, no en ${placa} ${posicion}`);
                }

                const kmIn = Number(inst.km_in) || 0;
                if (km < kmIn) throw aviso(400, `El kilometraje (${km}) no puede ser menor al de la instalación (${kmIn})`);
                const recorrido = km - kmIn;
                const fecha = hoyLima();

                const motivo = (`Retiro a ${destino}` + (observacion ? `: ${observacion}` : '')).slice(0, 200);
                await conn.query(
                    'UPDATE neumaticos_instalaciones SET fecha_out = ?, km_out = ?, motivo_salida = ? WHERE id = ?',
                    [fecha, km, motivo, inst.id]);

                // Posición libre: sin placa ni posición actuales. La llanta pasa al Retén
                await conn.query(
                    `UPDATE neumaticos_hoja_vida
                     SET placa_actual = NULL, posicion_actual = NULL, almacen_id = ?,
                         estado_ciclo = ?, estado_operativo = ?, km_acumulado = COALESCE(km_acumulado, 0) + ?
                     WHERE id_neumatico = ?`,
                    [dest.almacen, dest.estado.ciclo, dest.estado.operativo, recorrido, llanta.id_neumatico]);

                await registrarMovimiento(conn, {
                    id_neumatico: llanta.id_neumatico, tipo: dest.mov,
                    origen: llanta.almacen_id == null ? null : Number(llanta.almacen_id),
                    destino: dest.almacen,
                    placa, posicion, km, fecha: ahoraLima(), usuario: usuarioDe(req), observacion,
                });

                return { recorrido };
            });

            res.json({
                ok: true,
                data: {
                    codigo, destino, almacen_id: dest.almacen, estado: dest.estado.ciclo,
                    km_recorridos: resultado.recorrido,
                },
            });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 5a. ROTAR: una llanta montada pasa a otra posición de la misma unidad. Si la posición de destino está ocupada,
    // las dos llantas se intercambian de lugar. Siguen montadas (se conserva el km y la fecha de montaje); queda en el kardex
    // y en neumaticos_rotaciones.
    // ============================================================
    router.post('/rotar', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_MOVER, 'c')) throw aviso(403, `Sin permiso (${PERMISO_MOVER}) para rotar llantas`);
            const b = req.body || {};
            const codigo = mayus(b.codigo);
            const placa = mayus(b.placa);
            const destino = mayus(b.posicion_destino);
            if (!codigo) throw aviso(400, 'El código de la llanta es obligatorio');
            if (!placa || !destino) throw aviso(400, 'Placa y posición de destino son obligatorias');
            // Las unidades sin GPS (carretas, semirremolques) rotan sin kilometraje
            const sinKm = b.km == null || b.km === '';
            const km = Math.trunc(numeroNoNegativo(b.km, 'Kilometraje', false));

            const resultado = await conTransaccion(pool(req), async (conn) => {
                const llanta = await bloquearLlanta(conn, codigo);
                const [abiertas] = await conn.query(
                    'SELECT * FROM neumaticos_instalaciones WHERE id_neumatico = ? AND fecha_out IS NULL FOR UPDATE',
                    [llanta.id_neumatico]);
                if (!abiertas.length) throw aviso(409, 'La llanta no está montada en ningún vehículo');
                const inst = abiertas[0];
                if (mayus(inst.placa) !== placa) throw aviso(409, `La llanta está montada en ${inst.placa}, no en ${placa}`);
                const origen = mayus(inst.posicion);
                if (origen === destino) throw aviso(400, 'La llanta ya está en esa posición');

                const [ocupantes] = await conn.query(
                    'SELECT * FROM neumaticos_instalaciones WHERE placa = ? AND posicion = ? AND fecha_out IS NULL FOR UPDATE',
                    [placa, destino]);
                const otra = ocupantes[0] || null;

                const piezas = [{ id: inst.id, id_neumatico: llanta.id_neumatico, km_in: Number(inst.km_in) || 0, de: origen, a: destino }];
                if (otra) piezas.push({ id: otra.id, id_neumatico: otra.id_neumatico, km_in: Number(otra.km_in) || 0, de: destino, a: origen });
                for (const p of piezas) {
                    if (!sinKm && km < p.km_in) throw aviso(400, `El kilometraje (${km}) no puede ser menor al de montaje de la llanta ${p.id_neumatico} (${p.km_in})`);
                }

                const fecha = hoyLima();
                for (const p of piezas) {
                    const [u1] = await conn.query('UPDATE neumaticos_instalaciones SET posicion = ? WHERE id = ?', [p.a, p.id]);
                    if (u1.affectedRows !== 1) throw aviso(500, 'No se pudo cambiar la posición de la llanta');
                    const [u2] = await conn.query('UPDATE neumaticos_hoja_vida SET posicion_actual = ? WHERE id_neumatico = ?', [p.a, p.id_neumatico]);
                    if (u2.affectedRows !== 1) throw aviso(500, 'No se pudo actualizar la hoja de vida de la llanta');
                    await registrarMovimiento(conn, {
                        id_neumatico: p.id_neumatico, tipo: MOV.ROTACION, origen: null, destino: null, placa, posicion: p.a,
                        km, fecha: ahoraLima(), usuario: usuarioDe(req), observacion: `Rotación de ${p.de} a ${p.a}`,
                    });
                    await conn.query(
                        `INSERT INTO neumaticos_rotaciones (placa, fecha, km_actual, posicion_origen, posicion_destino, id_neumatico, motivo, tecnico)
                         VALUES (?, ?, ?, ?, ?, ?, 'Rotación', ?)`,
                        [placa, fecha, km, p.de, p.a, p.id_neumatico, usuarioDe(req) || '']);
                }
                return piezas.map(p => ({ id_neumatico: p.id_neumatico, de: p.de, a: p.a }));
            });
            res.json({ ok: true, data: { placa, rotadas: resultado } });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 5b. MOVIMIENTOS ENTRE ALMACENES (sin unidad): cada uno con transacción, FOR UPDATE, fila en el kardex y su permiso
    // ============================================================
    // disponible → Retén, para reforma
    rutaMovimiento('/marcar-reforma', {
        permiso: PERMISO_REENCAUCHE, desde: ['disponible'], accion: 'marcar para reforma', texto: 'marcar llantas para reforma',
        hacia: { almacen: ALMACEN.RETEN, estado: ESTADO.EN_REENCAUCHE }, mov: MOV.MARCAR_REFORMA,
        validar: exigirReencauchable,
    });
    // disponible → Retén, esperando descarte
    rutaMovimiento('/marcar-descarte', {
        permiso: PERMISO_BAJA, desde: ['disponible'], accion: 'marcar para descarte', texto: 'marcar llantas para descarte',
        hacia: { almacen: ALMACEN.RETEN, estado: ESTADO.DESECHO }, mov: MOV.MARCAR_DESCARTE,
    });
    // enviar_reforma o esperando_descarte → de nuevo disponible en el Retén
    rutaMovimiento('/devolver-reten', {
        permiso: PERMISO_MOVER, desde: ['enviar_reforma', 'esperando_descarte'], accion: 'devolver al Retén', texto: 'devolver llantas al Retén',
        hacia: { almacen: ALMACEN.RETEN, estado: ESTADO.ALMACEN }, mov: MOV.DEVOLVER_RETEN,
    });
    // Corrección de un envío equivocado (solo administradores, con motivo): la llanta vuelve a disponible en el Retén
    // y el motivo queda en su kardex. Solo mientras siga en el Retén (aún no despachada a la reformadora ni desactivada).
    router.post('/corregir-envio', async (req, res) => {
        try {
            if (!tienePermiso(req, '__solo_administradores__', 'c')) throw aviso(403, 'Solo un administrador puede corregir un envío');
            const b = req.body || {};
            const codigo = mayus(b.codigo);
            const motivo = txt(b.motivo);
            if (!codigo) throw aviso(400, 'El código de la llanta es obligatorio');
            if (motivo.length < 8) throw aviso(400, 'Escribe el motivo de la corrección (mínimo 8 letras)');
            await conTransaccion(pool(req), async (conn) => {
                const llanta = await bloquearLlanta(conn, codigo);
                exigirSituacion(llanta, ['enviar_reforma', 'esperando_descarte'], 'corregir su envío');
                await pasarLlanta(conn, req, llanta, { almacen: ALMACEN.RETEN, estado: ESTADO.ALMACEN, mov: MOV.DEVOLVER_RETEN, observacion: `Corrección de envío: ${motivo}`.slice(0, 250) });
            });
            res.json({ ok: true, data: { codigo, almacen_id: ALMACEN.RETEN, estado: ESTADO.ALMACEN.ciclo } });
        } catch (err) {
            responder(res, err);
        }
    });

    // esperando_descarte → Scrap (desactivada de forma definitiva)
    rutaMovimiento('/desactivar', {
        permiso: PERMISO_BAJA, desde: ['esperando_descarte'], accion: 'desactivar', texto: 'desactivar llantas',
        hacia: { almacen: ALMACEN.SCRAP, estado: ESTADO.DESECHO }, mov: MOV.DESACTIVACION,
    });

    // Órdenes de servicio de reencauche abiertas (con llantas pendientes de despacho o ya en la reformadora), para la pantalla de despacho
    // GRE para la guía del despacho a la reformadora (tabla gre_guias de Operaciones, solo lectura).
    // ?ruc= y ?nombre= de la reformadora: sus guías van primero (como destinataria o remitente); ?numero= busca una exacta.
    // Así la guía escrita en el despacho queda enlazada con su GRE registrada (emitida o recibida).
    router.get('/guias-gre', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const ruc = txt(req.query.ruc).replace(/\D/g, '').slice(0, 11);
            const nombre = txt(req.query.nombre).toUpperCase().replace(/\s+/g, ' ').slice(0, 120);
            const numero = txt(req.query.numero).toUpperCase().replace(/\s+/g, '').slice(0, 30);
            const cols = `id, origen, tipo, numero_completo, DATE_FORMAT(fecha_emision, '%Y-%m-%d') AS fecha,
                          remitente_ruc, remitente_nombre, destinatario_doc, destinatario_nombre, estado, apisunat_status`;
            let filas = [];
            try {
                if (numero) {
                    [filas] = await pool(req).query(
                        `SELECT ${cols} FROM gre_guias WHERE UPPER(REPLACE(numero_completo, ' ', '')) = ? ORDER BY id DESC LIMIT 1`, [numero]);
                } else {
                    const donde = []; const params = [];
                    if (ruc) { donde.push('destinatario_doc = ? OR remitente_ruc = ?'); params.push(ruc, ruc); }
                    if (nombre) { donde.push('UPPER(destinatario_nombre) = ? OR UPPER(remitente_nombre) = ?'); params.push(nombre, nombre); }
                    if (!donde.length) return res.json({ ok: true, data: [] });
                    [filas] = await pool(req).query(
                        `SELECT ${cols} FROM gre_guias WHERE (${donde.join(' OR ')}) AND fecha_emision >= DATE_SUB(CURDATE(), INTERVAL 180 DAY)
                         ORDER BY fecha_emision DESC, id DESC LIMIT 8`, params);
                }
            } catch (err) {
                if (!sinTabla(err)) throw err;
            }
            res.json({ ok: true, data: filas });
        } catch (err) {
            responder(res, err);
        }
    });

    // Reformadoras conocidas: los proveedores que ya evaluaron llantas o tienen órdenes de reencauche (por nombre e id).
    // La pantalla las ofrece primero; el resto de proveedores queda detrás de «Ver todos los proveedores».
    router.get('/reformadoras', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const p = pool(req);
            const nombres = new Map();
            const sumar = (id, nombre, n) => {
                const clave = String(nombre || '').trim().toUpperCase();
                if (!clave) return;
                const ya = nombres.get(clave) || { proveedor_id: null, nombre: String(nombre).trim(), usos: 0 };
                if (id != null && ya.proveedor_id == null) ya.proveedor_id = String(id);
                ya.usos += Number(n) || 0;
                nombres.set(clave, ya);
            };
            try {
                const [ev] = await p.query('SELECT proveedor_id, proveedor_nombre, COUNT(*) AS n FROM neumaticos_reencauche_eval GROUP BY proveedor_id, proveedor_nombre');
                ev.forEach(f => sumar(f.proveedor_id, f.proveedor_nombre, f.n));
            } catch (err) { if (!sinTabla(err)) throw err; }
            try {
                // En dos consultas: las dos tablas pueden tener distinta intercalación (collation) en su id
                const [ids] = await p.query('SELECT DISTINCT oc_id FROM neumaticos_reencauche_oc');
                if (ids.length) {
                    const [oc] = await p.query(
                        'SELECT proveedor_id, proveedor_nombre, COUNT(*) AS n FROM entradas_inv WHERE id IN (?) GROUP BY proveedor_id, proveedor_nombre',
                        [ids.map(f => f.oc_id)]);
                    oc.forEach(f => sumar(f.proveedor_id, f.proveedor_nombre, f.n));
                }
            } catch (err) { if (!sinTabla(err)) throw err; }
            res.json({ ok: true, data: [...nombres.values()].sort((a, b) => b.usos - a.usos) });
        } catch (err) {
            responder(res, err);
        }
    });

    router.get('/ordenes-reencauche', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const p = pool(req);
            let filas = [];
            try {
                [filas] = await p.query("SELECT oc_id, estado, COUNT(*) AS n FROM neumaticos_reencauche_oc WHERE estado IN ('pendiente', 'en_reformadora') GROUP BY oc_id, estado");
            } catch (err) {
                if (!sinTabla(err)) throw err;
            }
            const ids = [...new Set(filas.map(f => f.oc_id))];
            const ordenes = new Map();
            if (ids.length) {
                const [e] = await p.query('SELECT id, proveedor_nombre, estado FROM entradas_inv WHERE id IN (?)', [ids]);
                e.forEach(x => ordenes.set(x.id, x));
            }
            const cuenta = (id, estado) => Number((filas.find(f => f.oc_id === id && f.estado === estado) || {}).n || 0);
            const data = ids.map(id => {
                const o = ordenes.get(id) || {};
                return {
                    oc_id: id, proveedor: o.proveedor_nombre || '', estado_oc: o.estado || '',
                    aprobada: /^(aprobad|autorizad|procesad|pagad)/i.test(txt(o.estado)),
                    pendientes: cuenta(id, 'pendiente'), en_reformadora: cuenta(id, 'en_reformadora'),
                };
            }).sort((x, y) => String(y.oc_id).localeCompare(String(x.oc_id)));
            res.json({ ok: true, data });
        } catch (err) {
            responder(res, err);
        }
    });

    // Despacho a la reformadora: exige una orden de servicio de reencauche aprobada que contenga las llantas (en "pendiente")
    // y guarda la guía. Sin `codigos` se despachan todas las pendientes de la orden. Todo o nada.
    router.post('/despachar-reformadora', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_REENCAUCHE, 'c')) throw aviso(403, `Sin permiso (${PERMISO_REENCAUCHE}) para despachar llantas a la reformadora`);
            const b = req.body || {};
            const ocId = txt(b.oc_id);
            if (!ocId) throw aviso(400, 'Indica la orden de servicio de reencauche');
            const guia = txt(b.guia);
            if (!guia) throw aviso(400, 'La guía de despacho es obligatoria');
            const pedidos = Array.isArray(b.codigos) ? [...new Set(b.codigos.map(mayus).filter(Boolean))] : [];
            if (pedidos.length > 200) throw aviso(400, 'Se pueden despachar hasta 200 llantas por guía');
            const extra = txt(b.observacion);
            const observacion = `Orden ${ocId}. Guía: ${guia}${extra ? `. ${extra}` : ''}`;

            const despachadas = await conTransaccion(pool(req), async (conn) => {
                const [ent] = await conn.query('SELECT estado FROM entradas_inv WHERE id = ? LIMIT 1', [ocId]);
                if (!ent.length) throw aviso(404, `La orden ${ocId} no existe`);
                if (!/^(aprobad|autorizad|procesad|pagad)/i.test(txt(ent[0].estado))) {
                    throw aviso(409, `La orden ${ocId} está "${ent[0].estado}": debe estar aprobada para despachar las llantas`);
                }
                let filas;
                try {
                    [filas] = await conn.query("SELECT * FROM neumaticos_reencauche_oc WHERE oc_id = ? AND estado = 'pendiente' ORDER BY id_neumatico FOR UPDATE", [ocId]);
                } catch (err) {
                    if (sinTabla(err)) throw aviso(503, 'Falta aplicar la migración 14 (neumaticos_reencauche_oc)');
                    throw err;
                }
                if (!filas.length) throw aviso(409, `La orden ${ocId} no tiene llantas pendientes de despacho`);
                const porLlanta = new Map(filas.map(f => [f.id_neumatico, f]));
                const ids = pedidos.length ? [] : [...porLlanta.keys()];
                // Con códigos: cada uno debe pertenecer a la orden (pendiente)
                for (const codigo of pedidos) {
                    const l = await bloquearLlanta(conn, codigo);
                    if (!porLlanta.has(l.id_neumatico)) throw aviso(409, `La llanta ${codigo} no está pendiente de despacho en la orden ${ocId}`);
                    ids.push(l.id_neumatico);
                }
                ids.sort();
                for (const id of ids) {
                    const llanta = await bloquearLlanta(conn, id);
                    exigirSituacion(llanta, ['enviar_reforma'], 'despachar a la reformadora');
                    // Sale del Retén: ya no tiene almacén hasta que regrese
                    await pasarLlanta(conn, req, llanta, { almacen: null, estado: ESTADO.EN_REENCAUCHE, mov: MOV.DESPACHO_REFORMADORA, observacion });
                    await conn.query(
                        "UPDATE neumaticos_reencauche_oc SET estado = 'en_reformadora', guia = ?, despachado_en = ? WHERE id = ?",
                        [guia, ahoraLima(), porLlanta.get(id).id]);
                }
                return ids.length;
            });
            res.json({ ok: true, data: { oc_id: ocId, guia, despachadas } });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 5b. EVALUACIÓN DE REENCAUCHE (antes de la orden)
    // La reformadora revisa la carcasa y solo cotiza las que sirven: las llantas salen del Retén con guía y sin orden,
    // vuelven con su resultado (apta / no apta) y la orden de compra se genera solo por las aptas
    // (POST /almacen/entradas/generar-oc-reencauche las acepta y las deja directo «en la reformadora»).
    // Tabla neumaticos_reencauche_eval (migración 64): en_evaluacion → apta | no_apta → en_orden.
    // ============================================================

    // Evaluación abierta de una llanta (en_evaluacion o apta), o null. Sin la migración 64 no hay evaluaciones.
    async function evaluacionAbierta(conn, idNeumatico, bloquear = false) {
        try {
            const [f] = await conn.query(
                `SELECT * FROM neumaticos_reencauche_eval WHERE id_neumatico = ? AND estado IN ('en_evaluacion', 'apta') LIMIT 1${bloquear ? ' FOR UPDATE' : ''}`, [idNeumatico]);
            return f[0] || null;
        } catch (err) {
            if (sinTabla(err)) return null;
            throw err;
        }
    }

    // POST /neumaticos/despachar-evaluacion { codigos, proveedor_id?, proveedor_nombre, guia, observacion? }. Todo o nada.
    router.post('/despachar-evaluacion', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_REENCAUCHE, 'c')) throw aviso(403, `Sin permiso (${PERMISO_REENCAUCHE}) para despachar llantas a evaluación`);
            const b = req.body || {};
            const codigos = Array.isArray(b.codigos) ? [...new Set(b.codigos.map(mayus).filter(Boolean))].sort() : [];
            if (!codigos.length) throw aviso(400, 'Elige al menos una llanta');
            if (codigos.length > 200) throw aviso(400, 'Se pueden despachar hasta 200 llantas por guía');
            const proveedor = txt(b.proveedor_nombre).slice(0, 200);
            if (!proveedor) throw aviso(400, 'Elige la reformadora');
            const guia = txt(b.guia).slice(0, 100);
            if (!guia) throw aviso(400, 'La guía de remisión es obligatoria');
            const proveedorId = b.proveedor_id == null || b.proveedor_id === '' ? null : String(b.proveedor_id).slice(0, 50);
            const extra = txt(b.observacion);
            const observacion = `Reformadora: ${proveedor}. Guía: ${guia}${extra ? `. ${extra}` : ''}`;

            const n = await conTransaccion(pool(req), async (conn) => {
                for (const codigo of codigos) {
                    const llanta = await bloquearLlanta(conn, codigo);
                    exigirSituacion(llanta, ['enviar_reforma'], 'despachar a evaluación');
                    exigirReencauchable(llanta);
                    let enOrden = [];
                    try {
                        [enOrden] = await conn.query("SELECT oc_id FROM neumaticos_reencauche_oc WHERE id_neumatico = ? AND estado IN ('pendiente', 'en_reformadora') LIMIT 1", [llanta.id_neumatico]);
                    } catch (err) { if (!sinTabla(err)) throw err; }
                    if (enOrden.length) throw aviso(409, `La llanta ${codigo} ya está en la orden ${enOrden[0].oc_id}: despáchala con esa orden`);
                    // Sale del Retén: ya no tiene almacén hasta que regrese (igual que el despacho con orden)
                    await pasarLlanta(conn, req, llanta, { almacen: null, estado: ESTADO.EN_REENCAUCHE, mov: MOV.DESPACHO_EVALUACION, observacion });
                    try {
                        await conn.query(
                            `INSERT INTO neumaticos_reencauche_eval (id_neumatico, proveedor_id, proveedor_nombre, guia, estado, usuario, despachado_en)
                             VALUES (?, ?, ?, ?, 'en_evaluacion', ?, ?)`,
                            [llanta.id_neumatico, proveedorId, proveedor, guia, usuarioDe(req), ahoraLima()]);
                    } catch (err) {
                        if (sinTabla(err)) throw aviso(503, 'Falta aplicar la migración 64 (neumaticos_reencauche_eval)');
                        if (err.code === 'ER_DUP_ENTRY') throw aviso(409, `La llanta ${codigo} ya está en evaluación`);
                        throw err;
                    }
                }
                return codigos.length;
            });
            res.json({ ok: true, data: { despachadas: n, guia, proveedor } });
        } catch (err) {
            responder(res, err);
        }
    });

    // POST /neumaticos/resultado-evaluacion { resultados: [{ codigo, resultado: 'apta' | 'no_apta', motivo? }] }. Todo o nada.
    //   apta: sigue en la reformadora esperando su orden.  no_apta: vuelve al Retén esperando descarte (motivo obligatorio).
    router.post('/resultado-evaluacion', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_REENCAUCHE, 'c')) throw aviso(403, `Sin permiso (${PERMISO_REENCAUCHE}) para registrar la evaluación`);
            const lista = Array.isArray((req.body || {}).resultados) ? req.body.resultados : [];
            if (!lista.length) throw aviso(400, 'Indica el resultado de al menos una llanta');
            if (lista.length > 200) throw aviso(400, 'Hasta 200 llantas por registro');
            const items = lista.map(x => ({ codigo: mayus(x && x.codigo), resultado: txt(x && x.resultado), motivo: txt(x && x.motivo).slice(0, 200) }));
            for (const it of items) {
                if (!it.codigo) throw aviso(400, 'Falta el código de una llanta');
                if (it.resultado !== 'apta' && it.resultado !== 'no_apta') throw aviso(400, `Resultado no válido para ${it.codigo}: debe ser apta o no apta`);
                if (it.resultado === 'no_apta' && it.motivo.length < 3) throw aviso(400, `Escribe el motivo por el que ${it.codigo} no es apta`);
            }
            if (new Set(items.map(i => i.codigo)).size !== items.length) throw aviso(400, 'Hay llantas repetidas');
            items.sort((a, b2) => a.codigo.localeCompare(b2.codigo));

            const conteo = await conTransaccion(pool(req), async (conn) => {
                const c = { aptas: 0, no_aptas: 0 };
                const cuando = ahoraLima();
                for (const it of items) {
                    const llanta = await bloquearLlanta(conn, it.codigo);
                    const ev = await evaluacionAbierta(conn, llanta.id_neumatico, true);
                    if (!ev || ev.estado !== 'en_evaluacion') throw aviso(409, `La llanta ${it.codigo} no está en evaluación`);
                    if (it.resultado === 'apta') {
                        await registrarMovimiento(conn, {
                            id_neumatico: llanta.id_neumatico, tipo: MOV.EVALUACION_APTA, origen: null, destino: null, fecha: cuando, usuario: usuarioDe(req),
                            observacion: `Reformadora: ${ev.proveedor_nombre}. Guía: ${ev.guia}${it.motivo ? `. ${it.motivo}` : ''}. Espera su orden de reencauche`,
                        });
                        c.aptas += 1;
                    } else {
                        // Igual que un reencauche rechazado: al Retén, esperando descarte, sin subir la vida ni sumar costo
                        await aplicarRetornoReencauche(conn, llanta, { resultado: 'rechazada', proveedor: ev.proveedor_nombre, motivo: `No apta en la evaluación. ${it.motivo}`, usuario: usuarioDe(req), fecha: cuando });
                        c.no_aptas += 1;
                    }
                    await conn.query('UPDATE neumaticos_reencauche_eval SET estado = ?, motivo = ?, evaluado_por = ?, evaluado_en = ? WHERE id = ?',
                        [it.resultado, it.motivo || null, usuarioDe(req), cuando, ev.id]);
                }
                return c;
            });
            res.json({ ok: true, data: conteo });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 6. RETORNO MANUAL DE REENCAUCHE (llantas enviar_reforma o en_reformadora que NO están en una orden de servicio).
    // Las llantas de una orden se resuelven al recepcionar la orden (Almacén > Recepción de compras).
    //   resultado 'aprobada' (por defecto): sube la vida, suma el costo y la llanta queda en 1142, en_almacen.
    //   resultado 'rechazada': no sube la vida ni suma costo; queda en el Retén (1146) esperando descarte.
    // ============================================================
    router.post('/retorno-reencauche', async (req, res) => {
        try {
            if (!tienePermiso(req, 'neumaticos.reencauche', 'c')) throw aviso(403, 'Sin permiso (neumaticos.reencauche) para registrar el retorno de reencauche');
            const b = req.body || {};
            const codigo = mayus(b.codigo);
            if (!codigo) throw aviso(400, 'El código de la llanta es obligatorio');
            const resultado = txt(b.resultado) || 'aprobada';
            if (resultado !== 'aprobada' && resultado !== 'rechazada') throw aviso(400, "El resultado debe ser 'aprobada' o 'rechazada'");
            const proveedor = txt(b.proveedor) || null;
            const motivo = txt(b.observacion) || null;
            const costo = numeroNoNegativo(b.costo_servicio, 'Costo del servicio');
            const disenio = txt(b.disenio) || null;
            const remanente = (b.remanente == null || b.remanente === '')
                ? null
                : numeroNoNegativo(b.remanente, 'Remanente');

            const nueva = await conTransaccion(pool(req), async (conn) => {
                const llanta = await bloquearLlanta(conn, codigo);
                exigirSituacion(llanta, ['en_reformadora', 'enviar_reforma'], 'registrar su retorno de reencauche');
                let enOrden = [];
                try {
                    [enOrden] = await conn.query(
                        "SELECT oc_id FROM neumaticos_reencauche_oc WHERE id_neumatico = ? AND estado IN ('pendiente', 'en_reformadora') LIMIT 1", [llanta.id_neumatico]);
                } catch (err) {
                    if (!sinTabla(err)) throw err;
                }
                if (await evaluacionAbierta(conn, llanta.id_neumatico)) {
                    throw aviso(409, 'La llanta está en evaluación en la reformadora: registra su resultado (apta o no apta) en Neumáticos › En evaluación');
                }
                if (enOrden.length) {
                    throw aviso(409, `La llanta está en la orden ${enOrden[0].oc_id}: su retorno se registra al recepcionar esa orden (Almacén > Recepción de compras)`);
                }
                return aplicarRetornoReencauche(conn, llanta, { resultado, costo, proveedor, disenio, remanente, motivo, usuario: usuarioDe(req), fecha: ahoraLima() });
            });

            if (nueva.rechazada) {
                return res.json({ ok: true, data: { codigo, resultado, almacen_id: ALMACEN.RETEN, estado: ESTADO.DESECHO.ciclo } });
            }
            res.json({
                ok: true,
                data: {
                    codigo, resultado, vida: nueva.vida, reencauches: nueva.contador,
                    costo_reencauches: nueva.costoTotal, almacen_id: ALMACEN.REENCAUCHE,
                    estado: ESTADO.ALMACEN.ciclo,
                },
            });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 7. REPORTE PARA EXCEL: mismas filas que la lista; la fecha de instalación sale como AAAA-MM-DD
    // ============================================================
    router.get('/reporte-ciclo', async (req, res) => {
        try {
            const [filas] = await pool(req).query(`${SQL_LLANTAS} ORDER BY codigo`);
            res.json({ ok: true, data: filas.map(filaLlanta) });
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 8. TABLERO DE LA UNIDAD, LÍNEA DE TIEMPO Y MAPA IMPRIMIBLE (solo lectura)
    // ============================================================

    // Último odómetro GPS de la unidad (km_snapshots); null si no hay lectura
    async function kmActualPlaca(p, placa) {
        const norma = placa.replace(/[-\s]/g, '').toUpperCase();
        const [filas] = await p.query(
            `SELECT km_gps FROM km_snapshots
             WHERE UPPER(REPLACE(REPLACE(placa, '-', ''), ' ', '')) = ? AND km_gps > 0
             ORDER BY fecha DESC LIMIT 1`,
            [norma]);
        return filas.length ? Number(filas[0].km_gps) : null;
    }

    // Último km conocido de la unidad, para avisar de un km tecleado fuera de rango: el del GPS (km_snapshots)
    // y el del último movimiento de llantas en la placa; manda el más reciente (a igual fecha, el mayor)
    async function kmReferenciaPlaca(p, placa) {
        const norma = placa.replace(/[-\s]/g, '').toUpperCase();
        const [gps] = await p.query(
            `SELECT km_gps AS km, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha FROM km_snapshots
             WHERE UPPER(REPLACE(REPLACE(placa, '-', ''), ' ', '')) = ? AND km_gps > 0
             ORDER BY fecha DESC LIMIT 1`, [norma]).catch(() => [[]]);
        const [mov] = await p.query(
            `SELECT km, DATE_FORMAT(fecha, '%Y-%m-%d') AS fecha FROM neumaticos_movimientos
             WHERE UPPER(TRIM(placa)) = ? AND km > 0 ORDER BY fecha DESC, id DESC LIMIT 1`, [placa]).catch(() => [[]]);
        const opciones = [
            gps && gps[0] ? { km: Number(gps[0].km), fecha: gps[0].fecha, fuente: 'gps' } : null,
            mov && mov[0] ? { km: Number(mov[0].km), fecha: mov[0].fecha, fuente: 'movimiento' } : null,
        ].filter(o => o && o.km > 0 && o.fecha);
        if (!opciones.length) return null;
        opciones.sort((x, y) => (y.fecha.localeCompare(x.fecha)) || (y.km - x.km));
        return opciones[0];
    }

    // Una fila de inspección como medición: r1, r2 y r3 son las tres franjas de la banda (r2 = surco central)
    function medicionDe(f) {
        const num = v => (v == null ? null : Number(v));
        // El remanente que manda es el MENOR de las tres medidas (la franja más gastada), no el promedio
        const medidas = [f.r1, f.r2, f.r3].map(num).filter(v => v != null && Number.isFinite(v) && v > 0);
        return {
            remanente: medidas.length ? Math.min(...medidas) : num(f.remanente_promedio),
            surco_central: num(f.r2),
            r1: num(f.r1),
            r2: num(f.r2),
            r3: num(f.r3),
            fecha: f.fecha || null,
        };
    }

    // Última medición por llanta y por llanta+posición (la primera fila de cada clave es la más reciente)
    async function ultimasMediciones(p, ids) {
        const porLlanta = new Map();
        const porLlantaPos = new Map();
        if (!ids.length) return { porLlanta, porLlantaPos };
        const [filas] = await p.query(
            `SELECT d.id_neumatico, d.posicion, d.r1, d.r2, d.r3, d.remanente_promedio
             FROM neumaticos_inspecciones_det d
             INNER JOIN neumaticos_inspecciones i ON d.id_inspeccion COLLATE utf8mb4_general_ci = i.id_inspeccion COLLATE utf8mb4_general_ci
             WHERE d.id_neumatico IN (?)
             ORDER BY i.fecha_inspeccion DESC, i.created_at DESC, d.id DESC`,
            [ids]);
        for (const f of filas) {
            const medicion = medicionDe(f);
            if (!porLlanta.has(f.id_neumatico)) porLlanta.set(f.id_neumatico, medicion);
            const clave = `${f.id_neumatico}|${f.posicion}`;
            if (!porLlantaPos.has(clave)) porLlantaPos.set(clave, medicion);
        }
        return { porLlanta, porLlantaPos };
    }


    // Vida en número (R0 = 0 ... R3 = 3); null si no es una vida conocida
    function vidaNumero(vida) {
        const i = VIDAS.indexOf(String(vida || '').toUpperCase());
        return i < 0 ? null : i;
    }

    // Km recorridos por la llanta en la unidad: km actual de la placa menos el km de montaje
    function kmRecorridos(kmActual, kmMontaje) {
        if (kmActual == null || kmMontaje == null) return null;
        return kmActual >= kmMontaje ? kmActual - kmMontaje : null;
    }

    // Arma el tablero de una placa. Devuelve el contrato TableroPlaca y el detalle del croquis (con surco central).
    // soloAsignadas: «Disponible para uso» muestra solo las llantas que almacén despachó para esta placa (por OT)
    async function cargarTablero(p, placa, { soloAsignadas = false } = {}) {
        const [montadas] = await p.query(
            `SELECT i.placa, i.posicion, i.km_in, DATE_FORMAT(i.fecha_in, '%Y-%m-%d') AS fecha_in,
                    h.id_neumatico, COALESCE(h.codigo_llanta, h.id_neumatico) AS codigo,
                    h.marca, h.modelo, h.medida, h.vida
             FROM neumaticos_instalaciones i
             INNER JOIN neumaticos_hoja_vida h ON h.id_neumatico = i.id_neumatico
             WHERE i.fecha_out IS NULL AND UPPER(TRIM(i.placa)) = ?
             ORDER BY CAST(i.posicion AS UNSIGNED), i.posicion`,
            [placa]);

        const [enStock] = await p.query(
            `SELECT h.id_neumatico, COALESCE(h.codigo_llanta, h.id_neumatico) AS codigo, h.codigo_llanta AS codigo_fuego,
                    h.marca, h.modelo, h.medida, h.vida, h.estado_ciclo, h.almacen_id, h.remanente_actual, h.remanente_inicial
             FROM neumaticos_hoja_vida h
             WHERE h.estado_ciclo IN ('en_almacen', 'en_reencauche', 'desechado')
             ORDER BY codigo`);

        // Reforma y descarte del tablero: solo las llantas que SALIERON de esta unidad (su último retiro fue de esta placa).
        // Las que están en el Retén por otro motivo (p. ej. rechazo de reencauche) no pertenecen a la unidad y no se listan aquí.
        const [retirosDeLaUnidad] = await p.query(
            `SELECT m.id_neumatico FROM neumaticos_movimientos m
             WHERE m.tipo IN ('RETIRO_REENCAUCHE', 'RETIRO_DESECHO') AND UPPER(TRIM(m.placa)) = ?
               AND m.id = (SELECT MAX(m2.id) FROM neumaticos_movimientos m2
                           WHERE m2.id_neumatico = m.id_neumatico AND m2.tipo IN ('RETIRO_REENCAUCHE', 'RETIRO_DESECHO'))`,
            [placa]);
        const salioDeLaUnidad = new Set(retirosDeLaUnidad.map(x => x.id_neumatico));

        const [configRows] = await p.query(
            'SELECT configuracion, tipo, motora FROM placas WHERE UPPER(TRIM(placa)) = ? LIMIT 1',
            [placa]);
        const configuracion = configRows.length ? (txt(configRows[0].configuracion) || null) : null;
        // Con GPS: tracto, camión y Thermo King. Las carretas y semirremolques (no motoras) no tienen GPS ni odómetro.
        const tipoUnidad = configRows.length ? txt(configRows[0].tipo) : '';
        const motoraUnidad = configRows.length ? txt(configRows[0].motora) : '';
        const esThermo = /thermo/i.test(tipoUnidad);
        // Psi con que se deja la llanta por defecto: 110 en tracto y camión, 100 en el resto (semirremolque, carreta, etc.)
        const psiDefecto = /tracto|cami/i.test(tipoUnidad) ? 110 : 100;
        const conGps = esThermo || !(/carreta|semi|remolque/i.test(tipoUnidad) || /^no/i.test(motoraUnidad));

        // Última inspección de la placa: define las llantas de la unidad y sus mediciones (ver services/neumaticos_unidad.js)
        const [ultimas] = await p.query(
            `SELECT i.id_inspeccion, DATE_FORMAT(i.fecha_inspeccion, '%Y-%m-%d') AS fecha
             FROM neumaticos_inspecciones i
             WHERE UPPER(TRIM(i.placa)) = ?
             ORDER BY i.fecha_inspeccion DESC, i.created_at DESC
             LIMIT 1`,
            [placa]);
        const fechaInspeccion = ultimas.length ? ultimas[0].fecha : null;
        let detalleInspeccion = [];
        if (ultimas.length) {
            [detalleInspeccion] = await p.query(
                `SELECT d.posicion, d.id_neumatico, d.marca, d.modelo, d.medida, d.r1, d.r2, d.r3, d.remanente_promedio
                 FROM neumaticos_inspecciones_det d
                 WHERE d.id_inspeccion = ?`,
                [ultimas[0].id_inspeccion]);
        }
        const idsInspeccion = detalleInspeccion.map(d => d.id_neumatico).filter(Boolean);
        const hojasInspeccion = new Map();
        if (idsInspeccion.length) {
            const [hojas] = await p.query(
                `SELECT h.id_neumatico, COALESCE(h.codigo_llanta, h.id_neumatico) AS codigo, h.marca, h.modelo, h.medida, h.vida, h.estado_ciclo
                 FROM neumaticos_hoja_vida h WHERE h.id_neumatico IN (?)`,
                [idsInspeccion]);
            for (const h of hojas) hojasInspeccion.set(h.id_neumatico, h);
        }

        const ids = [...new Set([...montadas, ...enStock].map(f => f.id_neumatico).concat(idsInspeccion))];
        const { porLlanta, porLlantaPos } = await ultimasMediciones(p, ids);
        const kmActual = montadas.length ? await kmActualPlaca(p, placa) : null;

        // Una llanta de la inspección que ya no está en la unidad (salió a reforma, descarte o almacén) deja su posición vacía:
        // sin esto el croquis la seguía dibujando aunque ya estuviera en la lista de reforma o de descarte.
        // También cuenta un retiro de esa posición hecho desde la fecha de la inspección (la inspección puede no ligar la llanta con su hoja).
        const idsMontados = new Set(montadas.map(m => m.id_neumatico));
        const posOcupadas = new Set(montadas.map(m => normalizarPosicion(m.posicion)));
        const [retiros] = fechaInspeccion ? await p.query(
            `SELECT m.posicion FROM neumaticos_movimientos m
             WHERE m.tipo IN (?, ?, ?) AND UPPER(TRIM(m.placa)) = ? AND m.posicion IS NOT NULL AND DATE(m.fecha) >= ?`,
            [MOV.RETIRO_RETEN, MOV.RETIRO_REENCAUCHE, MOV.RETIRO_DESECHO, placa, fechaInspeccion]) : [[]];
        const posRetiradas = new Set(retiros.map(r => normalizarPosicion(r.posicion)));
        const salieron = detalleInspeccion.filter(d => {
            const h = d.id_neumatico ? hojasInspeccion.get(d.id_neumatico) : null;
            const llantaFuera = !!h && ['en_almacen', 'en_reencauche', 'desechado'].includes(h.estado_ciclo) && !idsMontados.has(d.id_neumatico);
            const retiroPosterior = posRetiradas.has(normalizarPosicion(d.posicion)) && !posOcupadas.has(normalizarPosicion(d.posicion));
            return llantaFuera || retiroPosterior;
        });
        const detalleVigente = detalleInspeccion.filter(d => !salieron.includes(d));
        const posicionesUnidad = armarPosicionesUnidad({ fechaInspeccion, detalleInspeccion: detalleVigente, instalaciones: montadas });
        const ocupadas = new Set(posicionesUnidad.map(p => normalizarPosicion(p.posicion)));
        const posicionesVacias = [...new Set(salieron.map(d => d.posicion))].filter(p => !ocupadas.has(normalizarPosicion(p)));
        const detalleMontadas = posicionesUnidad.map(({ posicion, fuente, instalacion, detalle }) => {
            const idLlanta = fuente === 'movimiento' ? instalacion.id_neumatico : (detalle.id_neumatico || (instalacion && instalacion.id_neumatico) || null);
            // Datos de la llanta: su hoja de vida; si la inspección no la liga, los de la instalación o los de la inspección
            const hoja = fuente === 'movimiento' ? instalacion
                : (detalle.id_neumatico ? hojasInspeccion.get(detalle.id_neumatico) : instalacion) || detalle;
            // Medición: la de la inspección cuando manda; si no, la última de la llanta
            const medicionInspeccion = detalle ? medicionDe({ ...detalle, fecha: fechaInspeccion }) : null;
            const medicion = fuente === 'inspeccion' ? medicionInspeccion
                : (detalle && detalle.id_neumatico === idLlanta ? medicionInspeccion
                    : porLlantaPos.get(`${idLlanta}|${posicion}`) || porLlanta.get(idLlanta) || null);
            const instDeLlanta = instalacion && instalacion.id_neumatico === idLlanta ? instalacion : null;
            const kmMontaje = instDeLlanta ? Number(instDeLlanta.km_in) || 0 : null;
            return {
                posicion,
                surco_central: medicion ? medicion.surco_central : null,
                llanta: {
                    codigo: hoja && hoja.codigo ? hoja.codigo : (idLlanta || `SIN REGISTRO ${posicion}`),
                    marca: hoja.marca || null,
                    modelo: hoja.modelo || null,
                    medida: hoja.medida || null,
                    vida: vidaNumero(hoja.vida),
                    estado_ciclo: 'en_unidad',
                    almacen: null,
                    placa_actual: placa,
                    posicion_actual: posicion,
                    remanente_mm: medicion ? medicion.remanente : null,
                    r1: medicion ? medicion.r1 : null,
                    r2: medicion ? medicion.r2 : null,
                    r3: medicion ? medicion.r3 : null,
                    fecha_montaje: instDeLlanta ? instDeLlanta.fecha_in : null,
                    km_montaje: kmMontaje,
                    km_recorridos: kmMontaje == null ? null : kmRecorridos(kmActual, kmMontaje),
                },
            };
        }).sort((a, b) => a.posicion.localeCompare(b.posicion, 'es', { numeric: true }));

        // Llanta fuera de la unidad (almacén, reencauche o desecho)
        // Sin inspecciones (p. ej. una llanta nueva), el remanente es la cocada de la hoja de vida: la de alta o la del último reencauche
        const mmHoja = v => (v == null || !(Number(v) > 0) ? null : Number(v));
        const aLlanta = (f) => {
            const medicion = porLlanta.get(f.id_neumatico) || null;
            return {
                codigo: f.codigo,
                marca: f.marca || null,
                modelo: f.modelo || null,
                medida: f.medida || null,
                vida: vidaNumero(f.vida),
                estado_ciclo: f.estado_ciclo,
                almacen: NOMBRE_ALMACEN[Number(f.almacen_id)] || null,
                placa_actual: null,
                posicion_actual: null,
                remanente_mm: medicion ? medicion.remanente : (mmHoja(f.remanente_actual) ?? mmHoja(f.remanente_inicial)),
                r1: medicion ? medicion.r1 : null,
                r2: medicion ? medicion.r2 : null,
                r3: medicion ? medicion.r3 : null,
                fecha_montaje: null,
                km_montaje: null,
                km_recorridos: null,
            };
        };

        // Llantas despachadas por almacén: una asignada a otra placa no se ofrece aquí (solo puede instalarse en la suya)
        const [asigRows] = await p.query("SELECT id_neumatico, UPPER(TRIM(placa)) AS placa, ticket_ot, salida_id FROM neumaticos_asignaciones WHERE estado = 'asignada'").catch(() => [[]]);
        const asigDe = new Map((asigRows || []).map(a => [a.id_neumatico, a]));
        const disponiblesTodas = enStock
            // Solo las llantas con código de fuego pueden ir a una unidad; sin código están en su propia situación
            .filter(f => f.estado_ciclo === 'en_almacen' && ALMACENES_INSTALAR.includes(Number(f.almacen_id)) && txt(f.codigo_fuego));
        const aEstaPlaca = f => { const a = asigDe.get(f.id_neumatico); return !!a && (!a.placa || a.placa === placa); };
        const deOtraPlaca = f => { const a = asigDe.get(f.id_neumatico); return !!a && !!a.placa && a.placa !== placa; };
        const resumenDisponibles = {
            asignadas_a_placa: disponiblesTodas.filter(aEstaPlaca).length,
            sin_asignar: disponiblesTodas.filter(f => !asigDe.has(f.id_neumatico)).length,
            de_otras_placas: disponiblesTodas.filter(deOtraPlaca).length,
        };
        const conAsignacion = f => { const l = aLlanta(f); const a = asigDe.get(f.id_neumatico); return a && (!a.placa || a.placa === placa) ? { ...l, asignacion: { ot: a.ticket_ot || null, salida: a.salida_id } } : l; };

        const tablero = {
            ok: true,
            placa,
            configuracion,
            con_gps: conGps,
            km_referencia: conGps ? await kmReferenciaPlaca(p, placa) : null,
            psi_defecto: psiDefecto,
            posiciones: [...detalleMontadas.map(({ posicion, llanta }) => ({ posicion, llanta })), ...posicionesVacias.map(posicion => ({ posicion, llanta: null }))]
                .sort((a, b) => String(a.posicion).localeCompare(String(b.posicion), 'es', { numeric: true })),
            disponibles: disponiblesTodas.filter(f => !deOtraPlaca(f) && (!soloAsignadas || aEstaPlaca(f))).map(conAsignacion),
            disponibles_resumen: resumenDisponibles,
            reforma: enStock.filter(f => f.estado_ciclo === 'en_reencauche' && salioDeLaUnidad.has(f.id_neumatico)).map(aLlanta),
            descarte: enStock.filter(f => f.estado_ciclo === 'desechado' && salioDeLaUnidad.has(f.id_neumatico)).map(aLlanta),
        };
        return { tablero, croquis: detalleMontadas };
    }

    // Convierte una fila de neumaticos_movimientos al contrato EventoLlanta
    function eventoLlanta(r) {
        const origen = NOMBRE_ALMACEN[Number(r.almacen_origen_id)] || null;
        const destino = NOMBRE_ALMACEN[Number(r.almacen_destino_id)] || null;
        const lugar = r.placa ? `${r.placa}${r.posicion ? ` posición ${r.posicion}` : ''}` : null;
        let detalle;
        switch (r.tipo) {
            case MOV.ALTA: detalle = `Alta en almacén ${destino || '—'}`; break;
            case MOV.INSTALACION: detalle = `Montada en ${lugar || 'la unidad'}`; break;
            case MOV.RETIRO_RETEN: detalle = `Retirada de ${lugar || 'la unidad'}; quedó en el Retén`; break;
            case MOV.RETIRO_DESECHO: detalle = `Retirada de ${lugar || 'la unidad'}; esperando descarte en el Retén`; break;
            case MOV.RETIRO_REENCAUCHE: detalle = `Retirada de ${lugar || 'la unidad'}; enviar para reforma desde el Retén`; break;
            case MOV.MARCAR_REFORMA: detalle = 'Marcada para reforma (Retén)'; break;
            case MOV.MARCAR_DESCARTE: detalle = 'Marcada para descarte (Retén)'; break;
            case MOV.DEVOLVER_RETEN: detalle = 'Devuelta a disponibles del Retén'; break;
            case MOV.DESPACHO_REFORMADORA: detalle = 'Despachada a la reformadora'; break;
            case MOV.DESACTIVACION: detalle = 'Desactivada (Scrap)'; break;
            case MOV.RETORNO_REENCAUCHE: detalle = `Regresó de reencauche a ${destino || 'almacén'}`; break;
            case MOV.RECHAZO_REENCAUCHE: detalle = 'Reencauche rechazado; esperando descarte en el Retén'; break;
            default: detalle = String(r.tipo);
        }
        if (r.observacion) detalle += `. ${r.observacion}`;
        return {
            id: r.id,
            fecha: r.fecha,
            tipo: r.tipo,
            detalle,
            origen,
            destino,
            placa: r.placa || null,
            posicion: r.posicion || null,
            km: r.km == null ? null : Number(r.km),
            usuario: r.usuario || null,
        };
    }

    // GET /api/neumaticos/cocada-sugerida?marca=&modelo=&medida= -> { data: { cocada, cantidad } | null }
    // La cocada de alta que más se ha usado en llantas del mismo modelo: se sugiere al dar de alta para evitar errores de digitación.
    router.get('/cocada-sugerida', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const marca = mayus(req.query.marca), modelo = mayus(req.query.modelo), medida = mayus(req.query.medida).replace(/\s+/g, '');
            if (!marca || !modelo) return res.json({ ok: true, data: null });
            const params = [marca, modelo];
            if (medida) params.push(medida);
            const [filas] = await pool(req).query(
                `SELECT remanente_inicial AS cocada, COUNT(*) AS cantidad FROM neumaticos_hoja_vida
                 WHERE UPPER(TRIM(marca)) = ? AND UPPER(TRIM(modelo)) = ? ${medida ? "AND UPPER(REPLACE(medida, ' ', '')) = ?" : ''} AND remanente_inicial > 0
                 GROUP BY remanente_inicial ORDER BY cantidad DESC, remanente_inicial DESC LIMIT 1`, params);
            res.json({ ok: true, data: filas.length ? { cocada: Number(filas[0].cocada), cantidad: Number(filas[0].cantidad) } : null });
        } catch (err) {
            responder(res, err);
        }
    });

    // GET /api/neumaticos/tablero/:placa -> TableroPlaca
    // Unidades para el selector del tablero: la tabla de placas de la empresa
    router.get('/placas', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const [filas] = await pool(req).query(
                `SELECT UPPER(TRIM(placa)) AS placa, cliente, marca, configuracion,
                        EXISTS (SELECT 1 FROM neumaticos_instalaciones i
                                WHERE i.fecha_out IS NULL AND UPPER(TRIM(i.placa)) = UPPER(TRIM(placas.placa))) AS tiene_llantas
                 FROM placas WHERE placa IS NOT NULL AND TRIM(placa) <> '' ORDER BY placa ASC`
            );
            res.json({ ok: true, data: (filas || []).map(f => ({ placa: f.placa, cliente: f.cliente || null, marca: f.marca || null, configuracion: f.configuracion || null, tiene_llantas: !!f.tiene_llantas })) });
        } catch (err) {
            responder(res, err);
        }
    });

    router.get('/tablero/:placa', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const placa = mayus(req.params.placa);
            if (!placa) throw aviso(400, 'La placa es obligatoria');
            const { tablero } = await cargarTablero(pool(req), placa, { soloAsignadas: req.query.asignadas === '1' });
            res.json(tablero);
        } catch (err) {
            responder(res, err);
        }
    });

    // GET /api/neumaticos/asignaciones-pendientes -> llantas despachadas por almacén que aún no se instalan (con los días que llevan)
    router.get('/asignaciones-pendientes', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const [filas] = await pool(req).query(
                `SELECT a.id, COALESCE(h.codigo_llanta, h.id_neumatico) AS codigo, h.marca, h.modelo, h.medida, a.placa, a.ticket_ot, a.salida_id,
                        DATE_FORMAT(a.created_at, '%Y-%m-%d %H:%i') AS despachada_en, DATEDIFF(CURDATE(), DATE(a.created_at)) AS dias
                 FROM neumaticos_asignaciones a INNER JOIN neumaticos_hoja_vida h ON h.id_neumatico = a.id_neumatico
                 WHERE a.estado = 'asignada' ORDER BY a.created_at ASC`);
            res.json({ ok: true, data: filas, dias_alerta: 7 });
        } catch (err) {
            responder(res, err);
        }
    });

    // GET /api/neumaticos/linea-tiempo/:codigo -> LineaTiempoLlanta (más reciente primero)
    router.get('/linea-tiempo/:codigo', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const p = pool(req);
            const buscado = mayus(req.params.codigo);
            const [llantas] = await p.query(
                `SELECT id_neumatico, COALESCE(codigo_llanta, id_neumatico) AS codigo
                 FROM neumaticos_hoja_vida WHERE codigo_llanta = ? OR id_neumatico = ? LIMIT 1`,
                [buscado, buscado]);
            if (!llantas.length) throw aviso(404, 'Llanta no encontrada');

            const [filas] = await p.query(
                `SELECT id, DATE_FORMAT(fecha, '%Y-%m-%d %H:%i') AS fecha, tipo, almacen_origen_id, almacen_destino_id,
                        placa, posicion, km, usuario, observacion
                 FROM neumaticos_movimientos
                 WHERE id_neumatico = ?
                 ORDER BY fecha DESC, id DESC`,
                [llantas[0].id_neumatico]);
            res.json({ ok: true, codigo: llantas[0].codigo, eventos: filas.map(eventoLlanta) });
        } catch (err) {
            responder(res, err);
        }
    });

    // GET /api/neumaticos/mapa-pdf/:placa -> PDF "Posición de los neumáticos en el vehículo {placa}" (solo lectura)
    router.get('/mapa-pdf/:placa', async (req, res) => {
        try {
            // El mapa de llantas también se imprime desde la ficha de la placa (permiso placas); rbac.js lista la misma excepción
            if (!tienePermiso(req, PERMISO_VER, 'l') && !tienePermiso(req, 'placas', 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const placa = mayus(req.params.placa);
            if (!placa) throw aviso(400, 'La placa es obligatoria');
            const { croquis } = await cargarTablero(pool(req), placa);
            const posiciones = croquis.map(c => ({
                posicion: c.posicion,
                codigo: c.llanta.codigo,
                vida: c.llanta.vida == null ? null : VIDAS[c.llanta.vida],
                fecha_montaje: c.llanta.fecha_montaje,
                km_recorridos: c.llanta.km_recorridos,
                surco_central: c.surco_central,
            }));
            const html = htmlMapaPosiciones({ placa, fechaImpresion: hoyLima(), posiciones });
            const pdf = await htmlAPdf(html, `Posición de los neumáticos en el vehículo ${placa}`);
            const nombre = placa.replace(/[^A-Z0-9]+/g, '-');
            res.set({
                'Content-Type': 'application/pdf',
                'Content-Disposition': `inline; filename="posicion-neumaticos-${nombre}.pdf"`,
            });
            res.send(Buffer.from(pdf));
        } catch (err) {
            responder(res, err);
        }
    });

    // ============================================================
    // 9. LISTADO DE NEUMÁTICOS Y FICHA DE UNA LLANTA (solo lectura)
    // ============================================================

    // Una fila por llanta con su situación. Mismo JOIN que SQL_LLANTAS (placa montada abierta), con el código crudo
    // para distinguir las llantas sin código de marca de fuego.
    async function cargarListado(p) {
        const [filas] = await p.query(`
            SELECT h.codigo_llanta, h.id_neumatico, h.marca, h.modelo, h.medida, h.estado_ciclo, h.vida,
                   h.almacen_id, h.placa_actual, h.posicion_actual, h.costo_compra, i.placa AS placa_montada, i.posicion AS posicion_montada
            FROM neumaticos_hoja_vida h
            LEFT JOIN neumaticos_instalaciones i ON i.id_neumatico = h.id_neumatico AND i.fecha_out IS NULL
            ORDER BY COALESCE(h.codigo_llanta, h.id_neumatico)`);
        // OC de cada llanta de recepción: el código SFC-R{recepción}-L… apunta a la recepción y esta a su orden de compra
        const recepciones = [...new Set(filas.map(r => { const m = /^SFC-R(\d+)-L/.exec(String(r.id_neumatico)); return m ? Number(m[1]) : null; }).filter(Boolean))];
        const ocPorRecepcion = new Map();
        if (recepciones.length) {
            const [rs] = await p.query('SELECT id, oc_id FROM recepciones_oc WHERE id IN (?)', [recepciones]);
            rs.forEach(r => ocPorRecepcion.set(Number(r.id), r.oc_id));
        }
        // Moneda de cada orden: el costo de la llanta es el de la línea de la orden, en su misma moneda (no se convierte)
        const monedaPorOc = new Map();
        const ordenes = [...new Set([...ocPorRecepcion.values()].filter(Boolean))];
        if (ordenes.length) {
            const [os] = await p.query('SELECT id, moneda FROM entradas_inv WHERE id IN (?)', [ordenes]);
            os.forEach(o => monedaPorOc.set(o.id, String(o.moneda || 'PEN').toUpperCase()));
        }
        // Evaluaciones abiertas (migración 64): la llanta despachada sin orden está «En evaluación» o «Apta» esperando su orden
        const evaluaciones = new Map();
        try {
            const [ev] = await p.query("SELECT id_neumatico, estado, proveedor_id, proveedor_nombre, guia, DATE_FORMAT(despachado_en, '%Y-%m-%d') AS fecha FROM neumaticos_reencauche_eval WHERE estado IN ('en_evaluacion', 'apta')");
            ev.forEach(e => evaluaciones.set(e.id_neumatico, e));
        } catch (err) {
            if (!sinTabla(err)) throw err;
        }
        return filas.map(r => {
            const mRec = /^SFC-R(\d+)-L/.exec(String(r.id_neumatico));
            const ordenCompra = mRec ? (ocPorRecepcion.get(Number(mRec[1])) || null) : null;
            const almacenId = r.almacen_id == null ? null : Number(r.almacen_id);
            const compra = Number(r.costo_compra) || 0;
            const ev = evaluaciones.get(r.id_neumatico) || null;
            const base = situacionLlanta(r.codigo_llanta, r.estado_ciclo, almacenId, r.id_neumatico);
            const clave = ev && base === 'en_reformadora' ? 'en_evaluacion' : base;
            return {
                clave,
                estado_ciclo: r.estado_ciclo || null,
                dato: {
                    codigo: txt(r.codigo_llanta) || txt(r.id_neumatico),
                    vida: vidaNumero(r.vida),
                    medida: r.medida || null,
                    marca: r.marca || null,
                    modelo: r.modelo || null,
                    estado_ciclo: r.estado_ciclo || null,
                    almacen: NOMBRE_ALMACEN[almacenId] || null,
                    placa_actual: r.placa_montada || r.placa_actual || null,
                    // Dónde está montada en la unidad (solo si está instalada)
                    posicion: r.placa_montada ? (r.posicion_montada || r.posicion_actual || null) : null,
                    gastos_compra: compra > 0 ? compra : '',
                    moneda_compra: (ordenCompra && monedaPorOc.get(ordenCompra)) || 'PEN',
                    orden_compra: ordenCompra,
                    situacion: clave === 'en_evaluacion' && ev.estado === 'apta' ? 'Apta · sin orden' : SITUACION[clave],
                    // Evaluación abierta en la reformadora (para el resultado y para generar la orden de las aptas)
                    evaluacion: clave === 'en_evaluacion' ? { estado: ev.estado, proveedor: ev.proveedor_nombre, proveedor_id: ev.proveedor_id, guia: ev.guia, fecha: ev.fecha } : null,
                    // Clave de la situación: el listado filtra por etapa en el navegador sin volver a pedir
                    clave,
                },
            };
        });
    }

    // GET /api/neumaticos/listado?estado=&q= -> { conteos, data }
    // El texto de búsqueda (q) filtra los conteos; el estado solo filtra data.
    router.get('/listado', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const estado = txt(req.query.estado) || 'TODOS';
            if (estado !== 'TODOS' && !CLAVES_LISTADO.includes(estado)) throw aviso(400, 'Estado de listado no válido');
            const q = txt(req.query.q).toLowerCase();

            const todas = (await cargarListado(pool(req)))
                .filter(l => !q || [l.dato.codigo, l.dato.marca, l.dato.modelo, l.dato.medida, l.dato.placa_actual]
                    .some(v => String(v ?? '').toLowerCase().includes(q)));

            const conteos = Object.fromEntries(CLAVES_LISTADO.map(k => [k, 0]));
            for (const l of todas) {
                conteos[l.clave] += 1;
                if (l.estado_ciclo !== ESTADO.DESECHO.ciclo) conteos.activo += 1;
            }

            const data = todas
                .filter(l => estado === 'TODOS' || (estado === 'activo' ? l.estado_ciclo !== ESTADO.DESECHO.ciclo : l.clave === estado))
                .map(l => l.dato);

            res.json({ ok: true, conteos, data });
        } catch (err) {
            responder(res, err);
        }
    });

    // Mediciones de una llanta: las suyas (id_neumatico) y las de su posición mientras estuvo montada
    // (neumaticos_inspecciones_det trae id_neumatico NULL en las filas registradas desde la inspección).
    // Orden: más reciente primero.
    async function medicionesLlanta(p, idNeumatico) {
        const [filas] = await p.query(`
            SELECT d.id, d.posicion, d.r1, d.r2, d.r3, d.presion_actual, d.foto1, d.foto2, d.foto3, i.placa, i.km_vehiculo,
                   DATE_FORMAT(i.fecha_inspeccion, '%Y-%m-%d') AS fecha,
                   DATE_FORMAT(COALESCE(i.created_at, i.fecha_inspeccion), '%Y-%m-%d %H:%i') AS fecha_hora
            FROM neumaticos_inspecciones_det d
            INNER JOIN neumaticos_inspecciones i ON d.id_inspeccion COLLATE utf8mb4_general_ci = i.id_inspeccion COLLATE utf8mb4_general_ci
            WHERE d.id_neumatico = ?
               OR (d.id_neumatico IS NULL AND EXISTS (
                    SELECT 1 FROM neumaticos_instalaciones n
                    WHERE n.id_neumatico = ?
                      AND UPPER(TRIM(n.placa)) = UPPER(TRIM(i.placa))
                      AND UPPER(TRIM(n.posicion)) = UPPER(TRIM(d.posicion))
                      AND i.fecha_inspeccion >= n.fecha_in
                      AND (n.fecha_out IS NULL OR i.fecha_inspeccion <= n.fecha_out)))
            ORDER BY i.fecha_inspeccion DESC, i.created_at DESC, d.id DESC`, [idNeumatico, idNeumatico]);
        return filas;
    }

    // Eventos de kardex (neumaticos_movimientos) en el contrato de la línea de tiempo de la ficha
    function eventosKardex(movs, llanta) {
        return movs.map(m => {
            const destino = NOMBRE_ALMACEN[Number(m.almacen_destino_id)] || null;
            const base = {
                fecha: m.fecha, placa: m.placa || null, posicion: m.posicion || null,
                km: m.km == null ? null : Number(m.km), proveedor: null, valor: null,
                detalle: m.observacion || '',
            };
            switch (m.tipo) {
                case MOV.ALTA:
                    return { ...base, tipo: 'COMPRA', titulo: 'Alta en almacén', detalle: `Almacén ${destino || '—'}`,
                        placa: null, posicion: null, km: null, valor: llanta.costo_compra };
                case MOV.INSTALACION:
                    return { ...base, tipo: 'APLICACION', titulo: `Montada en ${m.placa || 'la unidad'}`,
                        detalle: m.posicion ? `Posición ${m.posicion}` : '' };
                case MOV.RETIRO_RETEN:
                    return { ...base, tipo: 'RETIRO', titulo: 'Retirada al Retén', detalle: m.observacion || 'Quedó disponible en el Retén' };
                case MOV.RETIRO_DESECHO:
                    return { ...base, tipo: 'RETIRO', titulo: 'Esperando descarte', detalle: m.observacion || 'Retirada al Retén para descarte' };
                case MOV.RETIRO_REENCAUCHE:
                    return { ...base, tipo: 'RETIRO', titulo: 'Enviar para reforma', detalle: m.observacion || 'Retirada al Retén para reforma' };
                case MOV.MARCAR_REFORMA:
                    return { ...base, tipo: 'REFORMA', titulo: 'Marcada para reforma', detalle: m.observacion || 'Pasó al Retén para reforma' };
                case MOV.MARCAR_DESCARTE:
                    return { ...base, tipo: 'RETIRO', titulo: 'Marcada para descarte', detalle: m.observacion || 'Pasó al Retén para descarte' };
                case MOV.DEVOLVER_RETEN:
                    return { ...base, tipo: 'OTRO', titulo: 'Devuelta al Retén', detalle: m.observacion || 'Vuelve a estar disponible en el Retén' };
                case MOV.DESPACHO_REFORMADORA:
                    return { ...base, tipo: 'REFORMA', titulo: 'Despachada a la reformadora', detalle: m.observacion || '' };
                case MOV.DESPACHO_EVALUACION:
                    return { ...base, tipo: 'REFORMA', titulo: 'Enviada a evaluación', detalle: m.observacion || '' };
                case MOV.EVALUACION_APTA:
                    return { ...base, tipo: 'REFORMA', titulo: 'Apta para reencauche', detalle: m.observacion || '' };
                case MOV.DESACTIVACION:
                    return { ...base, tipo: 'RETIRO', titulo: 'Desactivada', detalle: m.observacion || 'Desactivada de forma definitiva (Scrap)' };
                case MOV.RECHAZO_REENCAUCHE:
                    return { ...base, tipo: 'REFORMA', titulo: 'Reencauche rechazado', detalle: m.observacion || 'Esperando descarte en el Retén' };
                case MOV.RETORNO_REENCAUCHE: {
                    // El retorno guarda "Proveedor: X. Costo servicio: N. …" (routes/neumaticos-ciclo.js, POST /retorno-reencauche)
                    const obs = m.observacion || '';
                    const prov = /Proveedor: (.*?)\. Costo servicio:/.exec(obs);
                    const costo = /Costo servicio: ([\d.]+)/.exec(obs);
                    return { ...base, tipo: 'REFORMA', titulo: 'Regresó de reencauche', detalle: obs,
                        proveedor: prov ? prov[1] : null, valor: costo ? Number(costo[1]) : null };
                }
                default:
                    return { ...base, tipo: 'OTRO', titulo: String(m.tipo) };
            }
        });
    }

    // GET /api/neumaticos/ficha/:codigo -> { llanta, presion, surco, timeline }
    router.get('/ficha/:codigo', async (req, res) => {
        try {
            if (!tienePermiso(req, PERMISO_VER, 'l')) throw aviso(403, `Sin permiso (${PERMISO_VER}) para ver neumáticos`);
            const p = pool(req);
            const buscado = mayus(req.params.codigo);
            const [filas] = await p.query(`${SQL_LLANTAS} WHERE (h.codigo_llanta = ? OR h.id_neumatico = ?) LIMIT 1`, [buscado, buscado]);
            if (!filas.length) throw aviso(404, 'Llanta no encontrada');
            const base = filas[0];
            const llanta = filaLlanta(base);

            const [movs] = await p.query(
                `SELECT DATE_FORMAT(fecha, '%Y-%m-%d %H:%i') AS fecha, tipo, almacen_destino_id, placa, posicion, km, observacion
                 FROM neumaticos_movimientos WHERE id_neumatico = ? ORDER BY fecha DESC, id DESC`,
                [base.id_neumatico]);
            const mediciones = await medicionesLlanta(p, base.id_neumatico);

            // Presión: última medición con valor y todas en orden cronológico para la gráfica
            // La presión actual se muestra tal cual se guardó (también 0); la anterior no se usa aquí
            const valorPresion = v => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
            const conPresion = mediciones.filter(m => valorPresion(m.presion_actual) != null);
            const ultimaPresion = conPresion[0] || null;
            const presion = {
                ultima_medicion: ultimaPresion ? valorPresion(ultimaPresion.presion_actual) : null,
                fecha: ultimaPresion ? ultimaPresion.fecha_hora || ultimaPresion.fecha : null,
                historial: conPresion.slice().reverse().map(m => ({ fecha: m.fecha_hora || m.fecha, valor: valorPresion(m.presion_actual) })),
            };

            // Surco: última medición; el desgaste es la medición anterior menos la actual (positivo = desgaste)
            const ult = mediciones[0] || null;
            const ant = mediciones[1] || null;
            const resta = (a, b) => (a && b ? Number(a) - Number(b) : null);
            const surco = ult ? {
                fecha: ult.fecha,
                interno: ult.r1, central: ult.r2, externo: ult.r3,
                desgaste_interno: resta(ant && ant.r1, ult.r1),
                desgaste_central: resta(ant && ant.r2, ult.r2),
                desgaste_externo: resta(ant && ant.r3, ult.r3),
            } : null;

            const eventos = [
                ...eventosKardex(movs, llanta),
                ...mediciones.flatMap(m => {
                    const lista = [{
                        fecha: m.fecha_hora, tipo: 'APUNTE_SURCO', titulo: 'Medición de surco',
                        detalle: `Interno ${m.r1} · Central ${m.r2} · Externo ${m.r3} mm`,
                        placa: m.placa || null, posicion: m.posicion || null, proveedor: null,
                        km: m.km_vehiculo == null ? null : Number(m.km_vehiculo), valor: surcoPromedio(m.r1, m.r2, m.r3),
                    }];
                    const psi = psiValido(m.presion_actual);
                    if (psi != null) lista.push({
                        fecha: m.fecha_hora, tipo: 'MEDICION_PRESION', titulo: 'Medición de presión',
                        detalle: `${psi} PSI`, placa: m.placa || null, posicion: m.posicion || null, proveedor: null,
                        km: m.km_vehiculo == null ? null : Number(m.km_vehiculo), valor: psi,
                    });
                    return lista;
                }),
            ].sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));

            // Cocada (profundidad de surco): al ingreso, al montar cada vez, historial de mediciones y desgaste
            const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
            const minimoDe = m => { const v = [m.r1, m.r2, m.r3].map(num).filter(x => x != null && x > 0); return v.length ? Math.min(...v) : null; };
            const [hv] = await p.query('SELECT remanente_inicial, remanente_actual FROM neumaticos_hoja_vida WHERE id_neumatico = ? LIMIT 1', [base.id_neumatico]);
            const [insts] = await p.query(
                `SELECT placa, posicion, DATE_FORMAT(fecha_in, '%Y-%m-%d %H:%i') AS fecha_in, km_in, DATE_FORMAT(fecha_out, '%Y-%m-%d %H:%i') AS fecha_out, km_out
                 FROM neumaticos_instalaciones WHERE id_neumatico = ? ORDER BY fecha_in ASC, id ASC`, [base.id_neumatico]);
            const medCron = mediciones.slice().reverse().map(m => ({
                fecha: m.fecha_hora || m.fecha, interno: num(m.r1), central: num(m.r2), externo: num(m.r3), minimo: minimoDe(m),
                km: num(m.km_vehiculo), placa: m.placa || null, posicion: m.posicion || null,
                fotos: [m.foto1, m.foto2, m.foto3].filter(x => typeof x === 'string' && x.trim() !== '' && !x.startsWith('data:image')),
            })).filter(m => m.minimo != null);
            // Las fotos están en S3 privado: se entregan con enlace firmado por 2 horas (igual que el detalle de la inspección)
            {
                const { s3KeyFromUrl, getPresignedUrl } = require('../utils/s3');
                for (const m of medCron) {
                    const firmadas = await Promise.all(m.fotos.map(async x => {
                        const clave = s3KeyFromUrl(x) || (x.startsWith('http') ? null : x);
                        if (!clave) return x;
                        try { return await getPresignedUrl(clave, 7200); } catch (e) { return null; }
                    }));
                    m.fotos = firmadas.filter(Boolean);
                }
            }
            const mismaUnidad = (m, i) => !m.placa || String(m.placa).toUpperCase().trim() === String(i.placa || '').toUpperCase().trim();
            // Cocada al montar: la primera medición desde el día del montaje en esa unidad; si no hay, la última anterior
            const alMontar = i => {
                const dia = String(i.fecha_in).slice(0, 10);
                const lista = medCron.filter(m => mismaUnidad(m, i));
                return lista.find(m => String(m.fecha).slice(0, 10) >= dia) || [...lista].reverse().find(m => String(m.fecha).slice(0, 10) < dia) || null;
            };
            const alRetirar = i => {
                if (!i.fecha_out) return null;
                const dia = String(i.fecha_out).slice(0, 10);
                return [...medCron.filter(m => mismaUnidad(m, i))].reverse().find(m => String(m.fecha).slice(0, 10) <= dia) || null;
            };
            const inicial = num(hv[0] && hv[0].remanente_inicial);
            // Primer montaje: la cocada con la que entró es la del alta (la que se indicó al darla de alta); en los siguientes, la de la medición más cercana
            const montajes = insts.map((i, idx) => ({
                placa: i.placa, posicion: i.posicion, fecha_in: i.fecha_in, km_in: num(i.km_in), fecha_out: i.fecha_out, km_out: num(i.km_out),
                cocada_montaje: idx === 0 && inicial != null
                    ? { fecha: i.fecha_in, interno: null, central: null, externo: null, minimo: inicial, km: num(i.km_in), placa: i.placa, posicion: i.posicion, origen: 'Alta' }
                    : alMontar(i),
                cocada_retiro: alRetirar(i),
            }));
            // Historial: arranca con la cocada del alta (en la fecha del primer montaje) y sigue con las mediciones de las inspecciones
            const primerMontaje = insts[0] || null;
            const historial = [
                ...(inicial != null && primerMontaje ? [{ fecha: primerMontaje.fecha_in, interno: null, central: null, externo: null, minimo: inicial, km: num(primerMontaje.km_in), placa: primerMontaje.placa, posicion: primerMontaje.posicion, origen: 'Alta' }] : []),
                ...medCron.map(x => ({ ...x, origen: 'Inspección' })),
            ];
            const primeraMin = medCron.length ? medCron[0].minimo : null;
            const ultimaMin = medCron.length ? medCron[medCron.length - 1].minimo : null;
            const puntoPartida = inicial != null ? inicial : primeraMin;
            const desgasteMm = puntoPartida != null && ultimaMin != null ? Math.round((puntoPartida - ultimaMin) * 100) / 100 : null;
            // Km del tramo medido: del vehículo en la primera y la última medición; si no hay, los km acumulados de la hoja de vida
            const kmPrimera = medCron.length ? medCron[0].km : null;
            const kmUltima = medCron.length ? medCron[medCron.length - 1].km : null;
            const kmTramo = kmPrimera != null && kmUltima != null && kmUltima > kmPrimera ? kmUltima - kmPrimera : null;
            const kmAcum = kmTramo || num(llanta.km_acumulado);
            const cocada = {
                inicial, actual: num(hv[0] && hv[0].remanente_actual), ultima_medicion: ultimaMin,
                desgaste_mm: desgasteMm,
                mm_por_1000km: desgasteMm != null && kmAcum ? Math.round((desgasteMm / kmAcum) * 1000 * 100) / 100 : null,
                mediciones: historial, montajes,
            };

            res.json({
                ok: true,
                llanta: {
                    codigo: llanta.codigo,
                    marca: llanta.marca || null,
                    modelo: llanta.modelo || null,
                    medida: llanta.medida || null,
                    vida: vidaNumero(llanta.vida),
                    estado_ciclo: llanta.estado || null,
                    almacen: NOMBRE_ALMACEN[llanta.almacen_id] || null,
                    placa_actual: llanta.placa || null,
                    posicion_actual: llanta.posicion || null,
                    km_acumulado: llanta.km_acumulado,
                    costo_compra: llanta.costo_compra,
                    costo_reencauches: llanta.costo_reencauches,
                    cpk: llanta.cpk,
                    contador_reencauches: llanta.reencauches,
                    codigo_dot: llanta.dot,
                },
                presion,
                surco,
                cocada,
                timeline: eventos,
            });
        } catch (err) {
            responder(res, err);
        }
    });

    return router;
};

// Reglas puras (sin base de datos), para poder probarlas
module.exports.situacionLlanta = situacionLlanta;
module.exports.ALMACEN = ALMACEN;

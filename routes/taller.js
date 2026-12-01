const express = require('express');
const asigLlantas = require('../services/neumaticos_asignacion');
const { envolverLogAudit } = require('../services/auditoria');
const path = require('path');
const multer = require('multer');
const { getPresignedUploadUrl, getPresignedUrl, getPresignedUrlEstable, uploadToS3, deleteFromS3, s3KeyFromUrl } = require('../utils/s3');
const { calcularHorasTecnicos, horasDeTrabajo, fechaNaive } = require('../services/horas_tecnicos');
const eventosNotif = require('../services/notificaciones_eventos');
const { htmlAPdf } = require('../services/ot_pdf');
const { htmlReporteFleetrun } = require('../services/fleetrun_reporte');
const { COSTO_OT_SQL } = require('../services/costos_taller');
const { hoyLima, ahoraLima } = require('../services/horaLima');
const router = express.Router();

module.exports = (db, logAudit, _generarCodigoAlmacen) => {
    logAudit = envolverLogAudit(logAudit, db);
    function _calcularTotalPen(items, tc) {
        return items.reduce((sum, item) => {
            const cant = parseFloat(item.cantidad) || 0;
            const costo = parseFloat(item.costo_unitario) || 0;
            let importe = cant * costo;
            if (item.moneda === 'USD' && tc) importe *= parseFloat(tc);
            return sum + importe;
        }, 0);
    }

    // Costo en soles de cada repuesto del inventario. Lo decide el servidor, no el navegador: el navegador
    // puede mandar el costo en dólares (costo_referencial). Se usa costo_soles, que el inventario ya valoriza
    // en soles; si no lo tiene y el artículo es en dólares, se convierte con su tipo de cambio.
    function costosSolesDeInventario(targetDb, items, tc, cb) {
        const ids = [...new Set(items.map(d => d.inventario_id).filter(Boolean))];
        const descs = [...new Set(items.filter(d => !d.inventario_id && d.descripcion).map(d => d.descripcion))];
        if (!ids.length && !descs.length) return cb();
        targetDb.query(
            'SELECT id, descripcion, moneda, costo_referencial, costo_soles, tipo_cambio FROM inventario WHERE activo = 1 AND (id IN (?) OR descripcion IN (?))',
            [ids.length ? ids : [''], descs.length ? descs : ['']],
            (err, rows) => {
                if (err) return cb(err);
                const porId = new Map((rows || []).map(r => [String(r.id), r]));
                const porDesc = new Map((rows || []).map(r => [r.descripcion, r]));
                items.forEach(d => {
                    const inv = d.inventario_id ? porId.get(String(d.inventario_id)) : porDesc.get(d.descripcion);
                    if (!inv) return;
                    let soles = parseFloat(inv.costo_soles);
                    if (!(soles >= 0)) {
                        const ref = parseFloat(inv.costo_referencial) || 0;
                        soles = inv.moneda === 'USD' ? ref * (parseFloat(inv.tipo_cambio) || tc) : ref;
                    }
                    const cant = parseFloat(d.cantidad) || 0;
                    d.costo_unitario = Math.round(soles * 10000) / 10000;
                    d.moneda = 'PEN';
                    d.importe = Math.round(cant * soles * 100) / 100;
                });
                cb();
            });
    }


    // ============================================================
    // MÓDULO: ÓRDENES DE MANTENIMIENTO (OT)
    // Tablas: ordenes_trabajo, trabajos_ot, ot_materiales, ot_backlog
    // ============================================================

    // ── Helper: sincronizar estado de reportes_fallas y liberar rampas según OTs vinculadas ─────
    function _sincronizarEstadoReportesFallas(targetDb) {
        if (!targetDb) return;
        const pool = targetDb;
        const FINISHED_STATUSES = ['finalizado', 'finalizada', 'cerrada', 'cerrado', 'completada', 'completado', 'terminada', 'terminado', 'anulado', 'anulada'];

        // 1. Sincronizar Reportes de Fallas
        pool.query("SELECT id, folio, ots_generadas_json, estado FROM reportes_fallas", (errRf, rowsRf) => {
            if (errRf || !rowsRf || !rowsRf.length) return;
            pool.query("SELECT ticket_entrada, id_ot, id_rampa, placa, estado, detalles_json FROM ordenes_trabajo", (errOt, rowsOt) => {
                if (errOt || !rowsOt) return;

                rowsRf.forEach(r => {
                    let otsArr = [];
                    try { otsArr = typeof r.ots_generadas_json === 'string' ? JSON.parse(r.ots_generadas_json) : (r.ots_generadas_json || []); } catch (e) { }
                    if (!Array.isArray(otsArr)) otsArr = [];

                    const otsVinculadas = (rowsOt || []).filter(o => {
                        let d = {};
                        try { d = typeof o.detalles_json === 'string' ? JSON.parse(o.detalles_json) : (o.detalles_json || {}); } catch (e) { }
                        const oId = String(o.ticket_entrada || o.id_ot || '').trim();
                        const isMatchOt = otsArr.some(otItem => String(otItem.idOt || otItem.ticket_entrada || '').trim() === oId);
                        const isMatchRep = (d.id_reporte_falla && String(d.id_reporte_falla) === String(r.id)) ||
                            (d.folio_reporte && String(d.folio_reporte) === String(r.folio));
                        return isMatchOt || isMatchRep;
                    });

                    if (otsVinculadas.length === 0) {
                        if (r.estado !== 'Pendiente') {
                            pool.query("UPDATE reportes_fallas SET estado = 'Pendiente' WHERE id = ?", [r.id]);
                        }
                    } else {
                        const todasFinalizadas = otsVinculadas.every(o => {
                            const st = String(o.estado || '').toLowerCase().trim();
                            return FINISHED_STATUSES.includes(st);
                        });

                        const nuevoEstado = todasFinalizadas ? 'Finalizado' : 'En Proceso';
                        if (r.estado !== nuevoEstado) {
                            pool.query("UPDATE reportes_fallas SET estado = ? WHERE id = ?", [nuevoEstado, r.id]);
                        }
                    }
                });

                // 2. Sincronizar y Liberar Status Rampa si todas sus OTs están finalizadas/cerradas
                pool.query("SELECT id, rampa, placa, estado, situacion FROM taller_rampas WHERE estado != 'Liberado'", (errRampas, rowsRampas) => {
                    if (errRampas || !rowsRampas || !rowsRampas.length) return;

                    rowsRampas.forEach(rampa => {
                        const rId = rampa.id;
                        const rPlaca = String(rampa.placa || '').toUpperCase().trim();
                        if (!rPlaca && !rId) return;

                        // Un status (visita a rampa) está atado solo a sus propias OT (id_rampa). Las OT de otra visita de la misma
                        // placa no cuentan: así un status nuevo de una placa que ya tuvo OT cerradas no se libera solo.
                        const otsRampa = (rowsOt || []).filter(o => o.id_rampa && String(o.id_rampa) === String(rId));

                        // Si tiene OTs y TODAS están finalizadas/cerradas, liberar la rampa automáticamente
                        if (otsRampa.length > 0) {
                            const todasOtsCerradas = otsRampa.every(o => {
                                const st = String(o.estado || '').toLowerCase().trim();
                                return FINISHED_STATUSES.includes(st);
                            });

                            if (todasOtsCerradas) {
                                pool.query(
                                    `UPDATE taller_rampas SET 
                                        estado = 'Liberado', 
                                        situacion = 'Liberado', 
                                        fecha_salida_real = COALESCE(fecha_salida_real, DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR)), 
                                        hora_salida_real = COALESCE(hora_salida_real, CAST(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00') AS TIME)), 
                                        fecha_liberado = COALESCE(fecha_liberado, CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00')) 
                                     WHERE id = ?`,
                                    [rId],
                                    (errUpRampa) => {
                                        if (!errUpRampa) {
                                            console.log(`🚗 Status Rampa: Rampa #${rampa.rampa} (ID: ${rId}, Placa: ${rPlaca}) LIBERADA automáticamente por cierre de todas sus OTs.`);
                                        }
                                    }
                                );
                            }
                        }
                    });
                });
            });
        });
    }

    // ── Helper: genera ID secuencial por año  (ej. OT-2026-0001) ─────
    // Solo busca IDs con sufijo de exactamente 4 dígitos (nuevo formato),
    // ignorando los IDs legacy con sufijos largos.
    function generarId(tdb, tabla, columna, prefijo, anio, cb) {
        const regex = `^${prefijo}-${anio}-[0-9]{4}$`;
        tdb.query(`SELECT MAX(${columna}) AS ultimo FROM ${tabla} WHERE ${columna} REGEXP ?`, [regex], (err, rows) => {
            if (err || !rows.length || !rows[0].ultimo) return cb(`${prefijo}-${anio}-0001`);
            const parts = String(rows[0].ultimo).split('-');
            const num = parseInt(parts[parts.length - 1], 10) || 0;
            cb(`${prefijo}-${anio}-${String(num + 1).padStart(4, '0')}`);
        });
    }

    // ── ORDENES DE TRABAJO ────────────────────────────────────────────
    // Lectura de claves de configuración de mantenimiento desde la base de la empresa (solo claves permitidas)
    const CLAVES_CONFIG_MANT = ['fleetrun_uts_umbrales', 'empresa_nombre'];
    router.get('/configuracion-clave/:clave', (req, res) => {
        const clave = req.params.clave;
        if (!CLAVES_CONFIG_MANT.includes(clave)) return res.status(404).json({ error: 'Clave no disponible' });
        (req.db || db).query('SELECT valor FROM configuracion_erp WHERE clave = ? LIMIT 1', [clave], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ clave, valor: rows && rows[0] ? rows[0].valor : null });
        });
    });

    // ── Servicios de terceros de una OT: las OC de servicio solo suman cuando el usuario las agrega ──
    const ESTADOS_PROCESADO = ['procesado', 'pagado', 'aprobado', 'aprobada'];
    // Descriptores de servicio en texto libre (sin acentos, mayúsculas). "SOLDADURA" y "VULCANIZADO" no van:
    // hay artículos de almacén con esos nombres (p. ej. electrodos y cementos)
    const DESCRIPTOR_SERVICIO = /^SERV-|\b(SERVICIOS?|MANO DE OBRA|MANTENIMIENTO EXTERNO|TORNO|RECTIFICAD\w*|ALINEAMIENTO|BALANCEO|LABORATORIO DIESEL|REPARACION DE TANQUE)\b/;
    const esTextoDeServicio = (texto) => DESCRIPTOR_SERVICIO.test(String(texto || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase());
    router.get('/ot-servicios', async (req, res) => {
        try {
            const [rows] = await (req.db || db).promise().query(
                `SELECT id, fecha, proveedor_nombre, moneda, total_pen, estado, numero_operacion, motivo_entrada,
                        (SELECT GROUP_CONCAT(d.descripcion SEPARATOR ' · ') FROM detalle_entradas_inv d WHERE d.entrada_id = entradas_inv.id) AS descripcion
                 FROM entradas_inv
                 WHERE ot_id = ? AND ot_servicio_agregado = 1 AND LOWER(tipo_orden) = 'orden de servicio' AND estado NOT IN ('Anulado', 'Anulada')
                 ORDER BY fecha DESC`, [req.query.ot || '']);
            res.json({ ok: true, data: rows });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });
    // Placa sin guiones ni espacios y en mayúsculas, para comparar «BTV-993» con «BTV993»
    const PLACA_SQL = (c) => `REPLACE(REPLACE(UPPER(TRIM(COALESCE(${c}, ''))), '-', ''), ' ', '')`;
    const normPlaca = (p) => String(p || '').toUpperCase().replace(/[\s-]/g, '');
    async function placaDeLaOT(tdb, ot) {
        const [r] = await tdb.promise().query('SELECT placa FROM ordenes_trabajo WHERE id_ot = ? OR ticket_entrada = ? LIMIT 1', [ot, ot]);
        return r[0] ? normPlaca(r[0].placa) : '';
    }
    // Servicios que se pueden agregar a una OT: los de la placa de la OT y los que no tienen placa. Con ?todas=1 también salen los de otras placas.
    // Las OC ya asignadas a una OT salen igual (la pantalla las muestra tachadas).
    router.get('/ot-servicios-disponibles', async (req, res) => {
        try {
            const tdb = req.db || db;
            const placaOT = await placaDeLaOT(tdb, req.query.ot || '');
            const todas = req.query.todas === '1' || !placaOT;
            const base = `FROM entradas_inv WHERE LOWER(tipo_orden) = 'orden de servicio' AND LOWER(estado) IN (?)`;
            const coincide = `(TRIM(COALESCE(placa, '')) = '' OR ${PLACA_SQL('placa')} = ?)`;
            const [rows] = await tdb.promise().query(
                `SELECT id, fecha, proveedor_nombre, moneda, total_pen, estado, ot_id, ot_servicio_agregado, motivo_entrada, placa,
                        (SELECT GROUP_CONCAT(d.descripcion SEPARATOR ' · ') FROM detalle_entradas_inv d WHERE d.entrada_id = entradas_inv.id) AS descripcion
                 ${base} ${todas ? '' : `AND ${coincide}`}
                 ORDER BY fecha DESC, id DESC LIMIT 300`, todas ? [ESTADOS_PROCESADO] : [ESTADOS_PROCESADO, placaOT]);
            let ocultas = 0;
            if (!todas) {
                const [[c]] = await tdb.promise().query(`SELECT COUNT(*) AS n ${base} AND NOT ${coincide}`, [ESTADOS_PROCESADO, placaOT]);
                ocultas = Number(c.n) || 0;
            }
            res.json({ ok: true, data: rows, placa: placaOT || null, ocultas, todas });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });
    router.post('/ot-servicios', async (req, res) => {
        const ot = String(req.body?.ot || '').trim();
        const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(String).filter(Boolean) : [];
        if (!ot || !ids.length) return res.status(400).json({ ok: false, error: 'Indica la OT y las OC a agregar' });
        try {
            if (req.body?.otraPlaca !== true) {
                const placaOT = await placaDeLaOT(req.db || db, ot);
                if (placaOT) {
                    const [otras] = await (req.db || db).promise().query(
                        `SELECT id, placa FROM entradas_inv WHERE id IN (?) AND TRIM(COALESCE(placa, '')) <> '' AND ${PLACA_SQL('placa')} <> ?`, [ids, placaOT]);
                    if (otras.length) return res.status(409).json({ ok: false, error: `${otras.map(o => `${o.id} es de la placa ${o.placa}`).join(', ')}; esta OT es de ${placaOT}. Si es correcto, agrégala marcando «Incluir otras placas».` });
                }
            }
            const [r] = await (req.db || db).promise().query(
                `UPDATE entradas_inv SET ot_id = ?, ot_servicio_agregado = 1
                 WHERE id IN (?) AND LOWER(tipo_orden) = 'orden de servicio'
                   AND LOWER(estado) IN (?) AND (ot_id IS NULL OR ot_id = '' OR ot_servicio_agregado = 0)`, [ot, ids, ESTADOS_PROCESADO]);
            if (logAudit) logAudit(req, 'TALLER', 'AGREGAR_SERVICIO_OT', `Agregó ${r.affectedRows} OC de servicio a la OT ${ot}`);
            res.json({ ok: true, agregados: r.affectedRows });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });
    router.delete('/ot-servicios/:id', async (req, res) => {
        const ot = String(req.query.ot || '').trim();
        if (!ot) return res.status(400).json({ ok: false, error: 'Indica la OT' });
        try {
            // En una OT cerrada no se quita ningún servicio: el costo ya quedó firmado
            const [ots] = await (req.db || db).promise().query('SELECT estado FROM ordenes_trabajo WHERE id_ot = ? OR ticket_entrada = ? LIMIT 1', [ot, ot]);
            if (ots[0] && ['finalizado', 'cerrada', 'cerrado'].includes(String(ots[0].estado || '').toLowerCase())) {
                return res.status(409).json({ ok: false, error: 'La OT está cerrada: no se pueden quitar sus servicios' });
            }
            const [r] = await (req.db || db).promise().query(
                `UPDATE entradas_inv SET ot_servicio_agregado = 0
                 WHERE id = ? AND ot_id = ? AND LOWER(tipo_orden) = 'orden de servicio'`, [req.params.id, ot]);
            if (logAudit) logAudit(req, 'TALLER', 'QUITAR_SERVICIO_OT', `Quitó la OC ${req.params.id} de la OT ${ot}`);
            res.json({ ok: true, quitados: r.affectedRows });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });

    router.get('/ordenes-trabajo', (req, res) => {
        const targetDb = req.db || db;
        const sql = `
        SELECT o.*,
            r.rampa AS rampa_origen,
            r.situacion AS situacion,
            ${COSTO_OT_SQL} AS costo_total
        FROM ordenes_trabajo o
        LEFT JOIN taller_rampas r ON r.id = o.id_rampa
        ORDER BY o.fecha_ingreso DESC`;
        targetDb.query(sql, (err, rows) => {
            if (!err) {
                // Marca reporte_desvinculado=true si la OT apunta a un reporte de falla que ya no existe
                return targetDb.query('SELECT id, folio FROM reportes_fallas', (errR, reps) => {
                    const lista = rows || [];
                    if (!errR && reps) {
                        const ids = new Set(reps.map(r => String(r.id)));
                        const folios = new Set(reps.map(r => String(r.folio)));
                        lista.forEach(o => {
                            let d = {};
                            try { d = typeof o.detalles_json === 'string' ? JSON.parse(o.detalles_json) : (o.detalles_json || {}); } catch (e) { }
                            if (!d || typeof d !== 'object') return;
                            const tieneRef = d.id_reporte_falla || d.folio_reporte;
                            if (!tieneRef) return;
                            const existe = (d.id_reporte_falla && ids.has(String(d.id_reporte_falla))) || (d.folio_reporte && folios.has(String(d.folio_reporte)));
                            if (!existe) o.reporte_desvinculado = true;
                        });
                    }
                    res.json(lista);
                });
            }
            if (err) {
                console.error('Error en /ordenes-trabajo:', err);
                targetDb.query("SELECT * FROM ordenes_trabajo ORDER BY fecha_ingreso DESC", (err2, rows2) => {
                    if (err2) return res.json([]);
                    return res.json(rows2 || []);
                });
                return;
            }
            res.json(rows || []);
        });
    });

    // Nueva OT desde el detalle de una rampa: la OT principal queda completa (como las que genera el reporte de fallas)
    // y cada trabajo entra con su técnico. Placa, fechas y km salen de la rampa.
    router.post('/ordenes-trabajo/desde-rampa', (req, res) => {
        const b = req.body || {};
        const targetDb = req.db || db;
        const idRampa = String(b.id_rampa || '').trim();
        const tipo = String(b.tipo_ot || '').trim() || 'Correctivo';
        const sub = String(b.sub_tipo || '').trim();
        const supervisor = String(b.supervisor || '').trim();
        const usuario = String(b.usuario || '').trim() || 'Sistema';
        const trabajos = (Array.isArray(b.trabajos) ? b.trabajos : []).map(x => ({ desc: String(x.desc || '').trim(), tecnico: String(x.tecnico || '').trim() }));
        if (!idRampa) return res.status(400).json({ error: 'Falta la rampa' });
        if (!sub) return res.status(400).json({ error: 'Elige el subtipo de la OT' });
        if (!supervisor) return res.status(400).json({ error: 'Elige el supervisor responsable' });
        if (!trabajos.length || trabajos.some(x => !x.desc || !x.tecnico)) return res.status(400).json({ error: 'Cada trabajo necesita descripción y técnico' });

        targetDb.query('SELECT * FROM taller_rampas WHERE id = ?', [idRampa], (errR, filas) => {
            if (errR) return res.status(500).json({ error: errR.message });
            const r = filas && filas[0];
            if (!r) return res.status(404).json({ error: 'Rampa no encontrada' });
            const placa = String(r.placa || '').trim().toUpperCase();
            if (!placa) return res.status(400).json({ error: 'La rampa no tiene placa: no se puede crear la OT' });

            const dia = d => (d instanceof Date
                ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
                : String(d || '').slice(0, 10));
            const dtIngreso = `${dia(r.fecha_ingreso) || hoyLima()} ${r.hora_ingreso || '00:00:00'}`;
            const dtSalida = r.fecha_salida ? `${dia(r.fecha_salida)} ${r.hora_salida || '00:00:00'}` : null;
            const km = parseInt(b.km, 10) || parseInt(r.km, 10) || 0;
            const tecnicos = Array.from(new Set(trabajos.map(x => x.tecnico)));
            const situacion = String(b.situacion || '').trim() || 'En atención';

            generarId(targetDb, 'ordenes_trabajo', 'id_ot', 'OT', new Date().getFullYear(), (nuevoId) => {
                const detalles = {
                    origen: 'Status de rampa', id_rampa: idRampa, rampa: r.rampa, placa,
                    km, km_tablero: km,
                    tipo_ot: tipo, tipo_mantenimiento: tipo, sub_tipo: sub, subtipo_ot: sub,
                    supervisor, tecnico_lider: supervisor, tecnicos, tecnicos_str: tecnicos.join(', '),
                    situacion, situacion_inicial: situacion,
                    descripcion_falla: trabajos.map(x => `• ${x.desc}`).join('\n'),
                    motivo: trabajos.map(x => x.desc).join(' · '),
                    trabajos_det: trabajos,
                    observaciones: String(b.observaciones || '').trim() || null,
                    chofer: r.conductor || '', reportado_por: r.creado_por || '',
                    fecha_ingreso: dtIngreso, fecha_inicio_ot: dtIngreso, fecha_hora_salida: dtSalida,
                    historial: [{ fase: 'Recepción', fecha: new Date().toISOString(), usuario }],
                };
                targetDb.query(
                    `INSERT INTO ordenes_trabajo (ticket_entrada, id_ot, placa, estado, detalles_json, creado_por, fecha_ingreso, fecha_inicio_ot, fecha_hora_salida, id_rampa)
                     VALUES (?, ?, ?, 'Abierto', ?, ?, ?, ?, ?, ?)`,
                    [nuevoId, nuevoId, placa, JSON.stringify(detalles), usuario, dtIngreso, dtIngreso, dtSalida, idRampa],
                    (errOt) => {
                        if (errOt) return res.status(500).json({ error: errOt.message });
                        const filasT = trabajos.map((x, i) => [`${nuevoId}-${i + 1}`, nuevoId, placa, x.desc, x.tecnico, 'En Proceso',
                            JSON.stringify({ origen: 'rampa', falla_reportada: x.desc, personal: x.tecnico || '' })]);
                        targetDb.query('INSERT INTO trabajos_ot (id_ot, ticket_visita, placa, trabajo_realizado, tecnico, estado, detalles_json) VALUES ?', [filasT], (errT) => {
                            if (errT) return res.status(500).json({ error: errT.message });
                            if (typeof logAudit === 'function') logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'CREÓ', `Creó la OT ${nuevoId} desde la rampa ${r.rampa} (${placa})`);
                            res.json({ ok: true, id: nuevoId, id_ot: nuevoId });
                        });
                    }
                );
            });
        });
    });

    // Quién hace cada cosa se toma de la sesión: nunca queda anónimo ni depende de lo que envíe la pantalla
    const quienEs = (req, respaldo) => String((req.user && (req.user.nombre || req.user.correo)) || respaldo || '').trim().slice(0, 150) || null;

    router.post('/ordenes-trabajo', (req, res) => {
        const { placa, estado, fecha_ingreso, detalles_json, id_rampa } = req.body;
        const creado_por = quienEs(req, req.body.creado_por);
        if (!placa) return res.status(400).json({ error: 'placa es requerida' });
        const anio = new Date().getFullYear();
        const detJson = typeof detalles_json === 'string' ? detalles_json : JSON.stringify(detalles_json || {});
        generarId(req.db || db, 'ordenes_trabajo', 'id_ot', 'OT', anio, (nuevoId) => {
            const targetDb = req.db || db;
            targetDb.query(
                `INSERT INTO ordenes_trabajo (ticket_entrada, id_ot, placa, estado, detalles_json, creado_por, fecha_ingreso, id_rampa)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [nuevoId, nuevoId, placa.toUpperCase(), estado || 'Pendiente', detJson, creado_por || '', fecha_ingreso || ahoraLima(), id_rampa || null],
                (err, result) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (typeof logAudit === 'function') {
                        logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'CREÓ', `Creó Orden de Trabajo ${nuevoId} para unidad ${placa.toUpperCase()}`);
                    }
                    _sincronizarEstadoReportesFallas(targetDb);
                    res.json({ ok: true, id: result.insertId, id_ot: nuevoId });
                }
            );
        });
    });

    // Regla de tiempos de la OT: el ingreso nunca es posterior al inicio, y la salida nunca es anterior al inicio.
    const AJUSTE_INGRESO_OT = 'UPDATE ordenes_trabajo SET fecha_ingreso = fecha_inicio_ot WHERE ticket_entrada = ? AND fecha_inicio_ot IS NOT NULL AND fecha_ingreso > fecha_inicio_ot';

    router.put('/ordenes-trabajo/:id/fechas', (req, res) => {
        const ticketId = req.params.id;
        const { fecha_inicio_ot, fecha_hora_salida } = req.body;

        // Convert undefined to null for SQL
        const fInicio = fecha_inicio_ot ? fecha_inicio_ot : null;
        const fSalida = fecha_hora_salida ? fecha_hora_salida : null;
        const targetDb = req.db || db;

        if (fInicio && fSalida && new Date(String(fSalida).replace(' ', 'T')) < new Date(String(fInicio).replace(' ', 'T'))) {
            return res.status(400).json({ error: 'La hora de salida no puede ser anterior al inicio de la OT.' });
        }
        targetDb.query(
            "UPDATE ordenes_trabajo SET fecha_inicio_ot=?, fecha_hora_salida=? WHERE ticket_entrada=?",
            [fInicio, fSalida, ticketId],
            (err) => {
                if (err) return res.status(500).json({ error: err.message });
                targetDb.query(AJUSTE_INGRESO_OT, [ticketId], () => {});
                if (typeof logAudit === 'function') {
                    logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'MODIFICÓ', `Editó fechas de OT ${ticketId}`);
                }
                res.json({ ok: true });
            }
        );
    });

    router.put('/ordenes-trabajo/:id', (req, res) => {
        const ticketId = req.params.id;
        const { accion, estado, detalles_json, fecha_hora_salida, detalles_cierre, usuario } = req.body;
        const targetDb = req.db || db;

        if (accion === 'iniciar') {
            const { fecha_inicio } = req.body;
            const iniciado_por = quienEs(req, req.body.iniciado_por);
            let q = "UPDATE ordenes_trabajo SET estado='En Proceso', fecha_inicio_ot=CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00'), iniciado_por=? WHERE ticket_entrada=?";
            let params = [iniciado_por || null, ticketId];

            if (fecha_inicio) {
                q = "UPDATE ordenes_trabajo SET estado='En Proceso', fecha_inicio_ot=?, iniciado_por=? WHERE ticket_entrada=?";
                params = [fecha_inicio, iniciado_por || null, ticketId];
            }

            targetDb.query(
                q,
                params,
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    targetDb.query(AJUSTE_INGRESO_OT, [ticketId], () => {});
                    if (typeof logAudit === 'function') {
                        logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'INICIÓ', `Inició trabajos de OT ${ticketId}`);
                    }
                    _sincronizarEstadoReportesFallas(targetDb);
                    res.json({ ok: true });
                }
            );
            return;
        }

        if (accion === 'pausar') {
            const { motivo } = req.body;
            const pausado_por = quienEs(req, req.body.pausado_por);
            if (!motivo || !motivo.trim()) return res.status(400).json({ error: 'El motivo de pausa es requerido' });
            targetDb.query('SELECT fecha_pausa1,fecha_pausa2,fecha_pausa3 FROM ordenes_trabajo WHERE ticket_entrada=?', [ticketId], (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!rows.length) return res.status(404).json({ error: 'OT no encontrada' });
                const r = rows[0];
                let slot = 0;
                if (!r.fecha_pausa1) slot = 1;
                else if (!r.fecha_pausa2) slot = 2;
                else if (!r.fecha_pausa3) slot = 3;
                else return res.status(400).json({ error: 'Límite de 3 pausas alcanzado' });
                targetDb.query(
                    `UPDATE ordenes_trabajo SET estado='Pausada', fecha_pausa${slot}=CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00'), motivo_pausa${slot}=?, pausado_por${slot}=? WHERE ticket_entrada=?`,
                    [motivo.trim(), pausado_por || null, ticketId],
                    (err2) => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        if (typeof logAudit === 'function') {
                            logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'PAUSÓ', `Pausó OT ${ticketId} - Motivo: ${motivo.trim()}`);
                        }
                        res.json({ ok: true, slot });
                    }
                );
            });
            return;
        }

        if (accion === 'reanudar') {
            targetDb.query('SELECT fecha_pausa1,fecha_fin_pausa1,fecha_pausa2,fecha_fin_pausa2,fecha_pausa3,fecha_fin_pausa3 FROM ordenes_trabajo WHERE ticket_entrada=?', [ticketId], (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!rows.length) return res.status(404).json({ error: 'OT no encontrada' });
                const r = rows[0];
                let slot = 0;
                if (r.fecha_pausa1 && !r.fecha_fin_pausa1) slot = 1;
                else if (r.fecha_pausa2 && !r.fecha_fin_pausa2) slot = 2;
                else if (r.fecha_pausa3 && !r.fecha_fin_pausa3) slot = 3;
                else return res.status(400).json({ error: 'No hay pausa activa' });
                targetDb.query(
                    `UPDATE ordenes_trabajo SET estado='En Proceso', fecha_fin_pausa${slot}=CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00') WHERE ticket_entrada=?`,
                    [ticketId],
                    (err2) => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        if (typeof logAudit === 'function') {
                            logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'REANUDÓ', `Reanudó trabajos de OT ${ticketId}`);
                        }
                        _sincronizarEstadoReportesFallas(targetDb);
                        res.json({ ok: true, slot });
                    }
                );
            });
            return;
        }

        if (accion === 'anular') {
            targetDb.query("UPDATE ordenes_trabajo SET estado = 'Anulado' WHERE ticket_entrada = ?", [ticketId], (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function') {
                    logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'CANCELÓ', `Anuló OT ${ticketId}`);
                }
                _sincronizarEstadoReportesFallas(targetDb);
                res.json({ ok: true });
            });
            return;
        }

        if (accion === 'reactivar') {
            targetDb.query("UPDATE ordenes_trabajo SET estado = 'En Proceso' WHERE ticket_entrada = ?", [ticketId], (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function') {
                    logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'REACTIVÓ', `Reactivó OT ${ticketId}`);
                }
                _sincronizarEstadoReportesFallas(targetDb);
                res.json({ ok: true });
            });
            return;
        }

        if (accion === 'aprobar') {
            targetDb.query('SELECT detalles_json FROM ordenes_trabajo WHERE ticket_entrada = ?', [ticketId], (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!rows.length) return res.status(404).json({ error: 'OT no encontrada' });
                const raw = rows[0].detalles_json;
                let det = {};
                try { det = typeof raw === 'string' ? JSON.parse(raw) : (raw || {}); } catch (e) { det = {}; }
                det.aprobacion = 'Aprobada';
                targetDb.query('UPDATE ordenes_trabajo SET estado = \'Aprobada\', detalles_json = ? WHERE ticket_entrada = ?',
                    [JSON.stringify(det), ticketId], (err2) => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        if (typeof logAudit === 'function') {
                            logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'APROBÓ', `Aprobó OT ${ticketId}`);
                        }
                        res.json({ ok: true });
                    }
                );
            });
            return;
        }

        if (accion === 'cerrar') {
            const { comentario_cierre, motivos_checklist, km_actual } = req.body;
            const cerrado_por = quienEs(req, req.body.cerrado_por);
            targetDb.query('SELECT detalles_json, placa FROM ordenes_trabajo WHERE ticket_entrada = ?', [ticketId], async (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!rows.length) return res.status(404).json({ error: 'OT no encontrada' });
                const raw = rows[0].detalles_json;
                const placaOT = (rows[0].placa || '').toUpperCase();
                let det = {};
                try { det = typeof raw === 'string' ? JSON.parse(raw) : (raw || {}); } catch (e) { det = {}; }
                det.aprobacion = 'Cerrada';
                det.tecnico_cierre = (detalles_cierre || {}).tecnico_cierre || '';
                det.obs_cierre = (detalles_cierre || {}).obs_cierre || '';
                det.firma = (detalles_cierre || {}).firma || null;
                if (Array.isArray(motivos_checklist)) {
                    det.motivos_cierre_checklist = motivos_checklist;
                }
                const fhSalidaRaw = fecha_hora_salida ? new Date(fecha_hora_salida) : new Date();
                const fhSalida = fhSalidaRaw.toISOString().slice(0, 19).replace('T', ' ');

                // Procesar motivos_checklist -> Sincronizar Backlog
                if (Array.isArray(motivos_checklist) && motivos_checklist.length > 0) {
                    const anioBk = new Date().getFullYear();
                    const kmRegistrado = parseInt(km_actual) || parseInt(det.km) || 0;

                    for (const item of motivos_checklist) {
                        const textoMotivo = (item.texto || item.tarea || '').trim();
                        if (!textoMotivo) continue;

                        if (item.realizado === true) {
                            // Si se realizó y venía de un backlog existente, marcarlo como Realizado
                            if (item.backlog_id || item.id_backlog) {
                                const bId = item.backlog_id || item.id_backlog;
                                // Solo se marca realizado si el motivo tiene su trabajo registrado con fechas; si no, sigue pendiente
                                targetDb.query('SELECT trabajo_realizado FROM trabajos_ot WHERE ticket_visita = ? AND (fecha_trabajo IS NOT NULL OR fecha_salida IS NOT NULL)', [ticketId], (errRegB, regsB) => {
                                    const kB = claveMotivo(textoMotivo);
                                    if (errRegB || !kB || !(regsB || []).some(r => { const t = claveMotivo(r.trabajo_realizado); return t && (t === kB || t.includes(kB) || kB.includes(t)); })) return;
                                    targetDb.query(
                                        "UPDATE ot_backlog SET estado = 'Realizado' WHERE id = ? OR backlog_id = ?",
                                        [bId, bId],
                                        (errBkUp) => {
                                            if (!errBkUp) console.log(`✅ Backlog ${bId} completado y cerrado por OT ${ticketId}`);
                                        }
                                    );
                                });
                            }
                        } else {
                            // Si NO se realizó y NO viene de un backlog ya registrado como pendiente
                            if (!item.backlog_id && !item.id_backlog) {
                              // Si el motivo ya tiene un trabajo registrado con fechas, no se manda al backlog
                              targetDb.query('SELECT trabajo_realizado FROM trabajos_ot WHERE ticket_visita = ? AND (fecha_trabajo IS NOT NULL OR fecha_salida IS NOT NULL)', [ticketId], (errReg, regs) => {
                                const kMot = claveMotivo(textoMotivo);
                                if (!errReg && kMot && (regs || []).some(r => { const t = claveMotivo(r.trabajo_realizado); return t && (t === kMot || t.includes(kMot) || kMot.includes(t)); })) return;
                                generarId(req.db || db, 'ot_backlog', 'backlog_id', 'BK', anioBk, (nuevoBkId) => {
                                    targetDb.query(
                                        `INSERT INTO ot_backlog (backlog_id, placa, km, tema, tarea, reportado_por, fecha_reporte, estado, creado_por, ticket_ot)
                                     VALUES (?, ?, ?, 'Pendiente de OT', ?, ?, CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00'), 'Pendiente', ?, ?)`,
                                        [nuevoBkId, placaOT, kmRegistrado, textoMotivo, cerrado_por || 'Taller', cerrado_por || 'Sistema', ticketId],
                                        (errBkIns) => {
                                            if (!errBkIns) console.log(`📋 Auto-Backlog generado: ${nuevoBkId} para ${placaOT} (${textoMotivo})`);
                                        }
                                    );
                                });
                              });
                            }
                        }
                    }
                }

                targetDb.query(
                    'UPDATE ordenes_trabajo SET estado=?, detalles_json=?, fecha_hora_salida=?, comentario_cierre=?, cerrado_por=? WHERE ticket_entrada=?',
                    ['Finalizado', JSON.stringify(det), fhSalida,
                        comentario_cierre || (detalles_cierre || {}).obs_cierre || null,
                        cerrado_por || null, ticketId],
                    (err2) => {
                        targetDb.query(AJUSTE_INGRESO_OT, [ticketId], () => {});
                        if (err2) return res.status(500).json({ error: err2.message });
                        if (typeof logAudit === 'function') {
                            logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'FINALIZÓ', `Finalizó y cerró OT ${ticketId} para unidad ${placaOT}`);
                        }
                        _sincronizarEstadoReportesFallas(targetDb);
                        // Aviso de fin de OT (regla "Fin de OT o salida de rampa"); un solo aviso por unidad en 15 minutos
                        eventosNotif.notificar(targetDb, 'ot_fin_rampa', eventosNotif.avisoSalidaTaller({
                            placa: placaOT, ot: ticketId, rampa: det.rampa || det.id_rampa || '',
                            tecnicos: [].concat(det.tecnicos || []).filter(Boolean), por: cerrado_por || '',
                        }), { dedupeMin: 15 });
                        res.json({ ok: true });
                    }
                );
            });
            return;
        }

        if (accion === 'editar') {
            const { tipo_ot, sub_tipo, supervisor, situacion_inicial, motivo, km, tecnicos, trabajos_det } = req.body;
            targetDb.query('SELECT detalles_json, id_rampa, placa FROM ordenes_trabajo WHERE ticket_entrada = ?', [ticketId], (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!rows.length) return res.status(404).json({ error: 'OT no encontrada' });
                const raw = rows[0].detalles_json;
                const idRampa = rows[0].id_rampa;
                const placaOT = rows[0].placa;
                let det = {};
                try { det = typeof raw === 'string' ? JSON.parse(raw) : (raw || {}); } catch (e) { det = {}; }
                if (tipo_ot !== undefined) det.tipo_ot = tipo_ot;
                if (sub_tipo !== undefined) det.sub_tipo = sub_tipo;
                if (supervisor !== undefined) det.supervisor = supervisor;
                if (situacion_inicial !== undefined) det.situacion_inicial = situacion_inicial;
                if (motivo !== undefined) det.motivo = motivo;
                if (km !== undefined) {
                    det.km = parseInt(km) || 0;
                    det.km_tablero = parseInt(km) || 0;
                }
                if (req.body.km_gps !== undefined) {
                    det.km_gps = parseInt(req.body.km_gps) || 0;
                }
                // Unidades que se miden en horas (Thermo King): la tabla y el PDF muestran las horas del motor
                if (req.body.horas_motor !== undefined) {
                    const h = Number(req.body.horas_motor);
                    det.horas_motor = Number.isFinite(h) ? h : 0;
                }

                if (tecnicos !== undefined) {
                    const arrTec = Array.isArray(tecnicos) ? tecnicos.filter(Boolean) : (tecnicos ? [tecnicos] : []);
                    det.tecnicos = arrTec;
                    det.tecnicos_str = arrTec.join(', ');
                }
                if (trabajos_det !== undefined) {
                    det.trabajos_det = trabajos_det;
                }

                targetDb.query('UPDATE ordenes_trabajo SET detalles_json = ? WHERE ticket_entrada = ?',
                    [JSON.stringify(det), ticketId], (err2) => {
                        if (err2) return res.status(500).json({ error: err2.message });

                        if (Array.isArray(trabajos_det) && trabajos_det.length > 0) {
                            // Los trabajos ya registrados (con fechas, horas, costo o detalle) NUNCA se borran ni se rehacen al editar la OT:
                            // solo se actualiza el técnico de los que coinciden, se agregan los nuevos y se quitan los que el usuario sacó
                            // y todavía no tenían nada registrado.
                            const norm = (t) => String(t || '').replace(/^\s*\d+[.)-]?\s*/, '').trim().toLowerCase();
                            const objDet = (raw) => { try { return typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch (e) { return {}; } };
                            targetDb.query('SELECT id_ot, trabajo_realizado, tecnico, fecha_trabajo, fecha_salida, detalles_json FROM trabajos_ot WHERE ticket_visita = ? OR id_ot = ?', [ticketId, ticketId], (errT, existentes) => {
                                if (errT) { console.warn('editar OT: no se pudieron leer los trabajos:', errT.message); return; }
                                const filas = existentes || [];
                                const registrado = (f) => !!(f.fecha_trabajo || f.fecha_salida || (parseFloat(objDet(f.detalles_json).costo) || 0) > 0 || objDet(f.detalles_json).realizado_registrado === true);
                                const usados = new Set();
                                const sufijos = filas.map(f => { const m = String(f.id_ot || '').startsWith(ticketId + '-') ? String(f.id_ot).match(/-(\d+)$/) : null; return m ? parseInt(m[1], 10) : 0; });
                                let siguiente = (sufijos.length ? Math.max(...sufijos) : 0) + 1;
                                trabajos_det.forEach((td) => {
                                    const desc = String(td.desc || '').trim();
                                    if (!desc) return;
                                    let f = td.id_trabajo ? filas.find(x => x.id_ot === td.id_trabajo && !usados.has(x.id_ot)) : null;
                                    if (!f) f = filas.find(x => !usados.has(x.id_ot) && norm(x.trabajo_realizado) === norm(desc));
                                    if (f) {
                                        usados.add(f.id_ot);
                                        const tec = String(td.tecnico || '');
                                        const sets = []; const vals = [];
                                        if (tec !== String(f.tecnico || '')) {
                                            sets.push('tecnico = ?'); vals.push(tec);
                                            sets.push('detalles_json = ?'); vals.push(JSON.stringify({ ...objDet(f.detalles_json), personal: tec }));
                                        }
                                        // Solo se cambia el texto de un trabajo que todavía no tiene nada registrado
                                        if (td.id_trabajo && f.id_ot === td.id_trabajo && norm(f.trabajo_realizado) !== norm(desc) && !registrado(f)) { sets.push('trabajo_realizado = ?'); vals.push(desc); }
                                        if (sets.length) targetDb.query('UPDATE trabajos_ot SET ' + sets.join(', ') + ' WHERE id_ot = ?', [...vals, f.id_ot], () => { });
                                    } else {
                                        const nuevoId = `${ticketId}-${siguiente++}`;
                                        targetDb.query('INSERT INTO trabajos_ot (id_ot, ticket_visita, placa, trabajo_realizado, tecnico, estado, detalles_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
                                            [nuevoId, ticketId, placaOT || '', desc, td.tecnico || '', 'En Proceso', JSON.stringify({ personal: td.tecnico || '', costo: 0 })], () => { });
                                    }
                                });
                                // Los que el usuario sacó del formulario: solo se borran si no tenían nada registrado
                                filas.filter(f => !usados.has(f.id_ot) && !registrado(f)).forEach(f => {
                                    targetDb.query('DELETE FROM trabajos_ot WHERE id_ot = ?', [f.id_ot], () => { });
                                });
                            });
                        }

                        if (motivo !== undefined) {
                            if (idRampa) {
                                targetDb.query('UPDATE taller_rampas SET obs = ? WHERE id = ?', [motivo, idRampa]);
                            } else if (placaOT) {
                                targetDb.query('UPDATE taller_rampas SET obs = ? WHERE UPPER(placa) = UPPER(?) AND (situacion != "Finalizado" OR situacion IS NULL) ORDER BY id DESC LIMIT 1', [motivo, placaOT]);
                            }
                        }
                        if (typeof logAudit === 'function') {
                            logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'MODIFICÓ', `Editó datos de OT ${ticketId}`);
                        }
                        res.json({ ok: true });
                    }
                );
            });
            return;
        }

        // Edición general
        const sets = [];
        const params = [];
        if (estado) { sets.push('estado = ?'); params.push(estado); }
        if (detalles_json) { sets.push('detalles_json = ?'); params.push(JSON.stringify(detalles_json)); }
        if (fecha_hora_salida) { sets.push('fecha_hora_salida = ?'); params.push(new Date(fecha_hora_salida).toISOString().slice(0, 19).replace('T', ' ')); }
        if (!sets.length) return res.status(400).json({ error: 'Nada que actualizar' });
        params.push(ticketId);
        targetDb.query('UPDATE ordenes_trabajo SET ' + sets.join(', ') + ' WHERE ticket_entrada = ?', params, (err) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function') {
                logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'MODIFICÓ', `Actualizó estado a ${estado || 'actualizado'} en OT ${ticketId}`);
            }
            _sincronizarEstadoReportesFallas(targetDb);
            res.json({ ok: true });
        });
    });

    router.delete('/ordenes-trabajo/:id', (req, res) => {
        const ticketId = req.params.id;
        const targetDb = req.db || db;
        // Cascade: borrar trabajos, salidas de inv e inspecciones
        targetDb.query('DELETE FROM trabajos_ot WHERE ticket_visita = ?', [ticketId], (err1) => {
            targetDb.query('DELETE FROM salidas_inv WHERE ticket_ot = ?', [ticketId], (err2) => {
                targetDb.query('DELETE FROM inspecciones WHERE id_ot = ?', [ticketId], (err3) => {
                    targetDb.query('DELETE FROM ordenes_trabajo WHERE ticket_entrada = ? OR id_ot = ?', [ticketId, ticketId], (err4) => {
                        if (err4) return res.status(500).json({ error: err4.message });

                        // Desvincular OT eliminada de reportes_fallas
                        targetDb.query("SELECT id, ots_generadas_json FROM reportes_fallas WHERE ots_generadas_json IS NOT NULL", (errRf, rowsRf) => {
                            if (!errRf && rowsRf && rowsRf.length) {
                                rowsRf.forEach(rf => {
                                    try {
                                        let otsArr = JSON.parse(rf.ots_generadas_json || '[]');
                                        if (Array.isArray(otsArr) && otsArr.length) {
                                            const lenAntes = otsArr.length;
                                            otsArr = otsArr.filter(o => o.idOt !== ticketId && o.id_ot !== ticketId && o.ticket_entrada !== ticketId);
                                            if (otsArr.length !== lenAntes) {
                                                const nuevoEstado = otsArr.length === 0 ? 'Pendiente' : 'En Proceso';
                                                targetDb.query("UPDATE reportes_fallas SET ots_generadas_json = ?, estado = ? WHERE id = ?", [JSON.stringify(otsArr), nuevoEstado, rf.id]);
                                            }
                                        }
                                    } catch (e) { }
                                });
                            }
                        });

                        _sincronizarEstadoReportesFallas(targetDb);
                        if (typeof logAudit === 'function') {
                            logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'ELIMINÓ', `Eliminó Orden de Trabajo ${ticketId}`);
                        }
                        res.json({ ok: true });
                    });
                });
            });
        });
    });

    // ── OT TRABAJOS ───────────────────────────────────────────────────

    router.get('/inspecciones-por-ot', (req, res) => {
        const { id_ot } = req.query;
        if (!id_ot) return res.status(400).json({ error: 'id_ot requerido' });
        (req.db || db).query('SELECT * FROM inspecciones WHERE id_ot = ? ORDER BY fecha_ingreso DESC', [id_ot], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    router.get('/ot-trabajos', (req, res) => {
        const tdb = req.db || db;
        const { id_ot, desde, hasta } = req.query;
        const esFecha = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
        let sql = `SELECT t.*, 
                      COALESCE(NULLIF(t.placa, ''), ot.placa, JSON_UNQUOTE(JSON_EXTRACT(t.detalles_json, '$.placa')), '') as placa, 
                      COALESCE(ot.id_ot, t.ticket_visita) as ot_id,
                      ot.detalles_json as ot_detalles_json 
               FROM trabajos_ot t 
               LEFT JOIN ordenes_trabajo ot 
                 ON (ot.ticket_entrada = t.ticket_visita OR ot.id_ot = t.ticket_visita)`;
        const params = [];
        const filtros = [];
        if (id_ot) {
            filtros.push('(t.ticket_visita = ? OR t.id_ot = ?)');
            params.push(id_ot, id_ot);
        }
        // Rango por día (la pantalla lo usa para no cargar toda la tabla)
        if (esFecha(desde) && esFecha(hasta)) {
            filtros.push('DATE(COALESCE(t.fecha_trabajo, t.fecha_creacion)) BETWEEN ? AND ?');
            params.push(desde, hasta);
        }
        if (filtros.length) sql += ' WHERE ' + filtros.join(' AND ');
        sql += ' ORDER BY COALESCE(t.fecha_trabajo, t.fecha_creacion) DESC, t.id_ot DESC';
        tdb.query(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    // Horas por técnico y eficiencia (cálculo compartido en services/horas_tecnicos.js)
    router.get('/ot-horas-tecnicos', (req, res) => {
        const tdb = req.db || db;
        const desde = String(req.query.desde || '');
        const hasta = String(req.query.hasta || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !/^\d{4}-\d{2}-\d{2}$/.test(hasta) || hasta < desde) {
            return res.status(400).json({ error: 'Rango de fechas inválido (AAAA-MM-DD).' });
        }
        // La placa real está en la OT o en los detalles cuando la fila de trabajo no la trae (misma regla que /ot-trabajos)
        const sql = `SELECT t.*,
                            COALESCE(NULLIF(t.placa, ''),
                                     (SELECT ot.placa FROM ordenes_trabajo ot WHERE ot.ticket_entrada = t.ticket_visita OR ot.id_ot = t.ticket_visita LIMIT 1),
                                     JSON_UNQUOTE(JSON_EXTRACT(t.detalles_json, '$.placa')), '') AS placa_resuelta
                     FROM trabajos_ot t
                     WHERE t.fecha_trabajo IS NOT NULL
                       AND DATE(t.fecha_trabajo) BETWEEN ? AND ?
                     ORDER BY t.fecha_trabajo ASC, t.id_ot ASC`;
        tdb.query(sql, [desde, hasta], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const trabajos = rows.map(t => ({
                ...t,
                placa: t.placa_resuelta || t.placa || '',
                fecha_trabajo: fechaNaive(t.fecha_trabajo),
                fecha_salida: fechaNaive(t.fecha_salida),
                horas: horasDeTrabajo(t),
            }));
            res.json({ ...calcularHorasTecnicos(rows, desde, hasta), trabajos });
        });
    });

    // Registra técnicos en trabajos que no los tienen. No cambia ningún otro dato del trabajo.
    // Personal disponible para elegir: catálogo taller_personal + nombres ya registrados en trabajos
    router.get('/ot-tecnicos-disponibles', (req, res) => {
        const tdb = req.db || db;
        tdb.query("SELECT nombre FROM taller_personal WHERE nombre IS NOT NULL AND TRIM(nombre) <> ''", (err, catalogo) => {
            if (err) return res.status(500).json({ error: err.message });
            tdb.query("SELECT DISTINCT tecnico FROM trabajos_ot WHERE tecnico IS NOT NULL AND TRIM(tecnico) <> ''", (err2, usados) => {
                if (err2) return res.status(500).json({ error: err2.message });
                const nombres = new Set();
                const agregar = v => String(v || '').split(',').map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean).forEach(n => nombres.add(n));
                (catalogo || []).forEach(r => agregar(r.nombre));
                (usados || []).forEach(r => agregar(r.tecnico));
                res.json([...nombres].sort((a, b) => a.localeCompare(b, 'es')));
            });
        });
    });

    // Último día con trabajos registrados (para no mostrar una lista vacía cuando hoy no hay nada)
    router.get('/ot-ultimo-dia', (req, res) => {
        (req.db || db).query("SELECT DATE_FORMAT(MAX(COALESCE(fecha_trabajo, fecha_creacion)), '%Y-%m-%d') AS fecha FROM trabajos_ot", (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ fecha: rows[0]?.fecha ?? null });
        });
    });

    // Registra técnicos por trabajo: items = [{ id, tecnicos: [...] }]. Solo llena trabajos sin técnico.
    router.post('/ot-trabajos/regularizar-tecnicos', (req, res) => {
        const tdb = req.db || db;
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        const limpios = [];
        const vistos = new Set();
        for (const it of items) {
            const id = String(it?.id ?? '').trim();
            const tecnicos = [...new Set((Array.isArray(it?.tecnicos) ? it.tecnicos : [])
                .map(x => String(x).trim().replace(/\s+/g, ' ')).filter(Boolean))];
            if (!id || !tecnicos.length || vistos.has(id)) continue;
            vistos.add(id);
            limpios.push({ id, texto: tecnicos.join(', ') });
        }
        if (!limpios.length) return res.status(400).json({ error: 'Elige al menos un técnico en algún trabajo.' });
        if (limpios.length > 500) return res.status(400).json({ error: 'Máximo 500 trabajos por vez.' });
        const casos = limpios.map(() => 'WHEN ? THEN ?').join(' ');
        const params = [...limpios.flatMap(i => [i.id, i.texto]), limpios.map(i => i.id)];
        tdb.query(`UPDATE trabajos_ot SET tecnico = CASE id_ot ${casos} END WHERE id_ot IN (?) AND (tecnico IS NULL OR TRIM(tecnico) = '')`, params, (err, r) => {
            if (err) return res.status(500).json({ error: err.message });
            logAudit(req, 'MANTENIMIENTO', 'Taller & OT', 'MODIFICÓ', `Registró técnicos en ${r.affectedRows} trabajo(s) sin técnico`);
            res.json({ ok: true, actualizados: r.affectedRows });
        });
    });

    // Texto comparable de un motivo o tarea (sin «falla manual:», acentos ni mayúsculas)
    const claveMotivo = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/^\s*[•\d.)-]+\s*/, '').replace(/^falla manual\s*:\s*/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
    // Si un trabajo con fechas responde a una tarea del backlog ligada a la OT, esa tarea ya está realizada
    function sincronizarBacklogConTrabajo(tdb, ticket, texto, ini, fin) {
        if (!ticket || !(ini || fin)) return;
        const k = claveMotivo(texto);
        if (!k) return;
        tdb.query("SELECT id, tarea FROM ot_backlog WHERE ticket_ot = ? AND estado NOT IN ('Realizado', 'Completado', 'Anulado')", [ticket], (err, filas) => {
            if (err || !filas) return;
            const ids = filas.filter(b => { const t = claveMotivo(b.tarea); return t && (t === k || t.includes(k) || k.includes(t)); }).map(b => b.id);
            if (ids.length) tdb.query("UPDATE ot_backlog SET estado = 'Realizado' WHERE id IN (?)", [ids], () => { });
        });
    }

    // Regla: si se registra el trabajo realizado, el inicio y el fin son obligatorios. En una OT ya cerrada no se exige.
    function validarInicioFin(tdb, ticket, texto, ini, fin, cb) {
        if (!String(texto || '').trim() || (ini && fin)) return cb(null);
        tdb.query('SELECT estado FROM ordenes_trabajo WHERE ticket_entrada = ? OR id_ot = ? LIMIT 1', [ticket, ticket], (err, filas) => {
            if (err) return cb(null);
            const estado = filas && filas[0] ? String(filas[0].estado || '') : '';
            if (['Finalizado', 'Cerrada', 'Anulada', 'Anulado'].includes(estado)) return cb(null);
            cb('Si registras el trabajo realizado debes indicar la fecha y hora de inicio y de fin.');
        });
    }

    router.post('/ot-trabajos', (req, res, next) => {
        validarInicioFin(req.db || db, req.body.ticket_visita, req.body.trabajo_realizado, req.body.fecha_trabajo, req.body.fecha_salida,
            (msg) => (msg ? res.status(400).json({ error: msg }) : next()));
    });
    router.post('/ot-trabajos', (req, res) => {
        // ticket_visita del body = ticket_entrada de la OT (FK de asociación al OT)
        const { ticket_visita: ticketEntrada, trabajo_realizado, fecha_trabajo, fecha_salida, creado_por, detalles_json } = req.body;
        sincronizarBacklogConTrabajo(req.db || db, ticketEntrada, trabajo_realizado, fecha_trabajo, fecha_salida);
        const anio = new Date().getFullYear();
        const detJson = typeof detalles_json === 'string' ? detalles_json : JSON.stringify(detalles_json || {});
        const personal = (typeof detalles_json === 'object' && detalles_json) ? (detalles_json.personal || '') : '';
        // Generar id_ot único (TR-YYYY-NNN); ticket_visita = FK al ticket_entrada del OT
        generarId(req.db || db, 'trabajos_ot', 'id_ot', 'TR', anio, (nuevoId) => {
            (req.db || db).query(
                `INSERT INTO trabajos_ot (id_ot, ticket_visita, estado, trabajo_realizado, tecnico, fecha_trabajo, fecha_salida, creado_por, detalles_json)
             VALUES (?, ?, 'Pendiente', ?, ?, ?, ?, ?, ?)`,
                [nuevoId, ticketEntrada || '', trabajo_realizado || '', personal, fecha_trabajo || null, fecha_salida || null, creado_por || '', detJson],
                (err, result) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                    res.json({ ok: true, id: result.insertId, id_ot: nuevoId, ticket_visita: ticketEntrada });
                }
            );
        });
    });

    router.post('/ot-trabajos/bulk-import', async (req, res) => {
        const { items } = req.body;
        if (!Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: 'No se enviaron registros para importar.' });
        }

        const anio = new Date().getFullYear();
        let creados = 0;
        let errores = 0;

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const ticketEntrada = item.ticket_visita || item.ot || item.id_ot || '';
            const placa = item.placa || item.vehiculo || '';
            const trabajoRealizado = item.trabajo_realizado || item.descripcion || '';
            const fechaTrabajo = item.fecha_trabajo || null;
            const fechaSalida = item.fecha_salida || null;
            const creadoPor = item.creado_por || (req.body && req.body.usuario) || 'Importación Masiva';

            let personal = item.personal || item.tecnico || '';
            let costo = parseFloat(item.costo || 0) || 0;
            let detObj = item.detalles_json ? (typeof item.detalles_json === 'object' ? item.detalles_json : JSON.parse(item.detalles_json)) : { personal, costo, placa };
            if (!detObj.personal) detObj.personal = personal;
            if (detObj.costo == null) detObj.costo = costo;
            if (!detObj.placa) detObj.placa = placa;

            const detJson = JSON.stringify(detObj);

            try {
                await new Promise((resolve, reject) => {
                    generarId(req.db || db, 'trabajos_ot', 'id_ot', 'TR', anio, (nuevoId) => {
                        (req.db || db).query(
                            `INSERT INTO trabajos_ot (id_ot, ticket_visita, placa, estado, trabajo_realizado, tecnico, fecha_trabajo, fecha_salida, creado_por, detalles_json)
                         VALUES (?, ?, ?, 'Pendiente', ?, ?, ?, ?, ?, ?)`,
                            [nuevoId, ticketEntrada, placa, trabajoRealizado, personal, fechaTrabajo, fechaSalida, creadoPor, detJson],
                            (err, result) => {
                                if (err) reject(err);
                                else resolve(result);
                            }
                        );
                    });
                });
                creados++;
            } catch (e) {
                console.error('Error insertando trabajo masivo:', e);
                errores++;
            }
        }

        res.json({ ok: true, creados, errores, total: items.length });
    });

    router.put('/ot-trabajos/:id', (req, res) => {
        const idTrabajo = req.params.id;
        const { accion } = req.body;
        if (accion === 'editar') {
            const { trabajo_realizado, fecha_trabajo, fecha_salida, personal, costo, estado, realizado_registrado } = req.body;
            const tdbT = req.db || db;
            tdbT.query(`SELECT detalles_json, ticket_visita FROM trabajos_ot WHERE (id_ot = ? AND id_ot != '') OR (id_ot = '' AND ticket_visita = ?) LIMIT 1`, [idTrabajo, idTrabajo], (errSel, filasSel) => {
            validarInicioFin(tdbT, filasSel && filasSel[0] ? filasSel[0].ticket_visita : '', trabajo_realizado, fecha_trabajo, fecha_salida, (msgValid) => {
            if (msgValid) return res.status(400).json({ error: msgValid });
            sincronizarBacklogConTrabajo(tdbT, filasSel && filasSel[0] ? filasSel[0].ticket_visita : '', trabajo_realizado, fecha_trabajo, fecha_salida);
            let detPrevio = {};
            try { const raw = filasSel && filasSel[0] ? filasSel[0].detalles_json : null; detPrevio = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch (e) { detPrevio = {}; }
            const detNuevo = { ...detPrevio, personal: personal || '', costo: parseFloat(costo) || 0 };
            if (realizado_registrado !== undefined) detNuevo.realizado_registrado = !!realizado_registrado;
            const detJson = JSON.stringify(detNuevo);
            // Fallback: registros viejos pueden tener id_ot vacío → usar ticket_visita
            tdbT.query(
                `UPDATE trabajos_ot SET trabajo_realizado=?, tecnico=?, fecha_trabajo=?, fecha_salida=?, detalles_json=?, estado=?
             WHERE (id_ot = ? AND id_ot != '') OR (id_ot = '' AND ticket_visita = ?)`,
                [trabajo_realizado || '', personal || '', fecha_trabajo || null, fecha_salida || null, detJson, estado || 'Pendiente', idTrabajo, idTrabajo],
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
                }
            );
            });
            });
            return;
        }
        res.status(400).json({ error: 'Acción desconocida' });
    });

    // ── Evidencias de cada trabajo: fotos, videos y PDF. Viven en detalles_json.adjuntos (sin tabla nueva); el archivo, en S3. ──
    const MAX_ADJUNTOS_TRABAJO = 30;
    const TIPO_ADJ_EXT = { jpg: 'foto', jpeg: 'foto', png: 'foto', webp: 'foto', gif: 'foto', heic: 'foto', heif: 'foto', pdf: 'pdf', mp4: 'video', mov: 'video', webm: 'video', m4v: 'video', '3gp': 'video', avi: 'video', mkv: 'video' };
    const tipoAdjunto = (nombre, mime) => {
        if (/^video\//.test(mime || '')) return 'video';
        if (/^image\//.test(mime || '')) return 'foto';
        if (mime === 'application/pdf') return 'pdf';
        return TIPO_ADJ_EXT[String(nombre || '').split('?')[0].split('.').pop().toLowerCase()] || 'foto';
    };
    const subidaAdjunto = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024, files: 1 } });
    const DONDE_TRABAJO = "((id_ot = ? AND id_ot != '') OR (id_ot = '' AND ticket_visita = ?))";
    const leerTrabajoAdj = async (p, id) => {
        const [rows] = await p.query(`SELECT id_ot, detalles_json FROM trabajos_ot WHERE ${DONDE_TRABAJO} LIMIT 1`, [id, id]);
        if (!rows.length) return null;
        let det = {};
        try { const raw = rows[0].detalles_json; det = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch (e) { det = {}; }
        if (!det || typeof det !== 'object') det = {};
        return { det, adjuntos: Array.isArray(det.adjuntos) ? det.adjuntos : [] };
    };
    const guardarAdjuntos = (p, id, det, adjuntos) =>
        p.query(`UPDATE trabajos_ot SET detalles_json = ? WHERE ${DONDE_TRABAJO}`, [JSON.stringify({ ...det, adjuntos }), id, id]);
    const firmarAdjuntos = (adjuntos) => Promise.all(adjuntos.map(async a => {
        let url = a.url;
        const key = s3KeyFromUrl(a.url);
        if (key) { try { url = await getPresignedUrlEstable(key); } catch (e) { /* queda la dirección guardada */ } }
        return { id: a.id, url, nombre: a.nombre || null, tipo: a.tipo || 'foto', subido_por: a.subido_por || null, creado_en: a.creado_en || null };
    }));
    const usuarioAdj = req => String((req.user && (req.user.nombre || req.user.correo)) || 'sistema').slice(0, 150);

    router.get('/ot-trabajos/:id/adjuntos', async (req, res) => {
        try {
            const t = await leerTrabajoAdj((req.db || db).promise(), req.params.id);
            if (!t) return res.status(404).json({ ok: false, error: 'Trabajo no encontrado.' });
            res.json({ ok: true, data: await firmarAdjuntos(t.adjuntos) });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });

    router.post('/ot-trabajos/:id/adjuntos', subidaAdjunto.single('archivo'), async (req, res) => {
        try {
            const p = (req.db || db).promise();
            const a = req.file;
            if (!a || !(/^(image|video)\//.test(a.mimetype) || a.mimetype === 'application/pdf')) return res.status(400).json({ ok: false, error: 'Adjunta una foto, un PDF o un video.' });
            const t = await leerTrabajoAdj(p, req.params.id);
            if (!t) return res.status(404).json({ ok: false, error: 'Trabajo no encontrado.' });
            if (t.adjuntos.length >= MAX_ADJUNTOS_TRABAJO) return res.status(400).json({ ok: false, error: `Cada trabajo admite hasta ${MAX_ADJUNTOS_TRABAJO} archivos.` });
            const ext = (String(a.originalname || '').split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
            const adjId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
            const url = await uploadToS3(a.buffer, `taller/ot-trabajos/${String(req.params.id).replace(/[^A-Za-z0-9_-]/g, '_')}/${adjId}.${ext}`, a.mimetype);
            const nuevo = { id: adjId, url, nombre: String(a.originalname || '').slice(0, 255), tipo: tipoAdjunto(a.originalname, a.mimetype), subido_por: usuarioAdj(req), creado_en: new Date().toISOString() };
            // Se vuelve a leer justo antes de guardar, por si otro archivo se subió mientras tanto
            const t2 = await leerTrabajoAdj(p, req.params.id);
            await guardarAdjuntos(p, req.params.id, t2.det, [...t2.adjuntos, nuevo]);
            if (typeof logAudit === 'function') logAudit(req, 'taller', 'CREÓ', `/ot-trabajos/${req.params.id}/adjuntos`);
            res.json({ ok: true, data: await firmarAdjuntos([...t2.adjuntos, nuevo]) });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });

    router.delete('/ot-trabajos/:id/adjuntos/:adjId', async (req, res) => {
        try {
            const p = (req.db || db).promise();
            const t = await leerTrabajoAdj(p, req.params.id);
            if (!t) return res.status(404).json({ ok: false, error: 'Trabajo no encontrado.' });
            const a = t.adjuntos.find(x => x.id === req.params.adjId);
            if (!a) return res.status(404).json({ ok: false, error: 'El archivo no existe.' });
            const resto = t.adjuntos.filter(x => x.id !== req.params.adjId);
            await guardarAdjuntos(p, req.params.id, t.det, resto);
            const k = s3KeyFromUrl(a.url);
            if (k) await deleteFromS3(k).catch(() => { });
            if (typeof logAudit === 'function') logAudit(req, 'taller', 'ELIMINÓ', `/ot-trabajos/${req.params.id}/adjuntos`);
            res.json({ ok: true, data: await firmarAdjuntos(resto) });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });

    // Al eliminar un trabajo se borran también sus archivos de S3 (solo si la eliminación salió bien)
    router.delete('/ot-trabajos/:id', async (req, res, next) => {
        try {
            const t = await leerTrabajoAdj((req.db || db).promise(), req.params.id);
            const llaves = t ? t.adjuntos.map(a => s3KeyFromUrl(a.url)).filter(Boolean) : [];
            if (llaves.length) res.on('finish', () => { if (res.statusCode === 200) llaves.forEach(k => deleteFromS3(k).catch(() => { })); });
        } catch (e) { /* sin archivos que limpiar */ }
        next();
    });

    router.delete('/ot-trabajos/limpiar-importados', (req, res) => {
        (req.db || db).query(
            "DELETE FROM trabajos_ot WHERE creado_por = 'Importación Masiva'",
            (err, result) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ ok: true, eliminados: result.affectedRows });
            }
        );
    });

    router.delete('/ot-trabajos/:id', (req, res) => {
        const id = req.params.id;
        // Fallback: registros viejos pueden tener id_ot vacío → usar ticket_visita como ID
        (req.db || db).query(
            'DELETE FROM trabajos_ot WHERE (id_ot = ? AND id_ot != \'\') OR (id_ot = \'\' AND ticket_visita = ?)',
            [id, id],
            (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            }
        );
    });

    // ── OT MATERIALES ─────────────────────────────────────────────────
    router.get('/ot-materiales', (req, res) => {
        const { ticket_ot } = req.query;
        const targetDb = req.db || db;
        let sql = `SELECT s.* FROM salidas_inv s WHERE s.ticket_ot IS NOT NULL`;
        const params = [];
        if (ticket_ot) { sql += ' AND s.ticket_ot = ?'; params.push(ticket_ot); }
        sql += ' ORDER BY s.id DESC';
        targetDb.query(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const salidaIds = (rows || []).map(r => r.id);
            if (!salidaIds.length) return res.json([]);

            // El nombre completo sale del inventario (código, medidas, marca…); la línea de la salida guarda solo el nombre corto
            targetDb.query(`SELECT d.*, i.descripcion AS inv_nombre FROM detalle_salidas_inv d LEFT JOIN inventario i ON i.id = d.inventario_id
                            WHERE d.salida_id IN (?) ORDER BY d.id ASC`, [salidaIds], (errItems, itemRows) => {
                const itemsMap = {};
                (itemRows || []).forEach(d => {
                    if (!itemsMap[d.salida_id]) itemsMap[d.salida_id] = [];
                    itemsMap[d.salida_id].push({
                        id: d.id,
                        inventario_id: d.inventario_id || null,
                        descripcion: d.inv_nombre ? `${d.inventario_id} — ${d.inv_nombre}` : (d.descripcion || ''),
                        cantidad: parseFloat(d.cantidad) || 0,
                        costo_unitario: parseFloat(d.costo_unitario) || 0,
                        moneda: d.moneda || 'PEN',
                        importe: parseFloat(d.importe) || ((parseFloat(d.cantidad) || 0) * (parseFloat(d.costo_unitario) || 0))
                    });
                });
                rows.forEach(r => {
                    r.items = itemsMap[r.id] || [];
                });
                res.json(rows);
            });
        });
    });

    router.post('/ot-materiales', (req, res) => {
        const { ticket_ot, tipo_destino, placa, responsable, responsable_id, moneda, tipo_cambio, observaciones, creado_por, items } = req.body;
        if (!ticket_ot) return res.status(400).json({ error: 'ticket_ot es requerido' });
        // Solo se solicitan artículos (INV): los servicios (SERV) no salen del almacén
        const servicios = (Array.isArray(items) ? items : []).filter(d => /^SERV/i.test(String(d.inventario_id || '')));
        if (servicios.length) return res.status(400).json({ error: 'Solo se pueden solicitar artículos (INV). Quita los servicios: ' + servicios.map(d => d.inventario_id).join(', ') });
        // Texto libre que describe un servicio o mano de obra: se rechaza; eso va en Servicios de terceros
        const textoServicio = (Array.isArray(items) ? items : []).filter(d => !d.inventario_id && esTextoDeServicio(d.descripcion));
        if (textoServicio.length) return res.status(400).json({ error: 'Eso es un servicio, no un artículo. Agrégalo en Servicios de terceros: ' + textoServicio.map(d => d.descripcion).join(', ') });
        // Todo se escribe en la base de esta empresa (req.db), nunca en una base fija
        const targetDb = req.db || db;
        const fecha = hoyLima();
        const anio = new Date().getFullYear();
        const tc = parseFloat(tipo_cambio) || 1;

        // La OT debe existir en la base de esta empresa (por su id o por su ticket de entrada)
        targetDb.query('SELECT estado FROM ordenes_trabajo WHERE id_ot = ? OR ticket_entrada = ? LIMIT 1', [ticket_ot, ticket_ot], (errOT, rowsOT) => {
            if (errOT) return res.status(500).json({ error: errOT.message });
            if (!rowsOT || !rowsOT.length) return res.status(400).json({ error: 'La OT ' + ticket_ot + ' no existe' });
            costosSolesDeInventario(targetDb, items || [], tc, (errCosto) => {
                if (errCosto) return res.status(500).json({ error: errCosto.message });
                crearSolicitud();
            });
        });

        function crearSolicitud() {
            _generarCodigoAlmacen('SA', anio, (err, id) => {
                if (err) return res.status(500).json({ error: String(err) });
                // Los importes ya están en soles (costosSolesDeInventario): la cabecera siempre es PEN
                const total_pen = _calcularTotalPen(items || [], tc);
                const solicitanteVal = creado_por || req.body.usuario || req.body.solicitante || (req.user && req.user.nombre) || null;
                targetDb.query(
                    'INSERT INTO salidas_inv (id,fecha,tipo_destino,placa,responsable,responsable_id,moneda,tipo_cambio,total_pen,observaciones,creado_por,ticket_ot,estado) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                    [id, fecha, tipo_destino || 'Vehiculo', placa || null, responsable || null, responsable_id || null,
                        'PEN', tc, total_pen, observaciones || null, solicitanteVal, ticket_ot, 'Pendiente'],
                    (err2) => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        const registrar = () => {
                            if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                            res.json({ ok: true, id });
                        };
                        if (!items || !items.length) return registrar();
                        // Resolver inventario_id por descripción para items que no lo traen
                        const descsParaResolver = items
                            .filter(d => !d.inventario_id && d.descripcion)
                            .map(d => d.descripcion);
                        const resolver = (cb) => {
                            if (!descsParaResolver.length) return cb({});
                            targetDb.query(
                                'SELECT id, descripcion FROM inventario WHERE descripcion IN (?) AND activo = 1 AND id NOT LIKE \'SERV%\'',
                                [descsParaResolver],
                                (e, rows) => {
                                    const mapa = {};
                                    if (!e && rows) rows.forEach(r => { mapa[r.descripcion] = r.id; });
                                    cb(mapa);
                                }
                            );
                        };
                        resolver((mapaInv) => {
                            const dVals = items.map(d => {
                                const invId = d.inventario_id || mapaInv[d.descripcion] || null;
                                return [id, invId, d.descripcion || null,
                                    parseFloat(d.cantidad) || 0, parseFloat(d.costo_unitario) || 0,
                                    d.moneda || moneda || 'PEN',
                                    parseFloat(d.importe) || ((parseFloat(d.cantidad) || 0) * (parseFloat(d.costo_unitario) || 0))];
                            });
                            targetDb.query('INSERT INTO detalle_salidas_inv (salida_id,inventario_id,descripcion,cantidad,costo_unitario,moneda,importe) VALUES ?', [dVals], (errDet) => {
                                // Sin líneas la solicitud no tiene repuestos, pero su total sí se sumaría al costo de la OT:
                                // si el detalle falla, se deshace la cabecera y no queda una solicitud a medias
                                if (errDet) {
                                    return targetDb.query('DELETE FROM salidas_inv WHERE id = ?', [id], () =>
                                        res.status(500).json({ error: 'No se pudo guardar el detalle de la solicitud: ' + errDet.message }));
                                }
                                registrar();
                            });
                        });
                    }
                );
            }, targetDb);
        }
    });

    router.put('/ot-materiales/:id', async (req, res) => {
        const id = req.params.id;
        const { accion, motivo } = req.body;
        const targetDb = req.db || db;
        if (accion === 'despachar') {
            // Las llantas se despachan desde Almacén eligiendo su código de fuego (aquí no hay forma de elegirlo)
            const detLl = await new Promise(resolve => targetDb.query('SELECT inventario_id, descripcion FROM detalle_salidas_inv WHERE salida_id = ?', [id], (e, r) => resolve(e ? [] : r)));
            const nomLl = await asigLlantas.nombresDeLlantas(typeof targetDb.promise === 'function' ? targetDb.promise() : targetDb, detLl).catch(() => []);
            if (nomLl.length) return res.status(400).json({ error: 'Las llantas se despachan desde Almacén eligiendo su código de fuego: ' + nomLl.join(', ') });
            const sqlStockCheck = `
                SELECT d.id AS detalle_id, d.descripcion, d.cantidad, d.costo_unitario, d.moneda, d.importe, d.inventario_id,
                       i.id AS inv_id, i.descripcion AS inv_desc,
                       ROUND(COALESCE(i.stock_regularizado, 0) 
                         + COALESCE(ent.total_entradas, 0) 
                         + COALESCE(rec.total_recepciones, 0) 
                         - COALESCE(sal.total_salidas, 0), 4) AS stock_actual
                FROM detalle_salidas_inv d
                LEFT JOIN inventario i ON (i.id = d.inventario_id OR i.descripcion = d.descripcion OR LEFT(d.descripcion, CHAR_LENGTH(i.id)) = i.id) AND i.activo = 1
                LEFT JOIN (
                    SELECT de.inventario_id, SUM(de.cantidad) AS total_entradas 
                    FROM detalle_entradas_inv de
                    JOIN entradas_inv e ON e.id = de.entrada_id
                    JOIN inventario inv ON inv.id = de.inventario_id
                    WHERE (inv.fecha_regularizacion IS NULL OR COALESCE(e.created_at, e.fecha) > inv.fecha_regularizacion)
                      AND (e.estado IS NULL OR e.estado != 'Anulado')
                      AND (e.tipo_orden = 'Entrada directa' OR e.tipo_orden = 'Ajuste')
                    GROUP BY de.inventario_id
                ) ent ON ent.inventario_id = i.id
                LEFT JOIN (
                    SELECT dr.inventario_id, SUM(dr.cantidad_recibida) AS total_recepciones
                    FROM detalle_recepciones_oc dr
                    JOIN recepciones_oc r ON r.id = dr.recepcion_id
                    JOIN entradas_inv e ON e.id = r.oc_id
                    JOIN inventario inv ON inv.id = dr.inventario_id
                    WHERE (e.estado IS NULL OR (e.estado != 'Anulado' AND LOWER(e.estado) NOT LIKE '%anul%' AND LOWER(e.estado) NOT LIKE '%rechaz%'))
                      AND (inv.fecha_regularizacion IS NULL OR COALESCE(r.created_at, r.fecha_recepcion) > inv.fecha_regularizacion)
                    GROUP BY dr.inventario_id
                ) rec ON rec.inventario_id = i.id
                LEFT JOIN (
                    SELECT ds.inventario_id, SUM(ds.cantidad) AS total_salidas
                    FROM detalle_salidas_inv ds
                    JOIN salidas_inv s2 ON s2.id = ds.salida_id
                    JOIN inventario inv ON inv.id = ds.inventario_id
                    WHERE s2.estado = 'Despachado'
                      AND (inv.fecha_regularizacion IS NULL OR COALESCE(s2.created_at, s2.fecha) > inv.fecha_regularizacion)
                    GROUP BY ds.inventario_id
                ) sal ON sal.inventario_id = i.id
                WHERE d.salida_id = ?
            `;
            targetDb.query(sqlStockCheck, [id], (errStk, rowsStk) => {
                if (errStk) return res.status(500).json({ error: errStk.message });

                const sinStock = [];
                (rowsStk || []).forEach(it => {
                    const stockDisp = parseFloat(it.stock_actual != null ? it.stock_actual : 0);
                    const cantReq = parseFloat(it.cantidad || 0);
                    if (cantReq > stockDisp) {
                        sinStock.push(`"${it.descripcion || it.inv_desc}" (Requerido: ${cantReq}, Disponible: ${stockDisp <= 0 ? 0 : stockDisp})`);
                    }
                });

                if (sinStock.length > 0) {
                    return res.status(400).json({
                        error: `No se puede despachar la salida porque no cuenta con stock suficiente en almacén:\n• ${sinStock.join('\n• ')}`
                    });
                }

                targetDb.query("UPDATE salidas_inv SET estado = 'Despachado' WHERE id = ?", [id], (err, result) => {
                    if (err) {
                        console.error('Error despachando:', err.message);
                        return res.status(500).json({ error: err.message });
                    }
                    // Resolver inventario_id nulos: por descripción exacta O prefijo "INV-XXX — ..."
                    targetDb.query(
                        `UPDATE detalle_salidas_inv d
                     INNER JOIN inventario i ON (i.descripcion = d.descripcion OR LEFT(d.descripcion, CHAR_LENGTH(i.id)) = i.id) AND i.activo = 1
                     SET d.inventario_id = i.id
                     WHERE d.salida_id = ? AND (d.inventario_id IS NULL OR d.inventario_id = '')`,
                        [id], () => { }
                    );
                    if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
                });
            });
        } else if (accion === 'editar') {
            const { items, moneda, tipo_cambio } = req.body;
            if (!Array.isArray(items) || !items.length) {
                return res.status(400).json({ error: 'Se requiere al menos un artículo' });
            }
            const tc = parseFloat(tipo_cambio) || 1;
            costosSolesDeInventario(targetDb, items, tc, (errCosto) => {
            if (errCosto) return res.status(500).json({ error: errCosto.message });
            const total_pen = _calcularTotalPen(items, tc);

            targetDb.query('UPDATE salidas_inv SET total_pen = ? WHERE id = ?', [total_pen, id], (errUpd) => {
                if (errUpd) return res.status(500).json({ error: errUpd.message });

                targetDb.query('DELETE FROM detalle_salidas_inv WHERE salida_id = ?', [id], (errDel) => {
                    if (errDel) return res.status(500).json({ error: errDel.message });

                    const dVals = items.map(d => {
                        const cant = parseFloat(d.cantidad) || 0;
                        const cu = parseFloat(d.costo_unitario) || 0;
                        const imp = parseFloat(d.importe) || (cant * cu);
                        return [
                            id,
                            d.inventario_id || null,
                            d.descripcion || null,
                            cant,
                            cu,
                            d.moneda || moneda || 'PEN',
                            imp
                        ];
                    });

                    targetDb.query('INSERT INTO detalle_salidas_inv (salida_id, inventario_id, descripcion, cantidad, costo_unitario, moneda, importe) VALUES ?', [dVals], (errIns) => {
                        if (errIns) return res.status(500).json({ error: errIns.message });
                        if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { 
                            logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', 'MODIFICÓ', req.path); 
                        }
                        res.json({ ok: true, id, total_pen });
                    });
                });
            });
            });
        } else if (accion === 'anular') {
            if (!motivo || !String(motivo).trim()) return res.status(400).json({ error: 'Motivo requerido' });
            targetDb.query('UPDATE salidas_inv SET estado=?, motivo_anulacion=? WHERE id=?',
                ['Anulado', String(motivo).trim(), id], (err, result) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (!result.affectedRows) return res.status(404).json({ error: 'No encontrado' });
                    asigLlantas.liberarDeSalida(typeof targetDb.promise === 'function' ? targetDb.promise() : targetDb, id, 'Solicitud anulada: ' + String(motivo).trim()).catch(eAsig => console.error('[liberar llantas anular OT]', eAsig.message));
                    if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
                });
        } else {
            res.status(400).json({ error: 'Acción desconocida: ' + (accion || 'no especificada') });
        }
    });

    router.delete('/ot-materiales/:id', (req, res) => {
        const id = req.params.id;
        const targetDb = req.db || db;
        asigLlantas.liberarDeSalida(typeof targetDb.promise === 'function' ? targetDb.promise() : targetDb, id, 'Solicitud eliminada').catch(eAsig => console.error('[liberar llantas eliminar OT]', eAsig.message));
        targetDb.query('DELETE FROM detalle_salidas_inv WHERE salida_id = ?', [id], () => {
            targetDb.query('DELETE FROM salidas_inv WHERE id = ?', [id], (err2) => {
                if (err2) return res.status(500).json({ error: err2.message });
                if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            });
        });
    });

    // ── OT BACKLOG ────────────────────────────────────────────────────
    router.get('/ot-backlog', (req, res) => {
        const { placa, estado } = req.query;
        let sql = 'SELECT * FROM ot_backlog';
        const conds = [], params = [];
        if (placa) { conds.push('placa = ?'); params.push(placa.toUpperCase()); }
        if (estado) { conds.push('estado = ?'); params.push(estado); }
        if (conds.length) sql += ' WHERE ' + conds.join(' AND ');
        sql += ' ORDER BY creado_en DESC';
        (req.db || db).query(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    router.post('/ot-backlog', (req, res) => {
        const { placa, km, tema, tarea, reportado_por, fecha_reporte, estado, creado_por, ticket_ot } = req.body;
        if (!placa || !tarea) return res.status(400).json({ error: 'placa y tarea son requeridos' });
        const anio = new Date().getFullYear();
        generarId(req.db || db, 'ot_backlog', 'backlog_id', 'BK', anio, (nuevoId) => {
            (req.db || db).query(
                `INSERT INTO ot_backlog (backlog_id, placa, km, tema, tarea, reportado_por, fecha_reporte, estado, creado_por, ticket_ot)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [nuevoId, placa.toUpperCase(), km || 0, tema || '', tarea, reportado_por || '', fecha_reporte || null, estado || 'Pendiente', creado_por || '', ticket_ot || null],
                (err, result) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, id: result.insertId, backlog_id: nuevoId });
                }
            );
        });
    });

    router.put('/ot-backlog/:id', (req, res) => {
        const { estado, placa, km, tema, tarea, reportado_por, ticket_ot } = req.body;
        // El estado del backlog no se cambia a mano: pasa a Realizado solo cuando se registra el trabajo de su motivo en la OT
        if (estado !== undefined) return res.status(400).json({ error: 'El estado del backlog no se cambia a mano: cambia solo al registrar el trabajo en la OT.' });
        // Modo edición completa
        if (placa !== undefined || tarea !== undefined) {
            if (!tarea || !placa) return res.status(400).json({ error: 'placa y tarea son requeridos' });
            const fields = [];
            const vals = [];
            if (placa !== undefined) { fields.push('placa = ?'); vals.push(String(placa).toUpperCase()); }
            if (km !== undefined) { fields.push('km = ?'); vals.push(km || 0); }
            if (tema !== undefined) { fields.push('tema = ?'); vals.push(tema || ''); }
            if (tarea !== undefined) { fields.push('tarea = ?'); vals.push(tarea); }
            if (reportado_por !== undefined) { fields.push('reportado_por = ?'); vals.push(reportado_por || ''); }
            if (ticket_ot !== undefined) { fields.push('ticket_ot = ?'); vals.push(ticket_ot || null); }
            if (estado !== undefined) { fields.push('estado = ?'); vals.push(estado); }
            vals.push(req.params.id);
            (req.db || db).query('UPDATE ot_backlog SET ' + fields.join(', ') + ' WHERE id = ?', vals, (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            });
        } else {
            // Modo cambio de estado simple
            if (!estado) return res.status(400).json({ error: 'estado requerido' });
            (req.db || db).query('UPDATE ot_backlog SET estado = ? WHERE id = ?', [estado, req.params.id], (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            });
        }
    });

    router.delete('/ot-backlog/:id', (req, res) => {
        (req.db || db).query('DELETE FROM ot_backlog WHERE id = ?', [req.params.id], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
        });
    });

    // ============================================================
    // MÓDULO: STATUS RAMPA
    // Tabla: taller_rampas
    // CREATE TABLE IF NOT EXISTS taller_rampas (
    //   id INT AUTO_INCREMENT PRIMARY KEY,
    //   rampa INT NOT NULL,
    //   placa VARCHAR(20) NOT NULL,
    //   km VARCHAR(20),
    //   fecha_ingreso DATE,
    //   hora_ingreso TIME,
    //   fecha_salida DATE,
    //   hora_salida TIME,
    //   situacion VARCHAR(80),
    //   obs TEXT,
    //   creado_por VARCHAR(100),
    //   creado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    // );
    // ============================================================

    // Las columnas DATE llegan como Date a medianoche local; en un servidor UTC el JSON las corre un día.
    // Se devuelven como "AAAA-MM-DD" tal cual está en la base.
    const fechaDia = v => (v instanceof Date && !isNaN(v)
        ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`
        : (v ?? null));
    const rampaSinCorrimiento = r => ({
        ...r,
        fecha_ingreso: fechaDia(r.fecha_ingreso),
        fecha_salida: fechaDia(r.fecha_salida),
        fecha_salida_real: fechaDia(r.fecha_salida_real),
    });

    // La rampa debe existir en el catálogo (por id o por nombre). Si no, la visita se guardaba con un id huérfano
    // y la pantalla mostraba ese número en lugar del nombre. Si la tabla no existe en la empresa, no bloquea.
    function rampaEnCatalogo(targetDb, rampa) {
        return new Promise(resolve => targetDb.query(
            'SELECT id FROM cat_rampas WHERE CAST(id AS CHAR) = ? OR LOWER(TRIM(nombre_rampa)) = LOWER(TRIM(?)) LIMIT 1',
            [String(rampa), String(rampa)],
            (err, rows) => resolve(err ? true : !!(rows && rows.length))));
    }
    const RAMPA_NO_EXISTE = 'Esa rampa ya no existe en el catálogo. Actualiza la pantalla y elige otra.';

    router.get(['/taller-rampas', '/rampas'], (req, res) => {
        const targetDb = req.db || db;
        const historial = req.query.historial === '1';
        const sql = historial
            ? "SELECT * FROM taller_rampas WHERE estado = 'Liberado' ORDER BY id DESC"
            : "SELECT * FROM taller_rampas WHERE estado != 'Liberado' ORDER BY rampa ASC, id ASC";
        targetDb.query(sql, (err, rows) => {
            if (err) {
                return targetDb.query('SELECT * FROM taller_rampas ORDER BY id ASC', (err2, rows2) => {
                    if (err2) return res.json([]);
                    return res.json((rows2 || []).map(rampaSinCorrimiento));
                });
            }
            res.json((rows || []).map(rampaSinCorrimiento));
        });
    });

    router.post('/taller-rampas/upload-url', async (req, res) => {
        try {
            const { fileName, fileType } = req.body;
            if (!fileName) return res.status(400).json({ error: 'fileName requerido' });
            const ext = path.extname(fileName) || '.jpg';
            const uniqueKey = `status-rampa/evidencia_${Date.now()}_${Math.random().toString(36).substring(2, 8)}${ext}`;
            const uploadUrl = await getPresignedUploadUrl(uniqueKey, fileType || 'image/jpeg', 300);
            res.json({ uploadUrl, key: uniqueKey, finalUrl: uniqueKey });
        } catch (err) {
            console.error('Error generando S3 presigned PUT para taller_rampas:', err);
            res.status(500).json({ error: 'No se pudo generar la URL de subida' });
        }
    });

    router.get('/taller-rampas/:id/evidencia', async (req, res) => {
        const targetDb = req.db || db;
        targetDb.query('SELECT evidencia_url FROM taller_rampas WHERE id = ?', [req.params.id], async (err, rows) => {
            if (err || !rows || !rows.length || !rows[0].evidencia_url) {
                return res.status(404).json({ error: 'Evidencia no encontrada' });
            }
            try {
                const rawUrl = rows[0].evidencia_url;
                if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
                    return res.json({ url: rawUrl });
                }
                const presigned = await getPresignedUrl(rawUrl, 3600);
                return res.json({ url: presigned });
            } catch (e) {
                return res.status(500).json({ error: 'Error firmando URL de evidencia' });
            }
        });
    });

    router.post('/taller-rampas', async (req, res) => {
        const { rampa, placa, km, conductor, fecha_ingreso, hora_ingreso, fecha_salida, hora_salida, situacion, obs, creado_por, evidencia_url } = req.body;
        if (!rampa || !placa) return res.status(400).json({ error: 'rampa y placa son requeridos' });
        if (!(await rampaEnCatalogo(req.db || db, rampa))) return res.status(400).json({ error: RAMPA_NO_EXISTE });
        (req.db || db).query(
            `INSERT INTO taller_rampas (rampa, placa, km, conductor, fecha_ingreso, hora_ingreso, fecha_salida, hora_salida, situacion, obs, creado_por, evidencia_url, estado)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Activo')`,
            [rampa, placa, km || null, conductor || null, fecha_ingreso || null, hora_ingreso || null, fecha_salida || null, hora_salida || null, situacion || '', obs || '', creado_por || '', evidencia_url || null],
            (err, result) => {
                if (err) {
                    (req.db || db).query(
                        `INSERT INTO taller_rampas (rampa, placa, km, fecha_ingreso, hora_ingreso, fecha_salida, hora_salida, situacion, obs, creado_por, evidencia_url, estado)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Activo')`,
                        [rampa, placa, km || null, fecha_ingreso || null, hora_ingreso || null, fecha_salida || null, hora_salida || null, situacion || '', obs || '', creado_por || '', evidencia_url || null],
                        (err2, result2) => {
                            if (err2) return res.status(500).json({ error: err2.message });
                            return res.json({ ok: true, id: result2.insertId });
                        }
                    );
                    return;
                }
                if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, id: result.insertId });
            }
        );
    });

    router.put('/taller-rampas/:id', async (req, res) => {
        const { accion } = req.body;
        if (accion !== 'liberar' && req.body.rampa != null && !(await rampaEnCatalogo(req.db || db, req.body.rampa))) {
            return res.status(400).json({ error: RAMPA_NO_EXISTE });
        }
        if (accion === 'liberar') {
            const { liberado_por, fecha_salida_real, hora_salida_real, situacion } = req.body;
            (req.db || db).query(
                `UPDATE taller_rampas SET estado='Liberado',
             fecha_liberado = CASE WHEN fecha_salida IS NOT NULL AND hora_salida IS NOT NULL
                              THEN CONCAT(fecha_salida, ' ', hora_salida)
                              ELSE CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00') END,
             liberado_por=?,
             fecha_salida_real=?, hora_salida_real=?, situacion=COALESCE(?, situacion) WHERE id=?`,
                [liberado_por || null, fecha_salida_real || null, hora_salida_real || null,
                situacion || null, req.params.id],
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                    // Aviso de salida de rampa (misma regla que el fin de OT; el mismo aviso no se repite en 15 minutos)
                    (req.db || db).query('SELECT r.placa, COALESCE(cr.nombre_rampa, r.rampa) AS rampa FROM taller_rampas r LEFT JOIN cat_rampas cr ON (CAST(r.rampa AS CHAR) = CAST(cr.id AS CHAR) OR LOWER(TRIM(r.rampa)) = LOWER(TRIM(cr.nombre_rampa))) WHERE r.id = ? LIMIT 1',
                        [req.params.id], (e2, filas) => {
                            const f = !e2 && filas && filas[0];
                            if (f && f.placa) eventosNotif.notificar(req.db || db, 'ot_fin_rampa', eventosNotif.avisoSalidaTaller({ placa: f.placa, rampa: f.rampa, por: liberado_por || '' }), { dedupeMin: 15 });
                        });
                    res.json({ ok: true });
                }
            );
            return;
        }
        if (accion === 'reactivar') {
            (req.db || db).query(
                `UPDATE taller_rampas SET estado='Activo', fecha_liberado=NULL, liberado_por=NULL WHERE id=?`,
                [req.params.id],
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
                }
            );
            return;
        }
        const { rampa, placa, km, conductor, fecha_ingreso, hora_ingreso, fecha_salida, hora_salida, situacion, obs, evidencia_url } = req.body;
        (req.db || db).query(
            `UPDATE taller_rampas SET rampa=?, placa=?, km=?, conductor=?, fecha_ingreso=?, hora_ingreso=?, fecha_salida=?, hora_salida=?, situacion=?, obs=?, evidencia_url=? WHERE id=?`,
            [rampa, placa, km || null, conductor || null, fecha_ingreso || null, hora_ingreso || null, fecha_salida || null, hora_salida || null, situacion || '', obs || '', evidencia_url || null, req.params.id],
            (err) => {
                if (err) {
                    (req.db || db).query(
                        `UPDATE taller_rampas SET rampa=?, placa=?, km=?, fecha_ingreso=?, hora_ingreso=?, fecha_salida=?, hora_salida=?, situacion=?, obs=?, evidencia_url=? WHERE id=?`,
                        [rampa, placa, km || null, fecha_ingreso || null, hora_ingreso || null, fecha_salida || null, hora_salida || null, situacion || '', obs || '', evidencia_url || null, req.params.id],
                        () => { }
                    );
                }
                if (obs !== undefined) {
                    (req.db || db).query('SELECT ticket_entrada, detalles_json FROM ordenes_trabajo WHERE id_rampa = ?', [req.params.id], (errOTs, rowsOTs) => {
                        if (!errOTs && rowsOTs && rowsOTs.length) {
                            rowsOTs.forEach(row => {
                                let det = {};
                                try { det = typeof row.detalles_json === 'string' ? JSON.parse(row.detalles_json) : (row.detalles_json || {}); } catch (e) { }
                                det.motivo = obs;
                                if (conductor) {
                                    det.conductor = conductor;
                                    det.chofer = conductor;
                                    det.reportado_por = conductor;
                                }
                                (req.db || db).query('UPDATE ordenes_trabajo SET detalles_json = ? WHERE ticket_entrada = ?', [JSON.stringify(det), row.ticket_entrada]);
                            });
                        }
                    });
                }
                if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            }
        );
    });

    router.delete('/taller-rampas/:id', (req, res) => {
        const idRampa = req.params.id;
        (req.db || db).query('SELECT ticket_entrada FROM ordenes_trabajo WHERE id_rampa = ?', [idRampa], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const tickets = rows.map(r => r.ticket_entrada);
            const finishDelete = () => {
                (req.db || db).query('DELETE FROM taller_rampas WHERE id = ?', [idRampa], (errDel) => {
                    if (errDel) return res.status(500).json({ error: errDel.message });
                    if (typeof logAudit === 'function') { logAudit(req, req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                    res.json({ ok: true });
                });
            };
            if (tickets.length === 0) return finishDelete();

            (req.db || db).query('DELETE FROM trabajos_ot WHERE ticket_visita IN (?)', [tickets], () => {
                (req.db || db).query('DELETE FROM salidas_inv WHERE ticket_ot IN (?)', [tickets], () => {
                    (req.db || db).query('DELETE FROM inspecciones WHERE id_ot IN (?)', [tickets], () => {
                        (req.db || db).query('DELETE FROM ordenes_trabajo WHERE id_rampa = ?', [idRampa], () => {
                            finishDelete();
                        });
                    });
                });
            });
        });
    });

    // Reporte F-MAN-006 de mantenimientos preventivos: el formato del clásico en PDF con Chromium del servidor.
    // Recibe las filas ya leídas por el cliente (ver services/fleetrun_reporte.js).
    router.post('/fleetrun-pdf', async (req, res) => {
        const filas = Array.isArray(req.body?.filas) ? req.body.filas.slice(0, 5000) : [];
        const logo = typeof req.body?.logo === 'string' && req.body.logo.startsWith('data:image/') ? req.body.logo : null;
        try {
            const html = htmlReporteFleetrun({
                filas,
                empresa: String(req.body?.empresa || '').slice(0, 120),
                emisor: String(req.body?.emisor || '').slice(0, 120),
                incluirVigentes: req.body?.incluirVigentes === true,
                logo,
            });
            const pdf = await htmlAPdf(html, 'Estado de mantenimiento preventivo - F-MAN-006', true);
            res.set('Content-Type', 'application/pdf').send(Buffer.from(pdf));
        } catch (err) {
            console.error('[fleetrun-pdf]', err.message);
            res.status(500).json({ error: 'No se pudo generar el PDF' });
        }
    });

    // ✨ TALLER PERSONAL ✨
    // PDF de la OT: el HTML del clásico convertido a PDF de texto real con Chromium del servidor
    router.post('/ot-pdf', async (req, res) => {
        const html = typeof req.body?.html === 'string' ? req.body.html : '';
        if (!html.includes('<html')) return res.status(400).json({ error: 'Documento no válido' });
        const titulo = String(req.body?.titulo || 'Orden de trabajo');
        try {
            const pdf = await htmlAPdf(html, titulo, req.body?.horizontal === true);
            res.set('Content-Type', 'application/pdf').send(Buffer.from(pdf));
        } catch (err) {
            console.error('[ot-pdf]', err.message);
            res.status(500).json({ error: 'No se pudo generar el PDF' });
        }
    });

    router.get('/taller-personal', (req, res) => {
        (req.db || db).query('SELECT * FROM taller_personal ORDER BY nombre ASC', (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    router.post('/taller-personal', (req, res) => {
        const { nombre, sueldo_mensual, costo_hora } = req.body;
        (req.db || db).query(
            'INSERT INTO taller_personal (nombre, sueldo_mensual, costo_hora) VALUES (?, ?, ?)',
            [nombre, sueldo_mensual || 0, costo_hora || 0],
            (err, result) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ ok: true, id: result.insertId });
            }
        );
    });

    router.put('/taller-personal/:id', (req, res) => {
        const { nombre, sueldo_mensual, costo_hora } = req.body;
        (req.db || db).query(
            'UPDATE taller_personal SET nombre=?, sueldo_mensual=?, costo_hora=? WHERE id=?',
            [nombre, sueldo_mensual || 0, costo_hora || 0, req.params.id],
            (err) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ ok: true });
            }
        );
    });

    router.delete('/taller-personal/:id', (req, res) => {
        (req.db || db).query('DELETE FROM taller_personal WHERE id=?', [req.params.id], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true });
        });
    });

    return router;
};

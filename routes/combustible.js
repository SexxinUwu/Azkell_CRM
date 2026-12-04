const express = require('express');
const { audit: auditar, actorFrom, diff } = require('../services/auditoria');
const mysql = require('mysql2/promise');
const { ahoraLima } = require('../services/horaLima');

module.exports = function (db, broadcast, logAudit) {
    const router = express.Router();

    function getDb(req) {
        const d = (req && req.db) ? req.db : db;
        if (!d) return null;
        return (typeof d.promise === 'function') ? d.promise() : d;
    }

    // ── Middleware de Auditoría Automática para Combustible ────────────────
    router.use((req, res, next) => {
        if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
            const originalJson = res.json.bind(res);
            res.json = function (data) {
                if (data && (data.ok === true || data.data === 'Éxito' || data.success || data.id || res.statusCode < 400)) {
                    if (typeof logAudit === 'function') {
                        const accion = req.method === 'POST' ? 'CREÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'MODIFICÓ';
                        let sub = 'Combustible / Vales';
                        let desc = `Operación de ${accion.toLowerCase()} en Combustible (${req.path})`;
                        if (req.body) {
                            if (req.body.placa && req.body.galones) desc = `${accion} vale combustible para ${req.body.placa} (${req.body.galones} gal)`;
                            else if (req.body.placa) desc = `${accion} registro combustible para ${req.body.placa}`;
                            else if (req.params.id) desc = `${accion} registro ID: ${req.params.id}`;
                        }
                        logAudit(req, 'OPERACIONES', sub, accion, desc);
                    }
                }
                return originalJson(data);
            };
        }
        next();
    });

    function getValesTable(req) {
        const tenantId = (req && (req.tenantSlug || (req.headers && req.headers['x-tenant-id']))) || 'default';
        const host = ((req && req.headers && req.headers.host) || '').toLowerCase();
        const isMarsisa = (tenantId && tenantId.toLowerCase().includes('marsisa')) || host.includes('marsisa');
        const modulo = (req && req.query && req.query.modulo) || (req && req.body && req.body.modulo) || '';

        if (modulo === 'marsisa') return 'marsisa_combustible_vales';
        if (modulo === 'operaciones') return 'operaciones_combustible_vales';
        if (isMarsisa) return 'marsisa_combustible_vales';
        return 'operaciones_combustible_vales';
    }

    // De dónde LEE el análisis los vales. Marsisa: su tabla (vienen de MarsisaSoft). Las demás empresas: los vales de la pantalla general
    // (operaciones_combustible_vales) MÁS los que se registran dentro del viaje con caja y servicio (viaje_vales_combustible), con las mismas columnas.
    // Solo lectura: registrar, editar y anular siguen usando cada tabla por su lado.
    function valesAnalisis(req) {
        const tabla = getValesTable(req);
        if (tabla === 'marsisa_combustible_vales') return tabla;
        const C = 'COLLATE utf8mb4_unicode_ci';
        return `(SELECT id, fecha, estado, correlativo, viaje, vehiculo, conductor, ruta, estacion, proveedor, tipo_combustible, kilometraje, peso_tn, galones, importe, numero_comprobante, tipo
                   FROM operaciones_combustible_vales
                  UNION ALL
                 SELECT 900000000 + v.id, CAST(CONCAT(DATE_FORMAT(v.fecha, '%Y-%m-%d'), ' ', COALESCE(NULLIF(v.hora, ''), '00:00'), ':00') AS DATETIME),
                        IF(v.anulado = 1, 'ANULADO', 'VÁLIDO') ${C}, v.codigo ${C}, v.viaje ${C}, v.placa ${C}, v.conductor ${C}, '' ${C},
                        COALESCE(NULLIF(v.estacion_sede, ''), v.estacion_nombre) ${C}, v.estacion_nombre ${C},
                        (CASE WHEN v.combustible LIKE '%rea%' OR v.combustible LIKE '%adblue%' THEN 'Urea / AdBlue (DEF)' ELSE v.combustible END) ${C},
                        v.km_odometro, 0, v.galones, v.total, v.numero_voucher ${C}, COALESCE(v.tipo_recarga, 'RECARGA_IDA') ${C}
                   FROM viaje_vales_combustible v) vales_union`;
    }

    // Configuración de conexión al host remoto de combustible
    const REMOTE_CONFIG = {
        host: process.env.REMOTE_FUEL_HOST,
        user: process.env.REMOTE_FUEL_USER,
        password: process.env.REMOTE_FUEL_PASSWORD,
        database: process.env.REMOTE_FUEL_DATABASE,
        connectTimeout: 15000,
        waitForConnections: true,
        connectionLimit: 5,
        timezone: 'Z',
        dateStrings: true
    };

    // Errores de conexión al servidor remoto: mensaje claro en español, sin mostrar valores de configuración
    const ERRORES_REMOTOS = {
        ER_TOO_LONG_IDENT: 'el nombre de la base remota (REMOTE_FUEL_DATABASE) no es válido',
        ER_BAD_DB_ERROR: 'la base remota (REMOTE_FUEL_DATABASE) no existe',
        ER_DBACCESS_DENIED_ERROR: 'el usuario remoto no tiene acceso a esa base (REMOTE_FUEL_DATABASE)',
        ER_ACCESS_DENIED_ERROR: 'usuario o contraseña remotos incorrectos (REMOTE_FUEL_USER / REMOTE_FUEL_PASSWORD)',
        ECONNREFUSED: 'el servidor remoto rechazó la conexión (REMOTE_FUEL_HOST)',
        ETIMEDOUT: 'el servidor remoto no respondió a tiempo (REMOTE_FUEL_HOST)',
        ENOTFOUND: 'no se encontró el servidor remoto (REMOTE_FUEL_HOST)',
        FALTA_CONFIG: 'faltan variables REMOTE_FUEL_* en la configuración del servidor',
    };
    function mensajeErrorRemoto(err) {
        const causa = ERRORES_REMOTOS[err && err.code];
        return causa ? `No se pudo conectar con el servidor de combustible: ${causa}.` : (err && err.message) || 'Error desconocido';
    }

    let _remotePool = null;
    function getRemoteDb() {
        if (!REMOTE_CONFIG.host || !REMOTE_CONFIG.user || !REMOTE_CONFIG.database) {
            const e = new Error(ERRORES_REMOTOS.FALTA_CONFIG); e.code = 'FALTA_CONFIG'; throw e;
        }
        if (!_remotePool) {
            _remotePool = mysql.createPool(REMOTE_CONFIG);
        }
        return _remotePool;
    }

    function safeSqlDate(val, serie) {
        const defaultYear = (serie && /^\d{4}$/.test(serie)) ? serie : '2025';
        if (!val) return `${defaultYear}-01-01 00:00:00`;
        if (typeof val === 'string') {
            const s = val.trim().replace('T', ' ');
            if (s.startsWith('0000-00-00') || s.startsWith('0000-00')) {
                return `${defaultYear}-01-01 00:00:00`;
            }
            if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
                // Verificar que no tenga año 0000 o meses/días inválidos
                const anio = parseInt(s.slice(0, 4), 10);
                if (anio < 2000 || anio > 2100) {
                    return `${defaultYear}-01-01 00:00:00`;
                }
                return s.length === 10 ? `${s} 00:00:00` : s.slice(0, 19);
            }
        }
        try {
            let dt = (val instanceof Date) ? val : new Date(val);
            if (!isNaN(dt.getTime()) && dt.getFullYear() >= 2000) {
                const pad = n => String(n).padStart(2, '0');
                const Y = dt.getFullYear();
                const M = pad(dt.getMonth() + 1);
                const D = pad(dt.getDate());
                const h = pad(dt.getHours());
                const m = pad(dt.getMinutes());
                const s = pad(dt.getSeconds());
                return `${Y}-${M}-${D} ${h}:${m}:${s}`;
            }
        } catch(e) {}
        return `${defaultYear}-01-01 00:00:00`;
    }

    // ============================================================
    // 1. 🔄 SINCRONIZACIÓN DIRECTA DESDE LA BASE DE DATOS EXTERNA (168.231.98.23)
    // ============================================================
    router.post('/sincronizar-remoto', async (req, res) => {
        try {
            const tenantId = req.tenantSlug || req.headers['x-tenant-id'] || 'default';
            const host = (req.headers.host || '').toLowerCase();
            const isMarsisa = tenantId.toLowerCase().includes('marsisa') || host.includes('marsisa') || tenantId === 'master' || tenantId === 'default';

            if (!isMarsisa) {
                return res.status(400).json({
                    ok: false,
                    error: 'La sincronización remota con MarsisaSoft solo está habilitada para la empresa Marsisa (marsisa.azkell.com).'
                });
            }

            const tdb = getDb(req);
            const rdb = getRemoteDb();
            const body = req.body || {};
            const query = req.query || {};
            const reimportAll = query.reset === 'true' || body.reset === true || query.forzar === 'true' || body.forzar === true;

            console.log('🔄 Iniciando sincronización remota de combustible desde 168.231.98.23 para Marsisa (marsisa_combustible_vales)...');

            if (reimportAll) {
                await tdb.query("DELETE FROM marsisa_combustible_vales");
            }

            // Consultar catálogo de estaciones para mapear RUC de proveedores
            const [estacionesRows] = await rdb.query(
                "SELECT DISTINCT proveedor_razon_social, proveedor_ruc FROM vw_combustible_estacion WHERE proveedor_ruc IS NOT NULL AND proveedor_ruc != ''"
            );
            const rucMap = new Map();
            estacionesRows.forEach(e => {
                if (e.proveedor_razon_social && e.proveedor_ruc) {
                    rucMap.set(String(e.proveedor_razon_social).trim().toUpperCase(), String(e.proveedor_ruc).trim());
                }
            });

            // Consultar catálogo de placas para obtener la clase real del vehículo (TRACTO, SEMIREMOLQUE, CAMION, etc.)
            const [placasRows] = await tdb.query("SELECT placa, tipo, sub_tipo FROM placas");
            const placaClaseMap = new Map();
            placasRows.forEach(p => {
                if (p.placa) {
                    const claseVal = (p.tipo || p.sub_tipo || 'TRACTO').toUpperCase().trim();
                    placaClaseMap.set(p.placa.trim().toUpperCase(), claseVal);
                }
            });

            // Consultar correlativos e IDs existentes en marsisa_combustible_vales para no duplicar
            const [existentesRows] = reimportAll ? [[]] : await tdb.query("SELECT DISTINCT id_remoto, correlativo FROM marsisa_combustible_vales WHERE correlativo != '' OR id_remoto IS NOT NULL");
            const existentesCorrelativos = new Set(existentesRows.map(r => r.correlativo).filter(Boolean));
            const existentesRemotoIds = new Set(existentesRows.map(r => r.id_remoto).filter(Boolean));

            // Consultar los vales de la vista remota
            const [remotoVales] = await rdb.query(
                `SELECT * FROM vw_combustible_vale ORDER BY fecha DESC LIMIT 10000`
            );

            if (!remotoVales || remotoVales.length === 0) {
                return res.json({ ok: true, sincronizados: 0, totalRemotos: 0, mensaje: 'No hay registros en el servidor remoto.' });
            }

            // Filtrar solo los vales que no estén ya registrados por ID remoto o correlativo
            const nuevosVales = reimportAll ? remotoVales : remotoVales.filter(v => {
                const corr = v.serie ? `${v.serie}-${v.numero}` : (v.numero || '');
                const idRemoto = v.id;
                if (idRemoto && existentesRemotoIds.has(idRemoto)) return false;
                if (corr && existentesCorrelativos.has(corr)) return false;
                return true;
            });

            if (nuevosVales.length === 0) {
                return res.json({
                    ok: true,
                    totalRemotos: remotoVales.length,
                    sincronizados: 0,
                    mensaje: 'Todos los vales de MarsisaSoft ya se encuentran sincronizados en el ERP.'
                });
            }

            let sincronizados = 0;
            const batchSize = 100;

            for (let i = 0; i < nuevosVales.length; i += batchSize) {
                const chunk = nuevosVales.slice(i, i + batchSize);
                const values = [];

                chunk.forEach(v => {
                    const id_remoto = v.id || null;
                    const fecha = safeSqlDate(v.fecha, v.serie);
                    const anio = fecha.slice(0, 4);
                    const estado = (v.fl_estado === 1 || v.fl_estado === '1') ? 'VÁLIDO' : 'ANULADO';
                    const correlativo = v.serie ? `${v.serie}-${v.numero}` : (v.numero || '');
                    const estado_pago = (v.tipo_pago || '').toUpperCase().includes('CRED') ? 'NO EXISTE PAGO' : 'PAGADO';
                    const rawViaje = String(v.viaje_numero || '').trim();
                    const viajeSerie = (v.serie && /^\d{4}$/.test(v.serie)) ? v.serie : anio;
                    const viaje = rawViaje ? (rawViaje.includes('-') ? rawViaje : `${viajeSerie}-${rawViaje}`) : '';
                    const caja = v.serie_caja ? `${v.serie_caja}-${v.numero_caja}` : (v.numero_caja || '');
                    const estado_caja = 'PROCESADO';
                    const vehiculo = String(v.placa || 'SIN-PLACA').toUpperCase().trim();
                    const clase_vehiculo = placaClaseMap.get(vehiculo) || 'TRACTO';
                    const vehiculo_marca = String(v.vehiculo_marca || '').trim();
                    const vehiculo_modelo = String(v.vehiculo_modelo || '').trim();
                    const conductor = String(v.conductor_nombre || '').trim();
                    const departamento = String(v.departamento || '').trim();
                    const provincia = String(v.provincia || '').trim();
                    const distrito = String(v.distrito || '').trim();
                    const ruta = String(v.viaje_rutas || v.localidad || '').trim();
                    const estacion = String(v.estacion || '').trim();
                    const tipo_combustible = String(v.tipo_combustible || 'D2').trim();
                    const proveedor = String(v.proveedor_razon_social || '').trim();
                    const ruc = rucMap.get(proveedor.toUpperCase()) || '';
                    const kilometraje = parseFloat(v.kilometraje || 0);
                    const rawPeso = parseFloat(v.peso || 0);
                    const peso_tn = rawPeso > 50 ? parseFloat((rawPeso / 1000).toFixed(2)) : parseFloat(rawPeso.toFixed(2));
                    const galones = parseFloat(v.galones || 0);
                    const costo_gl = parseFloat(v.costo_galon || 0);
                    const tipo_pago = String(v.tipo_pago || 'CONTADO').toUpperCase().trim();
                    const dias_credito = 0;
                    const moneda = (v.moneda_codigo || v.moneda_simbolo || 'SOLES').toUpperCase().trim();
                    const importe = parseFloat(v.importe || (galones * costo_gl));
                    const numero_comprobante = String(v.numero_comprobante || v.numero_ticket || '').trim();
                    const tipo_cambio = null;
                    const archivo_url = null;
                    const observacion = null;
                    const tipo = String(v.tipo || 'RECARGA VUELTA').toUpperCase().trim();

                    values.push([
                        id_remoto, fecha, estado, correlativo, estado_pago, viaje, caja, estado_caja, clase_vehiculo,
                        vehiculo, vehiculo_marca, vehiculo_modelo, conductor, ruta, departamento, provincia, distrito, estacion, tipo_combustible,
                        proveedor, ruc, kilometraje, peso_tn, galones, costo_gl, tipo_pago, dias_credito,
                        moneda, importe, numero_comprobante, tipo_cambio, archivo_url, observacion, tipo
                    ]);
                });

                if (values.length > 0) {
                    await tdb.query(
                        `INSERT INTO marsisa_combustible_vales (
                            id_remoto, fecha, estado, correlativo, estado_pago, viaje, caja, estado_caja, clase_vehiculo,
                            vehiculo, vehiculo_marca, vehiculo_modelo, conductor, ruta, departamento, provincia, distrito, estacion, tipo_combustible,
                            proveedor, ruc, kilometraje, peso_tn, galones, costo_gl, tipo_pago, dias_credito,
                            moneda, importe, numero_comprobante, tipo_cambio, archivo_url, observacion, tipo
                        ) VALUES ?`,
                        [values]
                    );
                    sincronizados += values.length;
                }
            }

            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'SINCRONIZACION_REMOTA', `Sincronizados ${sincronizados} nuevos vales desde MarsisaSoft`);
            if (broadcast) broadcast({ type: 'COMBUSTIBLE_VALES_SINCRONIZADOS', cantidad: sincronizados });

            res.json({
                ok: true,
                totalRemotos: remotoVales.length,
                sincronizados,
                mensaje: `Se sincronizaron exitosamente ${sincronizados} nuevos vales desde MarsisaSoft.`
            });
        } catch (err) {
            console.error("❌ Error en sincronización remota de combustible:", err);
            res.status(500).json({ ok: false, error: mensajeErrorRemoto(err) });
        }
    });

    // ============================================================
    // 2. 📊 MATRIZ DE COMBUSTIBLE D2 (LOCAL MYSQL: combustible_matriz_d2)
    // ============================================================

    // Listar registros de la matriz de combustible
    router.get('/matriz', async (req, res) => {
        try {
            const tdb = getDb(req);
            const { q, sentido, motor, confg } = req.query;

            let sql = `SELECT * FROM combustible_matriz_d2 WHERE estado = 'ACTIVO'`;
            const params = [];

            if (sentido && sentido !== 'ALL') {
                sql += ` AND sentido = ?`;
                params.push(sentido);
            }
            if (motor && motor !== 'ALL') {
                sql += ` AND motor = ?`;
                params.push(motor);
            }
            if (confg && confg !== 'ALL') {
                sql += ` AND confg = ?`;
                params.push(confg);
            }
            if (q && String(q).trim()) {
                sql += ` AND (ruta LIKE ? OR motor LIKE ? OR confg LIKE ?)`;
                const term = `%${String(q).trim()}%`;
                params.push(term, term, term);
            }

            sql += ` ORDER BY sentido ASC, ruta ASC`;

            const [rows] = await tdb.query(sql, params);
            res.json({ ok: true, data: rows || [] });
        } catch (err) {
            console.error("Error al listar matriz de combustible:", err);
            res.status(500).json({ ok: false, error: mensajeErrorRemoto(err) });
        }
    });

    // Guardar una nueva ruta en la matriz
    router.post('/matriz', async (req, res) => {
        try {
            const tdb = getDb(req);
            const b = req.body;
            if (!b.ruta || !String(b.ruta).trim()) {
                return res.status(400).json({ ok: false, error: 'El nombre de la ruta es obligatorio.' });
            }

            const [result] = await tdb.query(
                `INSERT INTO combustible_matriz_d2 
                (sentido, ruta, motor, confg, km_0, km_5, km_10, km_15, km_20, km_25, km_30, km)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    b.sentido || 'IDA',
                    String(b.ruta).trim().toUpperCase(),
                    b.motor || 'MC11.44',
                    b.confg || 'T3',
                    parseFloat(b.km_0 || 0),
                    parseFloat(b.km_5 || 0),
                    parseFloat(b.km_10 || 0),
                    parseFloat(b.km_15 || 0),
                    parseFloat(b.km_20 || 0),
                    parseFloat(b.km_25 || 0),
                    parseFloat(b.km_30 || 0),
                    parseFloat(b.km || 0)
                ]
            );

            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'CREAR_MATRIZ_RUTA', `Creada ruta ${b.ruta} en matriz D2`);
            res.json({ ok: true, id: result.insertId, message: 'Ruta agregada a la matriz exitosamente.' });
        } catch (err) {
            console.error("Error al guardar ruta en matriz:", err);
            res.status(500).json({ ok: false, error: mensajeErrorRemoto(err) });
        }
    });

    // Actualizar una ruta existente en la matriz
    router.put('/matriz/:id', async (req, res) => {
        try {
            const tdb = getDb(req);
            const id = parseInt(req.params.id, 10);
            const b = req.body;

            await tdb.query(
                `UPDATE combustible_matriz_d2 SET
                    sentido = ?, ruta = ?, motor = ?, confg = ?,
                    km_0 = ?, km_5 = ?, km_10 = ?, km_15 = ?, km_20 = ?, km_25 = ?, km_30 = ?, km = ?
                WHERE id = ?`,
                [
                    b.sentido || 'IDA',
                    String(b.ruta).trim().toUpperCase(),
                    b.motor || 'MC11.44',
                    b.confg || 'T3',
                    parseFloat(b.km_0 || 0),
                    parseFloat(b.km_5 || 0),
                    parseFloat(b.km_10 || 0),
                    parseFloat(b.km_15 || 0),
                    parseFloat(b.km_20 || 0),
                    parseFloat(b.km_25 || 0),
                    parseFloat(b.km_30 || 0),
                    parseFloat(b.km || 0),
                    id
                ]
            );

            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'ACTUALIZAR_MATRIZ_RUTA', `Actualizada ruta ID ${id} en matriz D2`);
            res.json({ ok: true, message: 'Ruta actualizada exitosamente.' });
        } catch (err) {
            console.error("Error al actualizar ruta en matriz:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Vaciar completamente la matriz (Truncate / Limpieza masiva)
    router.delete('/matriz/vaciar-todo', async (req, res) => {
        try {
            const tdb = getDb(req);
            await tdb.query("TRUNCATE TABLE combustible_matriz_d2");
            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'VACIAR_MATRIZ_COMPLETA', 'Se vació toda la matriz de combustible D2');
            res.json({ ok: true, message: 'La matriz de combustible ha sido vaciada completamente.' });
        } catch (err) {
            console.error("Error al vaciar matriz de combustible:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Eliminar una ruta de la matriz (Soft delete)
    router.delete('/matriz/:id', async (req, res) => {
        try {
            const tdb = getDb(req);
            const id = parseInt(req.params.id, 10);

            await tdb.query(`UPDATE combustible_matriz_d2 SET estado = 'INACTIVO' WHERE id = ?`, [id]);
            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'ELIMINAR_MATRIZ_RUTA', `Eliminada ruta ID ${id} de la matriz D2`);
            res.json({ ok: true, message: 'Ruta eliminada de la matriz.' });
        } catch (err) {
            console.error("Error al eliminar ruta en matriz:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Importación masiva desde Excel. Una fila por ruta, sentido, motor y configuración: si esa clave ya existe
    // se sobrescribe con lo subido, y si quedaron duplicados activos de esa clave se desactivan (se conserva el más reciente).
    router.post('/matriz/importar', async (req, res) => {
        try {
            const tdb = getDb(req);
            const items = req.body && Array.isArray(req.body.items) ? req.body.items : (Array.isArray(req.body) ? req.body : []);
            const limpiarExistentes = req.body && req.body.limpiar_existentes === true;

            if (!items.length) {
                return res.status(400).json({ ok: false, error: 'No se enviaron filas para importar.' });
            }

            const parseNum = (val) => {
                if (val === null || val === undefined) return 0;
                if (typeof val === 'number') return isNaN(val) ? 0 : val;
                const clean = String(val).replace(/[^0-9.,-]/g, '').replace(',', '.');
                const n = parseFloat(clean);
                return isNaN(n) ? 0 : n;
            };

            // Filas del archivo normalizadas. Si una ruta viene repetida dentro del mismo archivo, gana la última.
            const porClave = new Map();
            for (const it of items) {
                const ruta = String(it.ruta || it.RUTA || '').trim().toUpperCase();
                if (!ruta) continue;

                let sentido = String(it.sentido || it.SENTIDO || 'IDA').trim().toUpperCase();
                if (sentido === 'REGRESO') sentido = 'RETORNO';
                const motor = String(it.motor || it.MOTOR || 'MC11.44').trim().toUpperCase();
                const confg = String(it.confg || it.CONFG || it.configuracion || 'T3').trim().toUpperCase();

                const km_0 = parseNum(it['0'] !== undefined ? it['0'] : it.km_0);
                const km_5 = parseNum(it['5'] !== undefined ? it['5'] : it.km_5);
                const km_10 = parseNum(it['10'] !== undefined ? it['10'] : it.km_10);
                const km_15 = parseNum(it['15'] !== undefined ? it['15'] : it.km_15);
                const km_20 = parseNum(it['20'] !== undefined ? it['20'] : it.km_20);
                const km_25 = parseNum(it['25'] !== undefined ? it['25'] : it.km_25);
                const km_30 = parseNum(it['30'] !== undefined ? it['30'] : it.km_30);
                const km = parseNum(it.KM !== undefined ? it.KM : (it.km !== undefined ? it.km : it.distancia));

                porClave.set(`${ruta}|${sentido}|${motor}|${confg}`, [sentido, ruta, motor, confg, km_0, km_5, km_10, km_15, km_20, km_25, km_30, km]);
            }

            if (!porClave.size) {
                return res.status(400).json({ ok: false, error: 'Ninguna fila tiene nombre de ruta.' });
            }

            if (limpiarExistentes) {
                await tdb.query("TRUNCATE TABLE combustible_matriz_d2");
            }

            // Filas activas de la matriz por clave, la más reciente primero
            const [activas] = await tdb.query(
                `SELECT id, UPPER(TRIM(ruta)) ruta, UPPER(TRIM(sentido)) sentido, UPPER(TRIM(motor)) motor, UPPER(TRIM(confg)) confg
                 FROM combustible_matriz_d2 WHERE estado = 'ACTIVO' ORDER BY id DESC`
            );
            const existentes = new Map();
            for (const r of activas) {
                const clave = `${r.ruta}|${r.sentido}|${r.motor}|${r.confg}`;
                existentes.set(clave, [...(existentes.get(clave) ?? []), r.id]);
            }

            let insertados = 0;
            let actualizados = 0;
            let desactivados = 0;
            for (const [clave, fila] of porClave) {
                const ids = existentes.get(clave) ?? [];
                if (ids.length) {
                    await tdb.query(
                        `UPDATE combustible_matriz_d2 SET
                            sentido = ?, ruta = ?, motor = ?, confg = ?,
                            km_0 = ?, km_5 = ?, km_10 = ?, km_15 = ?, km_20 = ?, km_25 = ?, km_30 = ?, km = ?
                        WHERE id = ?`,
                        [...fila, ids[0]]
                    );
                    actualizados++;
                    for (const dup of ids.slice(1)) {
                        await tdb.query(`UPDATE combustible_matriz_d2 SET estado = 'INACTIVO' WHERE id = ?`, [dup]);
                        desactivados++;
                    }
                } else {
                    await tdb.query(
                        `INSERT INTO combustible_matriz_d2
                        (sentido, ruta, motor, confg, km_0, km_5, km_10, km_15, km_20, km_25, km_30, km)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        fila
                    );
                    insertados++;
                }
            }

            const detalleDup = desactivados ? `, ${desactivados} duplicados desactivados` : '';
            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'IMPORTAR_MATRIZ_EXCEL', `Matriz D2: ${insertados} nuevas, ${actualizados} actualizadas${detalleDup}`);
            res.json({
                ok: true,
                insertados,
                actualizados,
                desactivados,
                message: `Se importaron ${insertados + actualizados} registros a la Matriz de Combustible exitosamente (${insertados} nuevos, ${actualizados} actualizados${detalleDup}).`,
            });
        } catch (err) {
            console.error("Error al importar matriz:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Endpoint de compatibilidad para análisis (consultando directamente nuestra matriz local)
    router.get('/rendimiento-teorico', async (req, res) => {
        try {
            const tdb = getDb(req);
            const [rows] = await tdb.query(
                "SELECT * FROM combustible_matriz_d2 WHERE estado = 'ACTIVO' ORDER BY sentido ASC, ruta ASC"
            );
            res.json({ ok: true, data: rows || [] });
        } catch (err) {
            console.error("Error obteniendo rendimientos de la matriz local:", err.message);
            res.json({ ok: true, data: [] });
        }
    });

    // ============================================================
    // 3. 📋 LISTADO DE VALES CON PAGINACIÓN (50 REGISTROS/PÁG) Y FILTROS
    // ============================================================
    router.get('/vales', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);
            const page = Math.max(1, parseInt(req.query.page, 10) || 1);
            const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
            const offset = (page - 1) * limit;

            const { search, placa, viaje, combustible, fecha_desde, fecha_hasta, estado } = req.query;

            const whereClauses = [];
            const params = [];

            if (placa && placa !== 'ALL') {
                whereClauses.push("vehiculo = ?");
                params.push(placa.toUpperCase().trim());
            }

            if (viaje) {
                whereClauses.push("viaje LIKE ?");
                params.push(`%${viaje.trim()}%`);
            }

            if (combustible && combustible !== 'ALL') {
                whereClauses.push("tipo_combustible = ?");
                params.push(combustible.trim());
            }

            if (estado && estado !== 'ALL') {
                whereClauses.push("estado = ?");
                params.push(estado.trim());
            }

            if (fecha_desde) {
                whereClauses.push("fecha >= ?");
                params.push(`${fecha_desde} 00:00:00`);
            }

            if (fecha_hasta) {
                whereClauses.push("fecha <= ?");
                params.push(`${fecha_hasta} 23:59:59`);
            }

            if (search && search.trim()) {
                const q = `%${search.trim()}%`;
                whereClauses.push("(correlativo LIKE ? OR vehiculo LIKE ? OR viaje LIKE ? OR conductor LIKE ? OR ruta LIKE ? OR proveedor LIKE ? OR numero_comprobante LIKE ? OR estacion LIKE ?)");
                params.push(q, q, q, q, q, q, q, q);
            }

            const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

            // Conteo total y métricas KPI de los resultados filtrados
            const [kpiRows] = await tdb.query(
                `SELECT 
                    COUNT(*) AS totalRegistros,
                    IFNULL(SUM(galones), 0) AS totalGalones,
                    IFNULL(SUM(importe), 0) AS totalGasto
                 FROM ${valesTable} ${whereSQL}`,
                params
            );

            const totalRegistros = kpiRows[0]?.totalRegistros || 0;
            const totalGalones = parseFloat(kpiRows[0]?.totalGalones || 0);
            const totalGasto = parseFloat(kpiRows[0]?.totalGasto || 0);
            const costoPromedioGalon = totalGalones > 0 ? (totalGasto / totalGalones) : 0;
            const totalPages = Math.ceil(totalRegistros / limit) || 1;

            // Ordenamiento dinámico
            const validSortCols = {
                'fecha': 'fecha',
                'correlativo': 'correlativo',
                'estado': 'estado',
                'estado_pago': 'estado_pago',
                'viaje': 'viaje',
                'caja': 'caja',
                'estado_caja': 'estado_caja',
                'clase_vehiculo': 'clase_vehiculo',
                'vehiculo': 'vehiculo',
                'conductor': 'conductor',
                'ruta': 'ruta',
                'departamento': 'departamento',
                'provincia': 'provincia',
                'distrito': 'distrito',
                'estacion': 'estacion',
                'tipo_combustible': 'tipo_combustible',
                'proveedor': 'proveedor',
                'ruc': 'ruc',
                'kilometraje': 'kilometraje',
                'peso_tn': 'peso_tn',
                'galones': 'galones',
                'costo_gl': 'costo_gl',
                'tipo_pago': 'tipo_pago',
                'dias_credito': 'dias_credito',
                'moneda': 'moneda',
                'importe': 'importe',
                'numero_comprobante': 'numero_comprobante',
                'tipo': 'tipo'
            };

            const sortCol = validSortCols[req.query.sort_by] || 'correlativo';
            const sortDir = (req.query.sort_dir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

            // Registros paginados con orden dinámico
            const [rows] = await tdb.query(
                `SELECT *, DATE_FORMAT(fecha, '%Y-%m-%d %H:%i:%s') AS fecha FROM ${valesTable}
                ${whereSQL} 
                 ORDER BY ${sortCol} ${sortDir}, id_remoto DESC 
                 LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );

            res.json({
                ok: true,
                data: rows,
                total: totalRegistros,
                page,
                limit,
                totalPages,
                kpis: {
                    totalVales: totalRegistros,
                    totalGalones,
                    totalGasto,
                    costoPromedioGalon
                }
            });
        } catch (err) {
            console.error("Error obteniendo vales de combustible:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 4. ➕ REGISTRAR VALE INDIVIDUAL
    // ============================================================
    router.post('/vales', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);
            const body = req.body || {};

            const fecha = body.fecha ? new Date(body.fecha).toISOString().slice(0, 19).replace('T', ' ') : ahoraLima();
            const estado = (body.estado || 'VÁLIDO').toUpperCase().trim();
            const correlativo = (body.correlativo || '').trim();
            const estado_pago = (body.estado_pago || 'NO PAGADO').toUpperCase().trim();
            const viaje = (body.viaje || '').trim();
            const caja = (body.caja || '').trim();
            const estado_caja = (body.estado_caja || 'PENDIENTE').toUpperCase().trim();
            const clase_vehiculo = (body.clase_vehiculo || 'TRACTO').toUpperCase().trim();
            const vehiculo = (body.vehiculo || body.placa || '').toUpperCase().trim();
            const conductor = (body.conductor || '').trim();
            const ruta = (body.ruta || '').trim();
            const departamento = (body.departamento || '').trim();
            const provincia = (body.provincia || '').trim();
            const distrito = (body.distrito || '').trim();
            const estacion = (body.estacion || '').trim();
            const tipo_combustible = (body.tipo_combustible || 'D2').trim();
            const proveedor = (body.proveedor || '').trim();
            const ruc = (body.ruc || '').trim();
            const kilometraje = parseFloat(body.kilometraje || body.odometro || 0);
            const peso_tn = parseFloat(body.peso_tn || 0);
            const galones = parseFloat(body.galones || 0);
            const costo_gl = parseFloat(body.costo_gl || (galones > 0 ? (body.importe / galones) : 0));
            const tipo_pago = (body.tipo_pago || 'ANTICIPO').toUpperCase().trim();
            const dias_credito = parseInt(body.dias_credito || 0, 10);
            const moneda = (body.moneda || 'SOLES').toUpperCase().trim();
            const importe = parseFloat(body.importe || (galones * costo_gl));
            const numero_comprobante = (body.numero_comprobante || '').trim();
            const tipo_cambio = body.tipo_cambio ? parseFloat(body.tipo_cambio) : null;
            const archivo_url = body.archivo_url || null;
            const observacion = body.observacion || body.obs || null;
            const tipo = (body.tipo || 'RECARGA VUELTA').toUpperCase().trim();

            if (!vehiculo) {
                return res.status(400).json({ ok: false, error: 'El vehículo/placa es obligatorio.' });
            }

            const [result] = await tdb.query(
                `INSERT INTO ${valesTable} (
                    fecha, estado, correlativo, estado_pago, viaje, caja, estado_caja, clase_vehiculo,
                    vehiculo, conductor, ruta, departamento, provincia, distrito, estacion, tipo_combustible,
                    proveedor, ruc, kilometraje, peso_tn, galones, costo_gl, tipo_pago, dias_credito,
                    moneda, importe, numero_comprobante, tipo_cambio, archivo_url, observacion, tipo
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    fecha, estado, correlativo, estado_pago, viaje, caja, estado_caja, clase_vehiculo,
                    vehiculo, conductor, ruta, departamento, provincia, distrito, estacion, tipo_combustible,
                    proveedor, ruc, kilometraje, peso_tn, galones, costo_gl, tipo_pago, dias_credito,
                    moneda, importe, numero_comprobante, tipo_cambio, archivo_url, observacion, tipo
                ]
            );

            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'CREAR_VALE', `Registrado vale ID ${result.insertId} para ${vehiculo}`);
            const camposVale = ['fecha', 'estado', 'correlativo', 'estado_pago', 'vehiculo', 'conductor', 'ruta', 'estacion', 'tipo_combustible', 'galones', 'costo_gl', 'importe'];
            await auditar(tdb, actorFrom(req), {
                action: 'CREATE', entity: 'fueling', entityId: result.insertId,
                summary: `Registró el vale de ${vehiculo}${galones ? ` (${galones} gal)` : ''}${estacion ? ` en ${estacion}` : ''}`,
                changes: diff({}, { fecha, estado, correlativo, estado_pago, vehiculo, conductor, ruta, estacion, tipo_combustible, galones, costo_gl, importe }, camposVale),
            });
            if (broadcast) broadcast({ type: 'COMBUSTIBLE_VALE_CREADO', id: result.insertId, vehiculo });

            res.json({ ok: true, id: result.insertId, mensaje: 'Vale de combustible registrado exitosamente.' });
        } catch (err) {
            console.error("Error registrando vale de combustible:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 5. 📥 IMPORTACIÓN MASIVA DE VALES (FORMATO MARSISASOFT / EXCEL)
    // ============================================================
    router.post('/vales/importar-masivo', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);
            const vales = Array.isArray(req.body.vales) ? req.body.vales : [];

            if (vales.length === 0) {
                return res.status(400).json({ ok: false, error: 'No se enviaron registros para importar.' });
            }

            const parseNum = (v) => {
                if (typeof v === 'number') return v;
                if (!v) return 0;
                const clean = String(v).replace(/\s/g, '').replace(',', '.');
                const n = parseFloat(clean);
                return isNaN(n) ? 0 : n;
            };

            const parseFecha = (v) => {
                if (!v) return ahoraLima();
                const str = String(v).trim();
                const parts = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
                if (parts) {
                    const d = parts[1].padStart(2, '0');
                    const m = parts[2].padStart(2, '0');
                    const y = parts[3];
                    const h = (parts[4] || '00').padStart(2, '0');
                    const min = (parts[5] || '00').padStart(2, '0');
                    const s = (parts[6] || '00').padStart(2, '0');
                    return `${y}-${m}-${d} ${h}:${min}:${s}`;
                }
                const dt = new Date(v);
                if (!isNaN(dt.getTime())) {
                    return dt.toISOString().slice(0, 19).replace('T', ' ');
                }
                return ahoraLima();
            };

            let insertados = 0;
            const batchSize = 100;

            for (let i = 0; i < vales.length; i += batchSize) {
                const chunk = vales.slice(i, i + batchSize);
                const values = [];

                chunk.forEach(row => {
                    const fecha = parseFecha(row.fecha || row.FECHA);
                    const estado = (row.estado || row.ESTADO || 'VÁLIDO').toUpperCase().trim();
                    const correlativo = String(row.correlativo || row.CORRELATIVO || '').trim();
                    const estado_pago = (row.estado_pago || row['ESTADO PAGO'] || 'NO PAGADO').toUpperCase().trim();
                    const viaje = String(row.viaje || row.VIAJE || '').trim();
                    const caja = String(row.caja || row.CAJA || '').trim();
                    const estado_caja = (row.estado_caja || row['ESTADO CAJA'] || 'PENDIENTE').toUpperCase().trim();
                    const clase_vehiculo = (row.clase_vehiculo || row['CLASE VEHICULO'] || 'TRACTO').toUpperCase().trim();
                    const vehiculo = String(row.vehiculo || row.VEHICULO || row.placa || row.PLACA || 'SIN-PLACA').toUpperCase().trim();
                    const conductor = String(row.conductor || row.CONDUCTOR || '').trim();
                    const ruta = String(row.ruta || row.RUTA || '').trim();
                    const departamento = String(row.departamento || row.DEPARTAMENTO || '').trim();
                    const provincia = String(row.provincia || row.PROVINCIA || '').trim();
                    const distrito = String(row.distrito || row.DISTRITO || '').trim();
                    const estacion = String(row.estacion || row['ESTACIÓN'] || row.ESTACION || '').trim();
                    const tipo_combustible = String(row.tipo_combustible || row['TIPO COMBUSTIBLE'] || 'D2').trim();
                    const proveedor = String(row.proveedor || row.PROVEEDOR || '').trim();
                    const ruc = String(row.ruc || row.RUC || '').trim();
                    const kilometraje = parseNum(row.kilometraje || row.KILOMETRAJE || row.odometro);
                    const peso_tn = parseNum(row.peso_tn || row['PESO (Tn)'] || row.PESO);
                    const galones = parseNum(row.galones || row.GALONES);
                    const costo_gl = parseNum(row.costo_gl || row['COSTO/GL'] || row.PRECIO);
                    const tipo_pago = (row.tipo_pago || row['TIPO PAGO'] || 'ANTICIPO').toUpperCase().trim();
                    const dias_credito = parseInt(row.dias_credito || row['DÍAS CRÉDITO'] || row.DIAS_CREDITO || 0, 10);
                    const moneda = (row.moneda || row.MONEDA || 'SOLES').toUpperCase().trim();
                    const importe = parseNum(row.importe || row.IMPORTE || (galones * costo_gl));
                    const numero_comprobante = String(row.numero_comprobante || row['NÚMERO COMPROBANTE'] || row.COMPROBANTE || '').trim();
                    const tipo_cambio = row.tipo_cambio ? parseNum(row.tipo_cambio || row['TIPO CAMBIO']) : null;
                    const archivo_url = row.archivo || row.ARCHIVO || null;
                    const observacion = row.observacion || row['OBSERVACIÓN'] || row.OBSERVACION || null;
                    const tipo = (row.tipo || row.TIPO || 'RECARGA VUELTA').toUpperCase().trim();

                    values.push([
                        fecha, estado, correlativo, estado_pago, viaje, caja, estado_caja, clase_vehiculo,
                        vehiculo, conductor, ruta, departamento, provincia, distrito, estacion, tipo_combustible,
                        proveedor, ruc, kilometraje, peso_tn, galones, costo_gl, tipo_pago, dias_credito,
                        moneda, importe, numero_comprobante, tipo_cambio, archivo_url, observacion, tipo
                    ]);
                });

                if (values.length > 0) {
                    await tdb.query(
                        `INSERT INTO ${valesTable} (
                            fecha, estado, correlativo, estado_pago, viaje, caja, estado_caja, clase_vehiculo,
                            vehiculo, conductor, ruta, departamento, provincia, distrito, estacion, tipo_combustible,
                            proveedor, ruc, kilometraje, peso_tn, galones, costo_gl, tipo_pago, dias_credito,
                            moneda, importe, numero_comprobante, tipo_cambio, archivo_url, observacion, tipo
                        ) VALUES ?`,
                        [values]
                    );
                    insertados += values.length;
                }
            }

            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'IMPORTAR_MASIVO', `Importados ${insertados} vales masivamente`);
            if (broadcast) broadcast({ type: 'COMBUSTIBLE_VALES_IMPORTADOS', cantidad: insertados });

            res.json({
                ok: true,
                insertados,
                mensaje: `Se importaron ${insertados} vales de combustible exitosamente.`
            });
        } catch (err) {
            console.error("Error en importación masiva de vales:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 6. ✏️ ACTUALIZAR VALE
    // ============================================================
    router.put('/vales/:id', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);
            const id = req.params.id;
            const body = req.body || {};

            const fields = [
                'fecha', 'estado', 'correlativo', 'estado_pago', 'viaje', 'caja', 'estado_caja', 'clase_vehiculo',
                'vehiculo', 'conductor', 'ruta', 'departamento', 'provincia', 'distrito', 'estacion', 'tipo_combustible',
                'proveedor', 'ruc', 'kilometraje', 'peso_tn', 'galones', 'costo_gl', 'tipo_pago', 'dias_credito',
                'moneda', 'importe', 'numero_comprobante', 'tipo_cambio', 'archivo_url', 'observacion', 'tipo'
            ];

            const updates = [];
            const values = [];

            fields.forEach(f => {
                if (body[f] !== undefined) {
                    updates.push(`${f} = ?`);
                    values.push(body[f]);
                }
            });

            if (updates.length === 0) {
                return res.status(400).json({ ok: false, error: 'No se enviaron campos para actualizar.' });
            }

            values.push(id);
            await tdb.query(`UPDATE ${valesTable} SET ${updates.join(', ')} WHERE id = ?`, values);

            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'EDITAR_VALE', `Actualizado vale ID ${id}`);

            res.json({ ok: true, mensaje: 'Vale de combustible actualizado exitosamente.' });
        } catch (err) {
            console.error("Error actualizando vale de combustible:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 6.1 🔍 OBTENER DETALLE DE VALE POR ID
    // ============================================================
    router.get('/vales/:id', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);
            const id = req.params.id;

            const [rows] = await tdb.query(
                `SELECT *, DATE_FORMAT(fecha, '%Y-%m-%d %H:%i:%s') AS fecha FROM ${valesTable} WHERE id = ? LIMIT 1`,
                [id]
            );

            if (!rows || rows.length === 0) {
                return res.status(404).json({ ok: false, error: 'Vale no encontrado.' });
            }

            res.json({ ok: true, data: rows[0] });
        } catch (err) {
            console.error("Error obteniendo vale individual:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 6.2 📦 CATÁLOGOS Y CORRELATIVO SIGUIENTE PARA VALES
    // ============================================================
    router.get('/catalogos', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);

            let placas = [];
            let conductores = [];
            let proveedores = [];
            let estaciones = [];
            let combustibles = ['D2', 'GASOHOL 95', 'GASOHOL 90', 'GLP', 'GNV', 'UREA'];

            try {
                const [pRows] = await tdb.query("SELECT DISTINCT placa FROM placas WHERE placa IS NOT NULL AND placa != '' ORDER BY placa ASC");
                placas = pRows.map(r => r.placa.trim().toUpperCase());
            } catch (e) {}

            try {
                const [cRows] = await tdb.query("SELECT DISTINCT nombre FROM conductores WHERE nombre IS NOT NULL AND nombre != '' ORDER BY nombre ASC");
                conductores = cRows.map(r => r.nombre.trim());
            } catch (e) {}

            try {
                const [pvRows] = await tdb.query("SELECT DISTINCT proveedor_razon_social, proveedor_ruc, estaciones_nombres FROM combustible_estaciones_proveedores ORDER BY proveedor_razon_social ASC");
                proveedores = pvRows;
            } catch (e) {}

            // Buscar también en vales históricos para asegurar catálogos completos
            try {
                const [histPlacas] = await tdb.query(`SELECT DISTINCT vehiculo FROM ${valesTable} WHERE vehiculo != ''`);
                histPlacas.forEach(h => {
                    const pl = h.vehiculo.trim().toUpperCase();
                    if (pl && !placas.includes(pl)) placas.push(pl);
                });
            } catch (e) {}

            try {
                const [histCond] = await tdb.query(`SELECT DISTINCT conductor FROM ${valesTable} WHERE conductor != ''`);
                histCond.forEach(h => {
                    const cd = h.conductor.trim();
                    if (cd && !conductores.includes(cd)) conductores.push(cd);
                });
            } catch (e) {}

            try {
                const [histComb] = await tdb.query(`SELECT DISTINCT tipo_combustible FROM ${valesTable} WHERE tipo_combustible != ''`);
                histComb.forEach(h => {
                    const cb = h.tipo_combustible.trim();
                    if (cb && !combustibles.includes(cb)) combustibles.push(cb);
                });
            } catch (e) {}

            // Calcular siguiente correlativo para el año actual
            const year = new Date().getFullYear();
            let siguienteCorrelativo = `${year}-00000001`;
            try {
                const [lastCorr] = await tdb.query(
                    `SELECT correlativo FROM ${valesTable} WHERE correlativo LIKE ? ORDER BY id DESC LIMIT 1`,
                    [`${year}-%`]
                );
                if (lastCorr && lastCorr.length > 0 && lastCorr[0].correlativo) {
                    const parts = lastCorr[0].correlativo.split('-');
                    if (parts.length === 2 && !isNaN(parseInt(parts[1], 10))) {
                        const nextNum = parseInt(parts[1], 10) + 1;
                        siguienteCorrelativo = `${year}-${String(nextNum).padStart(8, '0')}`;
                    }
                }
            } catch (e) {}

            res.json({
                ok: true,
                placas: placas.sort(),
                conductores: conductores.sort(),
                proveedores,
                combustibles,
                siguienteCorrelativo
            });
        } catch (err) {
            console.error("Error obteniendo catálogos de combustible:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 7. 🗑️ ELIMINAR O ANULAR VALE INDIVIDUAL
    // ============================================================
    router.delete('/vales/:id', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);
            const id = req.params.id;
            const hardDelete = req.query.hard === 'true';

            if (hardDelete) {
                await tdb.query(`DELETE FROM ${valesTable} WHERE id = ?`, [id]);
            } else {
                await tdb.query(`UPDATE ${valesTable} SET estado = 'ANULADO' WHERE id = ?`, [id]);
            }

            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'ELIMINAR_VALE', `Eliminado/Anulado vale ID ${id}`);
            if (broadcast) broadcast({ type: 'COMBUSTIBLE_VALE_ELIMINADO', id });

            res.json({ ok: true, mensaje: hardDelete ? 'Vale eliminado definitivamente.' : 'Vale marcado como ANULADO.' });
        } catch (err) {
            console.error("Error eliminando vale de combustible:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 8. 🗑️ ELIMINACIÓN MASIVA DE VALES (SELECCIÓN POR CHECKBOX)
    // ============================================================
    // Estado de pago en lote: un solo UPDATE para todos los vales seleccionados
    router.patch('/vales/estado-pago', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);
            const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
            const estadoPago = req.body?.estado_pago;

            if (ids.length === 0) {
                return res.status(400).json({ ok: false, error: 'No se seleccionaron vales.' });
            }
            if (!['PAGADO', 'NO PAGADO'].includes(estadoPago)) {
                return res.status(400).json({ ok: false, error: 'Estado de pago no válido.' });
            }

            const [resultado] = await tdb.query(`UPDATE ${valesTable} SET estado_pago = ? WHERE id IN (?)`, [estadoPago, ids]);
            await auditar(tdb, actorFrom(req), {
                action: 'UPDATE', entity: 'fueling', entityId: 'lote',
                summary: `Marcó ${resultado.affectedRows} vales como ${estadoPago}`,
                changes: null,
            });
            res.json({ ok: true, actualizados: resultado.affectedRows });
        } catch (err) {
            console.error('Error actualizando estado de pago en lote:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/vales/eliminar-masivo', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);
            const ids = Array.isArray(req.body.ids) ? req.body.ids.filter(Boolean) : [];
            const hardDelete = req.body.hard === true || req.query.hard === 'true';

            if (ids.length === 0) {
                return res.status(400).json({ ok: false, error: 'No se seleccionaron vales para eliminar.' });
            }

            if (hardDelete) {
                await tdb.query(`DELETE FROM ${valesTable} WHERE id IN (?)`, [ids]);
            } else {
                await tdb.query(`UPDATE ${valesTable} SET estado = 'ANULADO' WHERE id IN (?)`, [ids]);
            }

            if (logAudit) logAudit(req, 'COMBUSTIBLE', 'ELIMINAR_MASIVO', `Eliminados/Anulados ${ids.length} vales`);
            if (broadcast) broadcast({ type: 'COMBUSTIBLE_VALES_ELIMINADOS_MASIVO', cantidad: ids.length });

            res.json({
                ok: true,
                eliminados: ids.length,
                mensaje: `Se ${hardDelete ? 'eliminaron' : 'anularon'} ${ids.length} vales exitosamente.`
            });
        } catch (err) {
            console.error("Error en eliminación masiva de vales:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 9. 📊 ANÁLISIS DINÁMICO POR VIAJE CON COMPARATIVA DE RENDIMIENTO TEÓRICO
    // ============================================================
    // Totales crudos de los vales por fecha del vale (lo que se compró): no se reparten por viaje, así un vale del mes anterior no entra
    router.get('/resumen-vales', async (req, res) => {
        try {
            const tdb = getDb(req);
            const { fecha_desde, fecha_hasta } = req.query;
            const valesTable = getValesTable(req);
            const where = ["estado != 'ANULADO'"];
            const params = [];
            if (fecha_desde) { where.push('fecha >= ?'); params.push(`${fecha_desde} 00:00:00`); }
            if (fecha_hasta) { where.push('fecha <= ?'); params.push(`${fecha_hasta} 23:59:59`); }
            const esUrea = "(UPPER(tipo_combustible) LIKE '%UREA%' OR UPPER(tipo_combustible) LIKE '%ADBLUE%' OR UPPER(tipo_combustible) LIKE '%DEF%')";
            const [rows] = await tdb.query(
                `SELECT ${esUrea} AS es_urea, COUNT(*) AS vales, COALESCE(SUM(galones), 0) AS galones, COALESCE(SUM(importe), 0) AS importe
                 FROM ${valesAnalisis(req)} WHERE ${where.join(' AND ')} GROUP BY es_urea`, params);
            const bloque = (u) => {
                const r = rows.find(x => Number(x.es_urea) === u) || {};
                return { vales: Number(r.vales || 0), galones: Number(r.galones || 0), importe: Number(r.importe || 0) };
            };
            res.json({ ok: true, diesel: bloque(0), urea: bloque(1) });
        } catch (err) {
            console.error('[GET /combustible/resumen-vales]', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Rendimiento real de cada unidad (km por galón) de sus vales de los últimos 120 días: de un vale al último,
    // los kilómetros recorridos entre los galones cargados después del primero. Solo con 3 vales o más y 200 km o más.
    router.get('/rendimiento-flota', async (req, res) => {
        try {
            const tdb = getDb(req);
            const [rows] = await tdb.query(
                `SELECT UPPER(REPLACE(REPLACE(vehiculo,'-',''),' ','')) AS placa, fecha, kilometraje, galones
                   FROM ${valesAnalisis(req)}
                  WHERE estado != 'ANULADO' AND fecha >= DATE_SUB(NOW(), INTERVAL 120 DAY) AND kilometraje > 0 AND galones > 0 AND vehiculo IS NOT NULL AND vehiculo <> ''
                  ORDER BY placa, fecha ASC, id ASC`);
            const porPlaca = new Map();
            for (const r of rows) { if (!porPlaca.has(r.placa)) porPlaca.set(r.placa, []); porPlaca.get(r.placa).push(r); }
            const salida = [];
            for (const [placa, v] of porPlaca) {
                if (v.length < 3) continue;
                const km = Number(v[v.length - 1].kilometraje) - Number(v[0].kilometraje);
                const gal = v.slice(1).reduce((s2, x) => s2 + Number(x.galones || 0), 0);
                if (!(km >= 200) || !(gal > 0)) continue;
                const rend = km / gal;
                if (rend < 0.5 || rend > 15) continue; // fuera de lo razonable para un camión: kilometraje mal digitado
                salida.push({ placa, rendimiento: Math.round(rend * 100) / 100, vales: v.length, km: Math.round(km), galones: Math.round(gal * 10) / 10 });
            }
            res.json(salida);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    const handlerAnalisisViajes = async (req, res) => {
        try {
            const tdb = getDb(req);
            const { combustible, placa, search, fecha_desde, fecha_hasta } = req.query;

            const whereClauses = ["estado != 'ANULADO'"];
            const params = [];

            if (placa && placa !== 'ALL') {
                whereClauses.push("vehiculo = ?");
                params.push(placa.toUpperCase().trim());
            }

            if (combustible && combustible !== 'ALL') {
                whereClauses.push("tipo_combustible = ?");
                params.push(combustible.trim());
            }

            if (fecha_desde) {
                whereClauses.push("fecha >= ?");
                params.push(`${fecha_desde} 00:00:00`);
            }

            if (fecha_hasta) {
                whereClauses.push("fecha <= ?");
                params.push(`${fecha_hasta} 23:59:59`);
            }

            if (search && search.trim()) {
                const q = `%${search.trim()}%`;
                whereClauses.push("(viaje LIKE ? OR vehiculo LIKE ? OR ruta LIKE ? OR conductor LIKE ?)");
                params.push(q, q, q, q);
            }

            const whereSQL = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
            const valesTable = getValesTable(req);

            // 1. Consultar vales filtrados a máxima velocidad (índice directo)
            const [rows] = await tdb.query(
                `SELECT 
                    id, DATE_FORMAT(fecha, '%Y-%m-%d %H:%i:%s') AS fecha, estado, correlativo, viaje, vehiculo, conductor, ruta,
                    estacion, proveedor, tipo_combustible, kilometraje, peso_tn, galones,
                    importe, numero_comprobante, tipo
                FROM ${valesAnalisis(req)} 
                ${whereSQL} 
                ORDER BY fecha ASC, id ASC`,
                params
            );

            // 2. Consultar órdenes de viaje correspondientes en paralelo
            const ovTable = valesTable === 'marsisa_combustible_vales' ? 'marsisa_ordenes_viaje' : 'operaciones_ordenes_viaje';
            const ovRutasTable = valesTable === 'marsisa_combustible_vales' ? 'marsisa_ordenes_viaje_rutas' : 'operaciones_ordenes_viaje_rutas';
            let ovRows = [];
            let ovRutasRows = [];
            try {
                const [r] = await tdb.query(`SELECT viaje, ruta, peso, placa_remolque, estado, conductor FROM ${ovTable}`);
                ovRows = r;
            } catch (e) {
                try {
                    const [r] = await tdb.query(`SELECT viaje, ruta, peso, placa_remolque, estado, conductor FROM operaciones_ordenes_viaje`);
                    ovRows = r;
                } catch (e2) {
                    ovRows = [];
                }
            }

            try {
                const [rr] = await tdb.query(`SELECT viaje, orden, ruta, es_retorno, peso_total FROM ${ovRutasTable} ORDER BY id ASC`);
                ovRutasRows = rr;
            } catch (e) {
                try {
                    const [rr] = await tdb.query(`SELECT viaje, orden, ruta, es_retorno, peso_total FROM operaciones_ordenes_viaje_rutas ORDER BY id ASC`);
                    ovRutasRows = rr;
                } catch (e2) {
                    ovRutasRows = [];
                }
            }

            // 3. Consultar auditoría de viajes registrada
            const moduloAuditoria = valesTable === 'marsisa_combustible_vales' ? 'marsisa' : 'operaciones';
            const auditoriaMap = new Map();
            try {
                // `motivos` existe tras la migración 20; si aún no se aplicó, se lee sin esa columna
                let auditRows;
                try {
                    [auditRows] = await tdb.query(
                        `SELECT modulo, viaje, estado_auditoria, observacion, motivos, usuario, DATE_FORMAT(actualizado_en, '%Y-%m-%d %H:%i:%s') AS actualizado_en FROM combustible_auditoria_viajes`
                    );
                } catch (eCol) {
                    if (eCol && eCol.code !== 'ER_BAD_FIELD_ERROR') throw eCol;
                    [auditRows] = await tdb.query(
                        `SELECT modulo, viaje, estado_auditoria, observacion, usuario, DATE_FORMAT(actualizado_en, '%Y-%m-%d %H:%i:%s') AS actualizado_en FROM combustible_auditoria_viajes`
                    );
                }
                auditRows.forEach(a => {
                    if (a.viaje) {
                        const vKey = String(a.viaje).trim();
                        const vClean = vKey.replace(/^#/, '').trim();
                        const vNum = vClean.replace(/^\d{4}-0*/, '');
                        const vPadded = vClean.replace(/^(\d{4})-(\d+)/, (m, y, n) => y + '-' + n.padStart(8, '0'));

                        [vKey, `#${vKey}`, vClean, `#${vClean}`, vNum, vPadded, `#${vPadded}`].forEach(k => {
                            if (k) {
                                if (a.modulo === moduloAuditoria || !auditoriaMap.has(k)) {
                                    auditoriaMap.set(k, a);
                                }
                            }
                        });
                    }
                });
            } catch (eAudit) {
                // Silencioso si la tabla está vacía o inicializándose
            }

            // Normalizador de ruta compuesta (ej: "LIMA - CHULUCANAS / SULLANA" -> "LIMA - CHULUCANAS")
            // Callao forma parte de Lima: la matriz de rendimiento y los viajes se manejan como LIMA. Sin esto, un tramo
            // "CALLAO - PIURA" se mostraba distinto al viaje ("LIMA - PIURA") y no encontraba su consumo teórico en la matriz.
            const homologarLugar = (s) => String(s == null ? '' : s).replace(/\bCALLAO\b/gi, 'LIMA');

            const normalizarRutaTramo = (rStr) => {
                if (!rStr) return '';
                let r = String(rStr).trim();
                if (r.includes('/')) {
                    const p1 = r.split('/')[0].trim();
                    if (p1) r = p1;
                }
                // En operaciones y combustible la base Callao se homologa a Lima (consistencia con matriz y viajes)
                r = r.replace(/\bCALLAO\b/gi, 'LIMA');
                return r;
            };

            // Invertir ruta para retornos sin tramo explícito (ej: "LIMA - AREQUIPA" -> "AREQUIPA - LIMA")
            const invertirRutaRetorno = (rStr) => {
                if (!rStr) return '';
                const norm = normalizarRutaTramo(rStr);
                const partes = norm.split('-').map(p => p.trim()).filter(Boolean);
                if (partes.length === 2 && partes[0].toUpperCase() !== partes[1].toUpperCase()) {
                    return `${partes[1]} - ${partes[0]}`;
                }
                return norm;
            };

            // Retorno de un viaje con varios tramos ("LIMA - MOYOBAMBA | CHICLAYO - TRUJILLO"): siempre termina en LIMA y sale
            // desde el destino del último tramo ("TRUJILLO - LIMA"). Si el último tramo ya llega a Lima, se usa su origen.
            const retornoALima = (partes) => {
                const quitarTildes = (x) => String(x).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
                const ultimo = (partes || []).filter(Boolean).slice(-1)[0];
                if (!ultimo) return '';
                const lugares = String(ultimo).split('-').map(p => p.trim()).filter(Boolean);
                if (lugares.length < 2) return '';
                const base = quitarTildes(lugares[lugares.length - 1]) === 'LIMA' ? lugares[0] : lugares[lugares.length - 1];
                return quitarTildes(base) === 'LIMA' ? '' : base + ' - LIMA';
            };

            const ovMap = new Map();
            ovRows.forEach(o => {
                if (o.viaje) {
                    const raw = String(o.viaje).trim();
                    ovMap.set(raw, o);
                    const clean = raw.replace(/^\d{4}-0*/, '');
                    if (clean) ovMap.set(clean, o);
                }
            });

            // Mapear tramos de IDA (es_retorno = 0) y RETORNO (es_retorno = 1) por viaje
            const ovTramosMap = new Map();
            ovRutasRows.forEach(rt => {
                if (rt.viaje) {
                    const vKey = String(rt.viaje).trim();
                    const cleanKey = vKey.replace(/^\d{4}-0*/, '');
                    
                    const guardarTramo = (k) => {
                        if (!ovTramosMap.has(k)) {
                            ovTramosMap.set(k, { ida: [], retorno: [] });
                        }
                        const info = ovTramosMap.get(k);
                        const esRet = parseInt(rt.es_retorno, 10) === 1;
                        const rNorm = homologarLugar(normalizarRutaTramo(rt.ruta));
                        const pesoKg = parseFloat(rt.peso_total || 0);
                        const pesoTn = pesoKg > 50 ? +(pesoKg / 1000).toFixed(2) : +pesoKg.toFixed(2);
                        
                        if (esRet) {
                            info.retorno.push({ orden: rt.orden, ruta: rNorm, rutaRaw: rt.ruta, pesoTn, pesoKg });
                        } else {
                            info.ida.push({ orden: rt.orden, ruta: rNorm, rutaRaw: rt.ruta, pesoTn, pesoKg });
                        }
                    };

                    guardarTramo(vKey);
                    if (cleanKey && cleanKey !== vKey) guardarTramo(cleanKey);
                }
            });

            // Enriquecer ruta, peso y carreta instantáneamente sin degradar SQL
            rows.forEach(v => {
                if (v.viaje) {
                    const vKey = String(v.viaje).trim();
                    const cleanV = vKey.replace(/^\d{4}-0*/, '');
                    const ov = ovMap.get(vKey) || ovMap.get(cleanV);
                    if (ov) {
                        if (ov.ruta && (!v.ruta || v.ruta === 'Sin Ruta')) {
                            v.ruta = homologarLugar(ov.ruta);
                        }
                        if (ov.peso && parseFloat(ov.peso) > 0) {
                            const rawP = parseFloat(ov.peso);
                            v.peso_tn = rawP > 50 ? parseFloat((rawP / 1000).toFixed(2)) : parseFloat(rawP.toFixed(2));
                        }
                        if (ov.placa_remolque) {
                            v.carreta = ov.placa_remolque;
                        }
                    }
                }
            });

            const peruDateFmt = new Intl.DateTimeFormat('en-CA', {
                timeZone: 'America/Lima',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false
            });

            const formatPeruDate = (f) => {
                if (!f) return '';
                if (typeof f === 'string') {
                    const s = f.trim().replace('T', ' ').replace('.000Z', '');
                    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 19);
                }
                const d = new Date(f);
                if (isNaN(d.getTime())) return String(f);
                return peruDateFmt.format(d).replace(',', '');
            };

            // Consultar modelo de motor, marca y configuración de las placas para enriquecer el análisis
            const [placasRows] = await tdb.query("SELECT placa, modelo_motor, marca, modelo_uts, configuracion, sub_tipo FROM placas");
            const placaMotorMap = new Map();
            const placaMarcaMap = new Map();
            const placaConfigMap = new Map();
            placasRows.forEach(p => {
                if (p.placa) {
                    const plKey = p.placa.trim().toUpperCase();
                    placaMotorMap.set(plKey, p.modelo_motor || '');
                    placaMarcaMap.set(plKey, p.marca || '');
                    placaConfigMap.set(plKey, p.configuracion || '');
                }
            });

            // Equipos de refrigeración (Thermo King, en la ficha de placas): tienen su propio D2 y su propio odómetro.
            // Cada equipo forma su fila de análisis con el mismo N° de viaje; no se suma al tracto (ni galones ni km).
            const placasTermo = new Set(placasRows
                .filter(p => p.placa && /thermo|refrig/i.test(`${p.marca || ''} ${p.sub_tipo || ''}`))
                .map(p => String(p.placa).trim().toUpperCase()));

            // Carreta de cada viaje (la orden de viaje) y el camión que lo jala según sus vales. Los vales que la carreta
            // registra a su nombre son del mismo viaje: se suman al camión, no crean un viaje aparte (antes se contaban dos veces)
            const remolquePorViaje = new Map();
            ovRows.forEach(o => { if (o.viaje && o.placa_remolque) remolquePorViaje.set(String(o.viaje).trim(), String(o.placa_remolque).trim().toUpperCase()); });
            const tractoPorViaje = new Map();
            rows.forEach(v => {
                const k = String(v.viaje || '').trim();
                const veh = String(v.vehiculo || '').toUpperCase().trim();
                if (k && veh && veh !== remolquePorViaje.get(k) && !tractoPorViaje.has(k)) tractoPorViaje.set(k, veh);
            });

            // 1. Agrupar vales por Vehículo y luego por Viaje
            const vehiculoMap = {};

            rows.forEach(v => {
                let vehKey = String(v.vehiculo || 'SIN-PLACA').toUpperCase().trim();
                const viajeK = String(v.viaje || '').trim();
                if (viajeK && vehKey === remolquePorViaje.get(viajeK) && tractoPorViaje.has(viajeK) && !placasTermo.has(vehKey)) vehKey = tractoPorViaje.get(viajeK);
                let rawTrip = String(v.viaje || '').trim();
                let tripKey = rawTrip;
                if (!tripKey || tripKey === '0' || tripKey.toUpperCase() === 'SIN-VIAJE' || tripKey === '-') {
                    const vFormatted = formatPeruDate(v.fecha);
                    const vYearMonth = (vFormatted && vFormatted.length >= 7) ? vFormatted.slice(0, 7) : 'OTROS';
                    tripKey = `SIN-VIAJE (${vYearMonth})`;
                }

                const rawFuel = String(v.tipo_combustible || 'D2').trim();
                let fuelCategory = 'D2';
                if (/urea|adblue|def/i.test(rawFuel)) {
                    fuelCategory = 'UREA';
                } else if (/gasohol|gasolina|gnv|glp/i.test(rawFuel)) {
                    fuelCategory = rawFuel.toUpperCase();
                } else {
                    fuelCategory = 'D2';
                }

                if (!vehiculoMap[vehKey]) vehiculoMap[vehKey] = {};
                if (!vehiculoMap[vehKey][tripKey]) {
                    vehiculoMap[vehKey][tripKey] = {
                        viaje: tripKey,
                        placa: vehKey,
                        carreta: v.carreta || '',
                        ruta: v.ruta || 'Sin Ruta',
                        vouchers: []
                    };
                } else {
                    if (!vehiculoMap[vehKey][tripKey].carreta && v.carreta) {
                        vehiculoMap[vehKey][tripKey].carreta = v.carreta;
                    }
                    if ((!vehiculoMap[vehKey][tripKey].ruta || vehiculoMap[vehKey][tripKey].ruta === 'Sin Ruta') && v.ruta && v.ruta !== 'Sin Ruta') {
                        vehiculoMap[vehKey][tripKey].ruta = v.ruta;
                    }
                }

                vehiculoMap[vehKey][tripKey].vouchers.push({
                    id: v.id,
                    fecha: formatPeruDate(v.fecha),
                    producto: fuelCategory,
                    producto_nombre: rawFuel,
                    grifo: v.estacion || v.proveedor || 'Estación',
                    odometro: parseFloat(v.kilometraje || 0),
                    galones: parseFloat(v.galones || 0),
                    importe: parseFloat(v.importe || 0),
                    peso: parseFloat(v.peso_tn || 0),
                    conductor: v.conductor || 'Sin Especificar',
                    correlativo: v.correlativo || '',
                    numero_comprobante: v.numero_comprobante || '',
                    tipo: v.tipo || ''
                });
            });

            // 2. Encadenar odómetros y fechas viaje a viaje para cada vehículo (Global y por Combustible)
            const trips = [];

            Object.keys(vehiculoMap).forEach(vehKey => {
                const tripsObj = vehiculoMap[vehKey];
                // Convertir a array de viajes del vehículo y ordenar CRONOLÓGICAMENTE por fecha del primer vale
                const vehTrips = Object.values(tripsObj).map(t => {
                    t.vouchers.sort((a, b) => (a.fecha || '').localeCompare(b.fecha || '') || (a.id - b.id));
                    return t;
                }).sort((a, b) => {
                    const fA = (a.vouchers[0] && a.vouchers[0].fecha) || '';
                    const fB = (b.vouchers[0] && b.vouchers[0].fecha) || '';
                    if (fA && fB) return fA.localeCompare(fB);
                    if (a.viaje.startsWith('SIN-VIAJE')) return 1;
                    if (b.viaje.startsWith('SIN-VIAJE')) return -1;
                    return (a.viaje || '').localeCompare(b.viaje || '', undefined, { numeric: true });
                });

                // Rastrear el último voucher general y por combustible en esta placa
                let lastVoucherGeneral = null;
                const lastVoucherByFuel = {};

                vehTrips.forEach((t) => {
                    const firstVCurrent = t.vouchers[0] || {};
                    const lastVCurrent = t.vouchers[t.vouchers.length - 1] || {};
                    const totalGal = t.vouchers.reduce((s, x) => s + x.galones, 0);
                    const totalCost = t.vouchers.reduce((s, x) => s + x.importe, 0);
                    
                    const maxPesoRaw = Math.max(0, ...t.vouchers.map(x => parseFloat(x.peso || 0)));
                    const pesoCalculadoTn = maxPesoRaw > 50 ? parseFloat((maxPesoRaw / 1000).toFixed(2)) : parseFloat(maxPesoRaw.toFixed(2));

                    // Desglose de galones y pesos por tramo (IDA vs RETORNO)
                    // Solo los vales marcados explícitamente como RETORNO o VUELTA van a retorno; el resto (o vales de servicio/recarga) van a IDA
                    const vouchersRetorno = t.vouchers.filter(v => !v.esPuntoPartida && ((v.tipo || '').toUpperCase().includes('VUELTA') || (v.tipo || '').toUpperCase().includes('RETORNO')));
                    const vouchersIda = t.vouchers.filter(v => !v.esPuntoPartida && !((v.tipo || '').toUpperCase().includes('VUELTA') || (v.tipo || '').toUpperCase().includes('RETORNO')));

                    const galonesIda = vouchersIda.reduce((s, x) => s + (x.galones || 0), 0);
                    const galonesRetorno = vouchersRetorno.reduce((s, x) => s + (x.galones || 0), 0);

                    const rawPesoIda = Math.max(0, ...vouchersIda.map(x => parseFloat(x.peso || 0)));
                    let pesoIdaCalculado = rawPesoIda > 50 ? parseFloat((rawPesoIda / 1000).toFixed(2)) : parseFloat(rawPesoIda.toFixed(2));
                    const rawPesoRet = Math.max(0, ...vouchersRetorno.map(x => parseFloat(x.peso || 0)));
                    let pesoRetornoCalculado = rawPesoRet > 50 ? parseFloat((rawPesoRet / 1000).toFixed(2)) : parseFloat(rawPesoRet.toFixed(2));

                    // Obtener desglose de rutas de ida y retorno desde ovTramosMap
                    const tramosInfo = ovTramosMap.get(t.viaje) || ovTramosMap.get(String(t.viaje).replace(/^\d{4}-0*/, '')) || { ida: [], retorno: [] };
                    
                    let rutaIdaCalculada = '';
                    let rutaRetornoCalculada = '';
                    let ordenIda = '';
                    let ordenRetorno = '';

                    // 1. Obtener órdenes de servicio y pesos desagregados desde los tramos de la orden
                    if (tramosInfo.ida.length > 0) {
                        ordenIda = tramosInfo.ida.map(x => x.orden).join(', ');
                        const sumaPesoIda = tramosInfo.ida.reduce((s, x) => s + x.pesoTn, 0);
                        if (sumaPesoIda > 0) pesoIdaCalculado = parseFloat(sumaPesoIda.toFixed(2));
                    }

                    if (tramosInfo.retorno.length > 0) {
                        ordenRetorno = tramosInfo.retorno.map(x => x.orden).join(', ');
                        const sumaPesoRet = tramosInfo.retorno.reduce((s, x) => s + x.pesoTn, 0);
                        if (sumaPesoRet > 0) pesoRetornoCalculado = parseFloat(sumaPesoRet.toFixed(2));
                    }

                    // 2. Definir Ida y Retorno: coincidir siempre con la ruta del viaje (t.ruta)
                    if (t.ruta && t.ruta !== 'Sin Ruta') {
                        const parts = t.ruta.split('|').map(p => normalizarRutaTramo(p.trim())).filter(Boolean);
                        if (parts.length >= 2) {
                            rutaIdaCalculada = parts[0];
                            rutaRetornoCalculada = retornoALima(parts) || parts[1];
                        } else if (parts.length === 1 && parts[0]) {
                            rutaIdaCalculada = parts[0];
                            // Si la orden de viaje tiene un retorno registrado con tramo específico
                            if (tramosInfo.retorno.length > 0 && tramosInfo.retorno[0].ruta) {
                                rutaRetornoCalculada = normalizarRutaTramo(tramosInfo.retorno[0].ruta);
                            } else {
                                rutaRetornoCalculada = invertirRutaRetorno(rutaIdaCalculada);
                            }
                        }
                    }

                    // 3. Fallback: Si el viaje no tenía ruta, tomar de los tramos de la orden
                    if (!rutaIdaCalculada && tramosInfo.ida.length > 0) {
                        rutaIdaCalculada = normalizarRutaTramo(tramosInfo.ida[0].ruta);
                    }
                    if (!rutaRetornoCalculada && tramosInfo.retorno.length > 0) {
                        rutaRetornoCalculada = normalizarRutaTramo(tramosInfo.retorno[0].ruta);
                    }

                    // 4. Inversión inteligente de retorno si no vino o si quedó idéntica a la ida
                    if (!rutaRetornoCalculada || rutaRetornoCalculada.toUpperCase().trim() === (rutaIdaCalculada || '').toUpperCase().trim()) {
                        rutaRetornoCalculada = invertirRutaRetorno(rutaIdaCalculada || t.ruta);
                    }

                    // La ruta manda desde el vale de combustible (el análisis es todo en base a los vales): la ida es la del vale
                    // y el retorno su inversa. Los tramos de la orden de viaje solo se usan cuando el vale no trae ruta.
                    if (t.ruta && t.ruta !== 'Sin Ruta') {
                        const partesVale = String(t.ruta).split('|').map(p => normalizarRutaTramo(p.trim())).filter(Boolean);
                        if (partesVale.length) {
                            rutaIdaCalculada = partesVale[0];
                            rutaRetornoCalculada = retornoALima(partesVale) || partesVale[1] || invertirRutaRetorno(partesVale[0]);
                        }
                    }

                    // Si no hay retorno registrado con carga, el peso del retorno va en 0 Tn (vacío)
                    if (tramosInfo.retorno.length === 0) {
                        pesoRetornoCalculado = 0;
                    }

                    // Peso total del viaje = ida + retorno (el mismo que muestra el detalle de tramos)
                    const pesoTotalTn = (pesoIdaCalculado + pesoRetornoCalculado) > 0
                        ? parseFloat((pesoIdaCalculado + pesoRetornoCalculado).toFixed(2))
                        : pesoCalculadoTn;

                    // Último vale del viaje actual (Cierre General)
                    const kmFin = lastVCurrent.odometro || 0;
                    const fechaFin = lastVCurrent.fecha || 'N/D';

                    // Puntos de partida específicos por tipo de combustible
                    const fuelStats = {};
                    const fuelsInTrip = new Set(t.vouchers.map(v => (v.producto || 'D2').toUpperCase()));

                    fuelsInTrip.forEach(fuelType => {
                        const fuelVouchers = t.vouchers.filter(v => (v.producto || 'D2').toUpperCase() === fuelType);
                        const firstVFuel = fuelVouchers[0] || {};
                        const lastVFuel = fuelVouchers[fuelVouchers.length - 1] || {};
                        const prevVFuel = lastVoucherByFuel[fuelType];

                        const validPrevFuel = Boolean(prevVFuel);
                        const fKmFin = lastVFuel.odometro || 0;
                        const fFechaFin = lastVFuel.fecha || 'N/D';
                        const fKmInicio = validPrevFuel ? (prevVFuel.odometro || 0) : (firstVFuel.odometro || 0);
                        const fFechaInicio = validPrevFuel ? (prevVFuel.fecha || 'N/D') : (firstVFuel.fecha || 'N/D');
                        const fRecorrido = (fKmFin > fKmInicio && fKmInicio > 0) ? (fKmFin - fKmInicio) : 0;
                        const fGalones = fuelVouchers.reduce((s, x) => s + x.galones, 0);
                        const fGasto = fuelVouchers.reduce((s, x) => s + x.importe, 0);
                        const fRendimiento = (fGalones > 0 && fRecorrido > 0) ? (fRecorrido / fGalones) : 0;

                        const fPartidaVoucher = validPrevFuel ? {
                            ...prevVFuel,
                            id: `partida_${fuelType}_${prevVFuel.id}`,
                            esPuntoPartida: true,
                            viajeOriginal: prevVFuel.viaje
                        } : null;

                        fuelStats[fuelType] = {
                            kmInicio: fKmInicio,
                            kmFin: fKmFin,
                            fechaInicio: fFechaInicio,
                            fechaFin: fFechaFin,
                            recorridoKm: fRecorrido,
                            totalGalones: fGalones,
                            totalGasto: fGasto,
                            rendimiento: fRendimiento,
                            voucherPartida: fPartidaVoucher,
                            vouchers: fPartidaVoucher ? [fPartidaVoucher, ...fuelVouchers] : [...fuelVouchers]
                        };

                        // Actualizar último voucher histórico de este combustible para el siguiente viaje
                        lastVoucherByFuel[fuelType] = { ...lastVFuel, viaje: t.viaje };
                    });

                    // Punto de partida general (el último vale del viaje anterior para esta placa)
                    const validPrevGen = Boolean(lastVoucherGeneral);
                    const kmInicio = validPrevGen ? (lastVoucherGeneral.odometro || 0) : (firstVCurrent.odometro || 0);
                    const fechaInicio = validPrevGen ? (lastVoucherGeneral.fecha || 'N/D') : (firstVCurrent.fecha || 'N/D');
                    const recorridoKm = (kmFin > kmInicio && kmInicio > 0) ? (kmFin - kmInicio) : 0;
                    const rendimiento = (totalGal > 0 && recorridoKm > 0) ? (recorridoKm / totalGal) : 0;

                    // Punto de partida general para el modal
                    const genPartidaVoucher = validPrevGen ? {
                        ...lastVoucherGeneral,
                        id: `partida_gen_${lastVoucherGeneral.id}`,
                        esPuntoPartida: true,
                        viajeOriginal: lastVoucherGeneral.viaje
                    } : null;

                    // Marcar cierre en el último voucher del viaje
                    lastVCurrent.esPuntoCierre = true;

                    // Vales del modal por defecto
                    const modalVouchers = genPartidaVoucher ? [genPartidaVoucher, ...t.vouchers] : [...t.vouchers];

                    // Actualizar último voucher general para el siguiente viaje
                    lastVoucherGeneral = { ...lastVCurrent, viaje: t.viaje };

                    const ovInfo = ovMap.get(t.viaje) || ovMap.get(String(t.viaje).replace(/^\d{4}-0*/, ''));
                    const carretaFinal = (ovInfo && ovInfo.placa_remolque) ? ovInfo.placa_remolque : (t.carreta || '');
                    
                    // Determinar estado real del viaje:
                    // 1. Si los vales del viaje tienen un vale de 'FIN DE SERVICIO' -> FINALIZADO
                    // 2. Si la orden tiene estado explícito FINALIZADO -> FINALIZADO
                    // 3. Caso contrario, al estar en ruta o tener recargas -> INICIADO
                    const tieneFinDeServicio = (t.vouchers || []).some(v => (v.tipo || '').toUpperCase().includes('FIN'));
                    let estadoViaje = 'INICIADO';
                    if (tieneFinDeServicio || (ovInfo && ['FINALIZADO', 'LIQUIDADO'].includes(String(ovInfo.estado).toUpperCase()))) {
                        estadoViaje = 'FINALIZADO';
                    } else if (ovInfo && String(ovInfo.estado).toUpperCase() === 'ANULADO') {
                        estadoViaje = 'ANULADO';
                    }

                    // Determinar conductor del viaje (desde la orden de viaje o el primer vale válido)
                    let conductorViaje = '';
                    if (ovInfo && ovInfo.conductor && String(ovInfo.conductor).trim() !== '' && ovInfo.conductor !== '—' && ovInfo.conductor !== '-') {
                        conductorViaje = String(ovInfo.conductor).trim();
                    } else {
                        const vConductor = (t.vouchers || []).find(v => v.conductor && String(v.conductor).trim() !== '' && v.conductor !== '—' && v.conductor !== '-');
                        conductorViaje = vConductor ? String(vConductor.conductor).trim() : '';
                    }

                    const vRawKey = String(t.viaje || '').trim();
                    const vCleanKey = vRawKey.replace(/^#/, '').trim();
                    const vNumKey = vCleanKey.replace(/^\d{4}-0*/, '');
                    const vPaddedKey = vCleanKey.replace(/^(\d{4})-(\d+)/, (m, y, n) => y + '-' + n.padStart(8, '0'));

                    const auditObj = auditoriaMap.get(vRawKey) || 
                                     auditoriaMap.get(vCleanKey) || 
                                     auditoriaMap.get(`#${vCleanKey}`) || 
                                     auditoriaMap.get(vPaddedKey) || 
                                     auditoriaMap.get(vNumKey) || null;
                    const estadoAuditoria = auditObj ? (auditObj.estado_auditoria || 'PENDIENTE') : 'PENDIENTE';
                    const observacionAuditoria = auditObj ? (auditObj.observacion || '') : '';
                    let motivosAuditoria = [];
                    try { const m = auditObj && auditObj.motivos ? JSON.parse(auditObj.motivos) : []; motivosAuditoria = Array.isArray(m) ? m : []; } catch (eMot) { motivosAuditoria = []; }
                    const usuarioAuditoria = auditObj ? (auditObj.usuario || '') : '';

                    trips.push({
                        viaje: t.viaje,
                        placa: t.placa,
                        carreta: carretaFinal,
                        conductor: conductorViaje,
                        estado: estadoViaje,
                        estadoAuditoria,
                        observacionAuditoria,
                        motivosAuditoria,
                        usuarioAuditoria,
                        motor: placaMotorMap.get(t.placa) || '',
                        marca: placaMarcaMap.get(t.placa) || '',
                        configuracion: placaConfigMap.get(t.placa) || '',
                        ruta: t.ruta,
                        rutaIda: rutaIdaCalculada || t.ruta,
                        rutaRetorno: rutaRetornoCalculada || '',
                        ordenIda,
                        ordenRetorno,
                        fechaInicio,
                        fechaFin,
                        kmInicio,
                        kmFin,
                        recorridoKm,
                        odometroInconsistente: (kmInicio > 0 && kmFin > 0 && kmFin < kmInicio),
                        pesoMaxTn: pesoTotalTn,
                        pesoMaxKg: maxPesoRaw,
                        galonesIda: parseFloat(galonesIda.toFixed(2)),
                        galonesRetorno: parseFloat(galonesRetorno.toFixed(2)),
                        pesoIda: pesoIdaCalculado,
                        pesoRetorno: pesoRetornoCalculado,
                        totalGalones: totalGal,
                        totalGasto: totalCost,
                        rendimiento,
                        vouchers: modalVouchers,
                        vouchersPropiosCount: t.vouchers.length,
                        fuelStats
                    });
                });
            });

            // Ordenar viajes por N° de Orden de Viaje DESC por defecto (los más recientes primero)
            trips.sort((a, b) => {
                if (a.viaje === 'SIN-VIAJE') return 1;
                if (b.viaje === 'SIN-VIAJE') return -1;
                return (b.viaje || '').localeCompare(a.viaje || '', undefined, { numeric: true });
            });

            const totalViajes = trips.length;
            const totalGalones = trips.reduce((s, t) => s + t.totalGalones, 0);
            const totalGasto = trips.reduce((s, t) => s + t.totalGasto, 0);
            const totalKm = trips.reduce((s, t) => s + t.recorridoKm, 0);

            const promGalViaje = totalViajes > 0 ? (totalGalones / totalViajes) : 0;
            const promPrecioGal = totalGalones > 0 ? (totalGasto / totalGalones) : 0;
            const promKmGal = (totalGalones > 0 && totalKm > 0) ? (totalKm / totalGalones) : 0;

            res.json({
                ok: true,
                trips,
                kpis: {
                    totalViajes,
                    totalGalones,
                    totalGasto,
                    totalKm,
                    promGalViaje,
                    promPrecioGal,
                    promKmGal
                }
            });
        } catch (err) {
            console.error("Error en análisis dinámico de combustible:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    };
    router.get('/analisis-viajes', handlerAnalisisViajes);

    // ============================================================
    // 10. 🗂️ CATÁLOGOS ÚNICOS PARA FILTROS
    // ============================================================
    router.get('/catalogos', async (req, res) => {
        try {
            const tdb = getDb(req);
            const valesTable = getValesTable(req);
            const [combustibles] = await tdb.query(`SELECT DISTINCT tipo_combustible FROM ${valesTable} WHERE tipo_combustible != '' ORDER BY tipo_combustible ASC`);
            const [placas] = await tdb.query(`SELECT DISTINCT vehiculo FROM ${valesTable} WHERE vehiculo != '' AND vehiculo != 'SIN-PLACA' ORDER BY vehiculo ASC`);
            const [proveedores] = await tdb.query(`SELECT DISTINCT proveedor FROM ${valesTable} WHERE proveedor != '' ORDER BY proveedor ASC`);

            res.json({
                ok: true,
                combustibles: combustibles.map(r => r.tipo_combustible),
                placas: placas.map(r => r.vehiculo),
                proveedores: proveedores.map(r => r.proveedor)
            });
        } catch (err) {
            console.error("Error obteniendo catálogos de combustible:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 11. 🛒 CONSULTAR COMPRAS EXTERNAS (vw_combustible_compra_externa)
    // ============================================================
    router.get('/compras-externas', async (req, res) => {
        try {
            const rdb = getRemoteDb();
            const [rows] = await rdb.query(
                `SELECT * FROM vw_combustible_compra_externa ORDER BY fecha DESC LIMIT 500`
            );
            res.json({ ok: true, data: rows || [] });
        } catch (err) {
            console.error("Error consultando compras externas:", err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ============================================================
    // 🛰️ GESTOR DE SESIÓN Y TELEMETRÍA CAN BUS WIALON (ALTO RENDIMIENTO)
    // ============================================================
    // 🛰️ GESTOR DE SESIÓN Y TELEMETRÍA CAN BUS WIALON (ALTO RENDIMIENTO)
    // ============================================================
    let _wialonCache = {
        sid: null,
        token: null,
        baseUrl: null,
        expiresAt: 0,
        unitsMap: new Map(), // cleanPlaca -> unit
        targetResourceId: null,
        targetTemplateId: null,
        templateName: ''
    };

    async function getWialonContext(dbLocal) {
        const [intgRows] = await dbLocal.promise().query(
            "SELECT clave, valor FROM integraciones_api WHERE clave IN ('wialon_token', 'wialon_url')"
        );

        let token = '';
        let baseUrl = 'https://hst-api.wialon.us/wialon/ajax.html';
        intgRows.forEach(r => {
            if (r.clave === 'wialon_token') token = (r.valor || '').trim();
            if (r.clave === 'wialon_url' && r.valor) baseUrl = r.valor.trim();
        });

        if (!token) throw new Error('Token Wialon no configurado en Sistema → Integraciones');

        const now = Date.now();
        // Reutilizar sesión activa si es del mismo token y no ha expirado (10 min TTL)
        if (_wialonCache.sid && _wialonCache.token === token && _wialonCache.baseUrl === baseUrl && now < _wialonCache.expiresAt) {
            return { sid: _wialonCache.sid, baseUrl, cache: _wialonCache };
        }

        // 1. Iniciar Sesión en Wialon
        const loginRes = await fetch(`${baseUrl}?svc=token/login&params=${encodeURIComponent(JSON.stringify({ token }))}`);
        const loginData = await loginRes.json();
        if (!loginData.eid) {
            throw new Error('Error autenticando con Wialon. Verifica el token en Integraciones.');
        }
        const sid = loginData.eid;

        // 2. Precargar Recursos y Plantilla "3.2.1 Informe: Viajes - Unidad CAN"
        const resParams = {
            spec: { itemsType: "avl_resource", propName: "sys_name", propValueMask: "*", sortType: "sys_name" },
            force: 1, flags: 8193, from: 0, to: 0
        };
        const resRes = await fetch(`${baseUrl}?svc=core/search_items&params=${encodeURIComponent(JSON.stringify(resParams))}&sid=${sid}`);
        const resData = await resRes.json();

        let targetResourceId = null;
        let targetTemplateId = null;
        let templateName = '';

        if (resData.items) {
            for (const r of resData.items) {
                if (r.rep) {
                    for (const rep of Object.values(r.rep)) {
                        const n = (rep.n || '').toLowerCase();
                        if (n.includes('3.2.1') || n.includes('viajes - unidad can')) {
                            targetResourceId = r.id;
                            targetTemplateId = rep.id;
                            templateName = rep.n;
                            break;
                        }
                    }
                }
                if (targetResourceId && targetTemplateId) break;
            }

            if (!targetResourceId || !targetTemplateId) {
                for (const r of resData.items) {
                    if (r.rep) {
                        for (const rep of Object.values(r.rep)) {
                            const n = (rep.n || '').toLowerCase();
                            if (n.includes('25') || n.includes('informe de combustible')) {
                                targetResourceId = r.id;
                                targetTemplateId = rep.id;
                                templateName = rep.n;
                                break;
                            }
                        }
                    }
                    if (targetResourceId && targetTemplateId) break;
                }
            }
        }

        // 3. Precargar Unidades (avl_unit)
        const unitsParams = {
            spec: { itemsType: "avl_unit", propName: "sys_name", propValueMask: "*", sortType: "sys_name" },
            force: 1, flags: 1, from: 0, to: 0
        };
        const unitsRes = await fetch(`${baseUrl}?svc=core/search_items&params=${encodeURIComponent(JSON.stringify(unitsParams))}&sid=${sid}`);
        const unitsData = await unitsRes.json();
        const unitsMap = new Map();

        if (unitsData.items) {
            unitsData.items.forEach(u => {
                const rawName = String(u.nm || '').toUpperCase();
                const clean = rawName.replace(/[^A-Z0-9]/gi, '');
                unitsMap.set(clean, u);
                const m = rawName.match(/([A-Z0-9]{3}-?[A-Z0-9]{3})/i);
                if (m) {
                    unitsMap.set(m[1].replace(/[^A-Z0-9]/gi, ''), u);
                }
            });
        }

        _wialonCache = {
            sid,
            token,
            baseUrl,
            expiresAt: now + (10 * 60 * 1000), // 10 min
            unitsMap,
            targetResourceId,
            targetTemplateId,
            templateName
        };

        return { sid, baseUrl, cache: _wialonCache };
    }

    // Periodo (segundos unix) que se consulta en Wialon para las fechas de un viaje; null si no hay fechas utilizables.
    // Es el mismo cálculo de la consulta CAN (un solo vale se amplía 12 h a cada lado); sirve para saber si un viaje ya está guardado.
    function periodoUnix(fechaInicio, fechaFin) {
        const parseToUnix = (dateStr) => {
            if (!dateStr || dateStr === 'N/D' || dateStr === '---' || dateStr === '—') return null;
            const str = String(dateStr).trim();
            if (/^\d{10,13}$/.test(str)) {
                const n = Number(str);
                return n > 1e11 ? Math.floor(n / 1000) : n;
            }
            const ddmmyyyy = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
            if (ddmmyyyy) {
                const [, d, m, y, h, min, s] = ddmmyyyy;
                const dateObj = new Date(Number(y), Number(m) - 1, Number(d), Number(h || 0), Number(min || 0), Number(s || 0));
                return Math.floor(dateObj.getTime() / 1000);
            }
            const d = new Date(str.includes('T') || str.includes('Z') ? str : (str.replace(' ', 'T') + '-05:00'));
            if (!isNaN(d.getTime())) return Math.floor(d.getTime() / 1000);
            const fallback = new Date(str);
            return isNaN(fallback.getTime()) ? null : Math.floor(fallback.getTime() / 1000);
        };

        let fromUnix = parseToUnix(fechaInicio);
        let toUnix = parseToUnix(fechaFin);
        if (!fromUnix && !toUnix) return null;
        if (!fromUnix) fromUnix = toUnix;
        if (!toUnix) toUnix = fromUnix;

        // Si es un solo vale en el viaje (diferencia de tiempo <= 5 minutos o idéntica fecha)
        if (toUnix - fromUnix < 300) {
            fromUnix = fromUnix - (12 * 3600); // 12 horas antes
            toUnix = toUnix + (12 * 3600);     // 12 horas después
        }

        if (toUnix <= fromUnix) return null;
        return { from: fromUnix, to: toUnix };
    }

    async function consultarTelemetriaViajeWialon(baseUrl, sid, cache, placa, fechaInicio, fechaFin) {
        const cleanPlaca = String(placa).replace(/[^A-Z0-9]/gi, '').toUpperCase();
        let unit = cache.unitsMap.get(cleanPlaca);

        if (!unit) {
            for (const [k, u] of cache.unitsMap.entries()) {
                if (k.includes(cleanPlaca) || cleanPlaca.includes(k)) {
                    unit = u;
                    break;
                }
            }
        }

        if (!unit) return null;

        const parseToUnix = (dateStr) => {
            if (!dateStr || dateStr === 'N/D' || dateStr === '---' || dateStr === '—') return null;
            const str = String(dateStr).trim();
            if (/^\d{10,13}$/.test(str)) {
                const n = Number(str);
                return n > 1e11 ? Math.floor(n / 1000) : n;
            }
            const ddmmyyyy = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
            if (ddmmyyyy) {
                const [, d, m, y, h, min, s] = ddmmyyyy;
                const dateObj = new Date(Number(y), Number(m) - 1, Number(d), Number(h || 0), Number(min || 0), Number(s || 0));
                return Math.floor(dateObj.getTime() / 1000);
            }
            const d = new Date(str.includes('T') || str.includes('Z') ? str : (str.replace(' ', 'T') + '-05:00'));
            if (!isNaN(d.getTime())) return Math.floor(d.getTime() / 1000);
            const fallback = new Date(str);
            return isNaN(fallback.getTime()) ? null : Math.floor(fallback.getTime() / 1000);
        };

        let fromUnix = parseToUnix(fechaInicio);
        let toUnix = parseToUnix(fechaFin);
        if (!fromUnix && !toUnix) return null;
        if (!fromUnix) fromUnix = toUnix;
        if (!toUnix) toUnix = fromUnix;

        // Si es un solo vale en el viaje (diferencia de tiempo <= 5 minutos o idéntica fecha)
        if (toUnix - fromUnix < 300) {
            fromUnix = fromUnix - (12 * 3600); // 12 horas antes
            toUnix = toUnix + (12 * 3600);     // 12 horas después
        }

        if (toUnix <= fromUnix) return null;

        const execParams = {
            reportResourceId: cache.targetResourceId,
            reportTemplateId: cache.targetTemplateId,
            reportObjectId: unit.id,
            reportObjectSecId: 0,
            interval: { from: fromUnix, to: toUnix, flags: 0 }
        };

        let execRes = await fetch(`${baseUrl}?svc=report/exec_report&params=${encodeURIComponent(JSON.stringify(execParams))}&sid=${sid}`);
        let execData = await execRes.json();

        // Si la sesión expiró (error 1 o 4), invalidar caché
        if (execData && (execData.error === 1 || execData.error === 4)) {
            _wialonCache.sid = null;
            _wialonCache.expiresAt = 0;
        }

        let recorridoKmGps = null;
        let combustibleConsumidoGps = null;
        let rendimientoGps = null;
        let velocidadMaxGps = null;
        let rpmMediaGps = null;
        let rpmMediaMaxGps = null;
        let rpmMaxGps = null;
        let rpmMaxMaxGps = null;
        let horasMotorGps = null;
        let consumoRalentiGps = null;

        const cleanNum = (str) => {
            if (!str) return null;
            const match = String(str).replace(/,/g, '').match(/[-+]?[0-9]*\.?[0-9]+/);
            return match ? parseFloat(match[0]) : null;
        };

        if (execData.reportResult && Array.isArray(execData.reportResult.tables)) {
            execData.reportResult.tables.forEach(tbl => {
                if (Array.isArray(tbl.header) && Array.isArray(tbl.total)) {
                    tbl.header.forEach((h, hIdx) => {
                        const headerRaw = String(h || '').trim();
                        const headerLower = headerRaw.toLowerCase();
                        const valStr = tbl.total[hIdx];

                        const esKmInicial = headerLower.includes('inicial') || headerLower.includes('initial') || headerLower.includes('inicio');
                        const esKmFinal = headerLower.includes('final');

                        if (!esKmInicial && !esKmFinal) {
                            if (headerLower === 'kilometraje' || headerLower === 'kilometraje en viajes' || headerLower.includes('distancia') || headerLower.includes('recorrido')) {
                                const num = cleanNum(valStr);
                                if (num !== null) recorridoKmGps = num;
                            }
                        }

                        if (headerLower.includes('consumo promedio en ralentí') || headerLower.includes('consumo promedio en ralenti') || headerLower.includes('idle')) {
                            const num = cleanNum(valStr);
                            if (num !== null && consumoRalentiGps === null) consumoRalentiGps = num;
                        } else if (headerLower.includes('combustible consumido') || headerLower.includes('consumo')) {
                            const num = cleanNum(valStr);
                            if (num !== null && combustibleConsumidoGps === null) combustibleConsumidoGps = num;
                        } else if (headerLower.includes('rendimiento') || headerLower.includes('km/gal')) {
                            const num = cleanNum(valStr);
                            if (num !== null && rendimientoGps === null) rendimientoGps = num;
                        } else if (headerLower.includes('velocidad máxima') || headerLower.includes('velocidad maxima') || headerLower.includes('max speed')) {
                            const num = cleanNum(valStr);
                            if (num !== null && velocidadMaxGps === null) velocidadMaxGps = num;
                        } else if (headerRaw.includes('RPM Media (RPM)') || (headerLower.includes('rpm media') && !headerLower.includes('máxima rpm') && !headerLower.includes('maxima rpm'))) {
                            const num = cleanNum(valStr);
                            if (num !== null && rpmMediaGps === null) rpmMediaGps = num;
                        } else if (headerRaw.includes('RPM Media (Máxima RPM)') || headerRaw.includes('RPM Media (Maxima RPM)')) {
                            const num = cleanNum(valStr);
                            if (num !== null && rpmMediaMaxGps === null) rpmMediaMaxGps = num;
                        } else if (headerRaw.includes('RPM Máxima (RPM)') || headerRaw.includes('RPM Maxima (RPM)')) {
                            const num = cleanNum(valStr);
                            if (num !== null && rpmMaxGps === null) rpmMaxGps = num;
                        } else if (headerRaw.includes('RPM Máxima (Máxima RPM)') || headerRaw.includes('RPM Maxima (Maxima RPM)')) {
                            const num = cleanNum(valStr);
                            if (num !== null && rpmMaxMaxGps === null) rpmMaxMaxGps = num;
                        } else if (headerLower.includes('horas de motor') || headerLower.includes('horas motor') || headerLower.includes('duración del viaje') || headerLower.includes('duracion')) {
                            if (valStr && horasMotorGps === null) horasMotorGps = String(valStr).trim();
                        }
                    });
                }
            });
        }

        if (execData.reportResult && Array.isArray(execData.reportResult.stats)) {
            execData.reportResult.stats.forEach(([key, val]) => {
                const k = String(key || '').toLowerCase().trim();
                const esContador = k.includes('contador') || k.includes('counter');
                const esInicial = k.includes('inicial') || k.includes('initial');
                const esFinal = k.includes('final');

                if (!esContador && !esInicial && !esFinal) {
                    if ((k.includes('kilometraje en viajes') || k.includes('mileage in trips') || k.includes('distancia') || k === 'kilometraje') && recorridoKmGps === null) {
                        recorridoKmGps = cleanNum(val);
                    }
                }

                if ((k.includes('fuel consumed') || k.includes('combustible consumido')) && combustibleConsumidoGps === null) {
                    combustibleConsumidoGps = cleanNum(val);
                } else if ((k.includes('rendimiento') || k.includes('avg. fuel consumption')) && rendimientoGps === null) {
                    rendimientoGps = cleanNum(val);
                } else if ((k.includes('max speed') || k.includes('velocidad máxima') || k.includes('velocidad maxima')) && velocidadMaxGps === null) {
                    velocidadMaxGps = cleanNum(val);
                } else if ((k.includes('engine hours') || k.includes('horas de motor') || k.includes('horas motor')) && horasMotorGps === null) {
                    horasMotorGps = String(val).trim();
                } else if ((k.includes('idle') || k.includes('ralentí') || k.includes('ralenti')) && consumoRalentiGps === null) {
                    consumoRalentiGps = cleanNum(val);
                }
            });
        }

        if (rendimientoGps === null && recorridoKmGps > 0 && combustibleConsumidoGps > 0) {
            rendimientoGps = Math.round((recorridoKmGps / combustibleConsumidoGps) * 100) / 100;
        }

        // Limpiar el reporte ejecutado
        await fetch(`${baseUrl}?svc=report/cleanup_result&params=%7B%7D&sid=${sid}`).catch(() => {});

        return {
            placa: cleanPlaca,
            unitName: unit.nm,
            plantilla: cache.templateName,
            recorridoKmGps,
            combustibleConsumidoGps,
            rendimientoGps,
            velocidadMaxGps,
            rpmMediaGps,
            rpmMediaMaxGps,
            rpmMaxGps,
            rpmMaxMaxGps,
            horasMotorGps,
            consumoRalentiGps,
            // Periodo realmente consultado (segundos unix): la conducción por RPM de Marsisa usa el mismo
            periodoDesdeUnix: fromUnix,
            periodoHastaUnix: toUnix
        };
    }

    // ── GET /api/combustible/wialon-telemetria (Individual Rápido con Cache) ────
    router.get('/wialon-telemetria', async (req, res) => {
        try {
            const { placa, fechaInicio, fechaFin } = req.query;
            if (!placa || !fechaInicio || !fechaFin) {
                return res.status(400).json({ ok: false, error: 'Parámetros requeridos: placa, fechaInicio, fechaFin' });
            }

            const dbLocal = req.db;
            const { sid, baseUrl, cache } = await getWialonContext(dbLocal);

            if (!cache.targetResourceId || !cache.targetTemplateId) {
                return res.json({ ok: false, error: 'No se encontró la plantilla de telemetría CAN en Wialon' });
            }

            const data = await consultarTelemetriaViajeWialon(baseUrl, sid, cache, placa, fechaInicio, fechaFin);
            res.json({ ok: true, data });
        } catch (err) {
            console.error('Error en wialon-telemetria:', err);
            res.json({ ok: false, error: err.message });
        }
    });

    // ── POST /api/combustible/wialon-telemetria-batch (Masivo en Paralelo) ──────
    router.post('/wialon-telemetria-batch', async (req, res) => {
        try {
            const { trips } = req.body;
            if (!Array.isArray(trips) || trips.length === 0) {
                return res.json({ ok: true, results: [] });
            }

            const dbLocal = req.db;
            const { sid, baseUrl, cache } = await getWialonContext(dbLocal);

            if (!cache.targetResourceId || !cache.targetTemplateId) {
                return res.json({ ok: false, error: 'No se encontró la plantilla de telemetría CAN en Wialon' });
            }

            // Ejecutar secuencialmente para evitar colisiones de estado en la sesión de reportes de Wialon
            const results = [];

            for (const t of trips) {
                try {
                    const data = await consultarTelemetriaViajeWialon(baseUrl, sid, cache, t.placa, t.fechaInicio, t.fechaFin);
                    // Sin datos: la unidad no se encontró en Wialon (por placa) o el reporte no trajo filas para el periodo
                    const error = data ? undefined : 'Sin unidad en Wialon para esta placa o sin telemetría en el periodo';
                    results.push({ id: t.id || t.viaje || t.index, index: t.index, placa: t.placa, data, error });
                } catch (err) {
                    console.warn(`Error telemetría viaje ${t.placa}:`, err.message);
                    results.push({ id: t.id || t.viaje || t.index, index: t.index, placa: t.placa, data: null, error: err.message });
                }
            }

            res.json({ ok: true, results });
        } catch (err) {
            console.error('Error en wialon-telemetria-batch:', err);
            res.json({ ok: false, error: err.message });
        }
    });

    // =========================================================================
    // 🏢 GESTIÓN DE ESTACIONES DE PROVEEDORES DE COMBUSTIBLE
    // =========================================================================

    // GET /api/combustible/estaciones-proveedores
    router.get('/estaciones-proveedores', async (req, res) => {
        try {
            const tdb = getDb(req);
            const q = (req.query.q || '').trim();
            const page = Math.max(1, parseInt(req.query.page || 1, 10));
            const limit = Math.max(1, parseInt(req.query.limit || 50, 10));
            const offset = (page - 1) * limit;

            let where = '';
            const params = [];

            if (q) {
                where = 'WHERE proveedor_razon_social LIKE ? OR proveedor_ruc LIKE ? OR estaciones_nombres LIKE ?';
                const like = `%${q}%`;
                params.push(like, like, like);
            }

            const [countRes] = await tdb.query(
                `SELECT COUNT(*) as total FROM combustible_estaciones_proveedores ${where}`,
                params
            );
            const total = countRes[0]?.total || 0;

            const [rows] = await tdb.query(
                `SELECT * FROM combustible_estaciones_proveedores ${where} ORDER BY proveedor_razon_social ASC LIMIT ? OFFSET ?`,
                [...params, limit, offset]
            );

            res.json({
                ok: true,
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit) || 1,
                data: rows
            });
        } catch (err) {
            console.error('Error al listar estaciones de proveedores:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // POST /api/combustible/estaciones-proveedores (Crear)
    router.post('/estaciones-proveedores', async (req, res) => {
        try {
            const tdb = getDb(req);
            const { proveedor_razon_social, proveedor_ruc, estaciones_nombres } = req.body || {};

            if (!proveedor_razon_social || !proveedor_razon_social.trim()) {
                return res.status(400).json({ ok: false, error: 'La razón social del proveedor es requerida.' });
            }

            const [ins] = await tdb.query(
                `INSERT INTO combustible_estaciones_proveedores (proveedor_razon_social, proveedor_ruc, estaciones_nombres)
                 VALUES (?, ?, ?)`,
                [
                    proveedor_razon_social.trim().toUpperCase(),
                    (proveedor_ruc || '').trim() || null,
                    (estaciones_nombres || '').trim()
                ]
            );

            if (logAudit) {
                logAudit(req, 'COMBUSTIBLE_ESTACION_CREAR', `Proveedor ${proveedor_razon_social} creado`);
            }

            res.json({ ok: true, id: ins.insertId, mensaje: 'Estación de proveedor creada exitosamente.' });
        } catch (err) {
            console.error('Error al crear estación de proveedor:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // PUT /api/combustible/estaciones-proveedores/:id (Editar)
    router.put('/estaciones-proveedores/:id', async (req, res) => {
        try {
            const tdb = getDb(req);
            const id = parseInt(req.params.id, 10);
            const { proveedor_razon_social, proveedor_ruc, estaciones_nombres } = req.body || {};

            if (!id || !proveedor_razon_social || !proveedor_razon_social.trim()) {
                return res.status(400).json({ ok: false, error: 'Datos incompletos para actualizar.' });
            }

            await tdb.query(
                `UPDATE combustible_estaciones_proveedores
                 SET proveedor_razon_social = ?, proveedor_ruc = ?, estaciones_nombres = ?
                 WHERE id = ?`,
                [
                    proveedor_razon_social.trim().toUpperCase(),
                    (proveedor_ruc || '').trim() || null,
                    (estaciones_nombres || '').trim(),
                    id
                ]
            );

            if (logAudit) {
                logAudit(req, 'COMBUSTIBLE_ESTACION_EDITAR', `Proveedor ID ${id} actualizado`);
            }

            res.json({ ok: true, mensaje: 'Estación de proveedor actualizada exitosamente.' });
        } catch (err) {
            console.error('Error al actualizar estación de proveedor:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // DELETE /api/combustible/estaciones-proveedores/:id (Eliminar)
    router.delete('/estaciones-proveedores/:id', async (req, res) => {
        try {
            const tdb = getDb(req);
            const id = parseInt(req.params.id, 10);
            if (!id) return res.status(400).json({ ok: false, error: 'ID inválido.' });

            await tdb.query('DELETE FROM combustible_estaciones_proveedores WHERE id = ?', [id]);

            if (logAudit) {
                logAudit(req, 'COMBUSTIBLE_ESTACION_ELIMINAR', `Proveedor ID ${id} eliminado`);
            }

            res.json({ ok: true, mensaje: 'Registro eliminado exitosamente.' });
        } catch (err) {
            console.error('Error al eliminar estación de proveedor:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // POST /api/combustible/estaciones-proveedores/sincronizar-remoto
    router.post('/estaciones-proveedores/sincronizar-remoto', async (req, res) => {
        try {
            const tdb = getDb(req);
            const rdb = getRemoteDb();

            const queryRemoto = `
                SELECT proveedor_razon_social,
                       MAX(proveedor_ruc) as ruc,
                       GROUP_CONCAT(DISTINCT TRIM(estacion_nombre) ORDER BY estacion_nombre ASC SEPARATOR ', ') as estaciones
                FROM vw_combustible_estacion
                WHERE proveedor_razon_social IS NOT NULL AND TRIM(proveedor_razon_social) != ''
                GROUP BY proveedor_razon_social
                ORDER BY proveedor_razon_social ASC
            `;

            const [rows] = await rdb.query(queryRemoto);
            if (!rows || rows.length === 0) {
                return res.json({ ok: true, sincronizados: 0, mensaje: 'No se encontraron estaciones en el servidor remoto.' });
            }

            let sincronizados = 0;
            for (const r of rows) {
                const rs = r.proveedor_razon_social.trim().toUpperCase();
                const ruc = r.ruc ? r.ruc.trim() : null;
                const est = r.estaciones || '';

                const [exist] = await tdb.query(
                    'SELECT id FROM combustible_estaciones_proveedores WHERE proveedor_razon_social = ? LIMIT 1',
                    [rs]
                );

                if (exist && exist.length > 0) {
                    await tdb.query(
                        'UPDATE combustible_estaciones_proveedores SET proveedor_ruc = COALESCE(?, proveedor_ruc), estaciones_nombres = ? WHERE id = ?',
                        [ruc, est, exist[0].id]
                    );
                } else {
                    await tdb.query(
                        'INSERT INTO combustible_estaciones_proveedores (proveedor_razon_social, proveedor_ruc, estaciones_nombres) VALUES (?, ?, ?)',
                        [rs, ruc, est]
                    );
                }
                sincronizados++;
            }

            res.json({ ok: true, sincronizados, total: rows.length, mensaje: `Se sincronizaron ${sincronizados} proveedores y sus estaciones exitosamente.` });
        } catch (err) {
            console.error('Error sincronizando estaciones de proveedores:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Mismo criterio que el frontend (src/core/auth/permisos.ts): admin, fundador o el correo del fundador
    const esAdministrador = (req) => {
        const u = req.user || {};
        if (String(u.correo || '').toLowerCase() === 'admin@azkell.com' || String(u.rol || '').toLowerCase() === 'fundador') return true;
        try {
            const p = typeof u.permisos === 'string' ? JSON.parse(u.permisos || '{}') : (u.permisos || {});
            return p.admin === true;
        } catch { return false; }
    };

    const permisosDe = (req) => {
        const u = req.user || {};
        try { return (typeof u.permisos === 'string' ? JSON.parse(u.permisos || '{}') : (u.permisos || {})) || {}; } catch { return {}; }
    };

    // POST /api/combustible/auditar-viaje
    // Catálogo de motivos de la auditoría (Observado). Sin la migración 20 devuelve la lista inicial.
    const MOTIVOS_INICIALES = ['ROBO DE COMBUSTIBLE', 'MAL MANEJO', 'CONSUMO ALTO SIN JUSTIFICACIÓN', 'VALE O DATO INCONSISTENTE', 'DESVÍO DE RUTA', 'FALLA MECÁNICA', 'OTRO'];
    router.get('/auditoria-motivos', async (req, res) => {
        try {
            const tdb = getDb(req);
            let motivos = MOTIVOS_INICIALES;
            try {
                const [rows] = await tdb.query('SELECT nombre FROM combustible_auditoria_motivos WHERE activo = 1 ORDER BY id ASC');
                if (rows.length) motivos = rows.map(r => r.nombre);
            } catch (e) { /* tabla aún no creada */ }
            res.json({ ok: true, motivos });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/auditar-viaje', async (req, res) => {
        try {
            const tdb = getDb(req);
            if (!tdb) return res.status(500).json({ ok: false, error: 'Base de datos no disponible' });

            const valesTable = getValesTable(req);
            const moduloAuditoria = valesTable === 'marsisa_combustible_vales' ? 'marsisa' : 'operaciones';
            const { viaje, estado_auditoria, observacion, motivos } = req.body;

            if (!viaje) {
                return res.status(400).json({ ok: false, error: 'N° de viaje requerido' });
            }

            const rawViaje = String(viaje).trim();
            const cleanViaje = rawViaje.replace(/^#/, '').trim();
            const est = (estado_auditoria || 'PENDIENTE').toUpperCase();
            if (!['PENDIENTE', 'CONFORME', 'OBSERVADO'].includes(est)) {
                return res.status(400).json({ ok: false, error: 'Estado de auditoría inválido' });
            }
            if (observacion !== undefined && observacion !== null && String(observacion).length > 1000) {
                return res.status(400).json({ ok: false, error: 'La observación supera los 1000 caracteres' });
            }
            const obs = (observacion !== undefined && observacion !== null) ? String(observacion).trim() : '';
            // Motivos: solo un viaje OBSERVADO los lleva, y debe llevar al menos uno
            const listaMotivos = est === 'OBSERVADO'
                ? [...new Set((Array.isArray(motivos) ? motivos : []).map(m => String(m || '').trim().toUpperCase().slice(0, 80)).filter(Boolean))].slice(0, 10)
                : [];
            if (est === 'OBSERVADO' && listaMotivos.length === 0) {
                return res.status(400).json({ ok: false, error: 'Elige al menos un motivo para el viaje observado.' });
            }
            const motivosJson = listaMotivos.length ? JSON.stringify(listaMotivos) : null;
            const usuario = (req.user && (req.user.username || req.user.nombre)) || req.body.usuario || 'Auditor';

            // Un viaje CONFORME queda bloqueado: solo un administrador puede volver a cambiarlo
            // Estado y motivos: Editar en el análisis (CONFORME, solo el administrador). Observación: permiso «combustible_obs», también en CONFORME.
            const [previa] = await tdb.query('SELECT * FROM combustible_auditoria_viajes WHERE modulo = ? AND viaje = ? LIMIT 1', [moduloAuditoria, rawViaje]);
            const ant = previa[0] || null;
            const estAnt = ant ? String(ant.estado_auditoria || 'PENDIENTE').toUpperCase() : 'PENDIENTE';
            let motAnt = [];
            try { motAnt = ant && ant.motivos ? (typeof ant.motivos === 'string' ? JSON.parse(ant.motivos) : ant.motivos) : []; } catch { motAnt = []; }
            const cambiaEstado = est !== estAnt || JSON.stringify([...listaMotivos].sort()) !== JSON.stringify([...(Array.isArray(motAnt) ? motAnt : [])].sort());
            const cambiaObs = obs !== String((ant && ant.observacion) || '').trim();
            const admin = esAdministrador(req);
            const pu = permisosDe(req);
            const puede = (m) => !!(pu[m] && (pu[m].e === 1 || pu[m].e === true));
            if (cambiaEstado && !admin) {
                if (!puede('combustible_analisis') && !puede('urea_analisis')) {
                    return res.status(403).json({ ok: false, error: 'No tienes permiso para cambiar el estado de la auditoría.' });
                }
                if (estAnt === 'CONFORME') {
                    return res.status(403).json({ ok: false, error: 'Este viaje ya está CONFORME: solo un administrador puede cambiarlo.' });
                }
            }
            if (cambiaObs && !admin && !puede('combustible_obs')) {
                return res.status(403).json({ ok: false, error: 'No tienes permiso para escribir observaciones de auditoría.' });
            }

            const sqlAudit = `
                INSERT INTO combustible_auditoria_viajes (modulo, viaje, estado_auditoria, observacion, motivos, usuario)
                VALUES (?, ?, ?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE
                    estado_auditoria = VALUES(estado_auditoria),
                    observacion = VALUES(observacion),
                    motivos = VALUES(motivos),
                    usuario = VALUES(usuario),
                    actualizado_en = CURRENT_TIMESTAMP
            `;
            // Sin la migración 20 (columna `motivos`) se guarda como antes, sin motivos
            const sqlAuditSinMotivos = `
                INSERT INTO combustible_auditoria_viajes (modulo, viaje, estado_auditoria, observacion, usuario)
                VALUES (?, ?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE
                    estado_auditoria = VALUES(estado_auditoria),
                    observacion = VALUES(observacion),
                    usuario = VALUES(usuario),
                    actualizado_en = CURRENT_TIMESTAMP
            `;
            const guardarFila = async (clave) => {
                try { await tdb.query(sqlAudit, [moduloAuditoria, clave, est, obs, motivosJson, usuario]); }
                catch (eIns) {
                    if (!eIns || eIns.code !== 'ER_BAD_FIELD_ERROR') throw eIns;
                    await tdb.query(sqlAuditSinMotivos, [moduloAuditoria, clave, est, obs, usuario]);
                }
            };
            await guardarFila(rawViaje);
            if (cleanViaje && cleanViaje !== rawViaje) await guardarFila(cleanViaje);
            // Un motivo nuevo escrito por la persona queda en el catálogo para los próximos viajes
            for (const m of listaMotivos) {
                try { await tdb.query('INSERT IGNORE INTO combustible_auditoria_motivos (nombre) VALUES (?)', [m]); } catch (eCat) { /* sin catálogo todavía */ }
            }

            if (typeof logAudit === 'function') {
                logAudit(req, 'AUDITORIA_COMBUSTIBLE', `Viaje [${rawViaje}] marcado como [${est}]. Obs: ${obs}`);
            }

            res.json({ ok: true, viaje: rawViaje, estado_auditoria: est, observacion: obs, motivos: listaMotivos, usuario });
        } catch (err) {
            console.error('Error al guardar auditoría de combustible:', err);
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Recorrido GPS de un viaje (lo usa operaciones al cerrar la orden). Devuelve km o null.
    router.recorridoWialon = async (req, { placa, fechaInicio, fechaFin }) => {
        const { sid, baseUrl, cache } = await getWialonContext(req.db || db);
        if (!cache.targetResourceId || !cache.targetTemplateId) return null;
        const data = await consultarTelemetriaViajeWialon(baseUrl, sid, cache, placa, fechaInicio, fechaFin);
        return data ? data.recorridoKmGps : null;
    };

    // Ayudantes que usa la telemetría guardada de Marsisa (routes/conduccion-rpm.js): misma sesión de Wialon, mismo periodo y mismo análisis
    router.helpers = {
        getWialonContext, consultarTelemetriaViajeWialon, periodoUnix,
        analisisViajes: handlerAnalisisViajes,
        invalidarSesion: () => { _wialonCache.sid = null; _wialonCache.expiresAt = 0; },
        resolverUnidad: (cache, placa) => {
            const limpia = String(placa).replace(/[^A-Z0-9]/gi, '').toUpperCase();
            let unit = cache.unitsMap.get(limpia);
            if (!unit) { for (const [k, u] of cache.unitsMap.entries()) { if (k.includes(limpia) || limpia.includes(k)) { unit = u; break; } } }
            return unit || null;
        },
    };
    return router;
};


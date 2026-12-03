// ============================================================
// 🛡️ MÓDULO SEGURIDAD — Rutas Backend (Unidades + Asistencia)
// Montado como: app.use('/api', seguridadRoutes)
// ============================================================
const express = require('express');
const router  = express.Router();
const multer  = require('multer');
const { hoyLima } = require('../services/horaLima');
const upload  = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } }); // 15MB max

module.exports = (db, logAudit) => {
    const { getAllActiveTenants, getTenantPool } = require('../services/tenant_master');

    function getDb(req) {
        return (req && req.db) ? req.db : db;
    }

    function isGlobalSecurityReq(req) {
        return req && (
            req.isSecurityPortal ||
            req.tenantSlug === 'seguridad' ||
            req.tenantSlug === 'master' ||
            (req.headers && req.headers['x-portal'] === 'seguridad') ||
            (req.query && req.query.multi_tenant === '1') ||
            (req.query && (req.query.empresa === 'todas' || req.query.empresa_slug === 'todas' || req.query.empresa === 'all' || req.query.empresa_slug === 'all')) ||
            (req.headers && (req.headers['x-empresa-slug'] === 'todas' || req.headers['x-empresa-slug'] === 'all'))
        );
    }

    async function findTenantByPlaca(placa) {
        if (!placa) return null;
        const cleanP = placa.toString().trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        const tenants = await getAllActiveTenants();
        for (const t of tenants) {
            try {
                const [rows] = await t.pool.promise().query(
                    "SELECT placa, cliente, tipo FROM placas WHERE UPPER(REPLACE(placa, '-', '')) = ? OR UPPER(placa) = ? LIMIT 1",
                    [cleanP, placa.toString().trim().toUpperCase()]
                );
                if (rows && rows.length > 0) {
                    return { tenant: t, placaInfo: rows[0] };
                }
            } catch(e) {}
        }
        return null;
    }

    async function findTenantByRecordId(table, id) {
        const tenants = await getAllActiveTenants();
        for (const t of tenants) {
            try {
                const [rows] = await t.pool.promise().query(
                    `SELECT id FROM \`${table}\` WHERE id = ? LIMIT 1`,
                    [id]
                );
                if (rows && rows.length > 0) {
                    return t;
                }
            } catch(e) {}
        }
        return null;
    }

    // ── Middleware de Auditoría Automática para Seguridad ────────────────
    router.use((req, res, next) => {
        if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
            const originalJson = res.json.bind(res);
            res.json = function (data) {
                if (data && (data.ok === true || data.data === 'Éxito' || data.success || data.id || res.statusCode < 400)) {
                    if (typeof logAudit === 'function') {
                        const accion = req.method === 'POST' ? 'CREÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'MODIFICÓ';
                        let sub = req.path.includes('garita') ? 'Garita' : 'Checklist Salida';
                        let desc = `Operación de ${accion.toLowerCase()} en Seguridad (${req.path})`;
                        if (req.body) {
                            if (req.body.placa) desc = `${accion} inspección seguridad para unidad ${req.body.placa}`;
                            else if (req.params.id) desc = `${accion} registro ID: ${req.params.id}`;
                        }
                        logAudit(req, 'SEGURIDAD', sub, accion, desc);
                    }
                }
                return originalJson(data);
            };
        }
        next();
    });

    // ── Cargar helper S3 ──────────────────────────────────────────
    const { uploadToS3, deleteFromS3, s3KeyFromUrl, getPresignedUrl, getPresignedUploadUrl } = require('../utils/s3');

    // ════════════════════════════════════════════════════════════════
    // UNIDADES — Checklist de Camiones
    // ════════════════════════════════════════════════════════════════

    // ── GET /seguridad/unidades/stats — Estadísticas resumidas ──
    router.get('/seguridad/unidades/stats', async (req, res) => {
        try {
            const tdb = getDb(req);
            const sql = `
                SELECT 
                    COUNT(*) as total,
                    COALESCE(SUM(CASE WHEN estado = 'en_ruta' THEN 1 ELSE 0 END), 0) as en_ruta,
                    COALESCE(SUM(CASE WHEN estado = 'completado' THEN 1 ELSE 0 END), 0) as completados,
                    COALESCE(SUM(CASE WHEN salida_has_alert = 1 OR retorno_has_alert = 1 THEN 1 ELSE 0 END), 0) as alertas
                FROM seg_unidades_registros
            `;
            const [rows] = await tdb.promise().query(sql);
            const s = (rows && rows[0]) || { total: 0, en_ruta: 0, completados: 0, alertas: 0 };
            res.json({
                total: Number(s.total) || 0,
                en_ruta: Number(s.en_ruta) || 0,
                completados: Number(s.completados) || 0,
                alertas: Number(s.alertas) || 0
            });
        } catch(err) {
            console.error('[Seguridad Stats] Error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // ── GET /seguridad/empresas-stats — Estadísticas por empresa para el portal de bienvenida ──
    router.get('/seguridad/empresas-stats', async (req, res) => {
        try {
            const tdb = getDb(req);
            const [empresasRows] = await tdb.promise().query(`
                SELECT cliente, COUNT(*) as total_flota 
                FROM placas 
                WHERE cliente IS NOT NULL AND cliente != '' 
                GROUP BY cliente
            `);

            const [placasRows] = await tdb.promise().query('SELECT placa, cliente FROM placas');
            const placaToEmpresa = {};
            (placasRows || []).forEach(p => {
                if (p.placa) {
                    const clean = p.placa.toUpperCase().replace(/[^A-Z0-9]/g, '');
                    placaToEmpresa[clean] = p.cliente || 'MARSISA S.A.C.';
                }
            });

            const [regRows] = await tdb.promise().query(`
                SELECT placa_tracto, estado, salida_has_alert, retorno_has_alert 
                FROM seg_unidades_registros
            `);

            const statsByEmpresa = {};
            (empresasRows || []).forEach(e => {
                const cNom = e.cliente || 'MARSISA S.A.C.';
                statsByEmpresa[cNom] = {
                    empresa: cNom,
                    total_flota: Number(e.total_flota) || 0,
                    en_ruta: 0,
                    completados: 0,
                    alertas: 0
                };
            });

            let globalTotalFlota = 0, globalEnRuta = 0, globalCompletados = 0, globalAlertas = 0;
            (regRows || []).forEach(r => {
                const cleanP = (r.placa_tracto || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
                const empName = placaToEmpresa[cleanP] || 'MARSISA S.A.C.';
                if (!statsByEmpresa[empName]) {
                    statsByEmpresa[empName] = { empresa: empName, total_flota: 0, en_ruta: 0, completados: 0, alertas: 0 };
                }
                const isEnRuta = r.estado === 'en_ruta';
                const isComp = r.estado === 'completado';
                const isAlert = (r.salida_has_alert === 1 || r.retorno_has_alert === 1);

                if (isEnRuta) { statsByEmpresa[empName].en_ruta++; globalEnRuta++; }
                if (isComp) { statsByEmpresa[empName].completados++; globalCompletados++; }
                if (isAlert) { statsByEmpresa[empName].alertas++; globalAlertas++; }
            });

            const empresas = Object.values(statsByEmpresa);
            globalTotalFlota = empresas.reduce((acc, x) => acc + x.total_flota, 0);

            res.json({
                empresas: empresas,
                global: {
                    empresa: 'TODAS',
                    total_flota: globalTotalFlota,
                    en_ruta: globalEnRuta,
                    completados: globalCompletados,
                    alertas: globalAlertas
                }
            });
        } catch(err) {
            console.error('[empresas-stats] Error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // Columnas pesadas del expediente: firmas (imágenes en base64) y checklist. La lista no las manda: 300 expedientes con firmas
    // pesaban más de 11 MB. Se piden al abrir un expediente o al armar su PDF (GET /seguridad/unidades/:id).
    const COLUMNAS_PESADAS = new Set(['firma_salida_conductor', 'firma_salida_vigilancia', 'firma_retorno_conductor', 'firma_retorno_vigilancia',
        'salida_template_json', 'retorno_template_json', 'salida_checklist_json', 'retorno_checklist_json']);
    const columnasLivianas = new WeakMap();
    async function selectLiviano(tdb) {
        if (columnasLivianas.has(tdb)) return columnasLivianas.get(tdb);
        const [cols] = await tdb.promise().query('SHOW COLUMNS FROM seg_unidades_registros');
        const lista = cols.map(c => c.Field).filter(c => !COLUMNAS_PESADAS.has(c)).map(c => `r.\`${c}\``);
        // Solo se avisa si hay checklist, sin mandarlo
        const sel = `SELECT ${lista.join(', ')},
            (r.salida_checklist_json IS NOT NULL AND r.salida_checklist_json NOT IN ('', 'null', '{}')) AS tiene_chk_salida,
            (r.retorno_checklist_json IS NOT NULL AND r.retorno_checklist_json NOT IN ('', 'null', '{}')) AS tiene_chk_retorno`;
        columnasLivianas.set(tdb, sel);
        return sel;
    }

    // ── GET /seguridad/unidades — Listar registros (?ligero=1: sin firmas ni checklist) ────────────────
    router.get('/seguridad/unidades', async (req, res) => {
        try {
            const tdb = getDb(req);
            const limitNum = req.query.limit ? parseInt(req.query.limit, 10) : 250;
            const estadoFilter = req.query.estado || null;
            const fechaFilter = req.query.fecha || null;
            const ligero = req.query.ligero === '1';

            let sql = `${ligero ? await selectLiviano(tdb) : 'SELECT r.*'} FROM seg_unidades_registros r`;
            const params = [];
            const wheres = [];

            if (estadoFilter) {
                wheres.push('r.estado = ?');
                params.push(estadoFilter);
            }
            if (fechaFilter) {
                wheres.push('r.salida_fecha = ?');
                params.push(fechaFilter);
            }
            if (wheres.length) {
                sql += ' WHERE ' + wheres.join(' AND ');
            }
            sql += ' ORDER BY r.created_at DESC, r.id DESC';
            if (limitNum) {
                sql += ' LIMIT ?';
                params.push(limitNum);
            }

            const [rows] = await tdb.promise().query(sql, params);
            if (!rows || !rows.length) return res.json([]);

            const ids = rows.map(r => r.id);
            const [fotosRows] = await tdb.promise().query(
                'SELECT id, registro_id, tipo, url, orden FROM seg_unidades_fotos WHERE registro_id IN (?) ORDER BY orden ASC',
                [ids]
            );

            const fotosByRecord = {};
            for (const f of (fotosRows || [])) {
                if (!fotosByRecord[f.registro_id]) fotosByRecord[f.registro_id] = [];
                fotosByRecord[f.registro_id].push(f);
            }

            const [placasRows] = await tdb.promise().query('SELECT placa, cliente FROM placas');
            const placaToEmpresa = {};
            (placasRows || []).forEach(p => {
                if (p.placa) {
                    const clean = p.placa.toUpperCase().replace(/[^A-Z0-9]/g, '');
                    placaToEmpresa[clean] = p.cliente || 'MARSISA S.A.C.';
                }
            });

            for (const r of rows) {
                const cleanTracto = (r.placa_tracto || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
                r.empresa_nombre = placaToEmpresa[cleanTracto] || 'MARSISA S.A.C.';
                r.empresa_slug = (placaToEmpresa[cleanTracto] || 'marsisa').toLowerCase().replace(/[^a-z0-9]/g, '');
                r.fotos = fotosByRecord[r.id] || [];
                try { r.salida_template_json  = r.salida_template_json  ? JSON.parse(r.salida_template_json)  : null; } catch(e) {}
                try { r.salida_checklist_json  = r.salida_checklist_json  ? JSON.parse(r.salida_checklist_json)  : null; } catch(e) {}
                try { r.retorno_template_json = r.retorno_template_json ? JSON.parse(r.retorno_template_json) : null; } catch(e) {}
                try { r.retorno_checklist_json = r.retorno_checklist_json ? JSON.parse(r.retorno_checklist_json) : null; } catch(e) {}
            }

            res.json(rows);
        } catch(err) {
            console.error('[Seguridad GET /unidades] Error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // ── GET /seguridad/unidades/:id — Expediente completo (con firmas y checklist) ──
    router.get('/seguridad/unidades/:id', async (req, res) => {
        try {
            const tdb = getDb(req);
            const [rows] = await tdb.promise().query('SELECT * FROM seg_unidades_registros WHERE id = ? LIMIT 1', [req.params.id]);
            const r = rows && rows[0];
            if (!r) return res.status(404).json({ error: 'Expediente no encontrado' });
            const [fotos] = await tdb.promise().query('SELECT id, registro_id, tipo, url, orden FROM seg_unidades_fotos WHERE registro_id = ? ORDER BY orden ASC', [r.id]);
            r.fotos = fotos || [];
            for (const k of ['salida_template_json', 'salida_checklist_json', 'retorno_template_json', 'retorno_checklist_json']) {
                try { r[k] = r[k] ? JSON.parse(r[k]) : null; } catch (e) { /* queda como texto */ }
            }
            res.json(r);
        } catch (err) {
            console.error('[Seguridad GET /unidades/:id] Error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // ── POST /seguridad/unidades — Crear registro de salida ───────
    router.post('/seguridad/unidades', async (req, res) => {
        try {
            const tdb = getDb(req);
            const pDb = tdb.promise ? tdb.promise() : tdb;
            const { placa_tracto, placa_carreta, conductor, destino, orden_viaje, tipo_salida,
                    salida_fecha, salida_hora, salida_km,
                    salida_template_json, salida_checklist_json, salida_has_alert,
                    salida_observaciones,
                    firma_salida_conductor, firma_salida_vigilancia } = req.body;

            if (!placa_tracto || !conductor) {
                return res.status(400).json({ error: 'placa_tracto y conductor son requeridos' });
            }

            const cleanT = (placa_tracto || '').trim().toUpperCase();
            const cleanC = (placa_carreta || '').trim().toUpperCase();
            const pTractoPure = cleanT.replace(/[^A-Z0-9]/g, '');
            const pCarretaPure = cleanC.replace(/[^A-Z0-9]/g, '');

            if (!pTractoPure) {
                return res.status(400).json({ error: 'La placa de tracto/camión ingresada no es válida.' });
            }

            // 1. Validar que la placa de Tracto/Camión exista en el maestro
            const [tractoMatch] = await pDb.query(
                "SELECT placa, cliente, tipo FROM placas WHERE UPPER(REPLACE(placa, '-', '')) = ? OR UPPER(placa) = ? LIMIT 1",
                [pTractoPure, cleanT]
            );
            if (!tractoMatch || tractoMatch.length === 0) {
                return res.status(400).json({
                    error: `La Placa Tracto "${cleanT}" no existe en el maestro de flota. Debe ser una placa registrada en el sistema.`
                });
            }

            const empNombre = (tractoMatch[0] && tractoMatch[0].cliente) || 'MARSISA S.A.C.';

            // Validar que la placa de Carreta (si se ingresó) exista
            if (pCarretaPure) {
                const [carretaMatch] = await pDb.query(
                    "SELECT placa, cliente, tipo FROM placas WHERE UPPER(REPLACE(placa, '-', '')) = ? OR UPPER(placa) = ? LIMIT 1",
                    [pCarretaPure, cleanC]
                );
                if (!carretaMatch || carretaMatch.length === 0) {
                    return res.status(400).json({
                        error: `La Placa Carreta "${cleanC}" no existe en el maestro de flota. Verifique que esté bien escrita o regístrela previamente.`
                    });
                }
            }

            // 2. Validar que la unidad no esté EN RUTA
            const [dupRows] = await pDb.query(
                "SELECT id, placa_tracto, placa_carreta, conductor, salida_fecha, salida_hora FROM seg_unidades_registros WHERE estado = 'en_ruta' AND placa_tracto = ? LIMIT 1",
                [cleanT]
            );
            if (dupRows && dupRows.length > 0) {
                const dup = dupRows[0];
                return res.status(400).json({
                    error: `El tracto / camión ${cleanT} ya se encuentra EN RUTA con un viaje pendiente de retorno (Folio: ${dup.id}, Conductor: ${dup.conductor || 'N/A'}, Salida: ${dup.salida_fecha || ''} ${dup.salida_hora || ''}). Debe registrarse su retorno antes de iniciar una nueva salida.`
                });
            }

            // El conductor y la carreta no bloquean la salida: un conductor puede salir con otra unidad aunque su viaje anterior
            // siga abierto, y un tracto puede volver con otra carreta. Solo el tracto no puede tener dos salidas abiertas.

            // 3. Generar ID secuencial: CHECK-YYYY-NNNN
            const year = new Date().getFullYear();
            const prefix = `CHECK-${year}-`;
            const [seqRows] = await pDb.query(
                `SELECT id FROM seg_unidades_registros WHERE id LIKE ? ORDER BY id DESC LIMIT 1`,
                [prefix + '%']
            );

            let nextNum = 1;
            if (seqRows && seqRows.length) {
                const lastId = seqRows[0].id;
                const parts = lastId.split('-');
                const lastNum = parseInt(parts[parts.length - 1], 10);
                if (!isNaN(lastNum)) nextNum = lastNum + 1;
            }
            const regId = prefix + String(nextNum).padStart(4, '0');

            const templateStr  = typeof salida_template_json  === 'string' ? salida_template_json  : JSON.stringify(salida_template_json  || null);
            const checklistStr = typeof salida_checklist_json  === 'string' ? salida_checklist_json  : JSON.stringify(salida_checklist_json  || null);
            const userSalida = (req.user && req.user.nombre) || (req.user && req.user.email) || req.body.creado_por || 'Seguridad';

            await pDb.query(
                `INSERT INTO seg_unidades_registros
                 (id, placa_tracto, placa_carreta, conductor, destino, tipo_salida, orden_viaje, estado,
                  salida_fecha, salida_hora, salida_km,
                  salida_template_json, salida_checklist_json, salida_has_alert,
                  salida_observaciones,
                  firma_salida_conductor, firma_salida_vigilancia, creado_por)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'en_ruta', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [regId, cleanT, cleanC || null,
                 conductor, destino || null, tipo_salida || 'RUTA', orden_viaje || null,
                 salida_fecha || null, salida_hora || null, salida_km || null,
                 templateStr, checklistStr, salida_has_alert ? 1 : 0,
                 salida_observaciones || null,
                 firma_salida_conductor || null, firma_salida_vigilancia || null,
                 userSalida]
            );

            if (typeof logAudit === 'function') logAudit(userSalida, 'seguridad', 'CREÓ', `Registro unidad ${regId} (${empNombre})`);
            res.json({ ok: true, id: regId, empresa_nombre: empNombre });
        } catch(ePost) {
            console.error('[Seguridad POST /unidades] Error:', ePost);
            res.status(500).json({ error: ePost.message });
        }
    });

    // ── PUT /seguridad/unidades/:id — Actualizar (registrar retorno) ──
    router.put('/seguridad/unidades/:id', async (req, res) => {
        try {
            const regId = req.params.id;
            const tdb = getDb(req);
            const { retorno_fecha, retorno_hora, retorno_km,
                    retorno_conductor, retorno_placa_carreta,
                    retorno_template_json, retorno_checklist_json, retorno_has_alert,
                    salida_observaciones, retorno_observaciones,
                    firma_salida_conductor, firma_salida_vigilancia,
                    firma_retorno_conductor, firma_retorno_vigilancia,
                    retorno_creado_por,
                    estado } = req.body;

            const sets = [];
            const params = [];
            const userRetorno = (req.user && req.user.nombre) || (req.user && req.user.email) || retorno_creado_por || req.body.creado_por || 'Seguridad';

            if (retorno_fecha !== undefined)           { sets.push('retorno_fecha = ?');           params.push(retorno_fecha); }
            if (retorno_hora !== undefined)            { sets.push('retorno_hora = ?');            params.push(retorno_hora); }
            if (retorno_km !== undefined)              { sets.push('retorno_km = ?');              params.push(retorno_km); }
            if (retorno_conductor !== undefined)       { sets.push('retorno_conductor = ?');       params.push(retorno_conductor || null); }
            if (retorno_placa_carreta !== undefined)   { sets.push('retorno_placa_carreta = ?');   params.push((retorno_placa_carreta || '').toUpperCase().trim() || null); }
            if (retorno_template_json !== undefined)   {
                sets.push('retorno_template_json = ?');
                params.push(typeof retorno_template_json === 'string' ? retorno_template_json : JSON.stringify(retorno_template_json));
            }
            if (retorno_checklist_json !== undefined)  {
                sets.push('retorno_checklist_json = ?');
                params.push(typeof retorno_checklist_json === 'string' ? retorno_checklist_json : JSON.stringify(retorno_checklist_json));
            }
            if (retorno_has_alert !== undefined)       { sets.push('retorno_has_alert = ?');       params.push(retorno_has_alert ? 1 : 0); }
            if (salida_observaciones !== undefined)    { sets.push('salida_observaciones = ?');    params.push(salida_observaciones || null); }
            if (retorno_observaciones !== undefined)   { sets.push('retorno_observaciones = ?');   params.push(retorno_observaciones || null); }
            if (firma_salida_conductor !== undefined)  { sets.push('firma_salida_conductor = ?');  params.push(firma_salida_conductor); }
            if (firma_salida_vigilancia !== undefined) { sets.push('firma_salida_vigilancia = ?'); params.push(firma_salida_vigilancia); }
            if (firma_retorno_conductor !== undefined) { sets.push('firma_retorno_conductor = ?'); params.push(firma_retorno_conductor); }
            if (firma_retorno_vigilancia !== undefined){ sets.push('firma_retorno_vigilancia = ?');params.push(firma_retorno_vigilancia); }
            
            // Guardar quién realizó la recepción
            sets.push('retorno_creado_por = ?');
            params.push(userRetorno);

            if (estado !== undefined)                  { sets.push('estado = ?');                  params.push(estado); }

            if (!sets.length) return res.status(400).json({ error: 'Nada que actualizar' });

            params.push(regId);
            const [result] = await tdb.promise().query('UPDATE seg_unidades_registros SET ' + sets.join(', ') + ' WHERE id = ?', params);
            if (!result.affectedRows) return res.status(404).json({ error: 'Registro no encontrado' });
            if (typeof logAudit === 'function') logAudit(userRetorno, 'seguridad', 'MODIFICÓ', 'Unidad retorno ' + regId);
            res.json({ ok: true });
        } catch(ePut) {
            console.error('[Seguridad PUT /unidades] Error:', ePut);
            res.status(500).json({ error: ePut.message });
        }
    });

    // ── GET /seguridad/unidades/:id/fotos-presigned — URLs firmadas de un registro para PDF ──
    router.get('/seguridad/unidades/:id/fotos-presigned', async (req, res) => {
        try {
            const regId = req.params.id;
            const tdb = getDb(req);

            const [fotos] = await tdb.promise().query(
                'SELECT * FROM seg_unidades_fotos WHERE registro_id = ? ORDER BY orden ASC',
                [regId]
            );

            const signed = await Promise.all((fotos || []).map(async (f) => {
                const key = s3KeyFromUrl(f.url);
                let signedUrl = f.url;
                if (key) {
                    try { signedUrl = await getPresignedUrl(key, 7200); } catch(e) {}
                }
                return { id: f.id, registro_id: f.registro_id, tipo: f.tipo, url: signedUrl, orden: f.orden };
            }));
            res.json(signed);
        } catch(eFotos) {
            console.error('[Seguridad Fotos Presigned] Error:', eFotos);
            res.status(500).json({ error: eFotos.message });
        }
    });

    // ── DELETE /seguridad/unidades/:id — Eliminar registro + fotos S3 ──
    router.delete('/seguridad/unidades/:id', async (req, res) => {
        try {
            const regId = req.params.id;
            const tdb = getDb(req);
            const pDb = tdb.promise ? tdb.promise() : tdb;

            const [fotos] = await pDb.query('SELECT url FROM seg_unidades_fotos WHERE registro_id = ?', [regId]);
            await pDb.query('DELETE FROM seg_unidades_fotos WHERE registro_id = ?', [regId]);
            await pDb.query('DELETE FROM seg_unidades_registros WHERE id = ?', [regId]);

            if (typeof logAudit === 'function') logAudit((req.user && req.user.nombre) || '', 'seguridad', 'ELIMINÓ', 'Unidad ' + regId);
            res.json({ ok: true });

            if (fotos && fotos.length) {
                Promise.all(fotos.map(f => {
                    const key = s3KeyFromUrl(f.url);
                    return key ? deleteFromS3(key) : Promise.resolve();
                })).catch(e => console.warn('S3 cleanup error:', e.message));
            }
        } catch(eDel) {
            console.error('[Seguridad DELETE /unidades] Error:', eDel);
            res.status(500).json({ error: eDel.message });
        }
    });

    // ── POST /seguridad/unidades/:id/fotos/presigned — Generar pases VIP ──
    router.post('/seguridad/unidades/:id/fotos/presigned', async (req, res) => {
        try {
            const registroId = req.params.id;
            const archivos = req.body.archivos || [];
            if (!archivos.length) return res.status(400).json({ error: 'No se enviaron archivos' });

            const urls = await Promise.all(archivos.map(async (arch) => {
                const tipo = arch.fase || 'salida';
                const ext = (arch.nombre || '').split('.').pop() || 'jpg';
                const rand = Math.random().toString(36).substring(2, 7);
                const s3Key = `seguridad/unidades/${registroId}/${tipo}_${Date.now()}_${rand}.${ext}`;
                const uploadUrl = await getPresignedUploadUrl(s3Key, 'image/jpeg', 600);
                return { uploadUrl, key: s3Key, fase: tipo };
            }));

            res.json({ urls });
        } catch (e) {
            console.error('Error generando URLs prefirmadas:', e);
            res.status(500).json({ error: 'Error generando URLs de S3' });
        }
    });

    // ── POST /seguridad/unidades/:id/fotos/confirmar — Confirmar subida a DB en lote (Bulk) ──
    router.post('/seguridad/unidades/:id/fotos/confirmar', async (req, res) => {
        try {
            const registroId = req.params.id;
            const exitosos = req.body.exitosos || [];
            if (!exitosos.length) return res.json({ ok: true, message: 'Ninguna foto para confirmar' });

            let targetTenant = await findTenantByRecordId('seg_unidades_registros', registroId);
            if (!targetTenant) targetTenant = { pool: getDb(req) };

            const tdb = targetTenant.pool.promise ? targetTenant.pool.promise() : targetTenant.pool;
            const bucket = (process.env.AWS_BUCKET_NAME || '').trim();
            const region = (process.env.AWS_REGION || 'us-east-2').trim();

            const [rows] = await tdb.query(
                'SELECT COALESCE(MAX(orden), 0) AS maxOrden FROM seg_unidades_fotos WHERE registro_id = ?',
                [registroId]
            );

            let orden = (rows && rows[0]) ? rows[0].maxOrden : 0;
            const values = exitosos.map(ex => {
                orden++;
                const fullUrl = `https://${bucket}.s3.${region}.amazonaws.com/${ex.key}`;
                return [registroId, ex.fase || 'salida', fullUrl, orden];
            });

            await tdb.query(
                'INSERT INTO seg_unidades_fotos (registro_id, tipo, url, orden) VALUES ?',
                [values]
            );

            res.json({ ok: true, guardados: values.length });
        } catch(eConf) {
            console.error('[Seguridad Fotos Confirmar] Error:', eConf);
            res.status(500).json({ error: eConf.message });
        }
    });

    // ════════════════════════════════════════════════════════════════
    // TEMPLATE — Plantilla global del checklist
    // ════════════════════════════════════════════════════════════════

    // ── GET /seguridad/template — Obtener plantilla ───────────────
    router.get('/seguridad/template', (req, res) => {
        const tdb = getDb(req);
        tdb.query('SELECT * FROM seg_checklist_templates WHERE activo = 1 ORDER BY orden ASC', (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            // Convertir a formato que espera el frontend: [{id, titulo, items:[{id, label, tiene_cantidad}]}]
            const template = rows.map(r => {
                let items = [];
                try { items = typeof r.items_json === 'string' ? JSON.parse(r.items_json) : (r.items_json || []); } catch(e) {}
                return { id: r.template_id, titulo: r.titulo, items };
            });
            res.json(template);
        });
    });

    // ── PUT /seguridad/template — Guardar plantilla completa ──────
    router.put('/seguridad/template', (req, res) => {
        const tdb = getDb(req);
        const { template } = req.body; // Array de {id, titulo, items:[{id,label,tiene_cantidad}]}
        if (!Array.isArray(template)) return res.status(400).json({ error: 'template debe ser un array' });

        // Estrategia: desactivar todo y re-insertar (upsert)
        tdb.query('UPDATE seg_checklist_templates SET activo = 0', (err) => {
            if (err) return res.status(500).json({ error: err.message });

            if (!template.length) return res.json({ ok: true });

            const values = template.map((cat, i) => [
                cat.id,
                cat.titulo,
                JSON.stringify(cat.items || []),
                i + 1,
                1 // activo
            ]);

            tdb.query(
                `INSERT INTO seg_checklist_templates (template_id, titulo, items_json, orden, activo)
                 VALUES ?
                 ON DUPLICATE KEY UPDATE titulo = VALUES(titulo), items_json = VALUES(items_json), orden = VALUES(orden), activo = 1`,
                [values],
                (err2) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    if (typeof logAudit === 'function') logAudit((req.user && req.user.nombre) || '', 'seguridad', 'MODIFICÓ', 'Template checklist');
                    res.json({ ok: true });
                }
            );
        });
    });

    // (2026-10-12) Se quitaron /seguridad/limpiar-plantillas y /test-s3: eran públicos y peligrosos.

    // ── GET /seguridad/unidades/ultimo-km/:placa — Obtener último kilometraje registrado ──
    router.get('/seguridad/unidades/ultimo-km/:placa', async (req, res) => {
        try {
            const placa = (req.params.placa || '').trim().toUpperCase();
            const placaLimpia = placa.replace(/[^A-Z0-9]/g, '');

            if (!placaLimpia) return res.json({ ok: false, ultimoKm: null });

            let targetTenant = await findTenantByPlaca(placa);
            const tenantsToSearch = targetTenant ? [targetTenant.tenant] : await getAllActiveTenants();

            for (const t of tenantsToSearch) {
                try {
                    const [rows] = await t.pool.promise().query(`
                        SELECT salida_km, retorno_km, salida_fecha, retorno_fecha, created_at
                        FROM seg_unidades_registros
                        WHERE UPPER(REPLACE(REPLACE(placa_tracto, '-', ''), ' ', '')) = ?
                        ORDER BY created_at DESC, id DESC
                        LIMIT 1
                    `, [placaLimpia]);

                    if (rows && rows.length > 0) {
                        const r = rows[0];
                        const ultimoKm = (r.retorno_km && Number(r.retorno_km) > 0) ? Number(r.retorno_km) : (Number(r.salida_km) || null);
                        if (ultimoKm) {
                            return res.json({
                                ok: true,
                                ultimoKm: ultimoKm,
                                fecha: r.retorno_fecha || r.salida_fecha,
                                tipo: r.retorno_km ? 'retorno' : 'salida',
                                empresa: t.nombre_empresa
                            });
                        }
                    }

                    // Fallback: odómetro en tabla placas
                    const [rowsP] = await t.pool.promise().query(
                        `SELECT odometro, km_inicial FROM placas WHERE UPPER(REPLACE(REPLACE(placa, '-', ''), ' ', '')) = ? LIMIT 1`,
                        [placaLimpia]
                    );
                    if (rowsP && rowsP.length > 0) {
                        const km = Number(rowsP[0].odometro) || Number(rowsP[0].km_inicial) || null;
                        if (km) return res.json({ ok: true, ultimoKm: km, tipo: 'placa', empresa: t.nombre_empresa });
                    }
                } catch(e) {}
            }

            res.json({ ok: true, ultimoKm: null });
        } catch(errKm) {
            res.json({ ok: false, ultimoKm: null });
        }
    });

    // ── GET /seguridad/recursos — Autocomplete Placas y Directorio con Carretas Globales ──
    router.get('/seguridad/recursos', async (req, res) => {
        try {
            const tdb = getDb(req);
            const pDb = tdb.promise ? tdb.promise() : tdb;

            const recursos = { 
                placas: [], 
                tractosPorEmpresa: {}, 
                placasPorEmpresa: {},
                placaToEmpresa: {},
                carretasGlobales: [], 
                conductores: [],
                empresas: []
            };

            const placasSet = new Set();
            const carretasSet = new Set();
            const conductoresSet = new Set();
            const empresasMap = {};

            const [rowsP] = await pDb.query('SELECT placa, cliente, tipo, motora FROM placas ORDER BY placa ASC');
            (rowsP || []).forEach(r => {
                const rawP = (r.placa || '').toUpperCase().trim();
                if (!rawP) return;
                placasSet.add(rawP);

                const empDisplayName = (r.cliente || 'MARSISA S.A.C.').trim();
                const empSlug = empDisplayName.toLowerCase().replace(/[^a-z0-9]/g, '');

                if (!empresasMap[empDisplayName]) {
                    empresasMap[empDisplayName] = {
                        slug: empSlug,
                        nombre: empDisplayName,
                        count: 0
                    };
                }
                empresasMap[empDisplayName].count++;

                if (!recursos.tractosPorEmpresa[empDisplayName]) recursos.tractosPorEmpresa[empDisplayName] = [];
                if (!recursos.placasPorEmpresa[empDisplayName]) recursos.placasPorEmpresa[empDisplayName] = [];

                const cleanP = rawP.replace(/[^A-Z0-9]/g, '');
                recursos.placaToEmpresa[cleanP] = empDisplayName;
                recursos.placasPorEmpresa[empDisplayName].push(rawP);

                const motoraStr = String(r.motora || '').toUpperCase().trim();
                const tipoUpper = (r.tipo || '').toUpperCase().trim();

                const isNoMotora = motoraStr.includes('NO') || 
                                   motoraStr === '0' ||
                                   tipoUpper.includes('SEMIREMOLQUE') || 
                                   tipoUpper.includes('SEMIRREMOLQUE') || 
                                   tipoUpper.includes('CARRETA') || 
                                   tipoUpper.includes('FURGON') || 
                                   tipoUpper.includes('PLATAFORMA') || 
                                   tipoUpper.includes('TANQUE') || 
                                   tipoUpper.includes('TOLVA') ||
                                   tipoUpper.includes('BATEA') ||
                                   tipoUpper.includes('CAMA');

                if (isNoMotora) {
                    carretasSet.add(rawP);
                } else {
                    recursos.tractosPorEmpresa[empDisplayName].push(rawP);
                }
            });

            // Conductores desde tabla conductores
            try {
                const [rowsD] = await pDb.query('SELECT nombre, conductor FROM conductores ORDER BY id ASC');
                (rowsD || []).forEach(d => {
                    const nom = (d.conductor || d.nombre || '').trim();
                    if (nom) conductoresSet.add(nom);
                });
            } catch(errD) {}

            // Conductores históricos de garita
            try {
                const [rowsHist] = await pDb.query('SELECT DISTINCT conductor FROM seg_unidades_registros WHERE conductor IS NOT NULL AND conductor != "" LIMIT 150');
                (rowsHist || []).forEach(h => {
                    const nom = (h.conductor || '').trim();
                    if (nom) conductoresSet.add(nom);
                });
            } catch(errH) {}

            recursos.placas = Array.from(placasSet);
            recursos.carretasGlobales = Array.from(carretasSet);
            recursos.conductores = Array.from(conductoresSet).sort();
            recursos.empresas = Object.values(empresasMap);

            res.json(recursos);
        } catch(err) {
            console.error('[Seguridad GET /recursos] Error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // ════════════════════════════════════════════════════════════════
    // STATUS "UNIDADES EN BASE"
    // ════════════════════════════════════════════════════════════════

    // ── Catálogo de Placas y Conductores para Selección ───────────
    router.get('/seguridad/unidades-base/catalogo-placas', (req, res) => {
        const sqlPlacas = `
            SELECT DISTINCT placa, marca, tipo, motora 
            FROM placas 
            ORDER BY placa ASC
        `;
        getDb(req).query(sqlPlacas, (err, rows) => {
            const tractos = [];
            const carretas = [];
            const todas = [];

            if (!err && rows && rows.length) {
                rows.forEach(r => {
                    const p = (r.placa || '').trim().toUpperCase();
                    if (!p) return;
                    todas.push({ placa: p, marca: r.marca || '', tipo: r.tipo || '' });

                    const tipo = (r.tipo || '').toUpperCase();
                    const motora = String(r.motora || '').toUpperCase();

                    // Carreta / Remolque: no motora, o tipo contiene REMOLQUE, CARRETA, FURGON, CISTERNA, SEMI, PLATAFORMA
                    const esCarreta = motora === 'NO' || 
                        tipo.includes('REMOLQUE') || 
                        tipo.includes('CARRETA') || 
                        tipo.includes('FURGON') || 
                        tipo.includes('CISTERNA') || 
                        tipo.includes('SEMI') || 
                        tipo.includes('PLATAFORMA') || 
                        tipo.includes('BATEA') || 
                        tipo.includes('TOLVA');

                    if (esCarreta) {
                        carretas.push({ placa: p, marca: r.marca || '', tipo: r.tipo || 'Carreta' });
                    } else {
                        tractos.push({ placa: p, marca: r.marca || '', tipo: r.tipo || 'Tracto / Camión' });
                    }
                });
            }

            // Consultar Conductores del sistema
            getDb(req).query('SELECT DISTINCT nombre FROM conductores WHERE estado != "INACTIVO" OR estado IS NULL ORDER BY nombre ASC', (errC, rowsC) => {
                const conductores = (!errC && rowsC) ? rowsC.map(c => c.nombre).filter(Boolean) : [];
                res.json({ tractos, carretas, todas, conductores });
            });
        });
    });

    // ── GET /seguridad/unidades-base/panorama-en-vivo — Panorama 360° en Vivo ──
    router.get('/seguridad/unidades-base/panorama-en-vivo', (req, res) => {
        const tdb = getDb(req);
        const fechaTarget = req.query.fecha || hoyLima();
        const corteTarget = req.query.corte || 'ALL';
        const empresaTarget = (req.query.empresa || 'TODAS').toUpperCase().trim();

        // 1. Obtener todas las placas maestras del sistema activas
        tdb.query("SELECT placa, cliente, marca, tipo, motora FROM placas WHERE (estado = 'Activa' OR estado IS NULL OR estado = '') ORDER BY placa ASC", (errP, placasRows) => {
            if (errP) return res.status(500).json({ error: errP.message });

            // 2. Obtener todas las unidades en ruta desde el módulo de Checklist
            tdb.query(`
                SELECT id, placa_tracto, placa_carreta, conductor, destino, salida_fecha, salida_hora, salida_km,
                       orden_viaje, estado, salida_has_alert, salida_observaciones
                FROM seg_unidades_registros
                WHERE estado = 'en_ruta'
            `, (errR, rutaRows) => {
                if (errR) return res.status(500).json({ error: errR.message });

                // 3. Obtener los registros de permanencia en base guardados para la fecha
                let sqlBase = 'SELECT * FROM seg_unidades_base WHERE fecha = ?';
                const paramsBase = [fechaTarget];
                if (corteTarget && corteTarget !== 'ALL') {
                    sqlBase += ' AND corte = ?';
                    paramsBase.push(corteTarget);
                }
                sqlBase += ' ORDER BY id DESC';

                tdb.query(sqlBase, paramsBase, (errB, baseRows) => {
                    if (errB) return res.status(500).json({ error: errB.message });

                    const clean = str => (str || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

                    // Mapear unidades en ruta
                    const rutaMap = {};
                    const carretasEnRutaSet = new Set();
                    (rutaRows || []).forEach(r => {
                        const cleanT = clean(r.placa_tracto);
                        if (cleanT) rutaMap[cleanT] = r;
                        const cleanC = clean(r.placa_carreta);
                        if (cleanC) carretasEnRutaSet.add(cleanC);
                    });

                    // Mapear registros de base guardados
                    const baseCamionMap = {};
                    const baseCarretaMap = {};
                    const carretasAcopladasEnBaseSet = new Set();

                    (baseRows || []).forEach(b => {
                        const cleanCamion = clean(b.placa_camion);
                        const cleanCarreta = clean(b.placa_carreta);
                        if (cleanCamion && !baseCamionMap[cleanCamion]) baseCamionMap[cleanCamion] = b;
                        if (cleanCarreta && !baseCarretaMap[cleanCarreta]) baseCarretaMap[cleanCarreta] = b;
                        if (cleanCamion && cleanCarreta) carretasAcopladasEnBaseSet.add(cleanCarreta);
                    });

                    const panorama = [];
                    const empresasSet = new Set();
                    const statsPorEmpresa = {};

                    function getEmpresaStatsObj(empName) {
                        if (!statsPorEmpresa[empName]) {
                            statsPorEmpresa[empName] = {
                                empresa: empName,
                                total_flota: 0,
                                en_base: 0,
                                en_ruta: 0,
                                en_taller: 0,
                                en_lavado: 0,
                                con_alerta: 0
                            };
                        }
                        return statsPorEmpresa[empName];
                    }

                    const globalStats = {
                        empresa: 'TODAS',
                        total_flota: 0,
                        en_base: 0,
                        en_ruta: 0,
                        en_taller: 0,
                        en_lavado: 0,
                        con_alerta: 0
                    };

                    const validPlacas = (placasRows || []).filter(p => {
                        const pU = (p.placa || '').toUpperCase().trim();
                        return pU && !pU.includes('CONSUMO') && !pU.includes('ENTREGA') && pU.length <= 10;
                    });

                    const motoras = [];
                    const noMotoras = [];

                    validPlacas.forEach(p => {
                        const motoraStr = String(p.motora || '').toUpperCase().trim();
                        const tipoUpper = String(p.tipo || '').toUpperCase().trim();
                        const isNoMotora = motoraStr.includes('NO') || 
                                           motoraStr === '0' ||
                                           tipoUpper.includes('SEMIREMOLQUE') || 
                                           tipoUpper.includes('SEMIRREMOLQUE') || 
                                           tipoUpper.includes('CARRETA') || 
                                           tipoUpper.includes('FURGON') || 
                                           tipoUpper.includes('PLATAFORMA') || 
                                           tipoUpper.includes('TANQUE') || 
                                           tipoUpper.includes('TOLVA') ||
                                           tipoUpper.includes('BATEA') ||
                                           tipoUpper.includes('CAMA');

                        if (isNoMotora) noMotoras.push(p);
                        else motoras.push(p);
                    });

                    // ── 1. Procesar Unidades Motoras (Tractos / Camiones) ───────────
                    motoras.forEach(p => {
                        const pUpper = (p.placa || '').toUpperCase().trim();
                        const cleanP = clean(pUpper);
                        if (!cleanP) return;

                        let rawCliente = String(p.cliente || '').toUpperCase().trim();
                        let emp = 'MARSISA';
                        if (rawCliente.includes('MARSISA')) emp = 'MARSISA';
                        else if (rawCliente.includes('TRAHESA')) emp = 'TRAHESA';
                        else if (rawCliente.includes('ROSYMAR')) emp = 'ROSYMAR';
                        else if (rawCliente) emp = rawCliente;

                        if (emp && emp !== 'NULL') empresasSet.add(emp);

                        const empStat = getEmpresaStatsObj(emp);
                        globalStats.total_flota++;
                        empStat.total_flota++;

                        const rutaActiva = rutaMap[cleanP];
                        const baseRecord = baseCamionMap[cleanP];

                        let statusOp = 'EN BASE';
                        let ubicacion = 'Base';
                        let conductor = 'Sin asignar';
                        let placaCarreta = '—';
                        let estadoCarga = 'Disponible';
                        let observacion = '';
                        let fechaSalida = null;
                        let horaSalida = null;
                        let kmSalida = null;
                        let ordenViaje = null;
                        let hasAlert = false;
                        let baseId = null;
                        let corte = corteTarget !== 'ALL' ? corteTarget : 'Corte 1';

                        if (rutaActiva) {
                            hasAlert = !!(rutaActiva.salida_has_alert);
                            conductor = rutaActiva.conductor || 'Sin conductor';
                            placaCarreta = rutaActiva.placa_carreta || '—';
                            fechaSalida = rutaActiva.salida_fecha;
                            horaSalida = rutaActiva.salida_hora;
                            kmSalida = rutaActiva.salida_km;
                            ordenViaje = rutaActiva.orden_viaje;
                            observacion = rutaActiva.salida_observaciones || '';

                            const destUpper = String(rutaActiva.destino || '').toUpperCase();
                            if (destUpper.includes('COMPRA')) {
                                statusOp = 'EN COMPRAS';
                                ubicacion = 'Compras Locales';
                            } else if (destUpper.includes('TALLER') || destUpper.includes('MANTENIMIENTO')) {
                                statusOp = 'EN TALLER';
                                ubicacion = 'Taller Tercero';
                            } else {
                                statusOp = 'EN RUTA';
                                ubicacion = rutaActiva.destino ? `En Ruta (${rutaActiva.destino})` : 'En Ruta';
                            }
                            estadoCarga = 'En Operación';

                            if (statusOp === 'EN TALLER') {
                                globalStats.en_taller++;
                                empStat.en_taller++;
                            } else {
                                globalStats.en_ruta++;
                                empStat.en_ruta++;
                            }
                        } else {
                            if (baseRecord) {
                                baseId = baseRecord.id;
                                corte = baseRecord.corte || corte;
                                ubicacion = baseRecord.zona || 'Base';
                                estadoCarga = baseRecord.estado || 'Cargado';
                                conductor = baseRecord.conductor || 'Sin asignar';
                                placaCarreta = baseRecord.placa_carreta || '—';
                                observacion = baseRecord.observacion || '';

                                const zonaUpper = String(baseRecord.zona || '').toUpperCase();
                                if (zonaUpper.includes('MANTENIMIENTO') || zonaUpper.includes('TALLER')) {
                                    statusOp = 'EN MANTENIMIENTO';
                                    globalStats.en_taller++;
                                    empStat.en_taller++;
                                } else if (zonaUpper.includes('LAVADO')) {
                                    statusOp = 'EN LAVADO';
                                    globalStats.en_lavado++;
                                    empStat.en_lavado++;
                                } else {
                                    statusOp = 'EN BASE';
                                    globalStats.en_base++;
                                    empStat.en_base++;
                                }
                            } else {
                                statusOp = 'EN BASE';
                                ubicacion = 'Base';
                                estadoCarga = 'Disponible';
                                globalStats.en_base++;
                                empStat.en_base++;
                            }
                        }

                        if (hasAlert) {
                            globalStats.con_alerta++;
                            empStat.con_alerta++;
                        }

                        if (empresaTarget !== 'TODAS' && emp !== empresaTarget && !emp.includes(empresaTarget)) {
                            return;
                        }

                        panorama.push({
                            id: baseId,
                            base_id: baseId,
                            placa: pUpper,
                            placa_camion: pUpper,
                            placa_carreta: placaCarreta,
                            conductor: conductor,
                            empresa: emp,
                            empresaTitular: emp,
                            marca: p.marca || '',
                            tipo: p.tipo || 'TRACTO / CAMIÓN',
                            status_operativo: statusOp,
                            ubicacion: ubicacion,
                            zona: ubicacion,
                            estado: estadoCarga,
                            estado_carga: estadoCarga,
                            observacion: observacion,
                            corte: corte,
                            esRuta: !!rutaActiva,
                            en_ruta_raw: !!rutaActiva,
                            fecha_salida: fechaSalida,
                            hora_salida: horaSalida,
                            km_salida: kmSalida,
                            orden_viaje: ordenViaje,
                            has_alert: hasAlert,
                            checklist_id: rutaActiva ? rutaActiva.id : null
                        });
                    });

                    // ── 2. Procesar Unidades No-Motoras (Carretas / Semirremolques en Base y Ruta) ──
                    noMotoras.forEach(p => {
                        const pUpper = (p.placa || '').toUpperCase().trim();
                        const cleanP = clean(pUpper);
                        if (!cleanP) return;

                        let rawCliente = String(p.cliente || '').toUpperCase().trim();
                        let emp = 'MARSISA';
                        if (rawCliente.includes('MARSISA')) emp = 'MARSISA';
                        else if (rawCliente.includes('TRAHESA')) emp = 'TRAHESA';
                        else if (rawCliente.includes('ROSYMAR')) emp = 'ROSYMAR';
                        else if (rawCliente) emp = rawCliente;

                        if (emp && emp !== 'NULL') empresasSet.add(emp);

                        const empStat = getEmpresaStatsObj(emp);
                        globalStats.total_flota++;
                        empStat.total_flota++;

                        // Si ya está asignada en una ruta activa acoplada a un tracto
                        if (carretasEnRutaSet.has(cleanP)) {
                            globalStats.en_ruta++;
                            empStat.en_ruta++;
                            return; // Ya se visualiza en la fila del tracto en ruta
                        }

                        // Si ya está acoplada a un camión registrado en base para este corte/fecha
                        if (carretasAcopladasEnBaseSet.has(cleanP)) {
                            const parentTruck = baseCarretaMap[cleanP];
                            const pZonaUpper = String((parentTruck && parentTruck.zona) || '').toUpperCase();
                            if (pZonaUpper.includes('MANTENIMIENTO') || pZonaUpper.includes('TALLER')) {
                                globalStats.en_taller++;
                                empStat.en_taller++;
                            } else if (pZonaUpper.includes('LAVADO')) {
                                globalStats.en_lavado++;
                                empStat.en_lavado++;
                            } else {
                                globalStats.en_base++;
                                empStat.en_base++;
                            }
                            return; // Ya se visualiza en la fila del camión acoplado en base
                        }

                        const baseRecord = baseCarretaMap[cleanP];

                        let statusOp = 'EN BASE';
                        let ubicacion = 'Base';
                        let conductor = 'Sin asignar';
                        let estadoCarga = 'Disponible';
                        let observacion = '';
                        let baseId = null;
                        let corte = corteTarget !== 'ALL' ? corteTarget : 'Corte 1';

                        if (baseRecord) {
                            baseId = baseRecord.id;
                            corte = baseRecord.corte || corte;
                            ubicacion = baseRecord.zona || 'Base';
                            estadoCarga = baseRecord.estado || 'Disponible';
                            conductor = baseRecord.conductor || 'Sin asignar';
                            observacion = baseRecord.observacion || '';

                            const zonaUpper = String(baseRecord.zona || '').toUpperCase();
                            if (zonaUpper.includes('MANTENIMIENTO') || zonaUpper.includes('TALLER')) {
                                statusOp = 'EN MANTENIMIENTO';
                                globalStats.en_taller++;
                                empStat.en_taller++;
                            } else if (zonaUpper.includes('LAVADO')) {
                                statusOp = 'EN LAVADO';
                                globalStats.en_lavado++;
                                empStat.en_lavado++;
                            } else {
                                statusOp = 'EN BASE';
                                globalStats.en_base++;
                                empStat.en_base++;
                            }
                        } else {
                            statusOp = 'EN BASE';
                            ubicacion = 'Base';
                            estadoCarga = 'Disponible';
                            globalStats.en_base++;
                            empStat.en_base++;
                        }

                        if (empresaTarget !== 'TODAS' && emp !== empresaTarget && !emp.includes(empresaTarget)) {
                            return;
                        }

                        panorama.push({
                            id: baseId,
                            base_id: baseId,
                            placa: pUpper,
                            placa_camion: '—',
                            placa_carreta: pUpper,
                            conductor: conductor,
                            empresa: emp,
                            empresaTitular: emp,
                            marca: p.marca || '',
                            tipo: p.tipo || 'CARRETA / SEMIRREMOLQUE',
                            status_operativo: statusOp,
                            ubicacion: ubicacion,
                            zona: ubicacion,
                            estado: estadoCarga,
                            estado_carga: estadoCarga,
                            observacion: observacion,
                            corte: corte,
                            esRuta: false,
                            en_ruta_raw: false,
                            fecha_salida: null,
                            hora_salida: null,
                            km_salida: null,
                            orden_viaje: null,
                            has_alert: false,
                            checklist_id: null
                        });
                    });

                    // KPIs según empresa seleccionada o global
                    let activeStats = globalStats;
                    if (empresaTarget !== 'TODAS') {
                        activeStats = statsPorEmpresa[empresaTarget] || {
                            empresa: empresaTarget,
                            total_flota: 0,
                            en_base: 0,
                            en_ruta: 0,
                            en_taller: 0,
                            en_lavado: 0,
                            con_alerta: 0
                        };
                    }

                    const kpisResponse = {
                        totalFlota: activeStats.total_flota || 0,
                        enBase: activeStats.en_base || 0,
                        enRuta: activeStats.en_ruta || 0,
                        enTaller: (activeStats.en_taller || 0) + (activeStats.en_lavado || 0),
                        enLavado: activeStats.en_lavado || 0,
                        conAlerta: activeStats.con_alerta || 0
                    };

                    let itemsResultado = panorama;
                    const searchTarget = (req.query.search || '').trim().toUpperCase();
                    const estadoTarget = (req.query.estado || 'ALL').trim().toUpperCase();

                    if (estadoTarget && estadoTarget !== 'ALL') {
                        if (estadoTarget === 'EN RUTA') {
                            itemsResultado = itemsResultado.filter(it => it.esRuta === true);
                        } else {
                            itemsResultado = itemsResultado.filter(it => {
                                const st = String(it.estado || it.estado_carga || '').toUpperCase();
                                return st.includes(estadoTarget);
                            });
                        }
                    }

                    if (searchTarget) {
                        const cleanQ = clean(searchTarget);
                        itemsResultado = itemsResultado.filter(it => {
                            const cPlaca = clean(it.placa);
                            const cCamion = clean(it.placa_camion);
                            const cCarreta = clean(it.placa_carreta);
                            const cCond = clean(it.conductor);
                            const cUbic = clean(it.ubicacion || it.zona);
                            const cDest = clean(it.destino);
                            const cViaje = clean(it.orden_viaje);
                            const cObs = clean(it.observacion);
                            const cMarca = clean(it.marca);

                            return (cPlaca && cPlaca.includes(cleanQ)) ||
                                   (cCamion && cCamion.includes(cleanQ)) ||
                                   (cCarreta && cCarreta.includes(cleanQ)) ||
                                   (cCond && cCond.includes(cleanQ)) ||
                                   (cUbic && cUbic.includes(cleanQ)) ||
                                   (cDest && cDest.includes(cleanQ)) ||
                                   (cViaje && cViaje.includes(cleanQ)) ||
                                   (cObs && cObs.includes(cleanQ)) ||
                                   (cMarca && cMarca.includes(cleanQ));
                        });
                    }

                    res.json({
                        ok: true,
                        fecha: fechaTarget,
                        corte: corteTarget,
                        empresa: empresaTarget,
                        kpis: kpisResponse,
                        global: globalStats,
                        empresas_stats: statsPorEmpresa,
                        lista_empresas: Array.from(empresasSet),
                        items: itemsResultado,
                        panorama: itemsResultado
                    });
                });
            });
        });
    });

    // ── POST /seguridad/unidades-base/sincronizar-corte — Auto-poblar unidades en base ──
    router.post('/seguridad/unidades-base/sincronizar-corte', (req, res) => {
        const tdb = getDb(req);
        const { fecha, corte, empresa } = req.body;
        if (!fecha || !corte) {
            return res.status(400).json({ error: 'Fecha y corte son requeridos.' });
        }

        const usuario = (req.user && (req.user.nombre || req.user.usuario)) || req.body.usuario || 'Seguridad';
        const horaActual = new Date().toLocaleTimeString('es-PE', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

        tdb.query('SELECT placa, cliente, tipo, motora FROM placas', (errP, placasRows) => {
            if (errP) return res.status(500).json({ error: errP.message });

            tdb.query("SELECT placa_tracto, placa_carreta FROM seg_unidades_registros WHERE estado = 'en_ruta'", (errR, rutaRows) => {
                if (errR) return res.status(500).json({ error: errR.message });

                const clean = str => (str || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

                const enRutaTractosSet = new Set((rutaRows || []).map(r => clean(r.placa_tracto)).filter(Boolean));
                const enRutaCarretasSet = new Set((rutaRows || []).map(r => clean(r.placa_carreta)).filter(Boolean));

                tdb.query('SELECT placa_camion, placa_carreta FROM seg_unidades_base WHERE fecha = ? AND corte = ?', [fecha, corte], (errB, baseRows) => {
                    if (errB) return res.status(500).json({ error: errB.message });

                    const yaEnBaseCamionSet = new Set((baseRows || []).map(b => clean(b.placa_camion)).filter(Boolean));
                    const yaEnBaseCarretaSet = new Set((baseRows || []).map(b => clean(b.placa_carreta)).filter(Boolean));

                    const inserts = [];
                    (placasRows || []).forEach(p => {
                        const cleanP = clean(p.placa);
                        if (!cleanP || cleanP.includes('CONSUMO') || cleanP.includes('ENTREGA') || cleanP.length > 10) return;

                        const motoraStr = String(p.motora || '').toUpperCase().trim();
                        const tipoUpper = String(p.tipo || '').toUpperCase().trim();

                        const isNoMotora = motoraStr.includes('NO') || 
                                           motoraStr === '0' ||
                                           tipoUpper.includes('SEMIREMOLQUE') || 
                                           tipoUpper.includes('SEMIRREMOLQUE') || 
                                           tipoUpper.includes('CARRETA') || 
                                           tipoUpper.includes('FURGON') || 
                                           tipoUpper.includes('PLATAFORMA') || 
                                           tipoUpper.includes('TANQUE') || 
                                           tipoUpper.includes('TOLVA') ||
                                           tipoUpper.includes('BATEA') ||
                                           tipoUpper.includes('CAMA');

                        // Filtro de empresa si se especificó
                        if (empresa && empresa !== 'TODAS') {
                            const empRaw = (p.cliente || '').toUpperCase().trim();
                            if (empRaw !== empresa.toUpperCase().trim() && !empRaw.includes(empresa.toUpperCase().trim())) {
                                return;
                            }
                        }

                        if (!isNoMotora) {
                            // Camión / Tracto
                            if (!enRutaTractosSet.has(cleanP) && !yaEnBaseCamionSet.has(cleanP)) {
                                inserts.push([
                                    fecha,
                                    corte,
                                    horaActual,
                                    p.placa.trim().toUpperCase(),
                                    null,
                                    'Sin asignar',
                                    'Base',
                                    'Vacío',
                                    'Sincronizado automáticamente por sistema',
                                    usuario
                                ]);
                            }
                        } else {
                            // Carreta / Semirremolque
                            if (!enRutaCarretasSet.has(cleanP) && !yaEnBaseCarretaSet.has(cleanP)) {
                                inserts.push([
                                    fecha,
                                    corte,
                                    horaActual,
                                    null,
                                    p.placa.trim().toUpperCase(),
                                    'Sin asignar',
                                    'Base',
                                    'Disponible',
                                    'Sincronizado automáticamente por sistema',
                                    usuario
                                ]);
                            }
                        }
                    });

                    if (inserts.length === 0) {
                        return res.json({ ok: true, mensaje: 'Todas las unidades ya están sincronizadas para este corte.', insertados: 0, hora: horaActual });
                    }

                    const sqlInsert = `
                        INSERT INTO seg_unidades_base 
                        (fecha, corte, corte_hora, placa_camion, placa_carreta, conductor, zona, estado, observacion, usuario)
                        VALUES ?
                    `;

                    tdb.query(sqlInsert, [inserts], (errIns, resIns) => {
                        if (errIns) return res.status(500).json({ error: errIns.message });
                        res.json({ ok: true, mensaje: `Se sincronizaron ${inserts.length} unidades en base exitosamente.`, insertados: inserts.length, hora: horaActual });
                    });
                });
            });
        });
    });

    // ── Listar Unidades en Base (Con Filtros por Fecha, Corte y Búsqueda) ──
    router.get('/seguridad/unidades-base', (req, res) => {
        const tdb = getDb(req);
        let sql = 'SELECT * FROM seg_unidades_base WHERE 1=1';
        const params = [];

        if (req.query.fecha) {
            sql += ' AND fecha = ?';
            params.push(req.query.fecha);
        }

        if (req.query.corte && req.query.corte !== 'ALL') {
            sql += ' AND corte = ?';
            params.push(req.query.corte);
        }

        if (req.query.estado && req.query.estado !== 'ALL') {
            sql += ' AND estado = ?';
            params.push(req.query.estado);
        }

        if (req.query.search) {
            const s = `%${req.query.search.trim()}%`;
            sql += ' AND (placa_camion LIKE ? OR placa_carreta LIKE ? OR conductor LIKE ? OR zona LIKE ? OR observacion LIKE ?)';
            params.push(s, s, s, s, s);
        }

        sql += ' ORDER BY id DESC';

        tdb.query(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true, data: rows || [] });
        });
    });

    // ── Crear Registro de Unidad en Base ──────────────────────────
    router.post('/seguridad/unidades-base', (req, res) => {
        const tdb = getDb(req);
        const { fecha, corte, corte_hora, placa_camion, placa_carreta, conductor, zona, estado, observacion } = req.body;
        const pCamion = (placa_camion || '').trim().toUpperCase();
        const pCarreta = (placa_carreta || '').trim().toUpperCase();

        if (!fecha || !corte || (!pCamion && !pCarreta)) {
            return res.status(400).json({ error: 'Fecha, Corte y al menos una Placa (Camión o Carreta) son obligatorios.' });
        }

        const usuario = (req.user && (req.user.nombre || req.user.usuario)) || req.body.usuario || 'Seguridad';
        const horaExacta = corte_hora || new Date().toLocaleTimeString('es-PE', { timeZone: 'America/Lima', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

        const sql = `
            INSERT INTO seg_unidades_base 
            (fecha, corte, corte_hora, placa_camion, placa_carreta, conductor, zona, estado, observacion, usuario)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        const params = [
            fecha,
            corte,
            horaExacta,
            pCamion || null,
            pCarreta || null,
            (conductor || '').trim() || null,
            (zona || 'Base').trim(),
            (estado || 'Cargado').trim(),
            (observacion || '').trim() || null,
            usuario
        ];

        tdb.query(sql, params, (err, result) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true, id: result.insertId, message: 'Registro guardado exitosamente.' });
        });
    });

    // ── Actualizar Registro de Unidad en Base ─────────────────────
    router.put('/seguridad/unidades-base/:id', (req, res) => {
        const tdb = getDb(req);
        const id = req.params.id;
        const { fecha, corte, corte_hora, placa_camion, placa_carreta, conductor, zona, estado, observacion } = req.body;
        const pCamion = (placa_camion || '').trim().toUpperCase();
        const pCarreta = (placa_carreta || '').trim().toUpperCase();

        const sets = [];
        const params = [];

        if (fecha !== undefined) { sets.push('fecha = ?'); params.push(fecha); }
        if (corte !== undefined) { sets.push('corte = ?'); params.push(corte); }
        if (corte_hora !== undefined) { sets.push('corte_hora = ?'); params.push(corte_hora); }
        if (placa_camion !== undefined) { sets.push('placa_camion = ?'); params.push(pCamion || null); }
        if (placa_carreta !== undefined) { sets.push('placa_carreta = ?'); params.push(pCarreta || null); }
        if (conductor !== undefined) { sets.push('conductor = ?'); params.push((conductor || '').trim() || null); }
        if (zona !== undefined) { sets.push('zona = ?'); params.push((zona || 'Base').trim()); }
        if (estado !== undefined) { sets.push('estado = ?'); params.push((estado || 'Cargado').trim()); }
        if (observacion !== undefined) { sets.push('observacion = ?'); params.push((observacion || '').trim() || null); }

        if (!sets.length) return res.status(400).json({ error: 'Nada que actualizar' });

        params.push(id);
        const sql = `UPDATE seg_unidades_base SET ${sets.join(', ')} WHERE id = ?`;

        tdb.query(sql, params, (err, result) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!result.affectedRows) return res.status(404).json({ error: 'Registro no encontrado' });
            res.json({ ok: true, message: 'Registro actualizado exitosamente.' });
        });
    });

    // ── Eliminar Registro de Unidad en Base ───────────────────────
    router.delete('/seguridad/unidades-base/:id', (req, res) => {
        const tdb = getDb(req);
        const id = req.params.id;
        tdb.query('DELETE FROM seg_unidades_base WHERE id = ?', [id], (err, result) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!result.affectedRows) return res.status(404).json({ error: 'Registro no encontrado' });
            res.json({ ok: true, message: 'Registro eliminado exitosamente.' });
        });
    });

    // ════════════════════════════════════════════════════════════════
    // ENTREGA DE VEHÍCULOS (FORMATO INVENTARIO FÍSICO ESTADO DE VEHÍCULO)
    // ════════════════════════════════════════════════════════════════

    // ── Plantilla corporativa del inventario de entrega (compartida por empresa) ──
    // Se guarda en configuracion_erp (clave plantilla_inventario_entrega) como JSON [{ id, titulo, items: [texto] }]
    const CLAVE_PLANTILLA_ENTREGA = 'plantilla_inventario_entrega';
    router.get('/flota/entrega-vehiculos/plantilla', (req, res) => {
        getDb(req).query('SELECT valor FROM configuracion_erp WHERE clave = ?', [CLAVE_PLANTILLA_ENTREGA], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            let plantilla = null;
            try { plantilla = rows && rows[0] && rows[0].valor ? JSON.parse(rows[0].valor) : null; } catch (e) { plantilla = null; }
            res.json({ plantilla: Array.isArray(plantilla) && plantilla.length ? plantilla : null });
        });
    });
    router.put('/flota/entrega-vehiculos/plantilla', (req, res) => {
        const lista = req.body && req.body.plantilla;
        // null o vacía = volver a la de fábrica
        if (lista === null || (Array.isArray(lista) && !lista.length)) {
            return getDb(req).query('DELETE FROM configuracion_erp WHERE clave = ?', [CLAVE_PLANTILLA_ENTREGA], (err) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ ok: true, plantilla: null });
            });
        }
        if (!Array.isArray(lista) || lista.length > 60) return res.status(400).json({ error: 'Plantilla inválida' });
        const limpia = lista.map((g, i) => ({
            id: String((g && g.id) || 'cat_' + i).slice(0, 60),
            titulo: String((g && g.titulo) || '').trim().slice(0, 120),
            items: (Array.isArray(g && g.items) ? g.items : []).map(t => String(t || '').trim().slice(0, 160)).filter(Boolean).slice(0, 200),
        })).filter(g => g.titulo);
        if (!limpia.length) return res.status(400).json({ error: 'La plantilla no tiene categorías' });
        getDb(req).query('INSERT INTO configuracion_erp (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [CLAVE_PLANTILLA_ENTREGA, JSON.stringify(limpia)], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function') logAudit((req.user && (req.user.email || req.user.correo)) || (req.body && req.body.usuario) || 'sistema', 'entrega-vehiculos', 'MODIFICÓ', 'plantilla de inventario de entrega');
            res.json({ ok: true, plantilla: limpia });
        });
    });

    // ── GET /seguridad/entrega-vehiculos/stats ────────────────────
    router.get('/seguridad/entrega-vehiculos/stats', (req, res) => {
        const sqlEmpresas = `
            SELECT 
                COALESCE(cliente, 'MARSISA') as empresa,
                SUM(CASE WHEN LOWER(TRIM(motora)) = 'motora' THEN 1 ELSE 0 END) as total_flota
            FROM placas
            WHERE cliente IS NOT NULL AND TRIM(cliente) <> '' AND TRIM(cliente) <> 'NULL'
            GROUP BY COALESCE(cliente, 'MARSISA')
            ORDER BY total_flota DESC
        `;

        getDb(req).query(sqlEmpresas, (errEmp, empRows) => {
            if (errEmp) {
                console.warn('Advertencia stats empresas:', errEmp.message);
                return res.json({ global: { total_flota: 0, total_actas: 0, hoy: 0 }, empresas: [] });
            }

            const sqlEntregas = `
                SELECT 
                    COALESCE(empresa, 'MARSISA') as empresa,
                    COUNT(*) as total_actas,
                    SUM(CASE WHEN fecha = DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR) THEN 1 ELSE 0 END) as hoy,
                    COUNT(DISTINCT placa) as vehiculos_evaluados
                FROM seg_entrega_vehiculos
                GROUP BY COALESCE(empresa, 'MARSISA')
            `;

            getDb(req).query(sqlEntregas, (errEnt, entRows) => {
                const entMap = {};
                if (!errEnt && entRows) {
                    entRows.forEach(r => {
                        const emp = (r.empresa || 'MARSISA').trim().toUpperCase();
                        entMap[emp] = {
                            total_actas: Number(r.total_actas) || 0,
                            hoy: Number(r.hoy) || 0,
                            vehiculos: Number(r.vehiculos_evaluados) || 0
                        };
                    });
                }

                let globalTotalFlota = 0;
                let globalTotalActas = 0;
                let globalHoy = 0;

                const empresasList = (empRows || []).map(e => {
                    const empName = (e.empresa || 'MARSISA').trim().toUpperCase();
                    const eStat = entMap[empName] || { total_actas: 0, hoy: 0, vehiculos: 0 };
                    globalTotalFlota += Number(e.total_flota) || 0;
                    globalTotalActas += eStat.total_actas;
                    globalHoy += eStat.hoy;

                    return {
                        empresa: empName,
                        total_flota: Number(e.total_flota) || 0,
                        total_actas: eStat.total_actas,
                        hoy: eStat.hoy,
                        vehiculos: eStat.vehiculos
                    };
                });

                res.json({
                    ok: true,
                    global: {
                        empresa: 'TODAS',
                        total_flota: globalTotalFlota,
                        total_actas: globalTotalActas,
                        hoy: globalHoy
                    },
                    empresas: empresasList
                });
            });
        });
    });

    // ── POST /seguridad/entrega-vehiculos/pdf ─────────────────────
    // Acta de entrega en PDF de texto real (vectorial) con el Chromium del servidor. El cliente arma el HTML del acta;
    // aquí solo se convierte (sin JavaScript y sin red salvo la fuente), no se guarda nada.
    router.post('/seguridad/entrega-vehiculos/pdf', async (req, res) => {
        const html = typeof req.body?.html === 'string' ? req.body.html : '';
        if (!html.includes('<html')) return res.status(400).json({ error: 'Documento no válido' });
        const titulo = String(req.body?.titulo || 'Inventario físico estado de vehículo').slice(0, 150);
        try {
            const { htmlAPdf } = require('../services/ot_pdf');
            const pdf = await htmlAPdf(html, titulo, false, true);
            res.set('Content-Type', 'application/pdf').send(Buffer.from(pdf));
        } catch (err) {
            console.error('[entrega-vehiculos/pdf]', err.message);
            res.status(500).json({ error: 'No se pudo generar el PDF' });
        }
    });

    // ── Evidencias fotográficas del acta (varias fotos; no entran al PDF) ─────────────
    // Se guardan en seg_entrega_vehiculos.evidencias_json (migración 17) como lista de URLs de S3. Sin la columna, el acta sigue funcionando sin fotos.
    async function hayColumnaEvidencias(tdb) {
        const [r] = await tdb.promise().query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seg_entrega_vehiculos' AND COLUMN_NAME = 'evidencias_json'");
        return Number(r[0] && r[0].n) > 0;
    }
    const leerEvidencias = (txt) => { try { const v = JSON.parse(txt || '[]'); return Array.isArray(v) ? v.filter(u => typeof u === 'string') : []; } catch (e) { return []; } };
    async function evidenciasFirmadas(urls) {
        const { getPresignedUrlEstable } = require('../utils/s3');
        return Promise.all(urls.map(async (u, i) => {
            const key = s3KeyFromUrl(u);
            let url = u;
            if (key) { try { url = await getPresignedUrlEstable(key); } catch (e) { /* queda la URL guardada */ } }
            return { key: u, url, orden: i + 1 };
        }));
    }

    router.post('/seguridad/entrega-vehiculos/:id/evidencias', upload.array('fotos', 30), async (req, res) => {
        try {
            const tdb = getDb(req);
            if (!(await hayColumnaEvidencias(tdb))) return res.status(409).json({ error: 'Las evidencias aún no están habilitadas en la base de datos (falta la migración 17).' });
            const id = String(req.params.id);
            const archivos = (req.files || []).filter(f => /^image\//.test(f.mimetype));
            if (!archivos.length) return res.status(400).json({ error: 'Adjunta al menos una imagen.' });
            const [filas] = await tdb.promise().query('SELECT evidencias_json FROM seg_entrega_vehiculos WHERE id = ?', [id]);
            if (!filas.length) return res.status(404).json({ error: 'Acta no encontrada.' });
            const marca = Date.now();
            const nuevas = await Promise.all(archivos.map((a, i) => {
                const ext = (String(a.originalname || '').split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
                return uploadToS3(a.buffer, `seguridad/entrega-vehiculos/${id}/${marca}_${i + 1}.${ext}`, a.mimetype);
            }));
            const todas = [...leerEvidencias(filas[0].evidencias_json), ...nuevas];
            await tdb.promise().query('UPDATE seg_entrega_vehiculos SET evidencias_json = ? WHERE id = ?', [JSON.stringify(todas), id]);
            if (typeof logAudit === 'function') logAudit((req.user && (req.user.nombre || req.user.correo)) || 'sistema', 'entrega-vehiculos', 'MODIFICÓ', `evidencias del acta ${id}: +${nuevas.length}`);
            res.json({ ok: true, evidencias: await evidenciasFirmadas(todas) });
        } catch (err) {
            console.error('[entrega-vehiculos/evidencias]', err.message);
            res.status(500).json({ error: 'No se pudieron guardar las imágenes.' });
        }
    });

    router.delete('/seguridad/entrega-vehiculos/:id/evidencias', async (req, res) => {
        try {
            const tdb = getDb(req);
            if (!(await hayColumnaEvidencias(tdb))) return res.status(409).json({ error: 'Las evidencias aún no están habilitadas.' });
            const id = String(req.params.id);
            const quitar = String((req.body && req.body.key) || '');
            const [filas] = await tdb.promise().query('SELECT evidencias_json FROM seg_entrega_vehiculos WHERE id = ?', [id]);
            if (!filas.length) return res.status(404).json({ error: 'Acta no encontrada.' });
            const actuales = leerEvidencias(filas[0].evidencias_json);
            if (!actuales.includes(quitar)) return res.status(404).json({ error: 'Esa imagen no pertenece al acta.' });
            const restantes = actuales.filter(u => u !== quitar);
            await tdb.promise().query('UPDATE seg_entrega_vehiculos SET evidencias_json = ? WHERE id = ?', [JSON.stringify(restantes), id]);
            const k = s3KeyFromUrl(quitar);
            if (k) await deleteFromS3(k).catch(() => { });
            if (typeof logAudit === 'function') logAudit((req.user && (req.user.nombre || req.user.correo)) || 'sistema', 'entrega-vehiculos', 'MODIFICÓ', `evidencias del acta ${id}: -1`);
            res.json({ ok: true, evidencias: await evidenciasFirmadas(restantes) });
        } catch (err) {
            console.error('[entrega-vehiculos/evidencias]', err.message);
            res.status(500).json({ error: 'No se pudo quitar la imagen.' });
        }
    });

    // ── GET /seguridad/entrega-vehiculos/historial/:placa — inventarios de una unidad (liviano, para Documentos de flota) ──
    router.get('/seguridad/entrega-vehiculos/historial/:placa', (req, res) => {
        const limpia = String(req.params.placa || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!limpia) return res.json({ ok: true, data: [] });
        getDb(req).query(
            `SELECT id, numero_inventario, placa, fecha, quien_entrega, quien_recibe, kilometraje
             FROM seg_entrega_vehiculos
             WHERE REPLACE(REPLACE(UPPER(placa), '-', ''), ' ', '') = ?
             ORDER BY fecha DESC, id DESC LIMIT 100`,
            [limpia],
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ ok: true, data: rows || [] });
            }
        );
    });

    // ── GET /seguridad/entrega-vehiculos/next-folio ───────────────
    router.get('/seguridad/entrega-vehiculos/next-folio', (req, res) => {
        const year = new Date().getFullYear();
        const prefix = `ENT-${year}-`;
        getDb(req).query(
            // Orden numérico del correlativo (el texto ordenado daría 0009 después de 0010)
            `SELECT id FROM seg_entrega_vehiculos WHERE id LIKE ? ORDER BY CAST(SUBSTRING_INDEX(id, '-', -1) AS UNSIGNED) DESC LIMIT 1`,
            [prefix + '%'],
            (err, rows) => {
                let nextNum = 1;
                if (!err && rows && rows.length) {
                    const lastNum = parseInt(String(rows[0].id).split('-').pop(), 10);
                    if (!isNaN(lastNum)) nextNum = lastNum + 1;
                }
                const folio = prefix + String(nextNum).padStart(4, '0');
                res.json({ ok: true, folio: folio, nextNum: nextNum });
            }
        );
    });

    // ── GET /seguridad/entrega-vehiculos/placa-detalle/:placa ────
    router.get('/seguridad/entrega-vehiculos/placa-detalle/:placa', (req, res) => {
        const p = (req.params.placa || '').trim().toUpperCase();
        if (!p) return res.json({ ok: false, msg: 'Placa inválida' });

        const sql = `
            SELECT 
                p.placa, p.cliente, p.marca, p.modelo_uts, p.tipo, p.sub_tipo, p.color, 
                p.nro_motor, p.nro_vin, p.configuracion, p.combustible, p.wialon_name
            FROM placas p 
            WHERE p.placa = ? OR REPLACE(p.placa, '-', '') = ? LIMIT 1
        `;
        const cleanP = p.replace(/[^A-Z0-9]/g, '');
        getDb(req).query(sql, [p, cleanP], (err, rows) => {
            if (err) {
                console.error('Error placa-detalle:', err.message);
                return res.status(500).json({ error: err.message });
            }
            if (!rows || !rows.length) return res.json({ ok: false, msg: 'Placa no encontrada' });
            const d = rows[0];
            const wName = (d.wialon_name || '').trim();

            // 1. Intentar obtener el Odómetro más reciente de GPS Wialon (km_snapshots)
            const sqlGps = `
                SELECT km_gps, horas_motor 
                FROM km_snapshots 
                WHERE (REPLACE(placa, '-', '') = ? OR placa = ? OR placa = ?) AND km_gps > 0
                ORDER BY fecha DESC, id DESC 
                LIMIT 1
            `;
            getDb(req).query(sqlGps, [cleanP, p, wName], (errGps, gpsRows) => {
                let km = 0;
                if (!errGps && gpsRows && gpsRows.length && gpsRows[0].km_gps > 0) {
                    km = Math.round(gpsRows[0].km_gps);
                }

                // 2. Si no hay snapshot GPS, buscar en seg_unidades_registros o entregas previas
                if (!km) {
                    getDb(req).query(
                        `SELECT retorno_km, km_inicial FROM seg_unidades_registros WHERE placa_camion = ? ORDER BY id DESC LIMIT 1`,
                        [p],
                        (errKm, kmRows) => {
                            if (!errKm && kmRows && kmRows.length) {
                                km = kmRows[0].retorno_km || kmRows[0].km_inicial || 0;
                            }
                            if (!km) {
                                getDb(req).query(
                                    `SELECT kilometraje FROM seg_entrega_vehiculos WHERE placa = ? AND kilometraje > 0 ORDER BY id DESC LIMIT 1`,
                                    [p],
                                    (errEnt, entRows) => {
                                        if (!errEnt && entRows && entRows.length) {
                                            km = entRows[0].kilometraje || 0;
                                        }
                                        return res.json({
                                            ok: true,
                                            data: {
                                                placa: d.placa,
                                                cliente: d.cliente,
                                                marca: d.marca || '',
                                                modelo: d.modelo_uts || '',
                                                tipo: d.sub_tipo || d.tipo || 'TRACTO',
                                                color: d.color || '',
                                                numero_motor: d.nro_motor || '',
                                                numero_serie: d.nro_vin || '',
                                                configuracion: (d.configuracion || '').toUpperCase().trim(),
                                                kilometraje: km
                                            }
                                        });
                                    }
                                );
                            } else {
                                return res.json({
                                    ok: true,
                                    data: {
                                        placa: d.placa,
                                        cliente: d.cliente,
                                        marca: d.marca || '',
                                        modelo: d.modelo_uts || '',
                                        tipo: d.sub_tipo || d.tipo || 'TRACTO',
                                        color: d.color || '',
                                        numero_motor: d.nro_motor || '',
                                        numero_serie: d.nro_vin || '',
                                        configuracion: (d.configuracion || '').toUpperCase().trim(),
                                        kilometraje: km
                                    }
                                });
                            }
                        }
                    );
                } else {
                    return res.json({
                        ok: true,
                        data: {
                            placa: d.placa,
                            cliente: d.cliente,
                            marca: d.marca || '',
                            modelo: d.modelo_uts || '',
                            tipo: d.sub_tipo || d.tipo || 'TRACTO',
                            color: d.color || '',
                            numero_motor: d.nro_motor || '',
                            numero_serie: d.nro_vin || '',
                            configuracion: (d.configuracion || '').toUpperCase().trim(),
                            kilometraje: km
                        }
                    });
                }
            });
        });
    });


    // ── GET /seguridad/entrega-vehiculos ──────────────────────────
    router.get('/seguridad/entrega-vehiculos', (req, res) => {
        let sql = `
            SELECT e.*, p.configuracion AS placa_configuracion 
            FROM seg_entrega_vehiculos e
            LEFT JOIN placas p ON p.placa = e.placa OR REPLACE(p.placa, '-', '') = REPLACE(e.placa, '-', '')
        `;
        const wheres = [];
        const params = [];

        if (req.query.empresa && req.query.empresa !== 'TODAS') {
            wheres.push('e.empresa = ?');
            params.push(req.query.empresa);
        }
        if (req.query.placa) {
            wheres.push('e.placa LIKE ?');
            params.push(`%${req.query.placa.trim()}%`);
        }
        if (req.query.fecha) {
            wheres.push('e.fecha = ?');
            params.push(req.query.fecha);
        }

        if (wheres.length) {
            sql += ' WHERE ' + wheres.join(' AND ');
        }
        sql += ' ORDER BY e.fecha DESC, e.creado_en DESC LIMIT 300';

        getDb(req).query(sql, params, (err, rows) => {
            if (err) {
                console.warn('Advertencia GET /seguridad/entrega-vehiculos:', err.message);
                return res.json({ ok: true, data: [] });
            }
            const out = (rows || []).map(r => {
                r.estilo_carroceria = r.carroceria || 'furgon';
                if (!r.configuracion && r.placa_configuracion) {
                    r.configuracion = r.placa_configuracion;
                }
                return r;
            });
            res.json({ ok: true, data: out });
        });
    });

    // ── GET /seguridad/entrega-vehiculos/:id ──────────────────────
    router.get('/seguridad/entrega-vehiculos/:id', (req, res) => {
        const sql = `
            SELECT e.*, p.configuracion AS placa_configuracion 
            FROM seg_entrega_vehiculos e
            LEFT JOIN placas p ON p.placa = e.placa OR REPLACE(p.placa, '-', '') = REPLACE(e.placa, '-', '')
            WHERE e.id = ? LIMIT 1
        `;
        getDb(req).query(sql, [req.params.id], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!rows.length) return res.status(404).json({ error: 'Registro no encontrado' });
            const r = rows[0];
            r.estilo_carroceria = r.carroceria || 'furgon';
            if (!r.configuracion && r.placa_configuracion) {
                r.configuracion = r.placa_configuracion;
            }
            (async () => {
                try { r.evidencias = await evidenciasFirmadas(leerEvidencias(r.evidencias_json)); } catch (e) { r.evidencias = []; }
                delete r.evidencias_json;
                res.json({ ok: true, data: r });
            })();
        });
    });

    // ── POST /seguridad/entrega-vehiculos ─────────────────────────
    router.post('/seguridad/entrega-vehiculos', (req, res) => {
        const {
            numero_inventario, fecha, motivo, quien_entrega, quien_recibe,
            clase, marca, tipo, modelo, placa, color, cilindros, numero_motor, numero_serie, kilometraje,
            configuracion, estilo_cabina, estilo_carroceria,
            llantas_del_der_marca, llantas_del_izq_marca, llantas_tra_der_marca, llantas_tra_izq_marca, llantas_repuesto_marca, llantas_ref_json,
            inventario_partes_json, observaciones, croquis_danos_json,
            firma_entrega, firma_recibe, doc_entrega, doc_recibe,
            empresa
        } = req.body;

        if (!placa || !quien_entrega || !quien_recibe) {
            return res.status(400).json({ error: 'Placa, Quien Entrega y Quien Recibe son obligatorios.' });
        }

        const year = new Date().getFullYear();
        const prefix = `ENT-${year}-`;
        getDb(req).query(
            `SELECT id FROM seg_entrega_vehiculos WHERE id LIKE ? ORDER BY CAST(SUBSTRING_INDEX(id, '-', -1) AS UNSIGNED) DESC LIMIT 1`,
            [prefix + '%'],
            (errSeq, seqRows) => {
                let nextNum = 1;
                if (!errSeq && seqRows && seqRows.length) {
                    const lastId = seqRows[0].id;
                    const parts = lastId.split('-');
                    const lastNum = parseInt(parts[parts.length - 1], 10);
                    if (!isNaN(lastNum)) nextNum = lastNum + 1;
                }
                const regId = prefix + String(nextNum).padStart(4, '0');

                const usuarioCreacion = (req.user && req.user.nombre) || (req.user && req.user.email) || 'Seguridad';
                const fInventarioPartes = typeof inventario_partes_json === 'string' ? inventario_partes_json : JSON.stringify(inventario_partes_json || {});
                const fLlantasRef = typeof llantas_ref_json === 'string' ? llantas_ref_json : JSON.stringify(llantas_ref_json || {});
                const fCroquis = typeof croquis_danos_json === 'string' ? croquis_danos_json : JSON.stringify(croquis_danos_json || []);

                const sqlInsert = `
                    INSERT INTO seg_entrega_vehiculos (
                        id, numero_inventario, fecha, motivo, quien_entrega, quien_recibe,
                        clase, marca, tipo, modelo, placa, color, cilindros, numero_motor, numero_serie, kilometraje,
                        configuracion, estilo_cabina, carroceria,
                        llantas_del_der_marca, llantas_del_izq_marca, llantas_tra_der_marca, llantas_tra_izq_marca, llantas_repuesto_marca, llantas_ref_json,
                        inventario_partes_json, observaciones, croquis_danos_json,
                        firma_entrega, firma_recibe, doc_entrega, doc_recibe,
                        empresa, creado_por
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `;

                const values = [
                    regId,
                    regId,
                    fecha || hoyLima(),
                    motivo || 'ENTREGA DE UNIDAD',
                    String(quien_entrega).trim().toUpperCase(),
                    String(quien_recibe).trim().toUpperCase(),
                    clase || null,
                    marca || null,
                    tipo || null,
                    modelo || null,
                    String(placa).trim().toUpperCase(),
                    color || null,
                    cilindros || null,
                    numero_motor || null,
                    numero_serie || null,
                    parseFloat(kilometraje) || 0,
                    configuracion ? String(configuracion).trim().toUpperCase() : null,
                    estilo_cabina ? String(estilo_cabina).trim() : null,
                    estilo_carroceria ? String(estilo_carroceria).trim().toLowerCase() : 'furgon',
                    llantas_del_der_marca || null,
                    llantas_del_izq_marca || null,
                    llantas_tra_der_marca || null,
                    llantas_tra_izq_marca || null,
                    llantas_repuesto_marca || null,
                    fLlantasRef,
                    fInventarioPartes,
                    observaciones || null,
                    fCroquis,
                    firma_entrega || null,
                    firma_recibe || null,
                    doc_entrega || null,
                    doc_recibe || null,
                    (empresa || 'MARSISA').toUpperCase().trim(),
                    usuarioCreacion
                ];

                getDb(req).query(sqlInsert, values, (errInsert) => {
                    if (errInsert) return res.status(500).json({ error: errInsert.message });
                    if (typeof logAudit === 'function') logAudit(usuarioCreacion, 'seguridad', 'CREÓ', 'Checklist Entrega de Vehículo ' + regId);
                    res.json({ ok: true, id: regId, message: 'Checklist de Entrega guardado exitosamente.' });
                });
            }
        );
    });

    // ── PUT /seguridad/entrega-vehiculos/:id ─────────────────────
    router.put('/seguridad/entrega-vehiculos/:id', (req, res) => {
        const id = req.params.id;
        const {
            fecha, quien_recibe, clase, marca, tipo, modelo, color, numero_motor, numero_serie,
            kilometraje, configuracion, estilo_cabina, estilo_carroceria, inventario_partes_json, observaciones, firma_entrega, firma_recibe, empresa
        } = req.body;

        const fInventarioPartes = typeof inventario_partes_json === 'string' ? inventario_partes_json : JSON.stringify(inventario_partes_json || {});
        const usuarioEdicion = (req.user && req.user.nombre) || (req.user && req.user.email) || 'Seguridad';

        const sqlUpdate = `
            UPDATE seg_entrega_vehiculos SET
                fecha = ?,
                quien_recibe = ?,
                clase = ?,
                marca = ?,
                tipo = ?,
                modelo = ?,
                color = ?,
                numero_motor = ?,
                numero_serie = ?,
                kilometraje = ?,
                configuracion = COALESCE(?, configuracion),
                estilo_cabina = COALESCE(?, estilo_cabina),
                carroceria = COALESCE(?, carroceria),
                inventario_partes_json = ?,
                observaciones = ?,
                firma_entrega = CASE WHEN ? THEN ? ELSE firma_entrega END,
                firma_recibe = CASE WHEN ? THEN ? ELSE firma_recibe END,
                empresa = COALESCE(?, empresa)
            WHERE id = ?
        `;

        const values = [
            fecha || hoyLima(),
            String(quien_recibe || '').trim().toUpperCase(),
            clase || null,
            marca || null,
            tipo || null,
            modelo || null,
            color || null,
            numero_motor || null,
            numero_serie || null,
            parseFloat(kilometraje) || 0,
            configuracion ? String(configuracion).trim().toUpperCase() : null,
            estilo_cabina ? String(estilo_cabina).trim() : null,
            estilo_carroceria ? String(estilo_carroceria).trim().toLowerCase() : null,
            fInventarioPartes,
            observaciones || null,
            'firma_entrega' in req.body ? 1 : 0,
            firma_entrega || null,
            'firma_recibe' in req.body ? 1 : 0,
            firma_recibe || null,
            empresa || null,
            id
        ];

        getDb(req).query(sqlUpdate, values, (err, result) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!result.affectedRows) return res.status(404).json({ error: 'Registro no encontrado' });
            if (typeof logAudit === 'function') logAudit(usuarioEdicion, 'seguridad', 'MODIFICÓ', 'Checklist Entrega ' + id);
            res.json({ ok: true, message: 'Acta de entrega actualizada exitosamente.' });
        });
    });

    // ── DELETE /seguridad/entrega-vehiculos/:id ───────────────────
    router.delete('/seguridad/entrega-vehiculos/:id', (req, res) => {
        const id = req.params.id;
        getDb(req).query('DELETE FROM seg_entrega_vehiculos WHERE id = ?', [id], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true, message: 'Registro eliminado exitosamente.' });
        });
    });

    return router;
};

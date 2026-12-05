const express = require('express');
const { tipoCambioSunat } = require('../services/tipo_cambio');
const { fechaVencimiento, normalizarCondicion } = require('../services/condicion_oc');
const { resolverReencaucheDeRecepcion, prepararAnulacion, bloquearLlantasParaOrden, aviso: avisoReenc } = require('../services/neumaticos_retorno');
const { crearLlantasDeRecepcion, borrarLlantasDeRecepcion, corregirLlantasPorInventario } = require('../services/neumaticos_codigo');
const router = express.Router();

// Nombre de las llantas: "Llanta <marca> <medida> <modelo>" (p. ej. "Llanta MICHELIN 295/80R22.5 XMULTI").
// Sin medida ni modelo no hay nombre de llanta y queda la regla general.
// Los demás artículos siguen la regla general (artículo, código, compatibles, marca).
const esFamiliaLlanta = f => String(f || '').trim().toUpperCase() === 'NEUMATICOS';
const nombreLlanta = ({ marca, modelo, medida }) => {
    const medMod = [medida, modelo].map(v => String(v || '').trim()).filter(Boolean).join(' ');
    if (!medMod) return '';
    const mar = String(marca || '').trim();
    return ['Llanta', mar, medMod].filter(Boolean).join(' ');
};
    // Compra o artículo en dólares sin tipo de cambio: se toma el de la SUNAT del día (nunca 1)
    const tcSunatSiFalta = async (req, res, next) => {
        try {
            const b = req.body || {};
            if (String(b.moneda || '').toUpperCase() === 'USD' && !(parseFloat(b.tipo_cambio) > 0)) {
                b.tipo_cambio = (await tipoCambioSunat()).venta;
            }
            next();
        } catch (e) {
            res.status(503).json({ error: 'Falta el tipo de cambio y no se pudo consultar la SUNAT: ' + e.message });
        }
    };
const { createApprovalToken } = require('../services/ocApprovalService');
const { sendApprovalWhatsapp, sendTreasuryNotificationWhatsapp, sendDecisionConfirmationWhatsapp } = require('../services/whatsappService');
const eventosNotif = require('../services/notificaciones_eventos');
const { hoyLima } = require('../services/horaLima');

async function despacharAprobacionWhatsAppAlmacen(req, tdb, entradaId, bodyData) {
    try {
        const promiseDb = typeof tdb.promise === 'function' ? tdb.promise() : tdb;
        const tenantSlug = req.tenantSlug || (req.headers.host ? req.headers.host.split('.')[0] : null);

        // 1. Obtener datos de la empresa y receptor
        let empresaNombre = req.tenantInfo?.nombre_empresa || (tenantSlug ? tenantSlug.toUpperCase() : 'Azkell ERP');
        let targetPhone = bodyData.aprobador_telefono || null;
        let approverName = bodyData.aprobador_nombre || null;

        try {
            const [cfgRows] = await promiseDb.query(
                "SELECT clave, valor FROM configuracion_erp WHERE clave IN ('empresa_nombre', 'gerencia_whatsapp', 'aprobador_whatsapp', 'gerencia_nombre')"
            );
            (cfgRows || []).forEach(r => {
                if (r.clave === 'empresa_nombre' && r.valor) empresaNombre = r.valor;
                if (!targetPhone && (r.clave === 'gerencia_whatsapp' || r.clave === 'aprobador_whatsapp') && r.valor) targetPhone = r.valor;
                if (!approverName && r.clave === 'gerencia_nombre' && r.valor) approverName = r.valor;
            });
        } catch(e) {}

        if (!approverName) {
            approverName = bodyData.autoriza || 'Gerencia General';
        }

        if (!targetPhone) {
            targetPhone = process.env.GERENCIA_WHATSAPP || process.env.OWNER_WHATSAPP;
        }

        // Aviso por la regla "Aprobación de orden de compra" (correo y otros destinatarios de la pantalla de Notificaciones).
        // Al número del aprobador no se le repite: ese ya recibe abajo el WhatsApp con el enlace para aprobar.
        try {
            const [ocs] = await promiseDb.query('SELECT id, proveedor_nombre, moneda, total_pen, tipo_cambio, motivo_entrada, creado_por FROM entradas_inv WHERE id = ? LIMIT 1', [entradaId]);
            const o = ocs && ocs[0];
            if (o) {
                eventosNotif.notificar(tdb, 'oc_aprobacion', {
                    ...eventosNotif.avisoOrdenCompra({ id: o.id, proveedor: o.proveedor_nombre, moneda: o.moneda, totalPen: o.total_pen, tipoCambio: o.tipo_cambio, motivo: o.motivo_entrada, solicitante: o.creado_por, empresa: empresaNombre }),
                    excluir: [targetPhone],
                }, { dedupeMin: 30 });
            }
        } catch (e) { console.warn('[Notificaciones] oc_aprobacion:', e.message); }

        if (!targetPhone) {
            console.warn(`[WhatsApp OC] No hay teléfono de gerencia configurado para el tenant: ${tenantSlug || 'default'}`);
            return;
        }

        // 2. Calcular Monto Total exacto de los ítems o base de datos
        const itemsList = Array.isArray(bodyData.items) ? bodyData.items : [];
        let total = 0;
        if (itemsList.length > 0) {
            total = itemsList.reduce((acc, it) => {
                const cant = parseFloat(it.cantidad != null ? it.cantidad : (it.cant != null ? it.cant : 1));
                const pu = parseFloat(it.costo_unitario != null ? it.costo_unitario : (it.pu != null ? it.pu : 0));
                const imp = it.importe != null ? parseFloat(it.importe) : (it.total != null ? parseFloat(it.total) : (cant * pu));
                return acc + (isNaN(imp) ? 0 : imp);
            }, 0);
        }

        if (!total || total === 0) {
            total = parseFloat(bodyData.total_pen || bodyData.total || bodyData.monto_total || 0);
        }

        if (!total || total === 0) {
            try {
                const [entRows] = await promiseDb.query("SELECT total_pen, moneda, url_cotizacion FROM entradas_inv WHERE id = ? LIMIT 1", [entradaId]);
                if (entRows && entRows.length > 0) {
                    if (parseFloat(entRows[0].total_pen) > 0) total = parseFloat(entRows[0].total_pen);
                    if (!bodyData.url_cotizacion && entRows[0].url_cotizacion) bodyData.url_cotizacion = entRows[0].url_cotizacion;
                }
            } catch(e) {}
        }

        const moneda = bodyData.moneda || 'PEN';
        const proveedor = bodyData.proveedor_nombre || 'Proveedor General';
        const ruc = bodyData.proveedor_ruc || null;
        const motivo = bodyData.motivo_entrada || bodyData.observaciones || 'Solicitud de Compra / Entrada';
        const sustentoUrl = bodyData.url_cotizacion || bodyData.url_voucher || null;
        const solicitante = bodyData.solicitante || bodyData.creado_por || req.usuario?.nombre || 'Almacén / Taller';

        await promiseDb.query(
            `INSERT INTO ordenes_compra (codigo, proveedor_nombre, proveedor_ruc, monto_total, moneda, motivo_solicitud, sustento_cotizacion_url, solicitado_por, estado, condicion_pago, dias_credito)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDIENTE_APROBACION', ?, ?)
             ON DUPLICATE KEY UPDATE 
                condicion_pago = VALUES(condicion_pago),
                dias_credito = VALUES(dias_credito),
                proveedor_nombre = VALUES(proveedor_nombre),
                monto_total = VALUES(monto_total),
                moneda = VALUES(moneda),
                motivo_solicitud = VALUES(motivo_solicitud),
                sustento_cotizacion_url = VALUES(sustento_cotizacion_url),
                solicitado_por = VALUES(solicitado_por)`,
            [entradaId, proveedor, ruc, total, moneda, motivo, sustentoUrl, solicitante, normalizarCondicion(bodyData).condicion_pago, normalizarCondicion(bodyData).dias_credito]
        );

        // Obtener ID numérico de ordenes_compra
        const [ocRows] = await promiseDb.query("SELECT id FROM ordenes_compra WHERE codigo = ? LIMIT 1", [entradaId]);
        if (!ocRows || !ocRows.length) return;
        const ocId = ocRows[0].id;

        // Sincronizar items en ordenes_compra_items
        if (itemsList.length > 0) {
            await promiseDb.query("DELETE FROM ordenes_compra_items WHERE orden_compra_id = ?", [ocId]);
            for (const it of itemsList) {
                const cant = parseFloat(it.cantidad || it.cant || 1);
                const pu = parseFloat(it.costo_unitario || it.pu || 0);
                const sub = parseFloat(it.importe || it.total || (cant * pu));
                await promiseDb.query(
                    `INSERT INTO ordenes_compra_items (orden_compra_id, descripcion, cantidad, unidad_medida, precio_unitario, subtotal)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [ocId, it.descripcion || 'Item', cant, it.unidad_medida || it.um || 'UND', pu, sub]
                );
            }
        }

        // 3. Generar token criptográfico de aprobación de 24h
        const origin = req.headers.origin || `${req.protocol}://${req.get('host')}`;
        const tokenData = await createApprovalToken(promiseDb, {
            ocId,
            approverPhone: targetPhone,
            approverName: approverName,
            baseUrl: origin
        });

        // 4. Enviar WhatsApp a través de Evolution API
        const waResult = await sendApprovalWhatsapp({
            phone: targetPhone,
            ocCode: entradaId,
            supplier: proveedor,
            total: total,
            currency: moneda,
            approvalUrl: tokenData.approvalUrl,
            solicitadoPor: solicitante,
            motivo: motivo,
            tenantSlug: tenantSlug,
            empresaNombre: empresaNombre
        });

        console.log(`[WhatsApp OC] Despachado a ${targetPhone} para orden ${entradaId}:`, waResult?.success ? 'OK' : waResult?.error);

    } catch (err) {
        console.error('[WhatsApp OC] Error despachando aprobación:', err.message);
    }
}

/** Una entrega solo se puede revertir durante las primeras 24 horas desde que se registró (después, lo corrige Sistemas) */
const HORAS_PARA_REVERTIR_RECEPCION = 24;

/** Administrador de la empresa o Fundador: misma regla que el resto del servidor */
function esAdminDeSesion(req) {
    const u = (req && req.user) || {};
    if (String(u.rol || '') === 'Fundador') return true;
    try {
        const p = typeof u.permisos === 'string' ? JSON.parse(u.permisos || '{}') : (u.permisos || {});
        return p.admin === true;
    } catch (e) { return false; }
}

/**
 * Cuánto se recibió de cada línea de una orden. Lo recibido se cuenta por artículo (o por descripción) y se reparte entre las
 * líneas de ese artículo en orden: a cada una hasta lo que pidió; lo que sobre queda en la última. Así dos líneas del mismo artículo
 * (p. ej. 2 + 2 unidades) no muestran las 4 recibidas en cada una.
 */
function repartirRecibidoPorLinea(items, historial) {
    const clave = it => String(it.inventario_id || it.descripcion || '');
    const totales = new Map();
    const ultima = new Map();
    items.forEach((it, i) => {
        const k = clave(it);
        if (!totales.has(k)) {
            totales.set(k, (historial || [])
                .filter(h => (h.inventario_id && h.inventario_id === it.inventario_id) || (h.descripcion && h.descripcion === it.descripcion))
                .reduce((acc, h) => acc + (parseFloat(h.cantidad_recibida) || 0), 0));
        }
        ultima.set(k, i);
    });
    const resto = new Map(totales);
    return items.map((it, i) => {
        const k = clave(it);
        const pedida = parseFloat(it.cantidad || 0);
        const disponible = resto.get(k) || 0;
        const asignado = i === ultima.get(k) ? disponible : Math.min(pedida, disponible);
        resto.set(k, disponible - asignado);
        return asignado;
    });
}

/** Una línea de servicio (SERV-…) no se recepciona: no entra al almacén y se asigna en la orden de trabajo. */
const esLineaServicio = (inventarioId) => /^SERV/i.test(String(inventarioId || ''));
/** Una orden de servicio tampoco se recepciona, tenga o no líneas de artículos. La única excepción es la de reencauche, que recibe llantas. */
const esOrdenServicio = (tipoOrden) => /servicio/i.test(String(tipoOrden || ''));

/** El sustento de una recepción: una URL (recepciones antiguas) o una lista JSON de URLs (varias fotos o documentos) */
function urlsDeSustento(valor) {
    if (!valor) return [];
    const t = String(valor).trim();
    if (t.startsWith('[')) {
        try { const a = JSON.parse(t); return Array.isArray(a) ? a.filter(u => typeof u === 'string' && u) : []; } catch (e) { return []; }
    }
    return [t];
}

module.exports = (db, _multerInv, logAudit, _generarCodigoAlmacen) => {
    const { audit: auditar, actorFrom: actorDe, diff } = require('../services/auditoria');
const { asignarServicioAOT } = require('../services/ot_servicios');
const lotesInv = require('../services/almacen_lotes');
const asigLlantas = require('../services/neumaticos_asignacion');
const detraccionOc = require('../services/detraccion');
const retencionOc = require('../services/retencion');
const promesa = (d) => (typeof d.promise === 'function' ? d.promise() : d);

    function getDb(req) {
        return (req && req.db) ? req.db : db;
    }

    // ── Middleware de Auditoría Automática para Almacén ────────────────
    router.use((req, res, next) => {
        if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(req.method)) {
            const originalJson = res.json.bind(res);
            res.json = function (data) {
                if (data && (data.ok === true || data.data === 'Éxito' || data.success || data.id || res.statusCode < 400)) {
                    if (typeof logAudit === 'function') {
                        const accion = req.method === 'POST' ? 'CREÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'MODIFICÓ';
                        let sub = req.path.replace(/^\//, '').split('/')[0] || 'General';
                        sub = sub.toUpperCase();
                        let desc = `Operación de ${accion.toLowerCase()} en Almacén (${req.path})`;
                        if (req.body) {
                            if (req.body.descripcion) desc = `${accion} item/artículo: ${req.body.descripcion}`;
                            else if (req.body.id || req.params.id) desc = `${accion} registro ${req.body.id || req.params.id} en ${sub}`;
                            else if (req.body.razon_social) desc = `${accion} proveedor ${req.body.razon_social}`;
                            else if (req.body.categoria) desc = `${accion} categoría ${req.body.categoria}`;
                        }
                        logAudit(req, 'ALMACEN', sub, accion, desc);
                    }
                }
                return originalJson(data);
            };
        }
        next();
    });

    // ── Equivalencias de artículos por proveedor (filas de cotización vinculadas al generar o editar una orden) ──
    // Se guardan solo si la orden se guardó bien; no cambian la respuesta ni la frenan.
    router.use((req, res, next) => {
        if (!['POST', 'PUT'].includes(req.method) || !/^\/entradas(\/[^/]+)?$/.test(req.path) || req.path === '/entradas/leer-cotizacion') return next();
        const lista = req.body && Array.isArray(req.body.equivalencias) ? req.body.equivalencias : null;
        if (!lista || !lista.length || !req.body.proveedor_id) return next();
        const original = res.json.bind(res);
        res.json = function (data) {
            if (res.statusCode < 400 && data && data.ok) {
                const usuario = (req.user && (req.user.nombre || req.user.correo)) || req.body.creado_por || null;
                require('../services/articulos_equivalencias').guardar(getDb(req), req.body.proveedor_id, lista, usuario);
            }
            return original(data);
        };
        next();
    });

    // ── Helper: sumar total_pen de detalle (convierte USD con tipo_cambio) ───
    function _calcularTotalPen(detalles, tc, monedaCabecera) {
        const tcNum = parseFloat(tc) || 1;
        const cabIsUSD = String(monedaCabecera || '').toUpperCase() === 'USD';
        return (detalles || []).reduce((acc, d) => {
            const cant = parseFloat(d.cantidad) || 0;
            const cu = parseFloat(d.costo_unitario) || 0;
            const imp = (d.importe !== undefined && d.importe !== null && d.importe !== '') ? parseFloat(d.importe) : (cant * cu);
            const val = isNaN(imp) ? (cant * cu) : imp;
            const isUSD = (d.moneda === 'USD' || cabIsUSD);
            return acc + (isUSD ? val * tcNum : val);
        }, 0);
    }

    // ── Reset de Recepciones de Prueba (Iniciar de 0) ───
    router.post('/reset-recepciones', (req, res) => {
        getDb(req).query('DELETE FROM detalle_recepciones_oc', () => {
            getDb(req).query('DELETE FROM recepciones_oc', () => {
                getDb(req).query("UPDATE entradas_inv SET estado = 'Registrado' WHERE estado IS NULL OR estado != 'Anulado'", () => {
                    res.json({ ok: true, message: 'Recepciones reiniciadas a 0 y OCs en estado Registrado' });
                });
            });
        });
    });

    // ============================================================
    // ALMACÉN — Configuración
    // ============================================================
    router.get('/configuracion', (req, res) => {
        getDb(req).query('SELECT clave, valor FROM configuracion_almacen', (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const obj = {};
            rows.forEach(r => { obj[r.clave] = r.valor; });
            res.json(obj);
        });
    });
    router.put('/configuracion', (req, res) => {
        const entries = Object.entries(req.body);
        if (!entries.length) { if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } return res.json({ ok: true }); }
        const vals = entries.map(([k, v]) => [k, String(v)]);
        getDb(req).query('INSERT INTO configuracion_almacen (clave,valor) VALUES ? ON DUPLICATE KEY UPDATE valor=VALUES(valor)',
            [vals], (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            });
    });

    // ============================================================
    // ALMACÉN — Proveedores
    // ============================================================
    router.get('/proveedores', (req, res) => {
        const q = `
        -- p.*: incluye la condición ante la SUNAT (buen contribuyente, agentes) cuando ya existe la migración 63
        SELECT p.*,
               GROUP_CONCAT(DISTINCT m.marca ORDER BY m.marca SEPARATOR ', ') AS marcas,
               (
                   SELECT JSON_ARRAYAGG(
                       JSON_OBJECT(
                           'id', c.id,
                           'banco', c.banco,
                           'moneda', COALESCE(c.moneda, 'SOLES'),
                           'tipo_cuenta', c.tipo_cuenta,
                           'numero_cuenta', c.numero_cuenta,
                           'cci', c.cci,
                           'detraccion', c.detraccion,
                           'principal', c.principal,
                           'estado', c.estado
                       )
                   )
                   FROM proveedor_cuentas_bancarias c
                   WHERE c.proveedor_id = p.id
               ) AS cuentas_json,
               (
                   SELECT JSON_ARRAYAGG(JSON_OBJECT('id', k.id, 'nombre', k.nombre, 'cargo', k.cargo, 'telefono', k.telefono, 'email', k.email, 'principal', k.principal))
                   FROM proveedor_contactos k
                   WHERE k.proveedor_id = p.id AND k.estado = 1
               ) AS contactos_json
        FROM proveedores_inv p
        LEFT JOIN proveedor_marcas_inv m ON m.proveedor_id = p.id
        GROUP BY p.id
        ORDER BY p.nombre
    `;
        asegurarCci(getDb(req), () => getDb(req).query(q, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const procesados = rows.map(r => {
                let cuentas = [];
                try {
                    cuentas = typeof r.cuentas_json === 'string' ? JSON.parse(r.cuentas_json) : (r.cuentas_json || []);
                } catch (e) { cuentas = []; }
                r.cuentas = cuentas;
                delete r.cuentas_json;
                let contactos = [];
                try { contactos = typeof r.contactos_json === 'string' ? JSON.parse(r.contactos_json) : (r.contactos_json || []); } catch (e) { contactos = []; }
                r.contactos = contactos.sort((a, b) => (b.principal || 0) - (a.principal || 0) || String(a.nombre).localeCompare(String(b.nombre)));
                delete r.contactos_json;
                return r;
            });
            // Solo la orden de compra lo pide (con_personal=1): ahí el personal de la empresa también es a quien se le puede pagar.
            // Pantalla de Proveedores: solo proveedores.
            if (req.query.con_personal !== '1') return res.json(procesados);
            const db = getDb(req);
            db.query("SELECT numero_documento, tipo_documento, CONCAT(apellidos, ' ', nombres) AS nombre, telefono, email FROM rrhh_personal WHERE estado = 'ACTIVO' ORDER BY apellidos, nombres", (eP, personal) => {
                const docs = new Set(procesados.map(p => String(p.numero_documento || '').trim()));
                (eP ? [] : personal).filter(x => !docs.has(String(x.numero_documento).trim())).forEach(x => procesados.push({
                    id: 'PER-' + x.numero_documento, nombre: String(x.nombre).trim(), razon_social: null, tipo_documento: x.tipo_documento || 'DNI', numero_documento: x.numero_documento,
                    telefono: x.telefono, email: x.email, direccion: null, estado: 'Activo', observaciones: 'Personal de la empresa', marcas: null, cuentas: [], contactos: [], es_personal: true,
                }));
                sumarCuentasPersonales(db, procesados, (ee, lista) => res.json(ee ? procesados : lista));
            });
        }));
    });

    // Cuentas de las personas (persona_cuentas_bancarias, por documento) que no están ya en las del proveedor
    const sumarCuentasPersonales = (db, provs, cb) => {
        const docs = [...new Set(provs.map(p => String(p.numero_documento || '').trim()).filter(Boolean))];
        if (!docs.length) return cb(null, provs);
        db.query('SELECT id, documento, banco, tipo_cuenta, moneda, numero_cuenta, cci, principal, estado FROM persona_cuentas_bancarias WHERE estado = 1 AND documento IN (?) ORDER BY principal DESC, id', [docs], (err, filas) => {
            if (err) return cb(err);
            provs.forEach(p => {
                const propias = p.cuentas || [];
                const ya = new Set(propias.map(c => String(c.numero_cuenta || '').trim()));
                (filas || []).filter(f => f.documento === String(p.numero_documento || '').trim() && !ya.has(String(f.numero_cuenta || '').trim()))
                    .forEach(f => propias.push({ id: 'p' + f.id, banco: f.banco, moneda: f.moneda || 'SOLES', tipo_cuenta: f.tipo_cuenta, numero_cuenta: f.numero_cuenta, cci: f.cci, detraccion: 0, principal: propias.length ? 0 : f.principal, estado: 1 }));
                p.cuentas = propias;
            });
            cb(null, provs);
        });
    };

    router.get('/proveedores/:id/cuentas', (req, res) => {
        const db = getDb(req);
        if (String(req.params.id).startsWith('PER-')) {
            const p = { numero_documento: String(req.params.id).slice(4), cuentas: [] };
            return sumarCuentasPersonales(db, [p], (e) => res.json(e ? [] : p.cuentas));
        }
        db.query('SELECT * FROM proveedor_cuentas_bancarias WHERE proveedor_id = ? ORDER BY id ASC', [req.params.id], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            db.query('SELECT numero_documento FROM proveedores_inv WHERE id = ?', [req.params.id], (e2, pr) => {
                if (e2 || !pr || !pr.length) return res.json(rows || []);
                const p = { numero_documento: pr[0].numero_documento, cuentas: rows || [] };
                sumarCuentasPersonales(db, [p], (e3) => res.json(e3 ? (rows || []) : p.cuentas));
            });
        });
    });

    // La CCI es columna nueva: se agrega la primera vez que se guarda (si ya existe, no pasa nada)
    // Una sola vez por base: si la columna ya existe, el ALTER falla y no pasa nada
    const cciListo = new WeakSet();
    const asegurarCci = (db, cb) => {
        if (cciListo.has(db)) return cb();
        db.query('ALTER TABLE proveedor_cuentas_bancarias ADD COLUMN cci VARCHAR(40) DEFAULT NULL', () => {
            // Yape y Plin son tipos de cuenta de BCP y BBVA: la columna acepta también esos valores
            db.query("ALTER TABLE proveedor_cuentas_bancarias MODIFY COLUMN tipo_cuenta ENUM('CUENTA CORRIENTE','CUENTA DE AHORROS','CUENTA REMUNERADA','YAPE','PLIN') NOT NULL", () => {
                cciListo.add(db); cb();
            });
        });
    };
    // Filas de cuentas tal como se guardan: sin banco o sin número no se guardan
    // La cuenta principal se conserva al guardar (esta pantalla borra y vuelve a insertar las cuentas): queda una sola principal,
    // y si ninguna venía marcada, la primera activa.
    const filasCuentas = (proveedorId, cuentas) => {
        const filas = cuentas.map(c => [
            proveedorId,
            c.banco || '',
            c.moneda || 'SOLES',
            c.tipo_cuenta || 'CUENTA CORRIENTE',
            c.numero_cuenta || '',
            c.cci || null,
            c.detraccion ? 1 : 0,
            c.estado !== false && c.estado !== 0 ? 1 : 0,
            c.principal === true || c.principal === 1 || c.principal === '1' ? 1 : 0
        ]).filter(c => c[1] && c[4]);
        const activas = filas.filter(c => c[7] === 1);
        const elegida = activas.find(c => c[8] === 1) || activas[0];
        filas.forEach(c => { c[8] = c === elegida ? 1 : 0; });
        return filas;
    };
    const INSERT_CUENTAS = 'INSERT INTO proveedor_cuentas_bancarias (proveedor_id,banco,moneda,tipo_cuenta,numero_cuenta,cci,detraccion,estado,principal) VALUES ?';

    // Contactos (asesores) del proveedor: sin nombre no se guardan; siempre hay uno principal si hay alguno
    const filasContactos = (proveedorId, contactos) => {
        const f = contactos.map(c => [proveedorId, String(c.nombre || '').trim(), c.cargo || null, c.telefono || null, c.email || null, c.principal ? 1 : 0]).filter(c => c[1]);
        if (f.length && !f.some(c => c[5])) f[0][5] = 1;
        let hay = false; f.forEach(c => { if (c[5] && hay) c[5] = 0; if (c[5]) hay = true; });
        return f;
    };
    const guardarContactos = (db, proveedorId, contactos, cb) => {
        if (!Array.isArray(contactos)) return cb();
        db.query('DELETE FROM proveedor_contactos WHERE proveedor_id=?', [proveedorId], (e1) => {
            if (e1) return cb(e1);
            const f = filasContactos(proveedorId, contactos);
            if (!f.length) return cb();
            db.query('INSERT INTO proveedor_contactos (proveedor_id,nombre,cargo,telefono,email,principal) VALUES ?', [f], cb);
        });
    };
    // Ningún documento (RUC/DNI) se repite
    const documentoRepetido = (db, numero, idPropio, cb) => {
        const n = String(numero || '').replace(/\s+/g, '');
        if (!n) return cb(null, null);
        db.query("SELECT id, nombre FROM proveedores_inv WHERE REPLACE(numero_documento,' ','')=? AND id<>? LIMIT 1", [n, idPropio || ''], (e, r) => cb(e, r && r[0]));
    };

    router.post('/proveedores', (req, res) => {
        const { nombre, razon_social, tipo_documento, numero_documento, telefono, email, direccion, estado, observaciones, marcas, cuentas, contactos } = req.body;
        documentoRepetido(getDb(req), numero_documento, null, (eDup, dup) => {
        if (eDup) return res.status(500).json({ error: eDup.message });
        if (dup) return res.status(409).json({ error: `Ya existe un proveedor con ese documento: ${dup.nombre} (${dup.id})` });
        _generarCodigoAlmacen('PROV', null, (err, id) => {
            if (err) return res.status(500).json({ error: err.message });
            getDb(req).query('INSERT INTO proveedores_inv (id,nombre,razon_social,tipo_documento,numero_documento,telefono,email,direccion,estado,observaciones) VALUES (?,?,?,?,?,?,?,?,?,?)',
                [id, nombre, razon_social || null, tipo_documento || 'RUC', numero_documento || null, telefono || null, email || null, direccion || null, estado || 'Activo', observaciones || null],
                (err2) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    retencionOc.guardarCondicionProveedor(promesa(getDb(req)), id, req.body);
                    const finalizar = () => {
                        if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                        res.json({ ok: true, id });
                    };
                    if (marcas && marcas.length) {
                        const mVals = marcas.map(m => [id, m]);
                        getDb(req).query('INSERT INTO proveedor_marcas_inv (proveedor_id,marca) VALUES ?', [mVals], () => { });
                    }
                    const cVals = Array.isArray(cuentas) ? filasCuentas(id, cuentas) : [];
                    const conContactos = () => guardarContactos(getDb(req), id, contactos, (errC) => errC ? res.status(500).json({ error: errC.message }) : finalizar());
                    if (!cVals.length) return conContactos();
                    asegurarCci(getDb(req), () => {
                        getDb(req).query(INSERT_CUENTAS, [cVals], (err3) => {
                            if (err3) return res.status(500).json({ error: err3.message });
                            conContactos();
                        });
                    });
                });
        });
        });
    });

    router.put('/proveedores/:id', (req, res) => {
        const { id } = req.params;
        const { nombre, razon_social, tipo_documento, numero_documento, telefono, email, direccion, estado, observaciones, marcas, cuentas, contactos } = req.body;
        documentoRepetido(getDb(req), numero_documento, id, (eDup, dup) => {
        if (eDup) return res.status(500).json({ error: eDup.message });
        if (dup) return res.status(409).json({ error: `Ya existe un proveedor con ese documento: ${dup.nombre} (${dup.id})` });
        getDb(req).query('UPDATE proveedores_inv SET nombre=?,razon_social=?,tipo_documento=?,numero_documento=?,telefono=?,email=?,direccion=?,estado=?,observaciones=? WHERE id=?',
            [nombre, razon_social || null, tipo_documento || 'RUC', numero_documento || null, telefono || null, email || null, direccion || null, estado || 'Activo', observaciones || null, id],
            (err) => {
                if (err) return res.status(500).json({ error: err.message });
                retencionOc.guardarCondicionProveedor(promesa(getDb(req)), id, req.body);
                const finalizar = () => {
                    if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                    res.json({ ok: true });
                };
                // Marcas y cuentas solo se reemplazan si vienen en la petición: si no vienen, se conservan
                const cambiarCuentas = () => {
                    const alFinal = () => guardarContactos(getDb(req), id, contactos, (errC) => errC ? res.status(500).json({ error: errC.message }) : finalizar());
                    if (!Array.isArray(cuentas)) return alFinal();
                    asegurarCci(getDb(req), () => {
                        getDb(req).query('DELETE FROM proveedor_cuentas_bancarias WHERE proveedor_id=?', [id], (errDel) => {
                            if (errDel) return res.status(500).json({ error: errDel.message });
                            const cVals = filasCuentas(id, cuentas);
                            if (!cVals.length) return alFinal();
                            getDb(req).query(INSERT_CUENTAS, [cVals], (errIns) => {
                                if (errIns) return res.status(500).json({ error: errIns.message });
                                alFinal();
                            });
                        });
                    });
                };
                if (!Array.isArray(marcas)) return cambiarCuentas();
                getDb(req).query('DELETE FROM proveedor_marcas_inv WHERE proveedor_id=?', [id], () => {
                    if (marcas.length) {
                        const mVals = marcas.map(m => [id, m]);
                        getDb(req).query('INSERT INTO proveedor_marcas_inv (proveedor_id,marca) VALUES ?', [mVals], () => cambiarCuentas());
                    } else cambiarCuentas();
                });
            });
        });
    });

    router.delete('/proveedores/:id', (req, res) => {
        getDb(req).query('DELETE FROM proveedor_contactos WHERE proveedor_id=?', [req.params.id], () => {
        getDb(req).query('DELETE FROM proveedor_cuentas_bancarias WHERE proveedor_id=?', [req.params.id], () => {
            getDb(req).query('DELETE FROM proveedor_marcas_inv WHERE proveedor_id=?', [req.params.id], () => {
                getDb(req).query('DELETE FROM proveedores_inv WHERE id=?', [req.params.id], (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
                });
            });
        });
        });
    });


    router.post('/importarProveedoresMasivo', async (req, res) => {
        const lista = req.body.proveedores || [];
        if (!lista.length) return res.status(400).json({ error: 'Sin datos' });

        // Helper promisificado
        const dbq = (sql, params) => new Promise((resolve, reject) =>
            getDb(req).query(sql, params || [], (err, rows) => err ? reject(err) : resolve(rows))
        );

        try {
            // 1. Buscar todos los existentes por nombre en una sola query
            const nombres = lista.filter(p => p.nombre).map(p => p.nombre);
            if (!nombres.length) return res.json({ insertados: 0, actualizados: 0, errores: lista.length });

            const existentes = await dbq('SELECT id, nombre FROM proveedores_inv WHERE nombre IN (?)', [nombres]);
            const existMap = {};
            existentes.forEach(r => { existMap[r.nombre] = r.id; });

            // 2. Separar nuevos vs a actualizar
            const nuevos = lista.filter(p => p.nombre && !existMap[p.nombre]);
            const actualizar = lista.filter(p => p.nombre && existMap[p.nombre]);

            // 3. Obtener próximo número de secuencia una sola vez
            let startNum = 1;
            if (nuevos.length) {
                const maxRow = await dbq("SELECT MAX(id) AS max_id FROM proveedores_inv WHERE id LIKE 'PROV-%'");
                if (maxRow[0] && maxRow[0].max_id) {
                    const parts = maxRow[0].max_id.split('-');
                    const last = parseInt(parts[parts.length - 1], 10);
                    if (!isNaN(last)) startNum = last + 1;
                }
            }

            const mkMarcas = p => p.marcas
                ? (typeof p.marcas === 'string' ? p.marcas.split(',').map(m => m.trim()).filter(Boolean) : (p.marcas || []))
                : [];

            let insertados = 0, actualizados = 0, errores = 0;

            // 4. INSERT nuevos en paralelo (IDs pre-asignados, sin race condition)
            await Promise.all(nuevos.map((p, i) => {
                const id = 'PROV-' + String(startNum + i).padStart(4, '0');
                const marcasArr = mkMarcas(p);
                return dbq(
                    'INSERT INTO proveedores_inv (id,nombre,razon_social,tipo_documento,numero_documento,telefono,email,direccion,estado,observaciones) VALUES (?,?,?,?,?,?,?,?,?,?)',
                    [id, p.nombre, p.razon_social || null, p.tipo_documento || 'RUC', p.numero_documento || null,
                        p.telefono || null, p.email || null, p.direccion || null, p.estado || 'Activo', p.observaciones || null]
                ).then(() => {
                    insertados++;
                    if (marcasArr.length) return dbq('INSERT INTO proveedor_marcas_inv (proveedor_id,marca) VALUES ?', [marcasArr.map(m => [id, m])]);
                }).catch(() => { errores++; });
            }));

            // 5. UPDATE existentes en paralelo + refresh marcas
            await Promise.all(actualizar.map(p => {
                const id = existMap[p.nombre];
                const marcasArr = mkMarcas(p);
                return dbq(
                    'UPDATE proveedores_inv SET razon_social=?,tipo_documento=?,numero_documento=?,telefono=?,email=?,direccion=?,estado=?,observaciones=? WHERE id=?',
                    [p.razon_social || null, p.tipo_documento || 'RUC', p.numero_documento || null,
                    p.telefono || null, p.email || null, p.direccion || null, p.estado || 'Activo', p.observaciones || null, id]
                ).then(() => {
                    actualizados++;
                    return dbq('DELETE FROM proveedor_marcas_inv WHERE proveedor_id=?', [id]).then(() => {
                        if (marcasArr.length) return dbq('INSERT INTO proveedor_marcas_inv (proveedor_id,marca) VALUES ?', [marcasArr.map(m => [id, m])]);
                    });
                }).catch(() => { errores++; });
            }));

            res.json({ insertados, actualizados, errores });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    router.post('/proveedores/bulk-delete', (req, res) => {
        const { ids } = req.body;
        if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'Sin IDs' });
        const placeholders = ids.map(() => '?').join(',');
        getDb(req).query('DELETE FROM proveedores_inv WHERE id IN (' + placeholders + ')', ids, (err, result) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, eliminados: result.affectedRows });
        });
    });

    // ============================================================
    // ALMACÉN — Inventario (Catálogo)
    // ============================================================
    const _stockSQL = require('../services/almacen_stock').STOCK_SQL;

    // Un artículo sin existencias no puede salir: el stock nunca debe quedar negativo.
    // Revisa lo pedido contra el stock actual (mismo cálculo del inventario). Al editar una salida ya despachada,
    // sus propias cantidades se devuelven antes de comparar. cb(err, faltan[]): faltan = líneas de aviso, vacío si todo alcanza.
    // ¿Falta recepcionar alguna orden de compra de estos artículos? (así el almacén sabe qué ingresar para tener stock)
    function ocsPorRecibir(tdb, faltan, listo) {
        tdb.query(`SELECT de.inventario_id, e.id AS oc, e.estado, SUM(de.cantidad) AS pedida,
                          (SELECT COALESCE(SUM(dr.cantidad_recibida), 0) FROM detalle_recepciones_oc dr JOIN recepciones_oc r ON r.id = dr.recepcion_id
                            WHERE r.oc_id = e.id AND dr.inventario_id = de.inventario_id) AS recibida
                   FROM detalle_entradas_inv de JOIN entradas_inv e ON e.id = de.entrada_id
                   WHERE de.inventario_id IN (?) AND e.tipo_orden = 'Orden de compra'
                     AND (e.estado IS NULL OR (LOWER(e.estado) NOT LIKE '%anul%' AND LOWER(e.estado) NOT LIKE '%rechaz%'))
                   GROUP BY de.inventario_id, e.id, e.estado`, [faltan.map(f => f.id)], (e3, ocRows) => {
            (ocRows || []).forEach(o => {
                const porRecibir = (Number(o.pedida) || 0) - (Number(o.recibida) || 0);
                const f = faltan.find(x => String(x.id) === String(o.inventario_id));
                if (f && porRecibir > 0) f.ocs.push({ oc: o.oc, estado: o.estado, por_recibir: porRecibir });
            });
            listo();
        });
    }
    function respuestaSinStock(faltan) {
        const lineas = faltan.map(f => {
            const base = `"${f.descripcion}" (${f.id}): pedido ${f.pedido}, disponible ${f.disponible}`;
            return f.ocs.length ? `${base}. Falta recepcionar: ${f.ocs.map(o => `${o.oc} (${o.por_recibir})`).join(', ')}` : base;
        });
        return { error: 'No hay stock suficiente en almacén para esta salida:\n• ' + lineas.join('\n• '), sin_stock: faltan };
    }
    function validarStockSalida(tdb, items, excluirSalidaId, cb) {
        const lista = (Array.isArray(items) ? items : []).filter(d => d && (d.inventario_id || d.descripcion));
        const sinId = lista.filter(d => !d.inventario_id).map(d => d.descripcion);
        const resolver = (next) => {
            if (!sinId.length) return next({});
            tdb.query('SELECT id, descripcion FROM inventario WHERE descripcion IN (?) AND activo = 1', [sinId], (e, rows) => {
                const m = {};
                (rows || []).forEach(r => { m[r.descripcion] = r.id; });
                next(m);
            });
        };
        resolver(mapa => {
            const pedido = new Map();
            lista.forEach(d => {
                const id = d.inventario_id || mapa[d.descripcion];
                if (!id) return;
                pedido.set(String(id), (pedido.get(String(id)) || 0) + (parseFloat(d.cantidad) || 0));
            });
            if (!pedido.size) return cb(null, []);
            const sql = _stockSQL.replace(/WHERE i\.activo=1\s*ORDER BY i\.id\s*$/, 'WHERE i.activo=1 AND i.id IN (?) ORDER BY i.id');
            tdb.query(sql, [[...pedido.keys()]], (err, rows) => {
                if (err) return cb(err);
                const devueltas = (next) => {
                    if (!excluirSalidaId) return next(new Map());
                    tdb.query(`SELECT ds.inventario_id, SUM(ds.cantidad) AS c FROM detalle_salidas_inv ds JOIN salidas_inv s ON s.id = ds.salida_id
                               WHERE ds.salida_id = ? AND s.estado = 'Despachado' GROUP BY ds.inventario_id`, [excluirSalidaId],
                        (e2, r2) => next(new Map((r2 || []).map(x => [String(x.inventario_id), Number(x.c) || 0]))));
                };
                devueltas(propias => {
                    const faltan = [];
                    (rows || []).forEach(r => {
                        const pide = pedido.get(String(r.id)) || 0;
                        const disp = (Number(r.stock_actual) || 0) + (propias.get(String(r.id)) || 0);
                        if (pide > disp) faltan.push({ id: r.id, descripcion: r.descripcion || r.id, pedido: pide, disponible: disp <= 0 ? 0 : disp, ocs: [] });
                    });
                    if (!faltan.length) return cb(null, faltan);
                    ocsPorRecibir(tdb, faltan, () => cb(null, faltan));
                });
            });
        });
    }

    // Quiebre de stock: cuando un despacho deja un artículo en su stock mínimo o debajo, se abre una O/C en BORRADOR.
    // No notifica ni aprueba nada, y no abre otra si ya hay una O/C abierta para el mismo artículo.
    function abrirOcPorQuiebre(tdbQ, inventarioIds) {
        const ids = [...new Set((inventarioIds || []).filter(Boolean))];
        if (!ids.length) return;
        // Mismo cálculo de stock que el inventario; se filtra por id dentro de la consulta (envolverla daría columnas repetidas)
        const sqlStockIds = _stockSQL.replace(/WHERE i\.activo=1\s*ORDER BY i\.id\s*$/, 'WHERE i.activo=1 AND i.id IN (?) ORDER BY i.id');
        tdbQ.query(sqlStockIds, [ids], (err, todos) => {
            const rows = (todos || []).filter(x => Number(x.stock_min) > 0 && Number(x.stock_actual) <= Number(x.stock_min));
            if (err || !rows.length) return;
            rows.forEach(it => {
                tdbQ.query(`SELECT 1 FROM ordenes_compra_items oi JOIN ordenes_compra oc ON oc.id = oi.orden_compra_id
                           WHERE oi.descripcion = ? AND oc.estado IN ('BORRADOR','PENDIENTE_APROBACION','APROBADA') LIMIT 1`, [it.descripcion], (e2, abiertas) => {
                    if (e2 || (abiertas && abiertas.length)) return;
                    const meta = Number(it.stock_max) > 0 ? Number(it.stock_max) : Number(it.stock_min);
                    const cantidad = Math.max(meta - Number(it.stock_actual), 1);
                    const costo = Number(it.costo_referencial) || 0;
                    const total = +(cantidad * costo).toFixed(2);
                    const codigo = `OCQ-${it.id}-${Date.now()}`;
                    tdbQ.query(`INSERT INTO ordenes_compra (codigo, proveedor_nombre, proveedor_ruc, monto_total, moneda, motivo_solicitud, solicitado_por, estado)
                               VALUES (?, 'Por definir', NULL, ?, ?, ?, 'Sistema (stock mínimo)', 'BORRADOR')`,
                        [codigo, total, it.moneda || 'PEN', `Quiebre de stock: ${it.descripcion} (stock ${it.stock_actual}, mínimo ${it.stock_min})`], (e3, r) => {
                            if (e3 || !r) return;
                            tdbQ.query(`INSERT INTO ordenes_compra_items (orden_compra_id, descripcion, cantidad, unidad_medida, precio_unitario, subtotal)
                                       VALUES (?, ?, ?, ?, ?, ?)`, [r.insertId, it.descripcion, cantidad, it.unidad || 'UND', costo, total]);
                        });
                });
            });
        });
    }
    function abrirOcPorQuiebreSalida(tdbQ, salidaId) {
        tdbQ.query('SELECT inventario_id FROM detalle_salidas_inv WHERE salida_id = ?', [salidaId], (err, rows) => {
            if (err || !rows) return;
            abrirOcPorQuiebre(tdbQ, rows.map(r => r.inventario_id));
        });
    }

    router.get('/notificaciones/resumen', (req, res) => {
        const targetDb = getDb(req);
        const qInspVencidas = `
        SELECT COUNT(*) AS cnt FROM inspecciones
        WHERE estado IS NULL OR estado != 'Eliminada'
        AND fecha_ingreso IS NOT NULL
        AND DATE_ADD(
            CASE
                WHEN fecha_ingreso REGEXP '^[0-9]{2}/[0-9]{2}/[0-9]{4}$'
                    THEN STR_TO_DATE(fecha_ingreso, '%d/%m/%Y')
                WHEN fecha_ingreso REGEXP '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
                    THEN DATE(fecha_ingreso)
                ELSE NULL
            END,
            INTERVAL COALESCE(dias_propuestos, 30) DAY
        ) < DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR)
    `;
        const qFleetrunVenc = `
        SELECT COUNT(*) AS cnt FROM (
            SELECT f.placa, f.tipo_mp
            FROM fleetrun f
            INNER JOIN (
                SELECT placa, tipo_mp, MAX(fecha) AS max_fecha
                FROM fleetrun GROUP BY placa, tipo_mp
            ) lf ON f.placa = lf.placa AND f.tipo_mp = lf.tipo_mp AND f.fecha = lf.max_fecha
            WHERE f.km_proximo > 0 AND f.km_actual >= f.km_proximo
            GROUP BY f.placa, f.tipo_mp
        ) t
    `;
        const qStockCrit = `
        SELECT COUNT(*) AS cnt FROM inventario
        WHERE activo = 1 AND stock_min > 0
        AND stock_actual <= stock_min
    `;
        const runQ = (sql) => new Promise((resolve) => {
            targetDb.query(sql, (err, rows) => {
                resolve(err ? 0 : (rows[0] && rows[0].cnt != null ? parseInt(rows[0].cnt) : 0));
            });
        });
        Promise.all([runQ(qInspVencidas), runQ(qFleetrunVenc), runQ(qStockCrit)])
            .then(([inspVenc, fleetVenc, stockCrit]) => {
                res.json([
                    { id: 'insp-vencidas', tipo: 'danger', icono: 'bi-shield-x', titulo: 'Inspecciones Vencidas', count: inspVenc, modulo: 'mantenimiento/inspecciones' },
                    { id: 'fleet-vencidos', tipo: 'warning', icono: 'bi-speedometer2', titulo: 'MP Fleetrun Vencidos', count: fleetVenc, modulo: 'mantenimiento/fleetrun' },
                    { id: 'stock-critico', tipo: 'info', icono: 'bi-exclamation-triangle', titulo: 'Stock Crítico', count: stockCrit, modulo: 'almacen/inventario' }
                ]);
            });
    });

    router.get('/inventario', (req, res) => {
        const targetDb = getDb(req);
        targetDb.query(_stockSQL, async (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const { s3KeyFromUrl } = require('../utils/s3');
            const fotos = require('../services/fotos_cache');
            const llaves = [];
            // Las fotos se sirven desde el propio servidor (guardadas en disco, reducidas y con caché de un año): carga inmediata
            const signedRows = rows.map((row) => {
                if (row.imagen_url) {
                    const key = s3KeyFromUrl(row.imagen_url);
                    if (key) { llaves.push(key); row.imagen_url = fotos.urlFoto(key); }
                }
                return row;
            });
            res.json(signedRows);
            fotos.precalentar(llaves).catch(() => {});
        });
    });

    // ─── Marcas de placas para multi-select inventario ───────────────
    router.get('/marcas-placas', (req, res) => {
        const targetDb = req.db || db;
        targetDb.query(`SELECT DISTINCT marca FROM placas WHERE marca IS NOT NULL AND marca <> '' ORDER BY marca`, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json((rows || []).map(r => r.marca));
        });
    });

    router.post('/inventario', tcSunatSiFalta, (req, res) => {
        const { articulo, codigo_articulo, descripcion, familia, almacen, unidad, moneda, costo_referencial,
            tipo_cambio, cantidad_inicial,
            proveedor_id, marca, observaciones,
            codigo_item, marca_unidad, sistema, sub_sistema, tipo, sub_tipo,
            ubicacion, anaquel, stock_min, stock_max, estado_art, codigo_barras } = req.body;

        const costoRef = parseFloat(costo_referencial) || 0;
        const tc = parseFloat(tipo_cambio) || null;
        const monedaVal = moneda || 'PEN';
        const costoSoles = (monedaVal === 'USD' && tc) ? costoRef * tc : costoRef;
        const cantInicial = parseFloat(cantidad_inicial) || 0;
        const stockReg = cantInicial > 0 ? cantInicial : 0;
        const fechaReg = cantInicial > 0 ? hoyLima() : null;

        // Generar descripcion concatenada desde los campos individuales
        let marcasArr = [];
        try { marcasArr = JSON.parse(marca_unidad || '[]'); } catch (e) { marcasArr = marca_unidad ? [marca_unidad] : []; }
        let descGenerada = (articulo || '').trim();
        if (codigo_articulo) descGenerada += ' ' + String(codigo_articulo).trim();
        if (marcasArr.length) descGenerada += ' - ' + marcasArr.join(', ');
        if (marca) descGenerada += ' / ' + String(marca).trim();
        // Llantas: marca + modelo + medida (si no hay medida ni modelo, queda la regla general)
        const nombreLl = esFamiliaLlanta(familia) ? nombreLlanta({ marca, modelo: req.body.modelo, medida: req.body.medida }) : '';
        if (nombreLl) descGenerada = nombreLl;
        const descFinal = descGenerada || descripcion || 'Sin nombre';

        const isServ = (tipo === 'Servicio' || tipo === 'SERV' || /^(servicio|mantenimiento|reparacion|alquiler|flete|torno|taxi|mano de obra|lavado|planchado|pintura|diagnostico|auxilio|grua)/i.test((articulo || '').trim()) || /^(servicio|mantenimiento|reparacion|alquiler|flete|torno|taxi|mano de obra|lavado|planchado|pintura|diagnostico|auxilio|grua)/i.test((descripcion || '').trim()));
        const tipoFinal = (tipo || (isServ ? 'Servicio' : null));
        const unidadFinal = (unidad || (isServ ? 'Servicio' : null));
        const prefix = (tipoFinal === 'Servicio' || tipoFinal === 'SERV' || isServ) ? 'SERV' : 'INV';

        _generarCodigoAlmacen(prefix, null, (err, id) => {
            if (err) return res.status(500).json({ error: err.message });
            getDb(req).query(`INSERT INTO inventario
            (id,descripcion,articulo,codigo_articulo,familia,almacen,unidad,moneda,costo_referencial,costo_soles,tipo_cambio,
             proveedor_id,marca,observaciones,
             codigo_item,marca_unidad,sistema,sub_sistema,tipo,sub_tipo,
             ubicacion,anaquel,stock_min,stock_max,estado_art,codigo_barras,
             stock_regularizado,fecha_regularizacion)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [id, descFinal, articulo || null, codigo_articulo || null, familia || null, almacen || null, unidadFinal, monedaVal,
                    costoRef, costoSoles, tc,
                    proveedor_id || null, marca || null, observaciones || null,
                    codigo_item || null, marca_unidad || null, sistema || null, sub_sistema || null,
                    tipoFinal, sub_tipo || null, ubicacion || null,
                    (anaquel != null && String(anaquel).trim() !== '') ? String(anaquel).trim() : null, parseFloat(stock_min) || 0, parseFloat(stock_max) || 0,
                    estado_art || 'Activo', codigo_barras || null,
                    stockReg, fechaReg],
                (err2) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, id });
                });
        });
    });

    // ¿La base ya tiene la columna vida_inicial? (migración 13): sin ella, el artículo se guarda como antes
    const tieneVidaInicial = (tdb) => new Promise(resolve => tdb.query(
        "SHOW COLUMNS FROM neumaticos_articulo LIKE 'vida_inicial'", (err, rows) => resolve(!err && !!rows && rows.length > 0)));

    // Llantas que almacén puede despachar de un artículo (con código de fuego, en un almacén de uso y sin asignar). sin_codigo: las que aún no tienen código.
    router.get('/llantas-disponibles/:inventario_id', async (req, res) => {
        try {
            const r = await asigLlantas.candidatasDeArticulo(promesa(getDb(req)), req.params.inventario_id);
            res.json({ ok: true, ...r });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Lectura de los datos de la llanta de un artículo (para el formulario de inventario)
    router.get('/neumaticos-articulo/:id', (req, res) => {
        getDb(req).query('SELECT * FROM neumaticos_articulo WHERE inventario_id = ?', [String(req.params.id || '')], (err, rows) => {
            if (err) return res.status(500).json({ ok: false, error: err.message });
            const f = rows && rows[0];
            res.json({
                ok: true,
                data: f ? { medida: f.medida, modelo: f.modelo, cocada_inicial: f.cocada_inicial, vida_inicial: f.vida_inicial || 'R0' } : null,
            });
        });
    });

    // Datos del artículo "Llanta" (familia NEUMATICOS): medida, modelo, cocada inicial y vida al comprar (R0 nueva, R1 a R3 ya
    // reencauchada). Los usa la recepción para crear la llanta: una reencauchada entra al almacén Reencauche con su vida.
    router.put('/neumaticos-articulo/:id', async (req, res) => {
        try {
            const inventarioId = String(req.params.id || '').trim();
            const b = req.body || {};
            const medida = String(b.medida || '').trim() || null;
            const modelo = String(b.modelo || '').trim() || null;
            const cocada = (b.cocada_inicial === '' || b.cocada_inicial == null) ? null : Number(b.cocada_inicial);
            if (cocada !== null && (!Number.isFinite(cocada) || cocada < 0)) {
                return res.status(400).json({ ok: false, error: 'La cocada inicial debe ser un número positivo' });
            }
            // Con medida, la cocada inicial es obligatoria: es el remanente con el que nace cada llanta recibida
            if (medida && !(cocada > 0)) {
                return res.status(400).json({ ok: false, error: 'La cocada inicial (mm) es obligatoria cuando la llanta tiene medida' });
            }
            const vida = b.vida_inicial == null || b.vida_inicial === '' ? 'R0' : String(b.vida_inicial).trim().toUpperCase();
            if (!['R0', 'R1', 'R2', 'R3'].includes(vida)) {
                return res.status(400).json({ ok: false, error: 'La vida al comprar debe ser R0, R1, R2 o R3' });
            }
            const tdb = getDb(req);
            const conVida = await tieneVidaInicial(tdb);
            await new Promise((resolve, reject) => tdb.query(
                conVida
                    ? `INSERT INTO neumaticos_articulo (inventario_id, medida, modelo, cocada_inicial, vida_inicial)
                       VALUES (?, ?, ?, ?, ?)
                       ON DUPLICATE KEY UPDATE medida = VALUES(medida), modelo = VALUES(modelo), cocada_inicial = VALUES(cocada_inicial), vida_inicial = VALUES(vida_inicial)`
                    : `INSERT INTO neumaticos_articulo (inventario_id, medida, modelo, cocada_inicial)
                       VALUES (?, ?, ?, ?)
                       ON DUPLICATE KEY UPDATE medida = VALUES(medida), modelo = VALUES(modelo), cocada_inicial = VALUES(cocada_inicial)`,
                conVida ? [inventarioId, medida, modelo, cocada, vida] : [inventarioId, medida, modelo, cocada],
                (err, r) => (err ? reject(err) : resolve(r))));
            res.json({ ok: true, inventario_id: inventarioId, medida, modelo, cocada_inicial: cocada, vida_inicial: conVida ? vida : 'R0' });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.put('/inventario/:id', tcSunatSiFalta, (req, res) => {
        const { articulo, codigo_articulo, descripcion, familia, almacen, unidad, moneda, costo_referencial,
            tipo_cambio,
            proveedor_id, marca, observaciones, activo,
            codigo_item, marca_unidad, sistema, sub_sistema, tipo, sub_tipo,
            ubicacion, anaquel, stock_min, stock_max, estado_art, codigo_barras } = req.body;

        const costoRef = parseFloat(costo_referencial) || 0;
        const tc = parseFloat(tipo_cambio) || null;
        const monedaVal = moneda || 'PEN';
        const costoSoles = (monedaVal === 'USD' && tc) ? costoRef * tc : costoRef;

        let marcasArr = [];
        try { marcasArr = JSON.parse(marca_unidad || '[]'); } catch (e) { marcasArr = marca_unidad ? [marca_unidad] : []; }
        let descGenerada = (articulo || '').trim();
        if (codigo_articulo) descGenerada += ' ' + String(codigo_articulo).trim();
        if (marcasArr.length) descGenerada += ' - ' + marcasArr.join(', ');
        if (marca) descGenerada += ' / ' + String(marca).trim();
        // Llantas: marca + modelo + medida (si no hay medida ni modelo, queda la regla general)
        const nombreLl = esFamiliaLlanta(familia) ? nombreLlanta({ marca, modelo: req.body.modelo, medida: req.body.medida }) : '';
        if (nombreLl) descGenerada = nombreLl;
        const descFinal = descGenerada || descripcion || 'Sin nombre';

        const oldId = req.params.id;
        const wantsServ = (tipo === 'Servicio' || tipo === 'SERV' || /^(servicio|mantenimiento|reparacion|alquiler|flete|torno|taxi|mano de obra|lavado|planchado|pintura|diagnostico|auxilio|grua)/i.test((articulo || '').trim()) || /^(servicio|mantenimiento|reparacion|alquiler|flete|torno|taxi|mano de obra|lavado|planchado|pintura|diagnostico|auxilio|grua)/i.test((descripcion || '').trim()));
        const isInvPrefix = oldId.startsWith('INV-');
        const isServPrefix = oldId.startsWith('SERV-');

        const needsPrefixChange = (isInvPrefix && wantsServ) || (isServPrefix && tipo && tipo !== 'Servicio' && tipo !== 'SERV' && !wantsServ);
        const targetPrefix = wantsServ ? 'SERV' : 'INV';
        const targetTipo = wantsServ ? 'Servicio' : (tipo || null);
        const targetUnidad = wantsServ ? (unidad || 'Servicio') : (unidad || null);

        const doUpdate = (newId) => {
            getDb(req).query(`UPDATE inventario SET
            id=?,descripcion=?,articulo=?,codigo_articulo=?,familia=?,almacen=?,unidad=?,moneda=?,costo_referencial=?,costo_soles=?,tipo_cambio=?,
            proveedor_id=?,marca=?,observaciones=?,activo=?,
            codigo_item=?,marca_unidad=?,sistema=?,sub_sistema=?,tipo=?,sub_tipo=?,ubicacion=?,
            anaquel=?,stock_min=?,stock_max=?,estado_art=?,codigo_barras=?
            WHERE id=?`,
                [newId, descFinal, articulo || null, codigo_articulo || null, familia || null, almacen || null, targetUnidad, monedaVal,
                    costoRef, costoSoles, tc,
                    proveedor_id || null, marca || null, observaciones || null,
                    activo != null ? activo : 1,
                    codigo_item || null, marca_unidad || null, sistema || null, sub_sistema || null,
                    targetTipo, sub_tipo || null, ubicacion || null,
                    (anaquel != null && String(anaquel).trim() !== '') ? String(anaquel).trim() : null, parseFloat(stock_min) || 0, parseFloat(stock_max) || 0,
                    estado_art || 'Activo', codigo_barras || null, oldId],
                (err) => {
                    if (err) { console.error('[PUT inventario]', err.message); return res.status(500).json({ error: err.message }); }
                    if (newId !== oldId) {
                        getDb(req).query('UPDATE detalle_entradas_inv SET inventario_id = ? WHERE inventario_id = ?', [newId, oldId]);
                        getDb(req).query('UPDATE detalle_salidas_inv SET inventario_id = ? WHERE inventario_id = ?', [newId, oldId]);
                        getDb(req).query('UPDATE detalle_recepciones_oc SET inventario_id = ? WHERE inventario_id = ?', [newId, oldId], () => {});
                    }
                    if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                    // Si el artículo ya no es neumático, sus llantas dadas de alta por recepción se corrigen también
                    const dbLlantas = getDb(req);
                    corregirLlantasPorInventario(dbLlantas.promise ? dbLlantas.promise() : dbLlantas, newId)
                        .catch(e => console.error('[corregirLlantasPorInventario]', e.message));
                    res.json({ ok: true, id: newId, old_id: oldId, migrado: newId !== oldId });
                });
        };

        if (needsPrefixChange) {
            _generarCodigoAlmacen(targetPrefix, null, (errGen, genId) => {
                if (errGen) return res.status(500).json({ error: errGen.message });
                doUpdate(genId);
            });
        } else {
            doUpdate(oldId);
        }
    });
    router.delete('/inventario/:id', (req, res) => {
        getDb(req).query('UPDATE inventario SET activo=0 WHERE id=?', [req.params.id], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
        });
    });

    router.post('/inventario/bulk-delete', (req, res) => {
        const { ids } = req.body;
        if (!ids || !ids.length) return res.status(400).json({ error: 'Sin IDs' });
        const placeholders = ids.map(() => '?').join(',');
        const targetDb = getDb(req);
        targetDb.query(`UPDATE inventario SET activo=0 WHERE id IN (${placeholders})`, ids, (err) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, eliminados: ids.length });
        });
    });

    // Cambio de estado (Activo / Inactivo / Descontinuado) de varios artículos a la vez; siguen en el catálogo
    router.post('/inventario/bulk-estado', (req, res) => {
        const { ids, estado_art } = req.body;
        const estados = ['Activo', 'Inactivo', 'Descontinuado'];
        if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'Sin IDs' });
        if (!estados.includes(estado_art)) return res.status(400).json({ error: 'Estado no válido' });
        const placeholders = ids.map(() => '?').join(',');
        getDb(req).query(`UPDATE inventario SET estado_art=? WHERE id IN (${placeholders})`, [estado_art, ...ids], (err, result) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true, actualizados: result.affectedRows });
        });
    });

    /** Deja los lotes de los artículos iguales a su stock real (crea el Lote 1 si no tienen; abre un lote de ajuste si falta o descuenta si sobra) */
    async function sincronizarLotesDe(tdb, ids) {
        const resumen = { inicial: 0, ajuste_mas: 0, ajuste_menos: 0, igual: 0, sin_stock: 0 };
        try {
            const p = promesa(tdb);
            const lista = [...new Set((ids || []).map(String).filter(i => i && !/^SERV/i.test(i)))];
            for (let k = 0; k < lista.length; k += 200) {
                const sql = _stockSQL.replace(/WHERE i\.activo=1\s*ORDER BY i\.id\s*$/, 'WHERE i.activo=1 AND i.id IN (?) ORDER BY i.id');
                const [filas] = await p.query(sql, [lista.slice(k, k + 200)]);
                for (const f of filas) {
                    const r = await lotesInv.sincronizarLotes(p, { inventario_id: f.id, stock: Number(f.stock_actual) || 0, costo: Number(f.costo_soles) || Number(f.costo_referencial) || 0 });
                    resumen[r.accion] = (resumen[r.accion] || 0) + 1;
                }
            }
        } catch (e) { console.error('[lotes sincronizar]', e.message); }
        return resumen;
    }

    // Asocia un código de barras (el del proveedor) a un artículo, desde el despacho: sin tocar el resto de su ficha
    router.put('/inventario/:id/codigo-barras', async (req, res) => {
        try {
            const codigo = String((req.body && req.body.codigo) || '').trim();
            if (!codigo || codigo.length > 60) return res.status(400).json({ error: 'Código inválido.' });
            const p = promesa(getDb(req));
            const [dup] = await p.query('SELECT id FROM inventario WHERE codigo_barras = ? AND id <> ? AND activo = 1 LIMIT 1', [codigo, req.params.id]);
            if (dup.length) return res.status(409).json({ error: `Ese código ya pertenece al artículo ${dup[0].id}.` });
            const [r] = await p.query('UPDATE inventario SET codigo_barras = ? WHERE id = ? AND activo = 1', [codigo, req.params.id]);
            if (!r.affectedRows) return res.status(404).json({ error: 'Artículo no encontrado.' });
            if (typeof logAudit === 'function' && req.body && req.body.usuario) logAudit(req.body.usuario, 'almacen', 'MODIFICÓ', req.path);
            res.json({ ok: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Lotes de un artículo (los agotados solo con ?agotados=1)
    router.get('/inventario/:id/lotes', async (req, res) => {
        try {
            const p = promesa(getDb(req));
            const todos = await lotesInv.lotesDe(p, req.params.id);
            const verAgotados = req.query.agotados === '1';
            res.json({ ok: true, lotes: todos.filter(l => verAgotados || l.saldo > 0), agotados: todos.filter(l => l.saldo <= 0).length });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Última compra del artículo: la orden más reciente (no anulada) que lo incluye, con su proveedor,
    // cantidad, precio y si tiene factura. La usa el detalle del artículo para no tener que ir a Entradas.
    router.get('/inventario/:id/ultima-compra', async (req, res) => {
        try {
            const p = promesa(getDb(req));
            const [rows] = await p.query(
                `SELECT e.id, DATE_FORMAT(COALESCE(e.fecha, e.created_at), '%Y-%m-%d') AS fecha, e.proveedor_id, e.proveedor_nombre,
                        e.documento_referencia, e.serie, e.numero_correlativo, e.moneda, e.tipo_cambio, e.estado, e.estado_factura, e.tipo_orden,
                        (e.url_factura IS NOT NULL AND e.url_factura <> '') AS tiene_factura,
                        d.cantidad, d.costo_unitario, d.moneda AS moneda_linea
                 FROM detalle_entradas_inv d
                 JOIN entradas_inv e ON e.id = d.entrada_id
                 WHERE d.inventario_id = ?
                   AND (e.estado IS NULL OR (LOWER(e.estado) NOT LIKE '%anul%' AND LOWER(e.estado) NOT LIKE '%rechaz%'))
                   AND COALESCE(e.tipo_orden, '') <> 'Ajuste'
                 ORDER BY COALESCE(e.fecha, e.created_at) DESC, d.id DESC
                 LIMIT 1`, [req.params.id]);
            if (!rows.length) return res.json({ ok: true, compra: null, compras: 0 });
            const [[c]] = await p.query(
                `SELECT COUNT(DISTINCT e.id) AS n FROM detalle_entradas_inv d JOIN entradas_inv e ON e.id = d.entrada_id
                 WHERE d.inventario_id = ? AND (e.estado IS NULL OR (LOWER(e.estado) NOT LIKE '%anul%' AND LOWER(e.estado) NOT LIKE '%rechaz%'))
                   AND COALESCE(e.tipo_orden, '') <> 'Ajuste'`, [req.params.id]);
            const r = rows[0];
            res.json({
                ok: true,
                compras: Number(c.n) || 1,
                compra: {
                    ...r,
                    tiene_factura: !!r.tiene_factura,
                    cantidad: Number(r.cantidad) || 0,
                    costo_unitario: Number(r.costo_unitario) || 0,
                    tipo_cambio: r.tipo_cambio != null ? Number(r.tipo_cambio) : null,
                    url_factura_ver: r.tiene_factura ? '/api/almacen/entradas/' + encodeURIComponent(r.id) + '/archivo/factura/ver' : null,
                },
            });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Sincronizar lotes con el stock (crea el Lote 1 de lo que aún no tiene lotes). Sin ids, recorre todo el inventario con stock.
    router.post('/inventario/lotes/sincronizar', async (req, res) => {
        try {
            let ids = Array.isArray(req.body.ids) ? req.body.ids : null;
            if (!ids) { const [r] = await promesa(getDb(req)).query("SELECT id FROM inventario WHERE activo = 1 AND id NOT LIKE 'SERV%'"); ids = r.map(x => x.id); }
            res.json({ ok: true, articulos: ids.length, resumen: await sincronizarLotesDe(getDb(req), ids) });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Asignar anaquel (y, si se indica, ubicación) a varios artículos a la vez. Solo cambia lo que se manda; no borra nada.
    router.post('/inventario/bulk-ubicacion', (req, res) => {
        const ids = Array.isArray(req.body.ids) ? [...new Set(req.body.ids.map(String).filter(Boolean))] : [];
        const anaquel = String(req.body.anaquel ?? '').trim();
        const ubicacion = String(req.body.ubicacion ?? '').trim();
        if (!ids.length) return res.status(400).json({ error: 'Sin artículos' });
        if (ids.length > 2000) return res.status(400).json({ error: 'Máximo 2000 artículos por vez' });
        if (!anaquel && !ubicacion) return res.status(400).json({ error: 'Indica el anaquel o la ubicación' });
        if (anaquel.length > 50) return res.status(400).json({ error: 'El anaquel admite hasta 50 caracteres' });
        if (ubicacion.length > 150) return res.status(400).json({ error: 'La ubicación admite hasta 150 caracteres' });
        const sets = []; const params = [];
        if (anaquel) { sets.push('anaquel = ?'); params.push(anaquel); }
        if (ubicacion) { sets.push('ubicacion = ?'); params.push(ubicacion); }
        const tdb = getDb(req);
        tdb.query(`UPDATE inventario SET ${sets.join(', ')} WHERE id IN (?) AND id NOT LIKE 'SERV%'`, [...params, ids], (err, result) => {
            if (err) return res.status(500).json({ error: err.message });
            auditar(tdb, actorDe(req), {
                action: 'UPDATE', entity: 'inventory', entityId: `${result.affectedRows} artículos`,
                summary: `Asignó ${[anaquel && `anaquel ${anaquel}`, ubicacion && `ubicación ${ubicacion}`].filter(Boolean).join(' y ')} a ${result.affectedRows} artículos del inventario`,
                changes: { anaquel: { from: null, to: anaquel || undefined }, ubicacion: { from: null, to: ubicacion || undefined } },
            });
            res.json({ ok: true, actualizados: result.affectedRows });
        });
    });

    function _getPeruNowString() {
        const formatter = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'America/Lima',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false
        });
        const parts = formatter.formatToParts(new Date());
        const p = {};
        parts.forEach(part => { p[part.type] = part.value; });
        return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
    }

    // ── Regularizar Stock de un Artículo Individual ──────────────────
    router.post('/inventario/:id/regularizar', (req, res) => {
        const targetDb = getDb(req);
        const id = req.params.id;
        const stockFisico = parseFloat(req.body.stock_fisico);
        const motivo = (req.body.motivo || '').trim();
        const usuario = req.body.usuario || 'sistema';
        const peruNow = _getPeruNowString();

        if (isNaN(stockFisico) || stockFisico < 0) {
            return res.status(400).json({ error: 'Stock físico inválido' });
        }

        // Stock anterior y nombre del artículo, para registrar el cambio exacto
        targetDb.query('SELECT stock_regularizado, descripcion FROM inventario WHERE id = ?', [id], (errA, filasA) => {
            const antes = (!errA && filasA && filasA[0]) ? filasA[0] : {};
            targetDb.query(
                'UPDATE inventario SET stock_regularizado = ?, fecha_regularizacion = ? WHERE id = ?',
                [stockFisico, peruNow, id],
                (err, result) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (result.affectedRows === 0) return res.status(404).json({ error: 'Artículo no encontrado' });

                    const stockAnterior = antes.stock_regularizado == null ? null : Number(antes.stock_regularizado); // DECIMAL llega como texto
                    const cambios = diff({ stock_regularizado: stockAnterior }, { stock_regularizado: stockFisico }, ['stock_regularizado']);
                    auditar(targetDb, actorDe(req), {
                        action: 'UPDATE', entity: 'stock-adjustment', entityId: id,
                        summary: `Regularizó el stock de ${antes.descripcion || 'un artículo'} a ${stockFisico}${motivo ? ` (motivo: ${motivo})` : ''}`,
                        changes: Object.keys(cambios).length ? { ...cambios, motivo: { from: null, to: motivo || 'Regularización física' } } : { motivo: { from: null, to: motivo || 'Regularización física' } },
                    });
                    if (typeof logAudit === 'function') {
                        logAudit(usuario, 'almacen', 'REGULARIZÓ', `Stock ajustado a ${stockFisico} (Motivo: ${motivo || 'Regularización física'}) para ${id}`);
                    }

                    sincronizarLotesDe(targetDb, [id]).then(() => res.json({
                        ok: true,
                        stock_regularizado: stockFisico,
                        fecha_regularizacion: peruNow
                    }));
                }
            );
        });
    });

    // ── Regularización Masiva de Todo el Inventario a Cero ───────────
    router.post('/inventario/regularizar-todo-cero', (req, res) => {
        const targetDb = getDb(req);
        const usuario = req.body.usuario || 'sistema';
        const motivo = (req.body.motivo || 'Reinicio general de stock físico a cero').trim();
        const peruNow = _getPeruNowString();

        targetDb.query(
            'UPDATE inventario SET stock_regularizado = 0, fecha_regularizacion = ? WHERE activo = 1',
            [peruNow],
            (err, result) => {
                if (err) return res.status(500).json({ error: err.message });

                if (typeof logAudit === 'function') {
                    logAudit(usuario, 'almacen', 'REGULARIZÓ_TODO', `Reinicio masivo de stock a 0 para ${result.affectedRows} artículos. Motivo: ${motivo}`);
                }

                res.json({
                    ok: true,
                    total_regularizados: result.affectedRows,
                    fecha_regularizacion: peruNow
                });
            }
        );
    });

    // Upload imagen de artículo → AWS S3
    router.post('/inventario/:id/imagen', _multerInv.single('imagen'), (req, res) => {
        if (!req.file) return res.status(400).json({ error: 'No se recibió imagen' });
        try {
            const { uploadToS3, deleteFromS3, s3KeyFromUrl, getPresignedUrl } = require('../utils/s3');
            const targetDb = getDb(req);
            targetDb.query('SELECT imagen_url FROM inventario WHERE id=?', [req.params.id], async (err, rows) => {
                if (!err && rows && rows.length > 0 && rows[0].imagen_url) {
                    const oldKey = s3KeyFromUrl(rows[0].imagen_url);
                    if (oldKey) await deleteFromS3(oldKey).catch(() => { });
                }

                const ext = req.file.originalname.split('.').pop() || 'jpg';
                const s3Key = `almacen/inventario/${req.params.id}/${Date.now()}.${ext}`;
                const url = await uploadToS3(req.file.buffer, s3Key, req.file.mimetype);

                targetDb.query('UPDATE inventario SET imagen_url=? WHERE id=?', [url, req.params.id], async (updateErr) => {
                    if (updateErr) return res.status(500).json({ error: updateErr.message });
                    if (typeof logAudit === 'function' && (req.body && req.body.usuario)) {
                        logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', 'MODIFICÓ', req.path);
                    }

                    // La foto recién subida ya queda lista en el servidor: se ve al instante
                    const fotos = require('../services/fotos_cache');
                    await fotos.guardarNueva(s3Key, req.file.buffer).catch(e => console.warn('[Foto caché]', e.message));
                    res.json({ ok: true, imagen_url: fotos.urlFoto(s3Key) });
                });
            });
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    // Eliminar imagen de artículo → AWS S3
    router.delete('/inventario/:id/imagen', (req, res) => {
        try {
            const { deleteFromS3, s3KeyFromUrl } = require('../utils/s3');
            getDb(req).query('SELECT imagen_url FROM inventario WHERE id=?', [req.params.id], async (err, rows) => {
                if (!err && rows && rows.length > 0 && rows[0].imagen_url) {
                    const oldKey = s3KeyFromUrl(rows[0].imagen_url);
                    if (oldKey) await deleteFromS3(oldKey).catch(() => { });
                }
                getDb(req).query('UPDATE inventario SET imagen_url=NULL WHERE id=?', [req.params.id], (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', 'ELIMINÓ', req.path); }
                    res.json({ ok: true });
                });
            });
        } catch (error) {
            res.status(500).json({ error: error.message });
        }
    });

    // Regularizar stock físico (autocontrol)
    router.post('/inventario/:id/regularizar', (req, res) => {
        const { stock_fisico, motivo, usuario } = req.body;
        const id = req.params.id;
        if (stock_fisico == null || isNaN(parseFloat(stock_fisico))) {
            return res.status(400).json({ error: 'stock_fisico requerido' });
        }
        const stockVal = parseFloat(stock_fisico);
        const fechaHoy = hoyLima();

        // Obtener stock virtual actual para registrar en observaciones
        getDb(req).query(`SELECT
        COALESCE(i.stock_regularizado,0)
        + COALESCE((SELECT SUM(d.cantidad) FROM detalle_entradas_inv d
                    JOIN entradas_inv e ON e.id=d.entrada_id
                    WHERE d.inventario_id=i.id
                    AND (i.fecha_regularizacion IS NULL OR DATE(e.created_at) >= DATE(i.fecha_regularizacion))),0)
        - COALESCE((SELECT SUM(d.cantidad) FROM detalle_salidas_inv d
                    JOIN salidas_inv s ON s.id=d.salida_id
                    WHERE d.inventario_id=i.id
                    AND (i.fecha_regularizacion IS NULL OR DATE(s.created_at) >= DATE(i.fecha_regularizacion))),0)
        AS stock_virtual,
        i.stock_regularizado AS stock_ant,
        i.fecha_regularizacion AS fecha_reg_ant
        FROM inventario i WHERE i.id=?`, [id], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const stockVirtual = parseFloat(rows[0]?.stock_virtual || 0);
            const stockAnt = parseFloat(rows[0]?.stock_ant || 0);


            getDb(req).query(`UPDATE inventario SET stock_regularizado=?, fecha_regularizacion=? WHERE id=?`,
                [stockVal, fechaHoy, id], (err2) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, fecha_regularizacion: fechaHoy, stock_anterior: stockAnt, stock_nuevo: stockVal });
                });
        });
    });

    // Import masivo desde Excel
    router.post('/inventario/importar', async (req, res) => {
        const { filas } = req.body;
        if (!filas || !filas.length) { if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } return res.json({ ok: true, insertados: 0 }); }
        let insertados = 0;
        const errors = [];
        for (let i = 0; i < filas.length; i++) {
            const f = filas[i];
            if (!f.articulo) { errors.push(`Fila ${i + 2}: falta el campo 'articulo'`); continue; }
            try {
                // Generar descripcion concatenada igual que el POST individual
                let marcasArr = [];
                try { marcasArr = JSON.parse(f.marca_unidad || '[]'); } catch (e) {
                    marcasArr = f.marca_unidad ? String(f.marca_unidad).split(',').map(s => s.trim()).filter(Boolean) : [];
                }
                let descGenerada = String(f.articulo).trim();
                if (f.codigo_articulo) descGenerada += ' ' + String(f.codigo_articulo).trim();
                if (marcasArr.length) descGenerada += ' - ' + marcasArr.join(', ');
                if (f.marca) descGenerada += ' / ' + String(f.marca).trim();
                const marcaUnidadJson = marcasArr.length ? JSON.stringify(marcasArr) : null;

                await new Promise((resolve, reject) => {
                    _generarCodigoAlmacen('INV', null, (err, id) => {
                        if (err) return reject(err);
                        const cantInicial = parseFloat(f.cantidad_inicial) || 0;
                        const stockReg = cantInicial > 0 ? cantInicial : 0;
                        const fechaReg = cantInicial > 0 ? hoyLima() : null;
                        getDb(req).query(`INSERT INTO inventario
                        (id,descripcion,articulo,codigo_articulo,familia,almacen,unidad,moneda,costo_referencial,
                         marca,observaciones,marca_unidad,sistema,sub_sistema,tipo,sub_tipo,
                         ubicacion,anaquel,stock_min,stock_max,estado_art,codigo_barras,
                         stock_regularizado,fecha_regularizacion)
                        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                            [id, descGenerada || 'Sin nombre',
                                f.articulo || null, f.codigo_articulo || null, f.familia || null, f.almacen || null, f.unidad || null,
                                f.moneda || 'PEN', parseFloat(f.costo_referencial) || 0,
                                f.marca || null, f.observaciones || null,
                                marcaUnidadJson, f.sistema || null, f.sub_sistema || null,
                                f.tipo || null, f.sub_tipo || null, f.ubicacion || null,
                                (f.anaquel != null && String(f.anaquel).trim() !== '') ? String(f.anaquel).trim() : null,
                                parseFloat(f.stock_min) || 0, parseFloat(f.stock_max) || 0,
                                f.estado_art || 'Activo', f.codigo_barras || null,
                                stockReg, fechaReg],
                            (err2) => { if (err2) return reject(err2); insertados++; resolve(); });
                    });
                });
            } catch (e) { errors.push(`Fila ${i + 2}: ${e.message}`); }
        }
        if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, insertados, errores: errors });
    });

    // ── Clientes de placas (para Empresa en conductores) ──────────────────────
    router.get('/clientes-placas', (req, res) => {
        const tdb = req.db || db;
        const sql = `
        SELECT DISTINCT TRIM(empresa) as cliente FROM (
            SELECT cliente as empresa FROM placas WHERE cliente IS NOT NULL AND TRIM(cliente) <> ''
            UNION
            SELECT razon_social as empresa FROM clientes WHERE razon_social IS NOT NULL AND TRIM(razon_social) <> ''
        ) AS t ORDER BY cliente
    `;
        tdb.query(sql, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows.map(r => r.cliente));
        });
    });

    // ============================================================
    // ALMACÉN — Unidades de Medida
    // ============================================================
    router.get('/unidades', (req, res) => {
        getDb(req).query(`SELECT * FROM almacen_unidades ORDER BY orden, nombre`, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    router.post('/unidades', (req, res) => {
        const { nombre, descripcion, activo } = req.body;
        if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
        getDb(req).query('INSERT INTO almacen_unidades (nombre, descripcion, activo) VALUES (?,?,?)',
            [nombre.toUpperCase().trim(), descripcion || null, activo != null ? activo : 1],
            (err, result) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, id: result.insertId });
            });
    });

    router.put('/unidades/:id', (req, res) => {
        const { nombre, descripcion, activo } = req.body;
        getDb(req).query('UPDATE almacen_unidades SET nombre=?, descripcion=?, activo=? WHERE id=?',
            [nombre.toUpperCase().trim(), descripcion || null, activo != null ? activo : 1, req.params.id],
            (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            });
    });

    router.delete('/unidades/:id', (req, res) => {
        getDb(req).query('DELETE FROM almacen_unidades WHERE id=?', [req.params.id], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
        });
    });

    // ============================================================
    // ALMACÉN — Sistemas y Sub-Sistemas
    // ============================================================
    router.get('/sistemas', (req, res) => {
        getDb(req).query(`SELECT * FROM almacen_sistemas ORDER BY orden, nombre`, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            // sub_sistemas es columna JSON: el driver ya la entrega como lista
            rows.forEach(r => {
                if (Array.isArray(r.sub_sistemas)) return;
                try { r.sub_sistemas = r.sub_sistemas ? JSON.parse(r.sub_sistemas) : []; }
                catch (e) { r.sub_sistemas = []; }
                if (!Array.isArray(r.sub_sistemas)) r.sub_sistemas = [];
            });
            res.json(rows);
        });
    });

    router.post('/sistemas', (req, res) => {
        const { nombre, sub_sistemas, activo, orden } = req.body;
        if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
        getDb(req).query('INSERT INTO almacen_sistemas (nombre, sub_sistemas, activo, orden) VALUES (?,?,?,?)',
            [nombre.toUpperCase().trim(), JSON.stringify(sub_sistemas || []), activo != null ? activo : 1, orden || 0],
            (err, result) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, id: result.insertId });
            });
    });

    router.put('/sistemas/:id', (req, res) => {
        const { nombre, sub_sistemas, activo, orden } = req.body;
        getDb(req).query('UPDATE almacen_sistemas SET nombre=?, sub_sistemas=?, activo=?, orden=? WHERE id=?',
            [nombre.toUpperCase().trim(), JSON.stringify(sub_sistemas || []), activo != null ? activo : 1, orden || 0, req.params.id],
            (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            });
    });

    router.delete('/sistemas/:id', (req, res) => {
        getDb(req).query('DELETE FROM almacen_sistemas WHERE id=?', [req.params.id], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
        });
    });

    // ============================================================
    // ALMACÉN — Almacenes / Sucursales
    // ============================================================
    router.get('/almacenes-lista', (req, res) => {
        const tdb = getDb(req);
        tdb.query(`SELECT * FROM almacen_almacenes WHERE activo=1 ORDER BY orden, id`, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    router.get('/almacenes', (req, res) => {
        const tdb = getDb(req);
        tdb.query(`SELECT * FROM almacen_almacenes ORDER BY orden, id`, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    router.post('/almacenes', (req, res) => {
        const tdb = getDb(req);
        const { nombre, descripcion, activo, orden } = req.body;
        if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
        const nomLimpio = nombre.trim();
        tdb.query('INSERT INTO almacen_almacenes (nombre, descripcion, activo, orden, es_sistema) VALUES (?,?,?,?,0)',
            [nomLimpio, descripcion || null, activo != null ? activo : 1, orden || 0],
            (err, result) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                res.json({ ok: true, id: result.insertId });
            });
    });

    router.put('/almacenes/:id', (req, res) => {
        const tdb = getDb(req);
        const { id } = req.params;
        const { nombre, descripcion, activo, orden } = req.body;
        tdb.query('SELECT es_sistema, nombre FROM almacen_almacenes WHERE id=?', [id], (errC, rowsC) => {
            if (errC) return res.status(500).json({ error: errC.message });
            const esSistema = rowsC[0]?.es_sistema;
            const nombreFinal = esSistema ? rowsC[0].nombre : (nombre ? nombre.trim() : rowsC[0].nombre);

            tdb.query('UPDATE almacen_almacenes SET nombre=?, descripcion=?, activo=?, orden=? WHERE id=?',
                [nombreFinal, descripcion || null, activo != null ? activo : 1, orden || 0, id],
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                    res.json({ ok: true });
                });
        });
    });

    router.delete('/almacenes/:id', (req, res) => {
        const tdb = getDb(req);
        const { id } = req.params;
        tdb.query('SELECT es_sistema, nombre FROM almacen_almacenes WHERE id=?', [id], (errC, rowsC) => {
            if (errC) return res.status(500).json({ error: errC.message });
            if (rowsC[0]?.es_sistema) {
                return res.status(400).json({ error: 'No se puede eliminar el almacén Principal del sistema' });
            }
            tdb.query('DELETE FROM almacen_almacenes WHERE id=?', [id], (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                res.json({ ok: true });
            });
        });
    });

    // ============================================================
    // ALMACÉN — Familias
    // ============================================================
    router.get('/familias', (req, res) => {
        getDb(req).query(`SELECT * FROM almacen_familias ORDER BY orden, nombre`, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });

    router.post('/familias', (req, res) => {
        const { nombre, descripcion, activo } = req.body;
        if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
        getDb(req).query('INSERT INTO almacen_familias (nombre, descripcion, activo) VALUES (?,?,?)',
            [nombre.toUpperCase().trim(), descripcion || null, activo != null ? activo : 1],
            (err, result) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, id: result.insertId });
            });
    });

    router.put('/familias/:id', (req, res) => {
        const { nombre, descripcion, activo } = req.body;
        getDb(req).query('UPDATE almacen_familias SET nombre=?, descripcion=?, activo=? WHERE id=?',
            [nombre.toUpperCase().trim(), descripcion || null, activo != null ? activo : 1, req.params.id],
            (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            });
    });

    router.delete('/familias/:id', (req, res) => {
        getDb(req).query('DELETE FROM almacen_familias WHERE id=?', [req.params.id], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
        });
    });

    // ============================================================
    // ALMACÉN — Marcas de Fabricante
    // ============================================================
    router.get('/marcas', (req, res) => {
        getDb(req).query(`SELECT * FROM almacen_marcas ORDER BY orden, nombre`, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        });
    });
    router.post('/marcas', (req, res) => {
        const { nombre, descripcion, activo } = req.body;
        if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
        getDb(req).query('INSERT INTO almacen_marcas (nombre, descripcion, activo) VALUES (?,?,?)',
            [nombre.toUpperCase(), descripcion || null, activo ?? 1], (err, r) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, id: r.insertId });
            });
    });
    router.put('/marcas/:id', (req, res) => {
        const { nombre, descripcion, activo } = req.body;
        getDb(req).query('UPDATE almacen_marcas SET nombre=?, descripcion=?, activo=? WHERE id=?',
            [nombre.toUpperCase(), descripcion || null, activo ?? 1, req.params.id], (err) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            });
    });
    router.delete('/marcas/:id', (req, res) => {
        getDb(req).query('DELETE FROM almacen_marcas WHERE id=?', [req.params.id], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
        });
    });

    // ============================================================
    // ALMACÉN — Entradas
    // ============================================================
    router.get('/entradas/proximo-codigo', (req, res) => {
        const anio = parseInt(req.query.anio) || new Date().getFullYear();
        _generarCodigoAlmacen('ENT', anio, (err, id) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ codigo: id });
        });
    });

    router.get('/empresa-cuentas', (req, res) => {
        const tdb = getDb(req);
        tdb.query("SELECT * FROM tesoreria_bancos WHERE estado = 'ACTIVO' OR estado = '1' OR estado IS NULL ORDER BY banco ASC", (err, rows) => {
            if (err || !rows || !rows.length) {
                tdb.query('SELECT * FROM empresa_cuentas_bancarias WHERE estado = 1 ORDER BY id ASC', (err2, rows2) => {
                    if (err2) return res.json(rows || []);
                    res.json((rows && rows.length) ? rows : (rows2 || []));
                });
                return;
            }
            res.json(rows || []);
        });
    });

    // Datos de la empresa emisora para los documentos (PDF de la O/C): se leen de la base de esta empresa
    router.get('/empresa-documentos', (req, res) => {
        getDb(req).query("SELECT clave, valor FROM configuracion_erp WHERE clave IN ('empresa_nombre', 'empresa_ruc', 'empresa_direccion', 'empresa_telefono')", (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const cfg = {};
            (rows || []).forEach(r => { cfg[r.clave] = r.valor; });
            res.json({ nombre: cfg.empresa_nombre || null, ruc: cfg.empresa_ruc || null, direccion: cfg.empresa_direccion || null, telefono: cfg.empresa_telefono || null });
        });
    });

    // Compras necesita el panorama completo: la lista trae todas las órdenes (antes solo las 300 más recientes y las
    // anteriores desaparecían). El tope alto solo protege a la base si algún día crece de forma descontrolada.
    const LIMITE_ENTRADAS = 5000;
    router.get('/entradas', (req, res) => {
        const tdb = getDb(req);
        let where = '';
        let params = [];
        if (req.query.ot_id) {
            where = ` WHERE e.ot_id = ?`;
            params.push(req.query.ot_id);
        }
        let q = `SELECT e.*, 
                    COALESCE(rec.total_recibido, 0) AS total_recibido,
                    COALESCE(rec.cant_recepciones, 0) AS cant_recepciones
             FROM (
                 SELECT * FROM entradas_inv e
                 ${where}
                 ORDER BY e.fecha DESC, e.id DESC
                 LIMIT ${LIMITE_ENTRADAS}
             ) e
             LEFT JOIN (
                 SELECT r.oc_id, SUM(dr.cantidad_recibida) AS total_recibido, COUNT(DISTINCT r.id) AS cant_recepciones
                 FROM recepciones_oc r
                 JOIN detalle_recepciones_oc dr ON dr.recepcion_id = r.id
                 GROUP BY r.oc_id
             ) rec ON rec.oc_id = e.id
             ORDER BY e.fecha DESC, e.id DESC`;
        tdb.query(q, params, async (err, rows) => {
            if (err) {
                console.error('[GET /api/almacen/entradas error]', err);
                return res.status(500).json({ error: err.message });
            }
            try {
                const { getPresignedUrl, s3KeyFromUrl } = require('../utils/s3');
                const entradaIds = (rows || []).map(r => r.id);

                // Mapear usuarios, proveedores y los ítems detallados sin límite de bytes
                const [usuariosMap, provsMap, itemsMap, rechazosMap] = await Promise.all([
                    new Promise(resU => {
                        tdb.query('SELECT nombre, correo, idUsuario FROM usuarios', (eU, rU) => {
                            const uMap = {};
                            if (!eU && rU) {
                                rU.forEach(u => {
                                    if (u.correo) uMap[u.correo.toLowerCase()] = u.nombre;
                                    if (u.idUsuario) uMap[String(u.idUsuario)] = u.nombre;
                                    if (u.nombre) uMap[u.nombre.toLowerCase()] = u.nombre;
                                });
                            }
                            resU(uMap);
                        });
                    }),
                    new Promise(resP => {
                        tdb.query('SELECT id, nombre, razon_social, numero_documento, telefono, email FROM proveedores_inv', (eP, rP) => {
                            const pMap = {};
                            if (!eP && rP) {
                                rP.forEach(p => {
                                    if (p.id) pMap[p.id] = p;
                                    if (p.nombre) pMap[p.nombre.toLowerCase()] = p;
                                    if (p.razon_social) pMap[p.razon_social.toLowerCase()] = p;
                                });
                            }
                            resP(pMap);
                        });
                    }),
                    new Promise(resItems => {
                        if (!entradaIds.length) return resItems({});
                        tdb.query(
                            `SELECT d.*, 
                                    COALESCE(i.descripcion, d.descripcion) AS item_descripcion_final,
                                    COALESCE(i.codigo_articulo, '') AS item_codigo_articulo,
                                    COALESCE(i.unidad, 'UND') AS item_unidad
                             FROM detalle_entradas_inv d
                             LEFT JOIN inventario i ON d.inventario_id = i.id
                             WHERE d.entrada_id IN (?)
                             ORDER BY d.id ASC`,
                            [entradaIds],
                            (eI, rI) => {
                                const map = {};
                                if (!eI && rI) {
                                    rI.forEach(it => {
                                        if (!map[it.entrada_id]) map[it.entrada_id] = [];
                                        const cantNum = parseFloat(it.cantidad) || 0;
                                        const cuNum = parseFloat(it.costo_unitario) || 0;
                                        const impNum = parseFloat(it.importe) || (cantNum * cuNum);
                                        const invId = it.inventario_id || '';
                                        map[it.entrada_id].push({
                                            id: it.id,
                                            descripcion: it.item_descripcion_final || it.descripcion || '',
                                            cantidad: cantNum,
                                            costo_unitario: cuNum,
                                            moneda: it.moneda || 'PEN',
                                            inventario_id: invId,
                                            unidad_medida: it.item_unidad || 'UND',
                                            importe: impNum,
                                            codigo_articulo: it.item_codigo_articulo || invId
                                        });
                                    });
                                }
                                resItems(map);
                            }
                        );
                    }),
                    // Rechazos hechos desde el enlace de aprobación (WhatsApp/correo): motivo y hora quedan en el token
                    new Promise(resR => {
                        tdb.query("SELECT codigo, motivo_rechazo, usado_en FROM oc_approval_tokens WHERE estado = 'RECHAZADO' ORDER BY usado_en ASC", (eR, rR) => {
                            const m = {};
                            if (!eR && rR) rR.forEach(t => { if (t.codigo) m[t.codigo] = { motivo: t.motivo_rechazo || null, fecha: t.usado_en || null }; });
                            resR(m);
                        });
                    })
                ]);

                const signedRows = (rows || []).map((r) => {
                    // Formatear fecha exacta YYYY-MM-DD sin desfase de zona horaria
                    if (r.fecha) {
                        if (r.fecha instanceof Date) {
                            const y = r.fecha.getFullYear();
                            const m = String(r.fecha.getMonth() + 1).padStart(2, '0');
                            const day = String(r.fecha.getDate()).padStart(2, '0');
                            r.fecha = `${y}-${m}-${day}`;
                        } else {
                            r.fecha = String(r.fecha).split('T')[0];
                        }
                    }

                    // Resolver creador_nombre
                    const creadorKey = (r.creado_por || '').toLowerCase().trim();
                    r.creador_nombre = usuariosMap[creadorKey] || usuariosMap[r.creado_por] || r.creado_por || 'SISTEMA';

                    // Rechazo: motivo y hora (del enlace de aprobación, o la nota que dejó Gerencia en la app)
                    if (String(r.estado || '').toLowerCase().startsWith('rechaz')) {
                        const rz = rechazosMap[r.id];
                        const nota = /\[Nota Gerencia: ([^\]]*)\]/.exec(String(r.observaciones || ''));
                        r.motivo_rechazo = (rz && rz.motivo) || (nota ? nota[1] : null);
                        r.fecha_rechazo = (rz && rz.fecha) || r.fecha_aprobacion || null;
                    }

                    // Resolver aprobador_nombre
                    const aprobKey = (r.aprobado_por || '').toLowerCase().trim();
                    r.aprobador_nombre = usuariosMap[aprobKey] || usuariosMap[r.aprobado_por] || r.aprobado_por || '';

                    // Resolver proveedor datos
                    const pInfo = (r.proveedor_id && provsMap[r.proveedor_id]) ||
                        (r.proveedor_nombre && provsMap[r.proveedor_nombre.toLowerCase()]) || null;
                    r.proveedor_ruc = pInfo?.numero_documento || '';
                    r.proveedor_telefono = pInfo?.telefono || '';
                    r.proveedor_email = pInfo?.email || '';

                    r.items = itemsMap[r.id] || [];
                    const isUSD = (r.moneda === 'USD');
                    const tc = parseFloat(r.tipo_cambio) || 1;
                    const totalOrigCalc = (r.items || []).reduce((acc, it) => acc + (parseFloat(it.importe) || 0), 0);
                    r.total_oc = totalOrigCalc > 0 ? totalOrigCalc : (isUSD && tc > 0 ? (parseFloat(r.total_pen) / tc) : parseFloat(r.total_pen || 0));
                    if (isUSD && tc > 0) {
                        r.total_pen = r.total_oc * tc;
                    }
                    r.url_voucher_presigned = r.url_voucher ? ('/api/almacen/entradas/' + encodeURIComponent(r.id) + '/archivo/voucher/ver') : null;
                    r.url_cotizacion_presigned = r.url_cotizacion ? ('/api/almacen/entradas/' + encodeURIComponent(r.id) + '/archivo/cotizacion/ver') : null;
                    r.url_factura_presigned = r.url_factura ? ('/api/almacen/entradas/' + encodeURIComponent(r.id) + '/archivo/factura/ver') : null;
                    return r;
                });
                // Trazabilidad: notas de crédito aplicadas al pago de cada orden (la orden conserva su importe completo)
                try {
                    const ids = signedRows.map(r => r.id);
                    if (ids.length) {
                        const [apl] = await (typeof tdb.promise === 'function' ? tdb.promise() : tdb).query(
                            `SELECT a.entrada_id, a.monto, a.moneda, n.codigo, n.serie, n.numero
                             FROM compras_nc_aplicaciones a JOIN compras_notas_credito n ON n.id = a.nc_id
                             WHERE a.estado = 'VIGENTE' AND a.entrada_id IN (?) ORDER BY a.id ASC`, [ids]);
                        const porOrden = {};
                        (apl || []).forEach(a => { (porOrden[a.entrada_id] = porOrden[a.entrada_id] || []).push({ codigo: a.codigo, serie: a.serie, numero: a.numero, monto: Number(a.monto) || 0, moneda: a.moneda }); });
                        signedRows.forEach(r => {
                            const l = porOrden[r.id] || [];
                            r.nc_aplicadas = l;
                            r.nc_aplicado = Math.round(l.reduce((s, x) => s + x.monto, 0) * 100) / 100;
                        });
                    }
                } catch (eNc) { console.error('[entradas nc_aplicadas]', eNc.message); }
                // Avance de recepción de cada orden: lo pedido de artículos a recibir (los servicios no se recepcionan, salvo el reencauche)
                try {
                    const ids = signedRows.map(r => r.id);
                    const lineasReenc = new Set();
                    if (ids.length) {
                        try {
                            const [rr] = await (typeof tdb.promise === 'function' ? tdb.promise() : tdb).query('SELECT DISTINCT oc_id, inventario_id FROM neumaticos_reencauche_oc WHERE oc_id IN (?)', [ids]);
                            rr.forEach(x => lineasReenc.add(`${x.oc_id}|${x.inventario_id}`));
                        } catch (eR) { /* sin órdenes de reencauche */ }
                    }
                    signedRows.forEach(r => {
                        // Orden de servicio: solo se recibe la línea de reencauche; el resto (servicios y artículos) no se recepciona
                        const aRecibir = (r.items || []).filter(it => esOrdenServicio(r.tipo_orden) ? lineasReenc.has(`${r.id}|${it.inventario_id}`) : (!esLineaServicio(it.inventario_id) || lineasReenc.has(`${r.id}|${it.inventario_id}`)));
                        r.recepcion_pedido = aRecibir.reduce((s, it) => s + (parseFloat(it.cantidad) || 0), 0);
                        r.recepcion_recibido = esOrdenServicio(r.tipo_orden) && !aRecibir.length ? 0 : (parseFloat(r.total_recibido) || 0);
                    });
                } catch (eRec) { console.error('[entradas recepcion]', eRec.message); }
                res.json(signedRows);
            } catch (innerErr) {
                console.error('[GET /api/almacen/entradas inner error]', innerErr);
                res.status(500).json({ error: innerErr.message });
            }
        });
    });

    // ── Endpoint rápido para obtener URL de subida directa a S3 (Cotizaciones u otros) ──
    // NOTA: Debe ir ANTES de /entradas/:id para que Express no capture 'upload-url' como :id
    const _handleUploadUrlEntradas = async (req, res) => {
        try {
            const { getPresignedUploadUrl } = require('../utils/s3');
            const filename = req.query.filename || req.body?.filename;
            const contentType = req.query.contentType || req.body?.contentType;
            const tipo = req.query.tipo || req.body?.tipo;
            if (!filename) return res.status(400).json({ error: 'Falta filename' });

            const safeName = String(filename).replace(/[^a-zA-Z0-9.\-_]/g, '');
            const fileTipo = tipo || 'cotizacion';
            const s3Key = `almacen/entradas/${fileTipo}_${Date.now()}_${safeName}`;
            const uploadUrl = await getPresignedUploadUrl(s3Key, contentType || 'application/pdf', 600);

            const region = (process.env.AWS_REGION || 'us-east-2').trim();
            const bucket = (process.env.AWS_BUCKET_NAME || '').trim();
            const fileUrl = `https://${bucket}.s3.${region}.amazonaws.com/${s3Key}`;

            res.json({ uploadUrl, fileUrl, s3Key });
        } catch (e) {
            console.error('Error generando upload-url en almacén:', e);
            res.status(500).json({ error: e.message });
        }
    };
    router.get('/entradas/upload-url', _handleUploadUrlEntradas);

    // Lee la cotización del proveedor (PDF o foto) con IA y propone proveedor, condiciones y filas. No guarda nada.
    // Se responde con res.send (no res.json) para que el registro automático de Almacén no la anote como una creación.
    router.post('/entradas/leer-cotizacion', _multerInv.single('archivo'), async (req, res) => {
        const enviar = (status, cuerpo) => res.status(status).type('json').send(JSON.stringify(cuerpo));
        try {
            if (!req.file) return enviar(400, { ok: false, error: 'Sube el PDF o la foto de la cotización.' });
            const { leerCotizacion } = require('../services/cotizacion_lectura');
            const usoIA = require('../services/asistente_uso');
            const pdf = /\.pdf$/i.test(req.file.originalname || '');
            const mime = pdf ? 'application/pdf' : (req.file.mimetype || '');
            const traza = usoIA.nuevaTrazaLectura();
            const descripcion = `Cotización ${String(req.file.originalname || '').slice(0, 120)} (${Math.round(req.file.size / 1024)} KB)`;
            let datos;
            try {
                datos = await leerCotizacion(req.file.buffer, mime, traza);
            } catch (e) {
                usoIA.registrarLectura(req, 'lectura_cotizacion', traza, { ok: false, descripcion, error: e.message, httpStatus: e.status || 502 });
                return enviar(e.status || 502, { ok: false, error: e.message });
            }
            usoIA.registrarLectura(req, 'lectura_cotizacion', traza, { ok: true, descripcion, respuesta: JSON.stringify(datos).slice(0, 4000) });
            // Lo que ya se vinculó antes con este proveedor (por RUC) se vincula solo
            const { equivalencias } = await require('../services/articulos_equivalencias').dePorRuc(getDb(req), datos.proveedor_ruc);
            enviar(200, { ok: true, datos: { ...datos, equivalencias } });
        } catch (e) {
            console.error('leer-cotizacion:', e);
            enviar(500, { ok: false, error: e.message });
        }
    });
    router.post('/entradas/upload-url', _handleUploadUrlEntradas);

    router.get('/entradas/:id', async (req, res) => {
        const tdb = getDb(req);
        const rawId = (req.params.id || '').trim();
        if (!rawId) return res.status(400).json({ error: 'ID requerido' });

        const searchLike = '%' + rawId + '%';
        tdb.query('SELECT * FROM entradas_inv WHERE id = ? OR id LIKE ? ORDER BY fecha DESC, id DESC LIMIT 1', [rawId, searchLike], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!rows || !rows.length) return res.status(404).json({ error: 'Orden no encontrada' });

            const entrada = rows[0];
            tdb.query(
                `SELECT d.*, 
                        COALESCE(i.descripcion, d.descripcion) AS item_descripcion_final,
                        COALESCE(i.codigo_articulo, '') AS item_codigo_articulo,
                        COALESCE(i.unidad, 'UND') AS item_unidad
                 FROM detalle_entradas_inv d
                 LEFT JOIN inventario i ON d.inventario_id = i.id
                 WHERE d.entrada_id = ?
                 ORDER BY d.id ASC`,
                [entrada.id],
                (eI, rI) => {
                    const items = (rI || []).map(it => {
                        const cantNum = parseFloat(it.cantidad) || 0;
                        const cuNum = parseFloat(it.costo_unitario) || 0;
                        const impNum = parseFloat(it.importe) || (cantNum * cuNum);
                        const invId = it.inventario_id || '';
                        return {
                            id: it.id,
                            descripcion: it.item_descripcion_final || it.descripcion || '',
                            cantidad: cantNum,
                            costo_unitario: cuNum,
                            moneda: it.moneda || 'PEN',
                            inventario_id: invId,
                            unidad_medida: it.item_unidad || 'UND',
                            importe: impNum,
                            codigo_articulo: it.item_codigo_articulo || invId
                        };
                    });
                    res.json({ ...entrada, items });
                }
            );
        });
    });

    // Llantas de una orden de reencauche: cuáles cubre cada línea (serie y DOT para cruzar con la guía de la reformadora) y en qué quedó cada una
    router.get('/entradas/:id/llantas-reencauche', async (req, res) => {
        try {
            const [filas] = await promesa(getDb(req)).query(
                `SELECT r.inventario_id, r.id_neumatico, r.estado, r.costo, r.guia, r.despachado_en, r.resuelto_en,
                        h.codigo_llanta, h.serie, h.codigo_dot, h.marca, h.modelo, h.medida, h.vida, h.banda_marca, h.banda_diseno
                 FROM neumaticos_reencauche_oc r LEFT JOIN neumaticos_hoja_vida h ON h.id_neumatico = r.id_neumatico
                 WHERE r.oc_id = ? ORDER BY r.inventario_id, h.codigo_llanta, r.id_neumatico`, [req.params.id]);
            res.json({ ok: true, data: filas });
        } catch (err) {
            // Sin la migración 14 no hay órdenes de reencauche
            if (err && err.code === 'ER_NO_SUCH_TABLE') return res.json({ ok: true, data: [] });
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.get('/entradas/:id/archivo/:tipo/ver', async (req, res) => {
        const { id, tipo } = req.params;
        if (!['voucher', 'cotizacion', 'factura'].includes(tipo)) return res.status(400).send('Tipo de archivo inválido');
        const tdb = getDb(req);
        const col = `url_${tipo}`;
        tdb.query(`SELECT ${col} FROM entradas_inv WHERE id=?`, [id], async (err, rows) => {
            if (err || !rows || !rows.length || !rows[0][col]) {
                return res.status(404).send('Archivo no encontrado');
            }
            const rawUrl = rows[0][col];
            try {
                const { getPresignedUrl, s3KeyFromUrl } = require('../utils/s3');
                const key = s3KeyFromUrl(rawUrl);
                // ?enlace=1: devuelve el enlace firmado en JSON. La app lo pide con su sesión y abre directo S3:
                // en el celular el enlace se abre fuera de la app y la cookie de sesión (SameSite=strict) no viaja.
                const enJson = req.query.enlace === '1';
                if (key) {
                    const signed = await getPresignedUrl(key, 7200);
                    return enJson ? res.json({ ok: true, url: signed }) : res.redirect(signed);
                }
                if (enJson) return res.json({ ok: true, url: rawUrl });
                res.redirect(rawUrl);
            } catch(e) {
                res.redirect(rawUrl);
            }
        });
    });

    router.post('/entradas', tcSunatSiFalta, (req, res) => {
        const tdb = getDb(req);
        const {
            fecha, proveedor_id, proveedor_nombre, documento_referencia, moneda, tipo_cambio, tipo_igv,
            observaciones, creado_por, items, motivo_entrada, placa, tipo_orden, condicion_pago, dias_credito, ot_id,
            serie, numero_correlativo, dias_pagar, prioridad, cuenta_bancaria_proveedor, cuenta_bancaria_empresa, solicitante, estado_factura,
            centro_costo, sub_motivo, autoriza, url_cotizacion
        } = req.body;
        // Una orden de reencauche armada a mano no enlaza sus llantas: solo se genera desde Neumáticos (generar-oc-reencauche)
        if (/reencauche/i.test(String(sub_motivo || '')) || (items || []).some(d => /reencauche/i.test(String(d && d.descripcion || '')))) {
            return res.status(400).json({ error: 'Las órdenes de reencauche se generan desde Neumáticos (Listado › Generar orden de las aptas), para que cada llanta quede enlazada a su línea.' });
        }
        const anio = new Date(fecha || Date.now()).getFullYear();
        const tc = parseFloat(tipo_cambio) || 1;
        _generarCodigoAlmacen('ENT', anio, (err, id) => {
            if (err) return res.status(500).json({ error: err.message });
            const total_pen = _calcularTotalPen(items || [], tc, moneda);
            tdb.query(
                `INSERT INTO entradas_inv (
                id, fecha, proveedor_id, proveedor_nombre, documento_referencia, moneda, tipo_cambio, total_pen,
                observaciones, tipo_igv, creado_por, motivo_entrada, placa, tipo_orden, condicion_pago, dias_credito, ot_id, estado,
                serie, numero_correlativo, dias_pagar, prioridad, cuenta_bancaria_proveedor, cuenta_bancaria_empresa, solicitante, estado_factura,
                centro_costo, sub_motivo, autoriza, url_cotizacion
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [
                    id, fecha || hoyLima(), proveedor_id || null, proveedor_nombre || null,
                    documento_referencia || null, moneda || 'PEN', tc || null, total_pen, observaciones || null, tipo_igv || 'sin_igv',
                    creado_por || null, motivo_entrada || null, placa || null, tipo_orden || 'Orden de compra', condicion_pago || 'Al contado',
                    dias_credito || 30, ot_id || null, 'Registrado',
                    serie || String(anio), numero_correlativo || id, parseInt(dias_pagar) || 0, prioridad || 'Normal',
                    cuenta_bancaria_proveedor || null, cuenta_bancaria_empresa || null, solicitante || null, estado_factura || 'Pendiente',
                    centro_costo || 'CC-100', sub_motivo || null, autoriza || null, url_cotizacion || null
                ],
                (err2) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    guardarNcSugeridas(tdb, id, req.body.nc_sugeridas);
                guardarDetraccion(tdb, id, req.body, { moneda, total_pen, tc });
                guardarRetencionOrden(tdb, id, req.body, { total_pen });
                    auditar(tdb, actorDe(req), {
                        action: 'CREATE', entity: 'warehouse-entry', entityId: id,
                        summary: `Registró la entrada ${id} de ${proveedor_nombre || 'proveedor sin nombre'} por ${moneda === 'USD' ? 'US$' : 'S/'} ${Number(total_pen || 0).toFixed(2)}`,
                        changes: diff({}, { proveedor: proveedor_nombre || null, monto_pen: total_pen, moneda: moneda || 'PEN', documento: documento_referencia || null, estado: 'Registrado' },
                            ['proveedor', 'monto_pen', 'moneda', 'documento', 'estado']),
                    });
                    if (!items || !items.length) { if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } return res.json({ ok: true, id }); }
                    // Resolver inventario_id por descripción para items sin código
                    const descsEntrada = items.filter(d => !d.inventario_id && d.descripcion).map(d => d.descripcion);
                    const resolverEntrada = (cb) => {
                        if (!descsEntrada.length) return cb({});
                        tdb.query('SELECT id, descripcion FROM inventario WHERE descripcion IN (?) AND activo = 1', [descsEntrada], (e, rows) => {
                            const mapa = {};
                            if (!e && rows) rows.forEach(r => { mapa[r.descripcion] = r.id; });
                            cb(mapa);
                        });
                    };
                    resolverEntrada((mapaInvEnt) => {
                        const dVals = items.map(d => {
                            const invId = d.inventario_id || mapaInvEnt[d.descripcion] || null;
                            return [id, invId, d.descripcion || null,
                                parseFloat(d.cantidad) || 0, parseFloat(d.costo_unitario) || 0, d.moneda || moneda || 'PEN',
                                parseFloat(d.importe) || ((parseFloat(d.cantidad) || 0) * (parseFloat(d.costo_unitario) || 0))];
                        });
                        tdb.query('INSERT INTO detalle_entradas_inv (entrada_id,inventario_id,descripcion,cantidad,costo_unitario,moneda,importe) VALUES ?', [dVals], () => {
                            // Actualizar costo_referencial en PEN para cada ítem con inventario_id conocido
                            const toUpdate = items.filter(d =>
                                (d.inventario_id || mapaInvEnt[d.descripcion]) && parseFloat(d.costo_unitario) > 0
                            );
                            if (!toUpdate.length) { 
                                despacharAprobacionWhatsAppAlmacen(req, tdb, id, req.body).catch(e => console.error('[WhatsApp OC] Background error:', e));
                                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } 
                                return res.json({ ok: true, id }); 
                            }
                            let done = 0;
                            toUpdate.forEach(d => {
                                const invId = d.inventario_id || mapaInvEnt[d.descripcion];
                                const isUSD = d.moneda === 'USD' || moneda === 'USD';
                                const costoOrig = parseFloat(d.costo_unitario);
                                const costoSoles = isUSD ? costoOrig * tc : costoOrig;
                                tdb.query(
                                    'UPDATE inventario SET moneda=?, costo_referencial=?, costo_soles=?, tipo_cambio=? WHERE id=? AND activo=1',
                                    [isUSD ? 'USD' : 'PEN', costoOrig, costoSoles, isUSD ? tc : null, invId],
                                    () => { 
                                        if (++done === toUpdate.length) {
                                            despacharAprobacionWhatsAppAlmacen(req, tdb, id, req.body).catch(e => console.error('[WhatsApp OC] Background error:', e));
                                            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } 
                                            res.json({ ok: true, id }); 
                                        }
                                    }
                                );
                            });
                        });
                    });
                });
        });
    });

    // ── Orden de servicio de reencauche: una orden de compra con una línea SERV por medida para las llantas "Enviar para reforma" ──
    // Body: { codigos: [...], proveedor_nombre, proveedor_id?, proveedor_ruc?, precios: { '295/80R22.5': 120 }, condicion_pago?, dias_credito?, observaciones? }
    // Sigue la aprobación normal (misma copia en ordenes_compra y aviso a Gerencia que POST /entradas).
    router.post('/entradas/generar-oc-reencauche', tcSunatSiFalta, async (req, res) => {
        const tdb = getDb(req);
        let conn = null;
        try {
            const u = req.user || {};
            let permisos = {};
            try { permisos = typeof u.permisos === 'string' ? JSON.parse(u.permisos) : (u.permisos || {}); } catch (e) { /* sin permisos legibles */ }
            const reenc = permisos['neumaticos.reencauche'];
            if (String(u.rol || '') !== 'Fundador' && permisos.admin !== true && !(reenc && (reenc.c === 1 || reenc.c === true))) {
                return res.status(403).json({ error: 'Sin permiso (neumaticos.reencauche) para generar la orden de reencauche' });
            }
            const b = req.body || {};
            const codigos = Array.isArray(b.codigos) ? b.codigos : [];
            if (!codigos.length) return res.status(400).json({ error: 'Elige al menos una llanta' });
            if (codigos.length > 200) return res.status(400).json({ error: 'Se pueden incluir hasta 200 llantas por orden' });
            const proveedorNombre = String(b.proveedor_nombre || '').trim();
            if (!proveedorNombre) return res.status(400).json({ error: 'Elige la reformadora (proveedor)' });
            const precios = b.precios && typeof b.precios === 'object' ? b.precios : {};
            const usuario = u.nombre || u.correo || b.solicitante || 'Neumáticos';
            const cond = normalizarCondicion(b);
            // Moneda, tipo de cambio e IGV de la cotización: el precio se escribe tal cual viene en ella y la orden guarda siempre los importes con IGV
            const monedaOc = String(b.moneda || 'PEN').toUpperCase() === 'USD' ? 'USD' : 'PEN';
            const tcOc = monedaOc === 'USD' ? (parseFloat(b.tipo_cambio) || 0) : 1;
            if (monedaOc === 'USD' && !(tcOc > 0)) return res.status(400).json({ error: 'Indica el tipo de cambio de la orden en dólares' });
            const modoIgv = ['sin_igv', 'incluido', 'mas_igv'].includes(b.tipo_igv) ? b.tipo_igv : 'sin_igv';
            const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
            // En entradas_inv el crédito se guarda como "A crédito" (así lo reconoce Recepción); la copia en ordenes_compra usa "Crédito"
            const condEntrada = cond.condicion_pago === 'Crédito' ? 'A crédito' : 'Al contado';
            const anio = new Date().getFullYear();
            const id = await new Promise((ok, no) => _generarCodigoAlmacen('ENT', anio, (e, v) => (e ? no(e) : ok(v))));

            conn = await tdb.promise().getConnection();
            await conn.beginTransaction();

            const llantas = await bloquearLlantasParaOrden(conn, codigos);
            // Las aptas de una evaluación van con la reformadora que las evaluó (ya están allá)
            for (const l of llantas) {
                const ev = l._evaluacion;
                if (!ev) continue;
                const mismoId = ev.proveedor_id && b.proveedor_id != null && String(ev.proveedor_id) === String(b.proveedor_id);
                const mismoNombre = String(ev.proveedor_nombre || '').trim().toUpperCase() === proveedorNombre.toUpperCase();
                if (!mismoId && !mismoNombre) throw avisoReenc(409, `La llanta ${l.codigo_llanta || l.id_neumatico} fue evaluada por ${ev.proveedor_nombre}: la orden debe ser de esa reformadora`);
            }
            // Banda que la reformadora pone a cada llanta (de la cotización): { codigo: 'PBD61 240' }. Cada medida + banda es una línea con su precio.
            const bandas = b.bandas && typeof b.bandas === 'object' ? b.bandas : {};
            const bandaDe = l => String(bandas[l.codigo_llanta] ?? bandas[l.id_neumatico] ?? '').replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 40);
            const porLinea = new Map();
            for (const l of llantas) {
                const medida = String(l.medida || '').trim();
                if (!medida) throw avisoReenc(400, `La llanta ${l.codigo_llanta || l.id_neumatico} no tiene medida`);
                const banda = bandaDe(l);
                const clave = banda ? `${medida}|${banda}` : medida;
                if (!porLinea.has(clave)) porLinea.set(clave, { medida, banda, llantas: [] });
                porLinea.get(clave).llantas.push(l);
            }

            // Un servicio de reencauche por medida y banda, reconocido por el nombre ("Servicio de reencauche 295/80R22.5 banda PBD61 240").
            // Si falta el de una banda, se crea en el catálogo: así cada banda es su propia línea y la recepción sabe qué llantas van en cada una.
            const compacto = s => String(s).replace(/\s+/g, '').toUpperCase().replace(/[%_]/g, '');
            const lineas = [];
            for (const g of [...porLinea.values()].sort((x, y) => `${x.medida}|${x.banda}`.localeCompare(`${y.medida}|${y.banda}`))) {
                const { medida, banda } = g;
                const filtroBanda = banda ? "AND REPLACE(UPPER(COALESCE(articulo, '')), ' ', '') LIKE ?" : '';
                const [svc] = await conn.query(
                    `SELECT id, COALESCE(descripcion, articulo) AS descripcion FROM inventario
                     WHERE id LIKE 'SERV-%' AND activo = 1 AND UPPER(COALESCE(articulo, '')) LIKE '%REENCAUCHE%'
                       AND REPLACE(UPPER(COALESCE(articulo, '')), ' ', '') LIKE ? ${filtroBanda} ORDER BY id LIMIT 1`,
                    banda ? [`%${compacto(medida)}%`, `%${compacto(banda)}%`] : [`%${compacto(medida)}%`]);
                let servicio = svc[0];
                if (!servicio && banda) {
                    const nombre = `Servicio de reencauche ${medida} banda ${banda}`;
                    // Se numera con la misma conexión: así dos bandas nuevas en la misma orden no reciben el mismo código
                    const [ult] = await conn.query(
                        "SELECT id FROM inventario WHERE id LIKE 'SERV-%' ORDER BY CAST(SUBSTRING_INDEX(id, '-', -1) AS UNSIGNED) DESC LIMIT 1 FOR UPDATE");
                    const idServ = `SERV-${String((ult.length ? parseInt(String(ult[0].id).split('-').pop(), 10) || 0 : 0) + 1).padStart(4, '0')}`;
                    await conn.query(
                        `INSERT INTO inventario (id, descripcion, articulo, familia, unidad, tipo, moneda, costo_referencial, costo_soles, estado_art)
                         VALUES (?, ?, ?, 'NEUMATICOS', 'Servicio', 'Servicio', 'PEN', 0, 0, 'Activo')`, [idServ, nombre, nombre]);
                    servicio = { id: idServ, descripcion: nombre };
                }
                if (!servicio) {
                    throw avisoReenc(409, `No existe el servicio de reencauche para la medida ${medida}. Créalo en Inventario > Catálogo servicios con el nombre "Servicio de reencauche ${medida}"`);
                }
                const precio = Number(banda ? (precios[`${medida}|${banda}`] ?? precios[medida]) : precios[medida]);
                if (!Number.isFinite(precio) || precio < 0) throw avisoReenc(400, `Indica el precio por llanta de ${medida}${banda ? ` con banda ${banda}` : ''}`);
                // «+ IGV 18 %»: el precio de la cotización no lleva IGV; la orden guarda el importe con IGV (117.00 → 138.06)
                lineas.push({ medida, banda, llantas: g.llantas, servicio, precio: modoIgv === 'mas_igv' ? r2(precio * 1.18) : precio });
            }
            if (new Set(lineas.map(L => L.servicio.id)).size !== lineas.length) {
                throw avisoReenc(409, 'Dos bandas usan el mismo servicio del catálogo: renombra el servicio para que diga su banda');
            }
            const total = r2(lineas.reduce((acc, L) => acc + L.llantas.length * L.precio, 0));
            const totalPen = monedaOc === 'USD' ? r2(total * tcOc) : total;
            const simbolo = monedaOc === 'USD' ? 'US$' : 'S/';
            const motivo = String(b.observaciones || '').trim() || `Reencauche de ${llantas.length} llanta${llantas.length === 1 ? '' : 's'}`;

            await conn.query(
                `INSERT INTO entradas_inv (id, fecha, proveedor_id, proveedor_nombre, documento_referencia, moneda, tipo_cambio, total_pen, observaciones, tipo_igv,
                    creado_por, motivo_entrada, sub_motivo, tipo_orden, condicion_pago, dias_credito, estado, serie, numero_correlativo, dias_pagar,
                    prioridad, solicitante, estado_factura, centro_costo)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Reencauche de llantas', 'Reencauche de llantas', 'Orden de compra', ?, ?, 'Registrado', ?, ?, ?, 'Normal', ?, 'Pendiente', 'CC-400')`,
                [id, hoyLima(), b.proveedor_id || null, proveedorNombre, String(b.documento_referencia || '').trim().slice(0, 100) || null, monedaOc, tcOc, totalPen, motivo, modoIgv,
                 usuario, condEntrada, cond.dias_credito, String(anio), id, condEntrada === 'A crédito' ? cond.dias_credito : 0, usuario]);
            for (const L of lineas) {
                await conn.query(
                    'INSERT INTO detalle_entradas_inv (entrada_id, inventario_id, descripcion, cantidad, costo_unitario, moneda, importe) VALUES (?,?,?,?,?,?,?)',
                    [id, L.servicio.id, L.servicio.descripcion, L.llantas.length, L.precio, monedaOc, r2(L.llantas.length * L.precio)]);
                for (const ll of L.llantas) {
                    const ev = ll._evaluacion;
                    if (ev) {
                        // Apta en la evaluación: ya está en la reformadora con su guía; vuelve al recepcionar esta orden
                        await conn.query(
                            "INSERT INTO neumaticos_reencauche_oc (oc_id, inventario_id, id_neumatico, estado, costo, guia, usuario, despachado_en) VALUES (?, ?, ?, 'en_reformadora', ?, ?, ?, ?)",
                            [id, L.servicio.id, ll.id_neumatico, L.precio, ev.guia, usuario, ev.despachado_en]);
                        await conn.query("UPDATE neumaticos_reencauche_eval SET estado = 'en_orden', oc_id = ? WHERE id = ?", [id, ev.id]);
                    } else {
                        await conn.query(
                            "INSERT INTO neumaticos_reencauche_oc (oc_id, inventario_id, id_neumatico, estado, costo, usuario) VALUES (?, ?, ?, 'pendiente', ?, ?)",
                            [id, L.servicio.id, ll.id_neumatico, L.precio, usuario]);
                    }
                }
            }
            // Detracción (SPOT): tipo y % de la cotización; el servidor calcula el monto en soles
            if (b.detraccion_codigo) {
                let det;
                try { det = await detraccionOc.camposDeOrden(conn, b, { moneda: monedaOc, totalPen, tipoCambioOrden: tcOc }); }
                catch (eDet) { throw avisoReenc(eDet.status || 400, eDet.message); }
                await conn.query('UPDATE entradas_inv SET detraccion_codigo = ?, detraccion_pct = ?, detraccion_tc = ?, detraccion_monto_pen = ? WHERE id = ?', [det.detraccion_codigo, det.detraccion_pct, det.detraccion_tc, det.detraccion_monto_pen, id]);
            }
            await conn.commit();

            auditar(tdb, actorDe(req), {
                action: 'CREATE', entity: 'warehouse-entry', entityId: id,
                summary: `Generó la orden de reencauche ${id} de ${proveedorNombre} por ${simbolo} ${total.toFixed(2)} (${llantas.length} llantas)`,
                changes: diff({}, { proveedor: proveedorNombre, monto_pen: totalPen, moneda: monedaOc, llantas: llantas.length, estado: 'Registrado' }, ['proveedor', 'monto_pen', 'moneda', 'llantas', 'estado']),
            });
            despacharAprobacionWhatsAppAlmacen(req, tdb, id, {
                proveedor_nombre: proveedorNombre, proveedor_ruc: b.proveedor_ruc || null, moneda: monedaOc, total_pen: totalPen,
                motivo_entrada: 'Reencauche de llantas', observaciones: motivo, solicitante: usuario, creado_por: usuario,
                condicion_pago: cond.condicion_pago, dias_credito: cond.dias_credito,
                items: lineas.map(L => ({ inventario_id: L.servicio.id, descripcion: L.servicio.descripcion, cantidad: L.llantas.length, costo_unitario: L.precio, importe: r2(L.llantas.length * L.precio) })),
            }).catch(e => console.error('[WhatsApp OC] Background error:', e));
            res.json({ ok: true, id, total, moneda: monedaOc, total_pen: totalPen, llantas: llantas.length, lineas: lineas.map(L => ({ medida: L.medida, banda: L.banda || null, servicio: L.servicio.id, cantidad: L.llantas.length, precio: L.precio })) });
        } catch (err) {
            if (conn) { try { await conn.rollback(); } catch (e) { /* ya cerrada */ } }
            if (!err.aviso) console.error('Error generando la orden de reencauche:', err);
            res.status(err.aviso ? err.status : 500).json({ error: err.message });
        } finally {
            if (conn) conn.release();
        }
    });

    // ── Endpoint para Reenviar Notificación de Aprobación por WhatsApp ──
    router.post('/entradas/:id/reenviar-whatsapp', async (req, res) => {
        try {
            const tdb = getDb(req);
            const promiseDb = typeof tdb.promise === 'function' ? tdb.promise() : tdb;
            const { id } = req.params;
            const [rows] = await promiseDb.query("SELECT * FROM entradas_inv WHERE id = ?", [id]);
            if (!rows || !rows.length) return res.status(404).json({ error: 'Orden no encontrada' });
            const [items] = await promiseDb.query("SELECT * FROM detalle_entradas_inv WHERE entrada_id = ?", [id]);
            const bodyData = { ...rows[0], items };
            await despacharAprobacionWhatsAppAlmacen(req, tdb, id, bodyData);
            return res.json({ success: true, message: 'Notificación de WhatsApp enviada a Gerencia exitosamente' });
        } catch (e) {
            console.error('Error reenviando WhatsApp de orden:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    // Una orden aprobada (o más adelante: pagada, recibida, anulada o rechazada) ya no se edita ni se elimina
    const ordenEditable = (req, res, next) => {
        getDb(req).query('SELECT estado FROM entradas_inv WHERE id = ? LIMIT 1', [req.params.id], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            const est = String(rows && rows[0] ? rows[0].estado || '' : '').toLowerCase().trim();
            const bloqueado = /^(aprobad[oa]|autorizad[oa]|procesad[oa]|pagad[oa]|recibid[oa]|finalizad[oa])$/.test(est) || est.includes('anul') || est.includes('rechaz');
            if (bloqueado) return res.status(409).json({ error: `La orden está ${rows[0].estado}: no se puede editar ni eliminar` });
            next();
        });
    };
    // Notas de crédito que quien genera la orden pide descontar al pagarla (solo ids; Tesorería las ve marcadas y confirma al pagar)
    const guardarNcSugeridas = (tdb, id, ncs) => {
        if (ncs === undefined) return;
        const ids = Array.isArray(ncs) ? ncs.map(Number).filter(n => Number.isInteger(n) && n > 0) : [];
        tdb.query('UPDATE entradas_inv SET nc_sugeridas = ? WHERE id = ?', [ids.length ? JSON.stringify(ids) : null, id], (e) => { if (e) console.error('[nc_sugeridas]', e.message); });
    };
    // Detracción (SPOT) de la orden: el tipo y el porcentaje vienen del formulario; el monto en soles lo calcula el servidor con el total
    // Si el formulario no manda los campos (pantalla antigua), no se toca lo guardado; si manda el tipo vacío, se quita la detracción
    // Retención del 3 %: el servidor la decide (empresa agente, sin detracción, proveedor no exceptuado, total > S/ 700).
    // El formulario solo manda el modo: 'auto' o 'no' (quitada a mano). Si no lo manda (pantalla antigua), no se toca.
    const guardarRetencionOrden = (tdb, id, body, { total_pen }) => {
        if (!body || body.retencion_modo === undefined) return;
        retencionOc.guardarOrden(promesa(tdb), id, { modo: body.retencion_modo, proveedorId: body.proveedor_id, detraccionCodigo: body.detraccion_codigo, totalPen: total_pen });
    };
    const guardarDetraccion = (tdb, id, body, { moneda, total_pen, tc }) => {
        if (!body || body.detraccion_codigo === undefined) return;
        detraccionOc.camposDeOrden(promesa(tdb), body, { moneda, totalPen: total_pen, tipoCambioOrden: tc })
            .then(c => promesa(tdb).query('UPDATE entradas_inv SET detraccion_codigo = ?, detraccion_pct = ?, detraccion_tc = ?, detraccion_monto_pen = ? WHERE id = ?', [c.detraccion_codigo, c.detraccion_pct, c.detraccion_tc, c.detraccion_monto_pen, id]))
            .catch(e => console.error('[detracción de la orden]', id, e.message));
    };
    // Catálogo de tipos de detracción (código SUNAT, %, monto mínimo)
    router.get('/detraccion-tipos', async (req, res) => {
        try { res.json({ ok: true, data: await detraccionOc.tiposActivos(promesa(getDb(req))) }); }
        catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });
    // ── Catálogo de tipos de detracción: solo administradores (ver, agregar, editar, activar o desactivar). El código no se cambia una vez creado.
    // Cambiar el porcentaje o el mínimo solo afecta a las órdenes nuevas: cada orden guarda el porcentaje con el que se registró.
    const soloAdminDetraccion = (req, res) => {
        if (esAdminDeSesion(req)) return true;
        res.status(403).json({ ok: false, error: 'Solo un administrador puede editar el catálogo de tipos de detracción.' });
        return false;
    };
    const validarTipoDetraccion = (b, { nuevo }) => {
        const out = {};
        if (nuevo) {
            const codigo = String(b.codigo || '').trim();
            if (!/^\d{3}$/.test(codigo)) return { error: 'El código SUNAT debe tener 3 dígitos (por ejemplo 020).' };
            out.codigo = codigo;
        }
        if (nuevo || b.descripcion !== undefined) {
            const d = String(b.descripcion || '').trim().replace(/\s+/g, ' ');
            if (d.length < 3 || d.length > 150) return { error: 'La descripción debe tener entre 3 y 150 caracteres.' };
            out.descripcion = d;
        }
        if (nuevo || b.porcentaje !== undefined) {
            const p = detraccionOc.num(b.porcentaje);
            if (!(p > 0 && p <= 100)) return { error: 'El porcentaje debe ser mayor que 0 y no pasar de 100.' };
            out.porcentaje = Math.round(p * 100) / 100;
        }
        if (nuevo || b.monto_minimo !== undefined) {
            const raw = b.monto_minimo === '' || b.monto_minimo === null || b.monto_minimo === undefined ? 0 : detraccionOc.num(b.monto_minimo);
            if (!(raw >= 0 && raw <= 10000000)) return { error: 'El monto mínimo debe ser 0 o mayor (en soles).' };
            out.monto_minimo = Math.round(raw * 100) / 100;
        }
        if (b.activo !== undefined) {
            if (typeof b.activo !== 'boolean' && b.activo !== 0 && b.activo !== 1) return { error: 'El estado debe ser activo o inactivo.' };
            out.activo = b.activo ? 1 : 0;
        }
        return { campos: out };
    };
    const tipoDetraccionComoJson = f => ({ ...f, porcentaje: Number(f.porcentaje), monto_minimo: Number(f.monto_minimo), activo: !!f.activo, usos: Number(f.usos) || 0 });
    router.get('/detraccion-tipos/todos', async (req, res) => {
        if (!soloAdminDetraccion(req, res)) return;
        try {
            const [filas] = await promesa(getDb(req)).query(`SELECT id, codigo, descripcion, porcentaje, monto_minimo, activo, actualizado_por, DATE_FORMAT(actualizado_en, '%Y-%m-%d %H:%i') AS actualizado_en FROM detraccion_tipos ORDER BY codigo`);
            // Cuántas órdenes usan cada tipo (aparte: el catálogo y entradas_inv tienen distinta collation)
            const [usos] = await promesa(getDb(req)).query('SELECT detraccion_codigo AS codigo, COUNT(*) AS n FROM entradas_inv WHERE detraccion_codigo IS NOT NULL GROUP BY detraccion_codigo');
            const porCodigo = new Map(usos.map(u => [String(u.codigo), Number(u.n)]));
            res.json({ ok: true, data: filas.map(f => tipoDetraccionComoJson({ ...f, usos: porCodigo.get(String(f.codigo)) || 0 })) });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });
    router.post('/detraccion-tipos', async (req, res) => {
        if (!soloAdminDetraccion(req, res)) return;
        try {
            const v = validarTipoDetraccion(req.body || {}, { nuevo: true });
            if (v.error) return res.status(400).json({ ok: false, error: v.error });
            const c = v.campos; const tdb = getDb(req); const p = promesa(tdb); const actor = actorDe(req);
            const [ya] = await p.query('SELECT id FROM detraccion_tipos WHERE codigo = ? LIMIT 1', [c.codigo]);
            if (ya.length) return res.status(409).json({ ok: false, error: `Ya existe el tipo ${c.codigo}. Edítalo en lugar de crearlo de nuevo.` });
            const [ins] = await p.query('INSERT INTO detraccion_tipos (codigo, descripcion, porcentaje, monto_minimo, activo, actualizado_por, actualizado_en) VALUES (?, ?, ?, ?, ?, ?, NOW())',
                [c.codigo, c.descripcion, c.porcentaje, c.monto_minimo, c.activo === undefined ? 1 : c.activo, actor.userName]);
            await auditar(tdb, actor, { action: 'CREATE', entity: 'detraccion-tipo', entityId: c.codigo, summary: `Creó el tipo de detracción ${c.codigo} · ${c.descripcion} (${c.porcentaje} %, mínimo S/ ${c.monto_minimo})`,
                changes: { porcentaje: { from: null, to: c.porcentaje }, monto_minimo: { from: null, to: c.monto_minimo } } });
            res.json({ ok: true, id: ins.insertId });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });
    router.put('/detraccion-tipos/:id', async (req, res) => {
        if (!soloAdminDetraccion(req, res)) return;
        try {
            const id = Number(req.params.id) || 0; const tdb = getDb(req); const p = promesa(tdb); const actor = actorDe(req);
            const [rows] = await p.query('SELECT id, codigo, descripcion, porcentaje, monto_minimo, activo FROM detraccion_tipos WHERE id = ? LIMIT 1', [id]);
            if (!rows.length) return res.status(404).json({ ok: false, error: 'No existe ese tipo de detracción.' });
            const v = validarTipoDetraccion(req.body || {}, { nuevo: false });
            if (v.error) return res.status(400).json({ ok: false, error: v.error });
            const antes = { descripcion: rows[0].descripcion, porcentaje: Number(rows[0].porcentaje), monto_minimo: Number(rows[0].monto_minimo), activo: !!rows[0].activo };
            const despues = { ...antes, ...v.campos, ...(v.campos.activo !== undefined ? { activo: !!v.campos.activo } : {}) };
            const cambios = diff(antes, despues, ['descripcion', 'porcentaje', 'monto_minimo', 'activo']);
            if (!Object.keys(cambios).length) return res.json({ ok: true, sin_cambios: true });
            const [u] = await p.query('UPDATE detraccion_tipos SET descripcion = ?, porcentaje = ?, monto_minimo = ?, activo = ?, actualizado_por = ?, actualizado_en = NOW() WHERE id = ?',
                [despues.descripcion, despues.porcentaje, despues.monto_minimo, despues.activo ? 1 : 0, actor.userName, id]);
            if (u.affectedRows !== 1) return res.status(409).json({ ok: false, error: 'No se pudo guardar el cambio. Actualiza la pantalla.' });
            const lista = Object.keys(cambios).map(k => `${k} ${cambios[k].from} → ${cambios[k].to}`).join(', ');
            await auditar(tdb, actor, { action: 'UPDATE', entity: 'detraccion-tipo', entityId: rows[0].codigo, summary: `Editó el tipo de detracción ${rows[0].codigo}: ${lista}`, changes: cambios });
            res.json({ ok: true });
        } catch (err) { res.status(500).json({ ok: false, error: err.message }); }
    });
    router.put('/entradas/:id', tcSunatSiFalta, ordenEditable, (req, res) => {
        const tdb = getDb(req);
        const { id } = req.params;
        const {
            fecha, proveedor_id, proveedor_nombre, documento_referencia, moneda, tipo_cambio, tipo_igv,
            observaciones, items, motivo_entrada, placa, tipo_orden, condicion_pago, dias_credito, ot_id,
            serie, numero_correlativo, dias_pagar, prioridad, cuenta_bancaria_proveedor, cuenta_bancaria_empresa, solicitante, estado_factura,
            centro_costo, sub_motivo, autoriza, url_cotizacion
        } = req.body;
        const tc = parseFloat(tipo_cambio) || 1;
        const total_pen = _calcularTotalPen(items || [], tc, moneda);

        let updateSql = `UPDATE entradas_inv SET
            fecha=?, proveedor_id=?, proveedor_nombre=?, documento_referencia=?, moneda=?, tipo_cambio=?, total_pen=?,
            observaciones=?, tipo_igv=?, motivo_entrada=?, placa=?, tipo_orden=?, condicion_pago=?, dias_credito=?, ot_id=?,
            serie=?, numero_correlativo=?, dias_pagar=?, prioridad=?, cuenta_bancaria_proveedor=?, cuenta_bancaria_empresa=?, solicitante=?, estado_factura=?,
            centro_costo=?, sub_motivo=?, autoriza=?`;
        const updateParams = [
            fecha || hoyLima(), proveedor_id || null, proveedor_nombre || null,
            documento_referencia || null, moneda || 'PEN', tc || null, total_pen,
            observaciones || null, tipo_igv || 'sin_igv', motivo_entrada || null, placa || null, tipo_orden || 'Orden de compra', condicion_pago || 'Al contado', dias_credito || 30, ot_id || null,
            serie || null, numero_correlativo || null, parseInt(dias_pagar) || 0, prioridad || 'Normal',
            cuenta_bancaria_proveedor || null, cuenta_bancaria_empresa || null, solicitante || null, estado_factura || 'Pendiente',
            centro_costo || 'CC-100', sub_motivo || null, autoriza || null
        ];

        if (url_cotizacion !== undefined) {
            updateSql += `, url_cotizacion=?`;
            updateParams.push(url_cotizacion || null);
        }

        updateSql += ` WHERE id=?`;
        updateParams.push(id);

        tdb.query(updateSql, updateParams, (err) => {
                if (err) return res.status(500).json({ error: err.message });
                guardarNcSugeridas(tdb, id, req.body.nc_sugeridas);
                guardarDetraccion(tdb, id, req.body, { moneda, total_pen, tc });
                guardarRetencionOrden(tdb, id, req.body, { total_pen });

                // Delete old details
                tdb.query('DELETE FROM detalle_entradas_inv WHERE entrada_id=?', [id], (errDel) => {
                    if (errDel) return res.status(500).json({ error: errDel.message });
                    if (!items || !items.length) { if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } return res.json({ ok: true, id }); }

                    const descsEntrada = items.filter(d => !d.inventario_id && d.descripcion).map(d => d.descripcion);
                    const resolverEntrada = (cb) => {
                        if (!descsEntrada.length) return cb({});
                        tdb.query('SELECT id, descripcion FROM inventario WHERE descripcion IN (?) AND activo = 1', [descsEntrada], (e, rows) => {
                            const mapa = {};
                            if (!e && rows) rows.forEach(r => { mapa[r.descripcion] = r.id; });
                            cb(mapa);
                        });
                    };

                    resolverEntrada((mapaInvEnt) => {
                        const dVals = items.map(d => {
                            const invId = d.inventario_id || mapaInvEnt[d.descripcion] || null;
                            return [id, invId, d.descripcion || null,
                                parseFloat(d.cantidad) || 0, parseFloat(d.costo_unitario) || 0, d.moneda || moneda || 'PEN',
                                parseFloat(d.importe) || ((parseFloat(d.cantidad) || 0) * (parseFloat(d.costo_unitario) || 0))];
                        });
                        tdb.query('INSERT INTO detalle_entradas_inv (entrada_id,inventario_id,descripcion,cantidad,costo_unitario,moneda,importe) VALUES ?', [dVals], () => {
                            const toUpdate = items.filter(d =>
                                (d.inventario_id || mapaInvEnt[d.descripcion]) && parseFloat(d.costo_unitario) > 0
                            );
                            if (!toUpdate.length) { if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } return res.json({ ok: true, id }); }
                            let done = 0;
                            toUpdate.forEach(d => {
                                const invId = d.inventario_id || mapaInvEnt[d.descripcion];
                                const isUSD = d.moneda === 'USD' || moneda === 'USD';
                                const costoOrig = parseFloat(d.costo_unitario);
                                const costoSoles = isUSD ? costoOrig * tc : costoOrig;
                                tdb.query(
                                    'UPDATE inventario SET moneda=?, costo_referencial=?, costo_soles=?, tipo_cambio=? WHERE id=? AND activo=1',
                                    [isUSD ? 'USD' : 'PEN', costoOrig, costoSoles, isUSD ? tc : null, invId],
                                    () => { if (++done === toUpdate.length) if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true, id }); }
                                );
                            });
                        });
                    });
                });
            }
        );
    });
    router.delete('/entradas/:id', ordenEditable, async (req, res) => {
        const tdb = getDb(req);
        const { id } = req.params;
        const cleanId = String(id).replace(/^ENT-/i, '');

        // 0. Llantas que dieron de alta las recepciones de esta OC: se quitan solo si ninguna se ha movido
        try {
            const [recsOc] = await (typeof tdb.promise === 'function' ? tdb.promise() : tdb).query('SELECT id FROM recepciones_oc WHERE oc_id = ?', [id]);
            for (const r of recsOc) { await borrarLlantasDeRecepcion(tdb, r.id); try { await lotesInv.quitarRecepcion(promesa(tdb), r.id); } catch (eLote) { console.error('[lotes]', eLote.message); } }
        } catch (errLl) {
            return res.status(409).json({ error: errLl.message });
        }

        // 1. Eliminar movimientos de tesorería asociados a la OC (pagos / egresos)
        tdb.query(
            `DELETE FROM tesoreria_caja 
             WHERE (tipo_comprobante = 'ORDEN DE COMPRA' OR sub_motivo = 'PAGO REQUERIMIENTO' OR descripcion LIKE '%PAGO DE REQUERIMIENTO OC%')
               AND (descripcion LIKE ? OR descripcion LIKE ? OR observacion LIKE ? OR observacion LIKE ?)`,
            [`%${id}%`, `%${cleanId}%`, `%${id}%`, `%${cleanId}%`],
            (errTes) => {
                if (errTes) console.warn('Error borrando movimientos tesoreria_caja al eliminar OC:', errTes.message);

                // 2. Eliminar detalles de recepciones de la OC
                tdb.query('DELETE dr FROM detalle_recepciones_oc dr JOIN recepciones_oc r ON r.id = dr.recepcion_id WHERE r.oc_id = ?', [id], (errRecDet) => {
                    if (errRecDet) console.warn('Error borrando detalle_recepciones_oc al eliminar OC:', errRecDet.message);
                    // 3. Eliminar cabeceras de recepciones de la OC
                    tdb.query('DELETE FROM recepciones_oc WHERE oc_id = ?', [id], (errRec) => {
                        if (errRec) console.warn('Error borrando recepciones_oc al eliminar OC:', errRec.message);
                        // 4. Eliminar detalle de la entrada
                        tdb.query('DELETE FROM detalle_entradas_inv WHERE entrada_id=?', [id], (err) => {
                            if (err) return res.status(500).json({ error: err.message });
                            // 5. Eliminar entrada/OC principal
                            tdb.query('DELETE FROM entradas_inv WHERE id=?', [id], (err2) => {
                                if (err2) return res.status(500).json({ error: err2.message });
                                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { 
                                    logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); 
                                } 
                                res.json({ ok: true });
                            });
                        });
                    });
                });
            }
        );
    });

    router.put('/entradas/:id/estado', async (req, res) => {
        const tdb = getDb(req);
        const { id } = req.params;
        const { estado, comentario, usuario } = req.body;
        if (!estado) return res.status(400).json({ error: 'Estado requerido' });

        // Orden de servicio de reencauche: con llantas ya en la reformadora no se puede anular; las pendientes se sueltan.
        // Rechazada por Gerencia: igual que anulada (las aptas de una evaluación vuelven a esperar orden)
        if (/^(anul|rechaz)/i.test(String(estado))) {
            try { await prepararAnulacion(typeof tdb.promise === 'function' ? tdb.promise() : tdb, id); }
            catch (errReenc) { return res.status(errReenc.aviso ? errReenc.status : 500).json({ error: errReenc.message }); }
        }

        // Una OC anulada no deja llantas en Neumáticos: se quitan las de sus recepciones (solo si ninguna se movió)
        if (String(estado).toLowerCase().startsWith('anul')) {
            try {
                const [recsAnul] = await (typeof tdb.promise === 'function' ? tdb.promise() : tdb).query('SELECT id FROM recepciones_oc WHERE oc_id = ?', [id]);
                for (const r of recsAnul) { await borrarLlantasDeRecepcion(tdb, r.id); try { await lotesInv.quitarRecepcion(promesa(tdb), r.id); } catch (eLote) { console.error('[lotes]', eLote.message); } }
            } catch (errLl) {
                return res.status(409).json({ error: errLl.message });
            }
        }

        const esAprob = (estado.toLowerCase().startsWith('aprob') || estado.toLowerCase().startsWith('autoriz'));
        const esRech = (estado.toLowerCase().startsWith('rechaz') || estado.toLowerCase().startsWith('anul'));
        const esObs = estado.toLowerCase().startsWith('observ');
        const aprobadorVal = (esAprob || esRech || esObs) ? ((req.user && req.user.nombre) || usuario || 'Gerencia') : (estado.toLowerCase() === 'registrado' ? null : undefined);

        let setFields = ['estado=?'];
        let params = [estado];

        if (aprobadorVal !== undefined) {
            setFields.push('aprobado_por=?');
            params.push(aprobadorVal);
            if (esAprob) {
                setFields.push('autoriza=?');
                params.push(aprobadorVal);
                setFields.push('fecha_aprobacion=NOW()');
            } else if (estado.toLowerCase().startsWith('rechaz')) {
                // Hora del rechazo (quién ya va en aprobado_por)
                setFields.push('fecha_aprobacion=NOW()');
            } else if (estado.toLowerCase().startsWith('anul')) {
                // Anulación: quién, cuándo y por qué
                setFields.push('anulado_por=?', 'fecha_anulacion=NOW()');
                params.push(aprobadorVal);
                if (comentario && String(comentario).trim()) { setFields.push('motivo_anulacion=?'); params.push(String(comentario).trim().slice(0, 255)); }
            } else if (estado.toLowerCase() === 'registrado') {
                setFields.push('fecha_aprobacion=NULL');
            }
        }

        if (comentario && String(comentario).trim()) {
            setFields.push('observaciones=CONCAT(COALESCE(observaciones,""), " [Nota Gerencia: ", ?, "]")');
            params.push(String(comentario).trim());
        }

        params.push(id);
        let sql = `UPDATE entradas_inv SET ${setFields.join(', ')} WHERE id=?`;

        tdb.query(sql, params, (err) => {
            if (err) {
                // Fallback si la columna no existiera
                tdb.query('UPDATE entradas_inv SET estado=? WHERE id=?', [estado, id], (errFallback) => {
                    if (errFallback) return res.status(500).json({ error: errFallback.message });
                    res.json({ ok: true, estado });
                });
                return;
            }
            tdb.query('SELECT proveedor_nombre, total_pen, moneda FROM entradas_inv WHERE id = ?', [id], (eE, filasE) => {
                const e = (!eE && filasE && filasE[0]) ? filasE[0] : {};
                const aprobada = /aprob/i.test(String(estado || ''));
                auditar(tdb, actorDe(req), {
                    action: aprobada ? 'APPROVE' : 'UPDATE', entity: 'warehouse-entry', entityId: id,
                    summary: `${aprobada ? 'Aprobó' : 'Cambió el estado de'} la entrada ${id} de ${e.proveedor_nombre || 'proveedor'} por ${e.moneda === 'USD' ? 'US$' : 'S/'} ${Number(e.total_pen || 0).toFixed(2)} a ${estado}`,
                    changes: { estado: { from: null, to: estado } },
                });
            });

            // El enlace de aprobación por WhatsApp de esta orden ya no sirve: la decisión se tomó en el sistema
            if (esAprob || esRech) {
                tdb.query(
                    `UPDATE oc_approval_tokens t JOIN ordenes_compra oc ON oc.id = t.orden_compra_id
                     SET t.estado = ?, t.usado_en = NOW() WHERE oc.codigo = ? AND t.estado = 'PENDIENTE'`,
                    [esAprob ? 'APROBADO' : 'RECHAZADO', id], (eTok) => { if (eTok) console.warn('[OC] cerrar enlace de WhatsApp:', eTok.message); });
            }

            // Aviso en el teléfono a Tesorería cuando la orden queda aprobada (monto y cuenta)
            if (esAprob) eventosNotif.avisarOcPagar(tdb, id);
            // Orden de servicio con OT: al aprobarse se asigna sola a esa OT (su costo suma en la OT)
            const asignacion = esAprob ? asignarServicioAOT(tdb, id, actorDe(req)) : Promise.resolve(null);

            // Sincronizar en ordenes_compra y notificar por WhatsApp
            (async () => {
                try {
                    const promiseDb = typeof tdb.promise === 'function' ? tdb.promise() : tdb;
                    const tenantSlug = req.tenantSlug || (req.headers.host ? req.headers.host.split('.')[0] : null);

                    // 1. Obtener teléfonos configurados
                    let tesoreriaPhone = null;
                    let gerenciaPhone = null;
                    let almacenPhone = null;
                    let empresaNombre = null;
                    const [cfgRows] = await promiseDb.query("SELECT clave, valor FROM configuracion_erp WHERE clave IN ('tesoreria_whatsapp', 'gerencia_whatsapp', 'almacen_whatsapp', 'empresa_nombre')");
                    (cfgRows || []).forEach(r => {
                        if (r.clave === 'tesoreria_whatsapp' && r.valor) tesoreriaPhone = r.valor;
                        if (r.clave === 'gerencia_whatsapp' && r.valor) gerenciaPhone = r.valor;
                        if (r.clave === 'almacen_whatsapp' && r.valor) almacenPhone = r.valor;
                        if (r.clave === 'empresa_nombre' && r.valor) empresaNombre = r.valor;
                    });
                    if (!tesoreriaPhone) tesoreriaPhone = process.env.TESORERIA_WHATSAPP || null;
                    if (!gerenciaPhone) gerenciaPhone = process.env.GERENCIA_WHATSAPP || null;
                    if (!almacenPhone) almacenPhone = process.env.ALMACEN_WHATSAPP || null;

                    if (esAprob) {
                        await promiseDb.query(
                            "UPDATE ordenes_compra SET estado = 'APROBADA', aprobado_por = ?, aprobado_en = NOW() WHERE codigo = ?",
                            [aprobadorVal, id]
                        );

                        // Notificar a Tesorería
                        if (tesoreriaPhone) {
                            const [entRows] = await promiseDb.query(
                                `SELECT e.id, e.proveedor_id, e.proveedor_nombre, e.total_pen, e.moneda, e.tipo_cambio, e.motivo_entrada, 
                                        e.cuenta_bancaria_proveedor, e.solicitante, e.creado_por,
                                        p.numero_documento AS proveedor_ruc,
                                        COALESCE((SELECT SUM(d.importe) FROM detalle_entradas_inv d WHERE d.entrada_id = e.id), 0) AS total_original,
                                        COALESCE(oc.monto_total, 0) AS oc_monto_total,
                                        COALESCE(oc.moneda, e.moneda) AS oc_moneda
                                 FROM entradas_inv e
                                 LEFT JOIN proveedores_inv p ON (e.proveedor_id = p.id OR e.proveedor_nombre = p.nombre)
                                 LEFT JOIN ordenes_compra oc ON oc.codigo = e.id
                                 WHERE e.id = ? LIMIT 1`,
                                [id]
                            );
                            const ent = entRows && entRows.length > 0 ? entRows[0] : {};

                            let ruc = ent.proveedor_ruc || '';
                            let provNombre = ent.proveedor_nombre || '';
                            if (!ruc && provNombre) {
                                const matchRuc = provNombre.match(/\b(10|20)\d{9}\b/);
                                if (matchRuc) ruc = matchRuc[0];
                            }

                            let ctaBancaria = ent.cuenta_bancaria_proveedor || '';
                            if (!ctaBancaria && ent.proveedor_id) {
                                try {
                                    const [ctas] = await promiseDb.query("SELECT banco, tipo_cuenta, numero_cuenta, moneda FROM proveedor_cuentas_bancarias WHERE proveedor_id = ? AND estado = 1 ORDER BY principal DESC, id ASC LIMIT 1", [ent.proveedor_id]);
                                    if (ctas && ctas.length > 0) {
                                        ctaBancaria = `${ctas[0].banco} - ${ctas[0].tipo_cuenta || 'Cta'} [${ctas[0].moneda || 'SOLES'}] - ${ctas[0].numero_cuenta}`;
                                    }
                                } catch(e) {}
                            }

                            const monedaFinal = ent.moneda || ent.oc_moneda || 'PEN';
                            const totalOrigParsed = parseFloat(ent.total_original || 0);
                            const totalOcParsed = parseFloat(ent.oc_monto_total || 0);
                            const totalPenParsed = parseFloat(ent.total_pen || 0);
                            const tcParsed = parseFloat(ent.tipo_cambio || 1);

                            let totalAutorizado = 0;
                            if (totalOrigParsed > 0) {
                                totalAutorizado = totalOrigParsed;
                            } else if (totalOcParsed > 0) {
                                totalAutorizado = totalOcParsed;
                            } else if (monedaFinal === 'USD' && tcParsed > 0) {
                                totalAutorizado = totalPenParsed / tcParsed;
                            } else {
                                totalAutorizado = totalPenParsed;
                            }

                            await sendTreasuryNotificationWhatsapp({
                                phone: tesoreriaPhone,
                                ocCode: id,
                                supplier: provNombre,
                                ruc: ruc,
                                total: totalAutorizado || 0,
                                currency: monedaFinal,
                                approverName: aprobadorVal,
                                reason: ent.motivo_entrada || comentario || 'Orden de compra autorizada',
                                bankAccount: ctaBancaria,
                                tenantSlug: tenantSlug,
                                empresaNombre: empresaNombre
                            });
                        }

                        // Confirmación a Almacén / Solicitante
                        const receptorConfirmacion = almacenPhone || gerenciaPhone;
                        if (receptorConfirmacion) {
                            sendDecisionConfirmationWhatsapp({
                                phone: receptorConfirmacion,
                                ocCode: id,
                                status: 'APROBADA',
                                reason: comentario || null,
                                tenantSlug: tenantSlug,
                                empresaNombre: empresaNombre
                            }).catch(() => {});
                        }
                    } else if (esRech || esObs) {
                        const nuevoEstadoOc = esRech ? 'RECHAZADA' : 'OBSERVADA';
                        await promiseDb.query(
                            "UPDATE ordenes_compra SET estado = ?, motivo_rechazo = ? WHERE codigo = ?",
                            [nuevoEstadoOc, comentario || null, id]
                        ).catch(() => {});

                        const receptorConfirmacion = almacenPhone || gerenciaPhone;
                        if (receptorConfirmacion) {
                            sendDecisionConfirmationWhatsapp({
                                phone: receptorConfirmacion,
                                ocCode: id,
                                status: nuevoEstadoOc,
                                reason: comentario || 'Revisar observaciones en el ERP',
                                tenantSlug: tenantSlug,
                                empresaNombre: empresaNombre
                            }).catch(() => {});
                        }
                    }
                } catch(eNotif) {
                    console.error('[WhatsApp Aprobación - Almacén] Error:', eNotif.message);
                }
            })();

            asignacion.then(asig => res.json({ ok: true, estado, aprobado_por: aprobadorVal, asignacion: asig }));
        });
    });

    router.put('/entradas/:id/anular', async (req, res) => {
        const tdb = getDb(req);
        const { id } = req.params;
        const { motivo } = req.body;
        try { await prepararAnulacion(typeof tdb.promise === 'function' ? tdb.promise() : tdb, id); }
        catch (errReenc) { return res.status(errReenc.aviso ? errReenc.status : 500).json({ error: errReenc.message }); }
        // Se guarda quién anuló y cuándo (el aprobador es otra persona y se muestra aparte)
        const quienAnula = String((req.user && (req.user.nombre || req.user.correo)) || (req.body && req.body.usuario) || '').slice(0, 150) || null;
        tdb.query('UPDATE entradas_inv SET estado=?, motivo_anulacion=?, anulado_por=?, fecha_anulacion=NOW() WHERE id=?',
            ['Anulado', String(motivo || '').trim(), quienAnula, id], (err, result) => {
                if (err) return res.status(500).json({ error: err.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', 'MODIFICÓ', req.path); }
                res.json({ ok: true });
            }
        );
    });

    // ── Pre-signed Upload BATCH: genera URLs para subir directo a S3 (patrón idéntico a seguridad/unidades) ──
    router.post('/entradas/:id/archivos/presigned', async (req, res) => {
        try {
            const { getPresignedUploadUrl } = require('../utils/s3');
            const archivos = (req.body && req.body.archivos) || [];
            if (!archivos.length) return res.status(400).json({ error: 'No se enviaron archivos' });

            const bucket = (process.env.AWS_BUCKET_NAME || '').trim();
            const region = (process.env.AWS_REGION || 'us-east-2').trim();

            const urls = await Promise.all(archivos.map(async (arch) => {
                const tipo = arch.tipo || 'voucher';
                const ext = (arch.fileName || 'file.pdf').split('.').pop() || 'pdf';
                const s3Key = `almacen/entradas/${req.params.id}/${tipo}_${Date.now()}_${Math.random().toString(36).substring(2,7)}.${ext}`;
                const uploadUrl = await getPresignedUploadUrl(s3Key, arch.contentType || 'application/pdf', 600);
                const finalUrl = `https://${bucket}.s3.${region}.amazonaws.com/${s3Key}`;
                return { uploadUrl, s3Key, finalUrl, tipo };
            }));

            res.json({ ok: true, urls });
        } catch (e) {
            console.error('Error generando presigned URLs batch:', e);
            res.status(500).json({ error: e.message });
        }
    });

    // ── Confirmar uploads batch: guarda URLs en BD después de subir directo a S3 ──
    router.post('/entradas/:id/archivos/confirmar', async (req, res) => {
        try {
            const tdb = getDb(req);
            const { deleteFromS3, s3KeyFromUrl } = require('../utils/s3');
            const exitosos = (req.body && req.body.exitosos) || [];
            const numOperacionGeneral = ((req.body && req.body.numero_operacion) || '').trim();

            // Obtener estado actual
            const rows = await new Promise((resolve, reject) => {
                tdb.query('SELECT url_voucher, url_cotizacion, url_factura, numero_operacion, estado FROM entradas_inv WHERE id=?',
                    [req.params.id], (err, r) => err ? reject(err) : resolve(r));
            });

            const current = rows && rows[0] ? rows[0] : {};
            const sets = [];
            const params = [];
            let cambiaEstado = false;
            let finalVoucherUrl = null;
            let finalNumeroOperacion = numOperacionGeneral;

            for (const ex of exitosos) {
                const col = `url_${ex.tipo}`;
                if (!['url_voucher', 'url_cotizacion', 'url_factura'].includes(col)) continue;

                // Borrar anterior si existe
                if (current[col]) {
                    const oldKey = s3KeyFromUrl(current[col]);
                    if (oldKey) await deleteFromS3(oldKey).catch(() => {});
                }

                sets.push(`${col}=?`);
                params.push(ex.finalUrl);

                if (ex.tipo === 'voucher') {
                    cambiaEstado = true;
                    finalVoucherUrl = ex.finalUrl;
                    const numOp = (ex.numero_operacion || numOperacionGeneral || '').trim();
                    if (numOp) {
                        finalNumeroOperacion = numOp;
                    }
                }
                if (ex.tipo === 'factura') {
                    sets.push("estado_factura='Factura Entregada'");
                    const docRef = (ex.documento_referencia || (req.body && req.body.documento_referencia) || '').trim();
                    if (docRef) {
                        sets.push("documento_referencia=?");
                        params.push(docRef);
                    }
                }
            }

            if (finalNumeroOperacion) {
                sets.push("numero_operacion=?");
                params.push(finalNumeroOperacion);
            }

            if (cambiaEstado) {
                sets.push("estado='Procesado'");
            }

            if (sets.length) {
                params.push(req.params.id);
                await new Promise((resolve, reject) => {
                    tdb.query(`UPDATE entradas_inv SET ${sets.join(', ')} WHERE id=?`, params, (err) => err ? reject(err) : resolve());
                });
            }

            // Sincronizar automáticamente con tesoreria_caja si se actualizó voucher o numero_operacion
            if (finalVoucherUrl || finalNumeroOperacion) {
                try {
                    const ocId = req.params.id;
                    const setCaja = [];
                    const pCaja = [];
                    if (finalVoucherUrl) {
                        setCaja.push("voucher_url = ?");
                        pCaja.push(finalVoucherUrl);
                    }
                    if (finalNumeroOperacion) {
                        setCaja.push("numero_constancia_deposito = ?");
                        pCaja.push(finalNumeroOperacion);
                    }
                    if (setCaja.length) {
                        pCaja.push(`%${ocId}%`, `%${ocId}%`);
                        const sqlCaja = `UPDATE tesoreria_caja SET ${setCaja.join(', ')} WHERE (descripcion LIKE ? OR observacion LIKE ?)`;
                        await new Promise((resolve) => {
                            tdb.query(sqlCaja, pCaja, (err) => {
                                if (err) console.error('Error sincronizando tesoreria_caja:', err);
                                resolve();
                            });
                        });
                    }
                } catch (errCaja) {
                    console.error('Error sincronizando con tesoreria_caja:', errCaja);
                }
            }

            res.json({ ok: true, estado: cambiaEstado ? 'Procesado' : (current.estado || 'Registrado') });
        } catch (e) {
            console.error('Error confirmando uploads batch:', e);
            res.status(500).json({ error: e.message });
        }
    });

    // ── Upload legacy (fallback via servidor) ──
    router.post('/entradas/:id/archivo/:tipo', _multerInv.single('archivo'), (req, res) => {
        const { tipo } = req.params;
        if (!['voucher', 'cotizacion', 'factura'].includes(tipo)) return res.status(400).json({ error: 'Tipo inválido' });
        if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });

        try {
            const tdb = getDb(req);
            const { uploadToS3, deleteFromS3, s3KeyFromUrl, getPresignedUrl } = require('../utils/s3');
            const col = `url_${tipo}`;
            tdb.query(`SELECT ${col}, numero_operacion, estado FROM entradas_inv WHERE id=?`, [req.params.id], async (err, rows) => {
                if (err) return res.status(500).json({ error: 'DB Error: ' + err.message });
                try {
                    if (rows && rows.length > 0 && rows[0][col]) {
                        const oldKey = s3KeyFromUrl(rows[0][col]);
                        if (oldKey) await deleteFromS3(oldKey).catch(() => { });
                    }
                    const ext = req.file.originalname.split('.').pop() || 'pdf';
                    const s3Key = `almacen/entradas/${req.params.id}/${tipo}_${Date.now()}.${ext}`;
                    const url = await uploadToS3(req.file.buffer, s3Key, req.file.mimetype);

                    // Actualizaciones según el tipo de documento
                    let updateSql = `UPDATE entradas_inv SET ${col}=? WHERE id=?`;
                    let updateParams = [url, req.params.id];
                    const numOp = (req.body && (req.body.numero_operacion || req.body.numero_constancia)) ? String(req.body.numero_operacion || req.body.numero_constancia).trim() : null;

                    if (tipo === 'voucher') {
                        if (numOp) {
                            updateSql = `UPDATE entradas_inv SET ${col}=?, numero_operacion=?, estado='Procesado' WHERE id=?`;
                            updateParams = [url, numOp, req.params.id];
                        } else {
                            updateSql = `UPDATE entradas_inv SET ${col}=?, estado='Procesado' WHERE id=?`;
                        }

                        // Sincronizar tesoreria_caja
                        try {
                            const ocId = req.params.id;
                            let sqlCaja = "UPDATE tesoreria_caja SET voucher_url = ?";
                            const pCaja = [url];
                            if (numOp) {
                                sqlCaja += ", numero_constancia_deposito = ?";
                                pCaja.push(numOp);
                            }
                            sqlCaja += " WHERE (descripcion LIKE ? OR observacion LIKE ?)";
                            pCaja.push(`%${ocId}%`, `%${ocId}%`);
                            tdb.query(sqlCaja, pCaja, () => {});
                        } catch (eCaja) {}

                    } else if (tipo === 'factura') {
                        const docRef = (req.body && (req.body.documento_referencia || req.body.numero_factura)) ? String(req.body.documento_referencia || req.body.numero_factura).trim() : null;
                        if (docRef) {
                            updateSql = `UPDATE entradas_inv SET ${col}=?, documento_referencia=?, estado_factura='Factura Entregada' WHERE id=?`;
                            updateParams = [url, docRef, req.params.id];
                        } else {
                            updateSql = `UPDATE entradas_inv SET ${col}=?, estado_factura='Factura Entregada' WHERE id=?`;
                        }
                    }

                    tdb.query(updateSql, updateParams, async (err2) => {
                        if (err2) return res.status(500).json({ error: 'Update Error: ' + err2.message });
                        const presignedUrl = await getPresignedUrl(s3Key).catch(() => url);
                        // Aviso en el teléfono a Almacén cuando Tesorería sube el comprobante de pago
                        if (tipo === 'voucher') eventosNotif.avisarOcVoucher(tdb, req.params.id);
                        res.json({ ok: true, url, presignedUrl, estado: tipo === 'voucher' ? 'Procesado' : (rows[0] ? rows[0].estado : 'Registrado') });
                    });
                } catch (innerError) {
                    res.status(500).json({ error: 'S3 Error: ' + innerError.message });
                }
            });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    router.delete('/entradas/:id/archivo/:tipo', (req, res) => {
        const { tipo } = req.params;
        if (!['voucher', 'cotizacion', 'factura'].includes(tipo)) return res.status(400).json({ error: 'Tipo inválido' });

        try {
            const tdb = getDb(req);
            const { deleteFromS3, s3KeyFromUrl } = require('../utils/s3');
            const col = `url_${tipo}`;
            tdb.query(`SELECT ${col} FROM entradas_inv WHERE id=?`, [req.params.id], async (err, rows) => {
                if (err) return res.status(500).json({ error: 'DB Error: ' + err.message });
                try {
                    if (rows && rows.length > 0 && rows[0][col]) {
                        const oldKey = s3KeyFromUrl(rows[0][col]);
                        if (oldKey) await deleteFromS3(oldKey).catch(() => { });
                    }
                    let delSql = `UPDATE entradas_inv SET ${col}=NULL WHERE id=?`;
                    if (tipo === 'factura') {
                        delSql = `UPDATE entradas_inv SET ${col}=NULL, documento_referencia=NULL, estado_factura='Factura Pendiente' WHERE id=?`;
                    } else if (tipo === 'voucher') {
                        delSql = `UPDATE entradas_inv SET ${col}=NULL, numero_operacion=NULL WHERE id=?`;
                        // Sincronizar con tesoreria_caja
                        try {
                            const ocId = req.params.id;
                            tdb.query("UPDATE tesoreria_caja SET voucher_url=NULL, numero_constancia_deposito=NULL WHERE (descripcion LIKE ? OR observacion LIKE ?)", [`%${ocId}%`, `%${ocId}%`], () => {});
                        } catch (eCaja) {}
                    }
                    tdb.query(delSql, [req.params.id], (err2) => {
                        if (err2) return res.status(500).json({ error: 'Update Error: ' + err2.message });
                        if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', 'ELIMINÓ', req.path); }
                        res.json({ ok: true });
                    });
                } catch (innerError) {
                    res.status(500).json({ error: 'S3 Error: ' + innerError.message });
                }
            });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // ============================================================
    // ALMACÉN — Salidas
    // ============================================================
    // Control de tiempos de las salidas: cuánto tarda en despacharse lo que se pide y qué pendientes llevan más espera.
    // El despacho se toma de la auditoría (la base guarda created_at en UTC y la auditoría en hora de Lima: de ahí el +5 h).
    router.get('/salidas/tiempos', async (req, res) => {
        try {
            const p = (typeof (req.db || db).promise === 'function' ? (req.db || db).promise() : (req.db || db));
            const dias = Math.min(365, Math.max(7, parseInt(req.query.dias, 10) || 60));
            const [filas] = await p.query(
                `SELECT s.id, s.placa, s.ticket_ot, DATE_FORMAT(DATE_ADD(MIN(l.fecha), INTERVAL 5 HOUR), '%Y-%m-%d') AS dia_despacho,
                        DATE_FORMAT(MIN(l.fecha), '%x-%v') AS semana, TIMESTAMPDIFF(MINUTE, s.created_at, DATE_ADD(MIN(l.fecha), INTERVAL 5 HOUR)) AS minutos
                 FROM salidas_inv s
                 JOIN log_auditoria l ON l.ruta COLLATE utf8mb4_unicode_ci = CONCAT('/almacen/salidas/', s.id) COLLATE utf8mb4_unicode_ci
                      AND l.metodo = 'PUT' AND l.body_resumen LIKE '%despachar%' AND l.status_codigo BETWEEN 200 AND 299
                 WHERE s.created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)
                 GROUP BY s.id, s.placa, s.ticket_ot, s.created_at`, [dias]);
            const mins = filas.map(f => Math.max(0, Number(f.minutos) || 0)).sort((x, y) => x - y);
            const pct = (q) => (mins.length ? mins[Math.min(mins.length - 1, Math.floor(mins.length * q))] : null);
            const cuenta = (f) => mins.filter(f).length;
            const porSemana = new Map();
            for (const f of filas) { const k = f.semana; (porSemana.get(k) || porSemana.set(k, []).get(k)).push(Math.max(0, Number(f.minutos) || 0)); }
            const semanas = [...porSemana.entries()].sort((x, y) => x[0].localeCompare(y[0])).slice(-12).map(([sem, v]) => {
                const o = v.sort((x, y) => x - y);
                return { semana: sem, salidas: o.length, mediana: o[Math.floor(o.length / 2)] };
            });
            const [pend] = await p.query(
                `SELECT s.id, s.placa, s.ticket_ot, s.responsable, s.created_at, TIMESTAMPDIFF(MINUTE, s.created_at, UTC_TIMESTAMP()) AS espera_min,
                        (SELECT COUNT(*) FROM detalle_salidas_inv d WHERE d.salida_id = s.id) AS items
                 FROM salidas_inv s WHERE COALESCE(s.estado, '') NOT IN ('Despachado', 'Anulado') ORDER BY s.created_at ASC LIMIT 60`);
            res.json({
                dias,
                resumen: {
                    medidas: mins.length,
                    mediana_min: pct(0.5), promedio_min: mins.length ? Math.round(mins.reduce((s, x) => s + x, 0) / mins.length) : null, p90_min: pct(0.9),
                    hasta_30m: cuenta(x => x <= 30), hasta_2h: cuenta(x => x > 30 && x <= 120), hasta_1d: cuenta(x => x > 120 && x <= 1440),
                    hasta_3d: cuenta(x => x > 1440 && x <= 4320), mas_3d: cuenta(x => x > 4320),
                },
                semanas,
                pendientes: pend.map(x => ({ id: x.id, placa: x.placa, ot: x.ticket_ot, responsable: x.responsable, creada: x.created_at, espera_min: Math.max(0, Number(x.espera_min) || 0), items: Number(x.items) || 0 })),
            });
        } catch (err) { console.error('[salidas/tiempos]', err.message); res.status(500).json({ error: err.message }); }
    });

    router.get('/salidas', (req, res) => {
        const targetDb = req.db || db;
        const q = (req.query.q || '').trim();

        let whereClause = '';
        let queryParams = [];
        if (q) {
            whereClause = 'WHERE s.id LIKE ?';
            queryParams = [`%${q}%`];
        }

        const limit = q ? '' : 'LIMIT 2000';

        targetDb.query(`SELECT s.*
              FROM salidas_inv s
              ${whereClause}
              ORDER BY s.fecha DESC, s.id DESC ${limit}`, queryParams, (err, rows) => {
            if (err) {
                console.error('Error GET /api/almacen/salidas:', err);
                return res.status(500).json({ error: err.message });
            }

            if (!rows || rows.length === 0) {
                return res.json([]);
            }

            const salidaIds = rows.map(r => r.id);
            targetDb.query(`
                SELECT d.id, d.salida_id, d.inventario_id,
                       COALESCE(i.descripcion, d.descripcion, '') AS descripcion,
                       COALESCE(d.cantidad, 0) AS cantidad,
                       COALESCE(d.costo_unitario, 0) AS costo_unitario,
                       COALESCE(d.moneda, 'PEN') AS moneda,
                       COALESCE(d.importe, d.cantidad * d.costo_unitario, 0) AS importe
                FROM detalle_salidas_inv d
                LEFT JOIN inventario i ON d.inventario_id = i.id
                WHERE d.salida_id IN (?)
                ORDER BY d.id ASC
            `, [salidaIds], (errDet, detRows) => {
                if (errDet) {
                    console.error('Error cargando detalle_salidas_inv:', errDet);
                    return res.status(500).json({ error: errDet.message });
                }

                const itemsBySalida = {};
                (detRows || []).forEach(d => {
                    if (!itemsBySalida[d.salida_id]) itemsBySalida[d.salida_id] = [];
                    itemsBySalida[d.salida_id].push({
                        id: d.id,
                        inventario_id: d.inventario_id || null,
                        descripcion: d.descripcion || null,
                        cantidad: parseFloat(d.cantidad) || 0,
                        costo_unitario: parseFloat(d.costo_unitario) || 0,
                        moneda: d.moneda || 'PEN',
                        importe: parseFloat(d.importe) || 0
                    });
                });

                // El solicitante se guarda como correo, DNI o nombre: se muestra el nombre del usuario
                targetDb.query('SELECT nombre, correo, dni, idUsuario FROM usuarios', (eU, rU) => {
                const nombres = {};
                if (!eU) (rU || []).forEach(u => {
                    if (!u.nombre) return;
                    if (u.correo) nombres[String(u.correo).toLowerCase().trim()] = u.nombre;
                    if (u.dni) nombres[String(u.dni).trim()] = u.nombre;
                    if (u.idUsuario) nombres[String(u.idUsuario)] = u.nombre;
                });
                const result = rows.map(r => {
                    let sol = (r.solicitante_nombre || r.creado_por || '').trim();
                    if (sol && nombres[sol.toLowerCase()]) sol = nombres[sol.toLowerCase()];
                    else if (sol && sol.includes('@')) {
                        let uName = sol.split('@')[0].replace(/[._-]/g, ' ');
                        sol = uName.charAt(0).toUpperCase() + uName.slice(1);
                    }
                    const items = itemsBySalida[r.id] || [];
                    const calcTotal = items.reduce((acc, it) => acc + (parseFloat(it.importe) || (it.cantidad * it.costo_unitario) || 0), 0);
                    const totalPen = (r.total_pen != null && parseFloat(r.total_pen) > 0) ? parseFloat(r.total_pen) : calcTotal;
                    return Object.assign({}, r, { creado_por: sol, items: items, total_pen: totalPen });
                });

                res.json(result);
                });
            });
        });
    });
    router.post('/salidas', (req, res) => {
        const { fecha, tipo_destino, placa, responsable, responsable_id, moneda, tipo_cambio, observaciones, creado_por, items, ticket_ot } = req.body;
        // Todo se escribe en la base de esta empresa (req.db), no en la base por defecto
        const targetDb = getDb(req);

        // Solo se despachan artículos (INV): los servicios (SERV) no salen del almacén
        const servicios = (Array.isArray(items) ? items : []).filter(d => /^SERV/i.test(String(d.inventario_id || '')));
        if (servicios.length) {
            return res.status(400).json({ error: 'Solo se pueden solicitar artículos (INV). Quita los servicios: ' + servicios.map(d => d.inventario_id).join(', ') });
        }

        // Las llantas no salen en una salida directa: se piden con una solicitud (OT) y se despachan eligiendo su código de fuego
        asigLlantas.nombresDeLlantas(promesa(targetDb), items).then(llantasEnSalida => {
        if (llantasEnSalida.length) return res.status(400).json({ error: 'Las llantas se despachan por código de fuego: pídelas con una solicitud de la OT y despáchalas desde Salidas (' + llantasEnSalida.join(', ') + ').' });
        // Sin existencias no sale nada (la salida nace ya despachada, así que aquí es el único control de stock)
        validarStockSalida(targetDb, items, null, (errStk, faltan) => {
            if (errStk) return res.status(500).json({ error: errStk.message });
            if (faltan.length) return res.status(400).json(respuestaSinStock(faltan));

            // La OT debe existir en la base de esta empresa
            if (ticket_ot) {
                targetDb.query('SELECT estado FROM ordenes_trabajo WHERE id_ot = ?', [ticket_ot], (errOT, rowsOT) => {
                    if (errOT) return res.status(500).json({ error: errOT.message });
                    if (!rowsOT.length) return res.status(400).json({ error: 'La OT ' + ticket_ot + ' no existe' });
                    // Bloqueo removido: Permitir salidas a OT cerradas para regularizaciones de almacén
                    crearSalida();
                });
            } else {
                crearSalida();
            }
        });
        }).catch(eLl => res.status(500).json({ error: eLl.message }));

        // Costo promedio ponderado del inventario para cada repuesto (S/); luego se crea la salida con ese costo
        function costearItemsSalida(lista, cb) {
            const ids = [...new Set((lista || []).map(d => d.inventario_id).filter(Boolean))];
            if (!ids.length) return cb();
            targetDb.query('SELECT id, costo_soles, costo_referencial FROM inventario WHERE id IN (?)', [ids], (err, rows) => {
                if (!err && rows) {
                    const mapa = new Map(rows.map(r => [String(r.id), r]));
                    lista.forEach(d => {
                        const inv = d.inventario_id ? mapa.get(String(d.inventario_id)) : null;
                        if (!inv) return;
                        const costo = Number(inv.costo_soles) || Number(inv.costo_referencial) || 0;
                        if (costo > 0) { d.costo_unitario = costo; d.moneda = 'PEN'; delete d.importe; }
                    });
                }
                cb();
            });
        }
        function crearSalida() {
            if (items && items.length && !items.__costeados) {
                return costearItemsSalida(items, () => { items.__costeados = true; crearSalida(); });
            }
            const anio = new Date(fecha || Date.now()).getFullYear();
            const tc = parseFloat(tipo_cambio) || 1;
            const solUser = creado_por || req.body.usuario || req.body.solicitante || (req.user && req.user.nombre) || null;
            _generarCodigoAlmacen('SAL', anio, (err, id) => {
                if (err) return res.status(500).json({ error: err.message });
                const total_pen = _calcularTotalPen(items || [], tc, moneda);
                targetDb.query('INSERT INTO salidas_inv (id,fecha,tipo_destino,placa,responsable,responsable_id,moneda,tipo_cambio,total_pen,observaciones,creado_por,ticket_ot) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
                    [id, fecha || hoyLima(), tipo_destino, placa || null, responsable || null,
                        responsable_id || null, moneda || 'PEN', tc || null, total_pen, observaciones || null, solUser, ticket_ot || null],
                    (err2) => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        auditar(targetDb, actorDe(req), {
                            action: 'CREATE', entity: 'warehouse-exit', entityId: id,
                            summary: `Registró la salida ${id}${tipo_destino ? ` a ${tipo_destino}` : ''}${placa ? ` de la unidad ${placa}` : ''}${ticket_ot ? ` para la OT ${ticket_ot}` : ''}${(responsable || solUser) ? `, solicitada por ${responsable || solUser}` : ''}`,
                            changes: diff({}, { destino: tipo_destino || null, placa: placa || null, ot: ticket_ot || null, solicitante: responsable || solUser || null, total_pen, moneda: moneda || 'PEN' },
                                ['destino', 'placa', 'ot', 'solicitante', 'total_pen', 'moneda']),
                        });
                        const registrar = () => {
                            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); }
                            res.json({ ok: true, id });
                        };
                        if (!items || !items.length) return registrar();
                        // Resolver inventario_id por descripción para items sin código
                        const descsSalida = items.filter(d => !d.inventario_id && d.descripcion).map(d => d.descripcion);
                        const resolverSalida = (cb) => {
                            if (!descsSalida.length) return cb({});
                            targetDb.query('SELECT id, descripcion FROM inventario WHERE descripcion IN (?) AND activo = 1', [descsSalida], (e, rows) => {
                                const mapa = {};
                                if (!e && rows) rows.forEach(r => { mapa[r.descripcion] = r.id; });
                                cb(mapa);
                            });
                        };
                        resolverSalida((mapaInvSal) => {
                            const dVals = items.map(d => {
                                const invId = d.inventario_id || mapaInvSal[d.descripcion] || null;
                                return [id, invId, d.descripcion || null,
                                    parseFloat(d.cantidad) || 0, parseFloat(d.costo_unitario) || 0, d.moneda || moneda || 'PEN',
                                    parseFloat(d.importe) || ((parseFloat(d.cantidad) || 0) * (parseFloat(d.costo_unitario) || 0))];
                            });
                            targetDb.query('INSERT INTO detalle_salidas_inv (salida_id,inventario_id,descripcion,cantidad,costo_unitario,moneda,importe) VALUES ?', [dVals], (errDet) => {
                                // Sin líneas la salida no rebaja stock, pero su total sí suma al costo de la OT:
                                // si el detalle falla, se deshace la cabecera y no queda una salida a medias
                                if (errDet) {
                                    return targetDb.query('DELETE FROM salidas_inv WHERE id = ?', [id], () =>
                                        res.status(500).json({ error: 'No se pudo guardar el detalle de la salida: ' + errDet.message }));
                                }
                                registrar();
                            });
                        });
                    });
            }, targetDb);
        } // fin crearSalida
    });
    router.put('/salidas/:id', (req, res) => {
        const { id } = req.params;
        const { accion, motivo } = req.body;
        if (accion === 'anular') {
            const motivoFinal = (motivo && String(motivo).trim()) ? String(motivo).trim() : 'Anulado por el usuario';
            const targetDb = getDb(req);
            targetDb.query('UPDATE salidas_inv SET estado=?, motivo_anulacion=? WHERE id=?',
                ['Anulado', motivoFinal, id], (err, result) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (!result.affectedRows) return res.status(404).json({ error: 'No encontrado' });
                    lotesInv.devolverSalida(promesa(targetDb), id).catch(eLote => console.error('[lotes anular salida]', eLote.message));
                    // Las llantas asignadas a esta salida vuelven a estar disponibles (las ya instaladas no se tocan)
                    asigLlantas.liberarDeSalida(promesa(targetDb), id, `Salida anulada: ${motivoFinal}`).catch(eAsig => console.error('[liberar llantas anular]', eAsig.message));
                    if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
                });
        } else if (accion === 'despachar') {
            const { item_ids } = req.body;
            const targetDb = getDb(req);

            const sqlDetalleConStock = `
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

            // Solo se despacha lo que sigue pendiente: si otra persona ya lo despachó (o lo anuló) no se vuelve a descontar ni a costear
            targetDb.query('SELECT estado FROM salidas_inv WHERE id = ?', [id], (errEst, rowsEst) => {
            if (errEst) return res.status(500).json({ error: errEst.message });
            if (!rowsEst || !rowsEst.length) return res.status(404).json({ error: 'La salida no existe' });
            if (String(rowsEst[0].estado || '') !== 'Pendiente') return res.status(409).json({ error: `La salida ${id} ya está ${String(rowsEst[0].estado || '').toLowerCase()}. Actualiza la lista.` });
            targetDb.query(sqlDetalleConStock, [id], (errStk, rowsStk) => {
                if (errStk) return res.status(500).json({ error: errStk.message });
                if (!rowsStk || !rowsStk.length) return res.status(404).json({ error: 'La salida no tiene artículos para despachar' });

                // Filtrar según item_ids seleccionados si se proporcionan
                let aDespachar = rowsStk;
                let quedanPendientes = [];

                if (Array.isArray(item_ids) && item_ids.length > 0) {
                    const idSet = new Set(item_ids.map(Number));
                    aDespachar = rowsStk.filter(r => idSet.has(Number(r.detalle_id)));
                    quedanPendientes = rowsStk.filter(r => !idSet.has(Number(r.detalle_id)));

                    if (aDespachar.length === 0) {
                        return res.status(400).json({ error: 'Debes seleccionar al menos un repuesto para despachar.' });
                    }
                }

                // Salidas grandes o caras: no se entregan sin escanear (más de 5 artículos o más de S/ 500)
                if (req.body && req.body.verificacion === 'sin_escanear') {
                    const montoSalida = rowsStk.reduce((s, r) => s + (Number(r.importe) || (Number(r.cantidad) || 0) * (Number(r.costo_unitario) || 0)), 0);
                    if (rowsStk.length > 5 || montoSalida > 500) {
                        return res.status(400).json({ error: 'Esta salida tiene más de 5 artículos o pasa de S/ 500: escanea los artículos para despacharla.' });
                    }
                }

                // Despacho parcial de una línea: se entrega menos de lo pedido y el resto queda pendiente en una salida nueva
                const cantidadesParciales = (req.body && req.body.cantidades && typeof req.body.cantidades === 'object') ? req.body.cantidades : {};
                const restos = [];
                for (const r of aDespachar) {
                    const q = Number(cantidadesParciales[r.detalle_id]);
                    if (cantidadesParciales[r.detalle_id] === undefined) continue;
                    const orig = parseFloat(r.cantidad) || 0;
                    if (!Number.isFinite(q) || q <= 0 || q > orig + 1e-9) return res.status(400).json({ error: 'Cantidad parcial inválida.' });
                    if (q < orig - 1e-9) {
                        const cu = parseFloat(r.costo_unitario) || 0;
                        restos.push({ detalle_id: r.detalle_id, entregada: q, importeEntregada: q * cu, resto: orig - q, importeResto: (orig - q) * cu });
                        r.cantidad = q; r.importe = q * cu;
                    }
                }

                // Validar stock solo para los repuestos que se van a despachar
                const sinStock = [];
                aDespachar.forEach(it => {
                    const stockDisp = it.stock_actual != null ? parseFloat(it.stock_actual) : 0;
                    const cantReq = parseFloat(it.cantidad || 0);
                    if (cantReq > stockDisp) {
                        sinStock.push({ id: it.inv_id || it.inventario_id || '', descripcion: it.descripcion || it.inv_desc || it.inventario_id || '', pedido: cantReq, disponible: stockDisp <= 0 ? 0 : stockDisp, ocs: [] });
                    }
                });

                if (sinStock.length > 0) {
                    // El aviso dice qué falta y, si hay compras sin recepcionar, con sus códigos
                    const conId = sinStock.filter(f => f.id);
                    const responder = () => res.status(400).json(respuestaSinStock(sinStock));
                    return conId.length ? ocsPorRecibir(targetDb, conId, responder) : responder();
                }

                // Lotes elegidos en el picking (los que se escanearon): se validan antes de despachar
                const lotesElegidos = (req.body && req.body.lotes && typeof req.body.lotes === 'object') ? req.body.lotes : {};
                const detallesLotes = aDespachar.map(r => ({ detalle_id: r.detalle_id, inventario_id: r.inv_id || r.inventario_id, cantidad: Number(r.cantidad) || 0, descripcion: r.descripcion }));
                // Costea con lotes lo despachado y recién entonces responde; si los lotes fallan, el despacho ya hecho se respeta
                // Llantas: cada una sale con su código de fuego, que queda ligado a la OT y a la placa de la salida
                let llantasValidadas = [];
                const costearYResponder = (respuesta) => lotesInv.aplicarDespacho(promesa(targetDb), id, detallesLotes, lotesElegidos)
                    .catch(eLote => console.error('[lotes despacho]', id, eLote.message))
                    .then(() => asigLlantas.asignarDespacho(promesa(targetDb), id, llantasValidadas, req.body && req.body.usuario)
                        .catch(eAsig => console.error('[asignación de llantas]', id, eAsig.message)))
                    .then(() => respuesta());
                return lotesInv.validarElegidos(promesa(targetDb), detallesLotes, lotesElegidos).then(errLote => {
                    if (errLote) return res.status(400).json({ error: errLote });
                    // Las líneas que son llantas exigen los códigos de fuego exactos de lo que se entrega
                    return asigLlantas.validarDespacho(promesa(targetDb), detallesLotes, req.body && req.body.llantas)
                        .then(v => { llantasValidadas = v; return continuarDespacho(); });
                }).catch(eLote => res.status(eLote.status || 500).json({ error: eLote.message, ...(eLote.llantas_requeridas ? { llantas_requeridas: eLote.llantas_requeridas } : {}) }));

                function continuarDespacho() {
                // Proceder con el despacho
                if (quedanPendientes.length > 0 || restos.length > 0) {
                    // Despacho parcial: Consultar cabecera original
                    targetDb.query('SELECT * FROM salidas_inv WHERE id = ?', [id], (errCab, rowsCab) => {
                        if (errCab || !rowsCab.length) return res.status(500).json({ error: 'Error al obtener cabecera de salida' });
                        const cab = rowsCab[0];
                        const anio = new Date(cab.fecha || Date.now()).getFullYear();

                        _generarCodigoAlmacen('SAL', anio, (errCod, nuevoId) => {
                            if (errCod) return res.status(500).json({ error: 'Error al generar folio para ítems pendientes' });

                            const tc = parseFloat(cab.tipo_cambio) || 1;
                            const totalPendientePen = quedanPendientes.reduce((acc, it) => acc + ((parseFloat(it.importe) || (parseFloat(it.cantidad || 0) * parseFloat(it.costo_unitario || 0)))), 0) + restos.reduce((a, x) => a + x.importeResto, 0);
                            const totalDespachadoPen = aDespachar.reduce((acc, it) => acc + ((parseFloat(it.importe) || (parseFloat(it.cantidad || 0) * parseFloat(it.costo_unitario || 0)))), 0);

                            // Insertar nueva salida con estado 'Pendiente' para los ítems restantes
                            targetDb.query(
                                'INSERT INTO salidas_inv (id, fecha, tipo_destino, placa, responsable, responsable_id, moneda, tipo_cambio, total_pen, observaciones, creado_por, ticket_ot, estado) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
                                [
                                    nuevoId, cab.fecha, cab.tipo_destino, cab.placa, cab.responsable, cab.responsable_id,
                                    cab.moneda || 'PEN', tc, totalPendientePen,
                                    (cab.observaciones ? cab.observaciones + ' ' : '') + `(Separado de ${id})`,
                                    cab.creado_por, cab.ticket_ot, 'Pendiente'
                                ],
                                (errIns) => {
                                    if (errIns) return res.status(500).json({ error: 'Error al registrar salida pendiente restante' });

                                    // Mover los registros de detalle no despachados a la nueva salida
                                    const idsMover = quedanPendientes.map(r => r.detalle_id);
                                    const moverDetalles = (cb) => idsMover.length ? targetDb.query('UPDATE detalle_salidas_inv SET salida_id = ? WHERE id IN (?)', [nuevoId, idsMover], cb) : cb(null);
                                    moverDetalles((errUpdDet) => {
                                        if (errUpdDet) console.error('Error moviendo detalles:', errUpdDet);
                                        const pr = promesa(targetDb);
                                        (async () => {
                                            for (const x of restos) {
                                                await pr.query('UPDATE detalle_salidas_inv SET cantidad = ?, importe = ? WHERE id = ?', [x.entregada, x.importeEntregada, x.detalle_id]);
                                                await pr.query('INSERT INTO detalle_salidas_inv (salida_id, inventario_id, descripcion, cantidad, costo_unitario, moneda, importe) SELECT ?, inventario_id, descripcion, ?, costo_unitario, moneda, ? FROM detalle_salidas_inv WHERE id = ?', [nuevoId, x.resto, x.importeResto, x.detalle_id]);
                                            }
                                        })().catch(e => { console.error('[despacho parcial de línea]', id, e.message); }).then(() => {

                                        // Marcar la salida original como Despachada y actualizar su total
                                        targetDb.query("UPDATE salidas_inv SET estado='Despachado', total_pen=? WHERE id=?", [totalDespachadoPen, id], (errFinal) => {
                                            if (errFinal) return res.status(500).json({ error: errFinal.message });

                                            // Normalizar inventario_id si faltara
                                            targetDb.query(
                                                `UPDATE detalle_salidas_inv d
                                                 INNER JOIN inventario i ON (i.descripcion = d.descripcion OR LEFT(d.descripcion, CHAR_LENGTH(i.id)) = i.id) AND i.activo = 1
                                                 SET d.inventario_id = i.id
                                                 WHERE d.salida_id = ? AND (d.inventario_id IS NULL OR d.inventario_id = '')`,
                                                [id], () => { }
                                            );

                                            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { 
                                                logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', 'MODIFICÓ', req.path); 
                                            }
                                            costearYResponder(() => {
                                            abrirOcPorQuiebreSalida(getDb(req), id);
                                            res.json({ ok: true, parcial: true, nuevo_pendiente_id: nuevoId, despachado_id: id });
                                            });
                                        });
                                        });
                                    });
                                }
                            );
                        });
                    });
                } else {
                    // Despacho total de todos los artículos
                    targetDb.query("UPDATE salidas_inv SET estado='Despachado' WHERE id=?", [id], (err, result) => {
                        if (err) return res.status(500).json({ error: err.message });
                        if (!result.affectedRows) return res.status(404).json({ error: 'No encontrado' });

                        // Normalizar inventario_id si faltara
                        targetDb.query(
                            `UPDATE detalle_salidas_inv d
                             INNER JOIN inventario i ON (i.descripcion = d.descripcion OR LEFT(d.descripcion, CHAR_LENGTH(i.id)) = i.id) AND i.activo = 1
                             SET d.inventario_id = i.id
                             WHERE d.salida_id = ? AND (d.inventario_id IS NULL OR d.inventario_id = '')`,
                            [id], () => { }
                        );

                        if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { 
                            logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', 'MODIFICÓ', req.path); 
                        }
                        costearYResponder(() => {
                        abrirOcPorQuiebreSalida(getDb(req), id);
                        res.json({ ok: true, parcial: false });
                        });
                    });
                }
                }
            });
            });
        } else if (accion === 'editar') {
            const { fecha, tipo_destino, placa, responsable, ticket_ot, observaciones, items, moneda, tipo_cambio } = req.body;
            const tc = parseFloat(tipo_cambio) || 1;
            const total_pen = _calcularTotalPen(items || [], tc, moneda);
            // Al editar tampoco puede quedar stock negativo (sus propias cantidades ya despachadas se devuelven antes de comparar)
            return validarStockSalida(getDb(req), items, id, (errStk, faltan) => {
              if (errStk) return res.status(500).json({ error: errStk.message });
              if (faltan.length) return res.status(400).json(respuestaSinStock(faltan));
              const lotesDevueltos = lotesInv.devolverSalida(promesa(getDb(req)), id).catch(eLote => console.error('[lotes editar salida]', eLote.message));
            getDb(req).query(`UPDATE salidas_inv SET fecha=?, tipo_destino=?, placa=?, responsable=?, ticket_ot=?, observaciones=?, moneda=?, tipo_cambio=?, total_pen=? WHERE id=?`,
                [fecha || null, tipo_destino || null, placa || null, responsable || null, ticket_ot || null, observaciones || null, moneda || 'PEN', tc, total_pen, id],
                (err) => {
                    if (err) return res.status(500).json({ error: err.message });
                    getDb(req).query('DELETE FROM detalle_salidas_inv WHERE salida_id=?', [id], (err2) => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        if (!items || !items.length) {
                            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', 'MODIFICÓ', req.path); }
                            return res.json({ ok: true, id });
                        }
                        const dVals = items.map(d => {
                            return [id, d.inventario_id || null, d.descripcion || null,
                                parseFloat(d.cantidad) || 0, parseFloat(d.costo_unitario) || 0, d.moneda || moneda || 'PEN',
                                parseFloat(d.importe) || ((parseFloat(d.cantidad) || 0) * (parseFloat(d.costo_unitario) || 0))];
                        });
                        getDb(req).query('INSERT INTO detalle_salidas_inv (salida_id,inventario_id,descripcion,cantidad,costo_unitario,moneda,importe) VALUES ?', [dVals], (err3) => {
                            if (err3) return res.status(500).json({ error: err3.message });
                            if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', 'MODIFICÓ', req.path); }
                            lotesDevueltos.then(() => lotesInv.reaplicarSiDespachada(promesa(getDb(req)), id)).catch(eLote => console.error('[lotes editar salida]', eLote.message)).then(() => res.json({ ok: true, id }));
                        });
                    });
                });
            });
        } else {
            res.status(400).json({ error: 'Acción no válida' });
        }
    });
    router.delete('/salidas/:id', (req, res) => {
        const { id } = req.params;
        lotesInv.devolverSalida(promesa(getDb(req)), id).catch(eLote => console.error('[lotes eliminar salida]', eLote.message));
        asigLlantas.liberarDeSalida(promesa(getDb(req)), id, 'Salida eliminada').catch(eAsig => console.error('[liberar llantas eliminar]', eAsig.message));
        getDb(req).query('DELETE FROM detalle_salidas_inv WHERE salida_id=?', [id], (err) => {
            if (err) return res.status(500).json({ error: err.message });
            getDb(req).query('DELETE FROM salidas_inv WHERE id=?', [id], (err2) => {
                if (err2) return res.status(500).json({ error: err2.message });
                if (typeof logAudit === 'function' && (req.body && req.body.usuario)) { logAudit((req.body && req.body.usuario), req.baseUrl ? req.baseUrl.split('/').pop() : 'sistema', req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'ACCIÓN', req.path); } res.json({ ok: true });
            });
        });
    });

    // ============================================================
    // ALMACÉN — Kardex (movimientos por artículo)
    // ============================================================
    router.get('/kardex/:inventario_id', (req, res) => {
        const id = req.params.inventario_id;
        const targetDb = getDb(req);

        targetDb.query("SELECT stock_regularizado, costo_referencial, moneda, DATE_FORMAT(fecha_regularizacion, '%Y-%m-%d %H:%i:%s') AS fecha_regularizacion FROM inventario WHERE id=?", [id], (e2, inv) => {
            if (e2) return res.status(500).json({ error: e2.message });
            const base = parseFloat(inv[0]?.stock_regularizado || 0);
            const regDate = inv[0]?.fecha_regularizacion || null;

            targetDb.query(`
            SELECT 'Entrada' AS tipo, e.fecha, e.created_at, e.id AS doc_id, e.proveedor_nombre AS contraparte, d.cantidad, d.costo_unitario, d.moneda, d.importe, e.tipo_cambio, ((? IS NULL) OR COALESCE(e.created_at, e.fecha) > ?) AS posterior
            FROM detalle_entradas_inv d JOIN entradas_inv e ON e.id=d.entrada_id
            WHERE d.inventario_id=? AND (e.estado IS NULL OR e.estado != 'Anulado') AND (e.tipo_orden = 'Entrada directa' OR e.tipo_orden = 'Ajuste')
            UNION ALL
            SELECT 'Recepción OC' AS tipo, DATE(r.fecha_recepcion) AS fecha, r.fecha_recepcion AS created_at, r.oc_id AS doc_id, CONCAT('Recepción OC / ', COALESCE(r.almacen,'Principal'), ' - ', COALESCE(r.usuario,'')) AS contraparte, dr.cantidad_recibida AS cantidad, dr.costo_unitario, dr.moneda, (dr.cantidad_recibida * dr.costo_unitario) AS importe, e.tipo_cambio, ((? IS NULL) OR COALESCE(r.created_at, r.fecha_recepcion) > ?) AS posterior
            FROM detalle_recepciones_oc dr 
            JOIN recepciones_oc r ON r.id=dr.recepcion_id
            JOIN entradas_inv e ON e.id=r.oc_id
            WHERE dr.inventario_id=? AND (e.estado IS NULL OR (e.estado != 'Anulado' AND LOWER(e.estado) NOT LIKE '%anul%' AND LOWER(e.estado) NOT LIKE '%rechaz%'))
            UNION ALL
            SELECT 'Salida' AS tipo, s.fecha, s.created_at, s.id AS doc_id, CONCAT(s.tipo_destino,' / ',COALESCE(s.placa,s.responsable,'—')) AS contraparte, d.cantidad, d.costo_unitario, d.moneda, d.importe, s.tipo_cambio, ((? IS NULL) OR COALESCE(s.created_at, s.fecha) > ?) AS posterior
            FROM detalle_salidas_inv d JOIN salidas_inv s ON s.id=d.salida_id
            WHERE d.inventario_id=? AND (s.estado IS NULL OR s.estado = 'Despachado')
            ORDER BY fecha ASC, created_at ASC, doc_id ASC
        `, [regDate, regDate, id, regDate, regDate, id, regDate, regDate, id], (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                // Igual que el stock actual: el saldo arranca en la última regularización (stock_regularizado)
                // y solo suma o resta los movimientos posteriores a ella. Lo anterior ya está dentro de esa base.
                let saldo = base;
                let promedio = inv[0] && inv[0].moneda !== 'USD' ? (parseFloat(inv[0].costo_referencial) || 0) : 0;
                const movimientos = [];
                if (regDate) {
                    movimientos.push({
                        tipo: 'Regularización', fecha: regDate, created_at: regDate, doc_id: null,
                        contraparte: 'Stock físico (regularización)', cantidad: 0,
                        costo_unitario: null, costo_unitario_soles: null,
                        costo_promedio: +promedio.toFixed(4), saldo: parseFloat(saldo.toFixed(4)),
                        valor_saldo: +(Math.max(saldo, 0) * promedio).toFixed(2),
                    });
                }
                rows.filter(r => Number(r.posterior) === 1).forEach(r => {
                    const cant = parseFloat(r.cantidad || 0);
                    const tc = String(r.moneda || '').toUpperCase() === 'USD' ? (parseFloat(r.tipo_cambio) || 1) : 1;
                    if (r.tipo === 'Entrada' || r.tipo === 'Recepción OC') {
                        const unitSoles = (parseFloat(r.costo_unitario) || 0) * tc;
                        const nuevoSaldo = saldo + cant;
                        promedio = saldo > 0 ? (saldo * promedio + cant * unitSoles) / nuevoSaldo : unitSoles;
                        saldo = nuevoSaldo;
                        r.costo_unitario_soles = +unitSoles.toFixed(4);
                    } else {
                        saldo -= cant;
                        r.costo_unitario_soles = +promedio.toFixed(4);
                    }
                    r.costo_promedio = +promedio.toFixed(4);
                    r.valor_saldo = +(Math.max(saldo, 0) * promedio).toFixed(2);
                    r.saldo = parseFloat(saldo.toFixed(4));
                    movimientos.push(r);
                });
                res.json({ stock_base: base, fecha_regularizacion: regDate, movimientos });
            });
        });
    });

    // ============================================================
    // ALMACÉN — RECEPCIÓN DE ÓRDENES DE COMPRA
    // ============================================================
    router.get('/recepciones-oc', async (req, res) => {
        try {
            const targetDb = req.db || db;
            // 1. Órdenes que llegan a recepción:
            //    - Al contado: solo cuando ya están pagadas / procesadas (flujo de siempre).
            //    - A crédito: desde que Gerencia las aprueba (V°B), sin esperar el pago. Si se anulan o rechazan, no salen.
            const sqlOCs = `
            SELECT e.*, 
                   COALESCE(SUM(de.cantidad), 0) AS total_items_oc,
                   COUNT(DISTINCT de.id) AS total_renglones
            FROM entradas_inv e
            LEFT JOIN detalle_entradas_inv de ON de.entrada_id = e.id
            WHERE (
                LOWER(COALESCE(e.estado, '')) IN ('procesado', 'procesada', 'pagado', 'pagada')
                OR (
                    LOWER(COALESCE(e.condicion_pago, '')) LIKE 'a cr%'
                    AND (LOWER(COALESCE(e.estado, '')) LIKE 'aprob%' OR LOWER(COALESCE(e.estado, '')) LIKE 'autoriz%')
                )
            )
            GROUP BY e.id
            ORDER BY e.fecha DESC, e.id DESC
        `;

            targetDb.query(sqlOCs, async (errOC, ocs) => {
                if (errOC) return res.status(500).json({ error: errOC.message });
                // Las órdenes de servicio no se recepcionan: solo quedan las de reencauche (que reciben llantas)
                const idsServ = (ocs || []).filter(o => esOrdenServicio(o.tipo_orden)).map(o => o.id);
                if (idsServ.length) {
                    const conReenc = new Set();
                    try {
                        const [rr] = await (typeof targetDb.promise === 'function' ? targetDb.promise() : targetDb).query('SELECT DISTINCT oc_id FROM neumaticos_reencauche_oc WHERE oc_id IN (?)', [idsServ]);
                        rr.forEach(x => conReenc.add(x.oc_id));
                    } catch (eR) { /* sin órdenes de reencauche */ }
                    ocs = ocs.filter(o => !esOrdenServicio(o.tipo_orden) || conReenc.has(o.id));
                }
                const idsOC = (ocs || []).map(o => o.id);
                if (!idsOC.length) return res.json([]);

                // 2. Obtener todas las recepciones registradas agrupadas por OC
                const sqlRecs = `
                SELECT r.id AS recepcion_id, dr.id AS detalle_id, TIMESTAMPDIFF(MINUTE, r.created_at, NOW()) AS minutos_desde_registro, r.oc_id, r.fecha_recepcion, r.usuario, r.almacen, r.sustento_url, r.observacion, r.tipo_recepcion,
                       dr.inventario_id, COALESCE(i.descripcion, dr.descripcion) AS descripcion, dr.cantidad_recibida, dr.costo_unitario, dr.moneda
                FROM recepciones_oc r
                JOIN detalle_recepciones_oc dr ON dr.recepcion_id = r.id
                LEFT JOIN inventario i ON i.id = dr.inventario_id
                WHERE r.oc_id IN (?)
                ORDER BY r.fecha_recepcion ASC
            `;

                targetDb.query(sqlRecs, [idsOC], async (errRec, recRows) => {
                    if (errRec) return res.status(500).json({ error: errRec.message });

                    // Mapear recepciones por oc_id
                    const recMap = {};
                    (recRows || []).forEach(row => {
                        if (!recMap[row.oc_id]) recMap[row.oc_id] = { items_recibidos: 0, historial: [] };
                        recMap[row.oc_id].items_recibidos += parseFloat(row.cantidad_recibida || 0);
                        recMap[row.oc_id].historial.push(row);
                    });

                    // Traer detalle completo de ítems por cada OC
                    const sqlDetalle = `
                    SELECT de.entrada_id AS oc_id, de.inventario_id, de.descripcion, de.cantidad, de.costo_unitario, de.moneda, de.importe,
                           i.descripcion AS inv_nombre, i.unidad
                    FROM detalle_entradas_inv de
                    LEFT JOIN inventario i ON i.id = de.inventario_id
                    WHERE de.entrada_id IN (?)
                `;

                    targetDb.query(sqlDetalle, [idsOC], async (errDet, detRows) => {
                        if (errDet) return res.status(500).json({ error: errDet.message });

                        const itemsPorOC = {};
                        (detRows || []).forEach(d => {
                            if (!itemsPorOC[d.oc_id]) itemsPorOC[d.oc_id] = [];
                            itemsPorOC[d.oc_id].push(d);
                        });

                        // Llantas en la reformadora por orden de servicio de reencauche, agrupadas por orden y servicio
                        const llantasReenc = {};
                        const lineasReencauche = new Set();
                        try {
                            const [todasReenc] = await targetDb.promise().query('SELECT DISTINCT oc_id, inventario_id FROM neumaticos_reencauche_oc WHERE oc_id IN (?)', [idsOC]);
                            todasReenc.forEach(r => lineasReencauche.add(`${r.oc_id}|${r.inventario_id}`));
                            const [filasReenc] = await targetDb.promise().query(
                                "SELECT oc_id, inventario_id, id_neumatico FROM neumaticos_reencauche_oc WHERE oc_id IN (?) AND estado = 'en_reformadora' ORDER BY id_neumatico", [idsOC]);
                            if (filasReenc.length) {
                                const [hv] = await targetDb.promise().query(
                                    'SELECT id_neumatico, codigo_llanta, marca, modelo, medida, vida FROM neumaticos_hoja_vida WHERE id_neumatico IN (?)', [filasReenc.map(r => r.id_neumatico)]);
                                const hojas = new Map(hv.map(h => [h.id_neumatico, h]));
                                for (const r of filasReenc) {
                                    const h = hojas.get(r.id_neumatico) || {};
                                    const clave = `${r.oc_id}|${r.inventario_id}`;
                                    (llantasReenc[clave] = llantasReenc[clave] || []).push({
                                        id_neumatico: r.id_neumatico, codigo: h.codigo_llanta || r.id_neumatico,
                                        marca: h.marca || null, modelo: h.modelo || null, medida: h.medida || null, vida: h.vida || 'R0',
                                    });
                                }
                            }
                        } catch (errReenc) { /* sin la migración 14 no hay órdenes de reencauche */ }

                        const { getPresignedUrl, s3KeyFromUrl } = require('../utils/s3');

                        // Armar lista enriquecida con estado de progreso de recepción
                        const resultado = await Promise.all((ocs || []).map(async oc => {
                            const recInfo = recMap[oc.id] || { items_recibidos: 0, historial: [] };
                            const todasLasLineas = itemsPorOC[oc.id] || [];
                            const lineasServicio = todasLasLineas.filter(it => esLineaServicio(it.inventario_id) && !lineasReencauche.has(`${oc.id}|${it.inventario_id}`));
                            const itemsOC = todasLasLineas.filter(it => !lineasServicio.includes(it));
                            // Una orden solo de servicios no tiene nada que recepcionar
                            if (!itemsOC.length) return null;

                            let totalPedido = 0;

                            // Detalle de ítems con sus saldos de recepción (lo recibido se reparte entre las líneas del mismo artículo)
                            const recibidoPorLinea = repartirRecibidoPorLinea(itemsOC, recInfo.historial);
                            const totalRecibido = recibidoPorLinea.reduce((a, b) => a + b, 0);
                            const itemsCalculados = itemsOC.map((it, idxLinea) => {
                                const cantPedida = parseFloat(it.cantidad || 0);
                                totalPedido += cantPedida;

                                // Cuánto se ha recibido de esta línea
                                const recibidosItem = recibidoPorLinea[idxLinea];

                                const pendiente = Math.max(0, cantPedida - recibidosItem);
                                return {
                                    inventario_id: it.inventario_id || '',
                                    // Nombre completo del inventario (con código, unidades y marca); la línea de la orden solo guarda el nombre corto
                                    descripcion: it.inv_nombre || it.descripcion || 'Ítem sin descripción',
                                    unidad: it.unidad || 'UND',
                                    pedido: cantPedida,
                                    recepcionado: recibidosItem,
                                    pendiente: pendiente,
                                    costo_unitario: parseFloat(it.costo_unitario || 0),
                                    moneda: it.moneda || oc.moneda || 'PEN',
                                    // Línea SERV de reencauche: las llantas por resolver (aprobada o rechazada) al recepcionar
                                    llantas_reencauche: llantasReenc[`${oc.id}|${it.inventario_id}`] || undefined
                                };
                            });

                            // Firmar URLs de fotos de sustento en S3 para el historial
                            const historialFirmado = await Promise.all((recInfo.historial || []).map(async h => {
                                const firmadas = await Promise.all(urlsDeSustento(h.sustento_url).map(async u => {
                                    const k = s3KeyFromUrl(u);
                                    return k ? await getPresignedUrl(k, 3600).catch(() => u) : u;
                                }));
                                return {
                                    ...h,
                                    sustento_url_presigned: firmadas[0] || null,
                                    sustentos: firmadas
                                };
                            }));

                            // Determinar estado de recepción
                            let estadoRecepcion = 'PENDIENTE';
                            if (totalRecibido > 0 && totalRecibido < totalPedido) {
                                estadoRecepcion = 'PARCIAL';
                            } else if (totalPedido > 0 && totalRecibido >= totalPedido) {
                                estadoRecepcion = 'COMPLETO';
                            }

                            let fechaOCFinal = oc.fecha;
                            const raw = oc.created_at || oc.fecha;
                            if (raw) {
                                try {
                                    const d = new Date(String(raw).includes('T') ? raw : String(raw).replace(' ', 'T'));
                                    if (!isNaN(d.getTime())) {
                                        const dateStr = d.toLocaleDateString('es-PE', { day: '2-digit', month: 'short', year: 'numeric' });
                                        const timeStr = d.toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', hour12: true });
                                        fechaOCFinal = (d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0) ? dateStr : `${dateStr} ${timeStr}`;
                                    }
                                } catch (e) {
                                    fechaOCFinal = String(raw);
                                }
                            }

                            // Día de la orden en hora de Lima (AAAA-MM-DD): sirve para filtrar por fechas
                            let fechaIso = null;
                            try {
                                const dIso = new Date(String(raw).includes('T') ? raw : String(raw).replace(' ', 'T'));
                                if (!isNaN(dIso.getTime())) fechaIso = dIso.toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
                            } catch (e) { fechaIso = null; }

                            return {
                                id: oc.id,
                                fecha: fechaOCFinal,
                                fecha_iso: fechaIso,
                                proveedor: oc.proveedor_nombre || 'PROVEEDOR GENERAL',
                                solicitante: oc.solicitante || oc.autoriza || 'ALMACÉN / MANTENIMIENTO',
                                usuario_creacion: oc.creado_por || 'SISTEMA',
                                autoriza: oc.autoriza || oc.solicitante || '-',
                                almacen: oc.almacen || 'Principal',
                                moneda: oc.moneda || 'PEN',
                                // TC de la compra (si es en dólares): la recepción valoriza con este mismo TC
                                tipo_cambio: parseFloat(oc.tipo_cambio) || null,
                                importe: parseFloat(oc.total_pen || 0),
                                condicion_pago: oc.condicion_pago || 'Al contado',
                                dias_credito: oc.dias_credito || null,
                                estado_oc: (oc.estado || 'PAGADA').toUpperCase(),
                                // Servicios de la orden: no se recepcionan, se asignan en la orden de trabajo
                                servicios_cantidad: lineasServicio.length,
                                servicios_importe: lineasServicio.reduce((a, it) => a + (parseFloat(it.cantidad || 0) * parseFloat(it.costo_unitario || 0)), 0),
                                total_pedido: totalPedido,
                                total_recibido: totalRecibido,
                                estado_recepcion: estadoRecepcion,
                                progreso_label: `${estadoRecepcion} (${totalRecibido}/${totalPedido})`,
                                items: itemsCalculados,
                                historial_recepciones: historialFirmado
                            };
                        }));

                        res.json(resultado.filter(Boolean));
                    });
                });
            });
        } catch (e) {
            console.error('Error en GET /api/almacen/recepciones-oc:', e);
            res.status(500).json({ error: e.message });
        }
    });

    // Registrar entrega / recepción (parcial o completa) de una OC
    router.post('/recepciones-oc/registrar', _multerInv.fields([{ name: 'sustentos', maxCount: 12 }, { name: 'sustento', maxCount: 1 }]), async (req, res) => {
        try {
            const { oc_id, fecha_recepcion, usuario, almacen, observacion, items_json } = req.body;
            if (!oc_id) return res.status(400).json({ error: 'N° de Orden de Compra requerido' });

            let items = [];
            try { items = JSON.parse(items_json || '[]'); } catch (e) { items = []; }
            if (!items.length) return res.status(400).json({ error: 'No se recibieron productos a recepcionar' });

            const targetDb = req.db || db;

            // Una orden de servicio no se recepciona (aunque lleve artículos): solo la de reencauche, con sus llantas
            {
                const [[ocFila]] = await (typeof targetDb.promise === 'function' ? targetDb.promise() : targetDb).query('SELECT tipo_orden FROM entradas_inv WHERE id = ? LIMIT 1', [oc_id]).catch(() => [[null]]);
                if (ocFila && esOrdenServicio(ocFila.tipo_orden) && !items.some(it => Array.isArray(it.llantas_reencauche) && it.llantas_reencauche.length)) {
                    return res.status(400).json({ error: 'Las órdenes de servicio no se recepcionan: el servicio se asigna a su orden de trabajo.' });
                }
            }
            // Los servicios (SERV-…) no se recepcionan; solo la línea de reencauche (con sus llantas) entra en esta pantalla
            const servicios = items.filter(it => esLineaServicio(it.inventario_id) && !(Array.isArray(it.llantas_reencauche) && it.llantas_reencauche.length));
            if (servicios.length) {
                return res.status(400).json({ error: 'Los servicios no se recepcionan: se asignan en la orden de trabajo. Quita: ' + servicios.map(it => it.inventario_id).join(', ') });
            }

            // La evidencia es obligatoria: al menos una foto o documento (guía, factura, foto de la mercadería)
            const archivos = [...((req.files && req.files.sustentos) || []), ...((req.files && req.files.sustento) || [])];
            if (!archivos.length) {
                return res.status(400).json({ error: 'Adjunta al menos una foto o documento de sustento de la recepción (guía, factura o foto de la mercadería).' });
            }

            // Todas las evidencias a AWS S3; la cabecera guarda la lista de URLs
            const { uploadToS3 } = require('../utils/s3');
            const marca = Date.now();
            const urlsSustento = await Promise.all(archivos.map((arch, i) => {
                const ext = (arch.originalname.split('.').pop() || 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
                return uploadToS3(arch.buffer, `almacen/recepciones_oc/${oc_id}/${marca}_${i + 1}.${ext}`, arch.mimetype);
            }));
            const sustentoUrl = JSON.stringify(urlsSustento);

            let fechaHoraSQL;
            if (fecha_recepcion) {
                // Reemplazar 'T' por espacio y asegurar formato YYYY-MM-DD HH:mm:ss
                fechaHoraSQL = fecha_recepcion.replace('T', ' ');
                if (fechaHoraSQL.length === 16) fechaHoraSQL += ':00';
            } else {
                const ahora = new Date();
                const yyyy = ahora.getFullYear();
                const mm = String(ahora.getMonth() + 1).padStart(2, '0');
                const dd = String(ahora.getDate()).padStart(2, '0');
                const hh = String(ahora.getHours()).padStart(2, '0');
                const min = String(ahora.getMinutes()).padStart(2, '0');
                const ss = String(ahora.getSeconds()).padStart(2, '0');
                fechaHoraSQL = `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss}`;
            }

            // Determinar si esta entrega completa la orden o es parcial
            const totalRecepcionadoAhora = items.reduce((sum, it) => sum + (parseFloat(it.cantidad_recibida) || 0), 0);
            const tipoRecepcion = req.body.tipo_recepcion || 'TOTAL';

            // Triple afectación en UNA transacción: costo promedio del inventario, O/C (vencimiento y estado) y
            // cabecera + detalle de la recepción (de ahí salen el stock y el kardex). Si algo falla, no queda nada a medias.
            const conn = await targetDb.promise().getConnection();
            let recepcionId = null;
            try {
                await conn.beginTransaction();

                // Valorización: costo promedio ponderado en soles, tipo de cambio del día y vencimiento de la cuenta por pagar
                const [ocRows] = await conn.query('SELECT id, codigo, moneda, condicion_pago, dias_credito, estado FROM ordenes_compra WHERE codigo = ? LIMIT 1 FOR UPDATE', [oc_id]);
                const oc = ocRows[0] || null;

                // Nunca se recibe más de lo pedido: por artículo, lo de ahora + lo ya recibido no puede pasar de la cantidad de la orden
                if (oc) {
                    const [lineasOC] = await conn.query('SELECT inventario_id, descripcion, cantidad FROM detalle_entradas_inv WHERE entrada_id = ?', [oc.codigo]);
                    const [yaRecibido] = await conn.query('SELECT inventario_id, descripcion, SUM(cantidad_recibida) AS recibido FROM detalle_recepciones_oc WHERE oc_id = ? GROUP BY inventario_id, descripcion', [oc_id]);
                    const claveLinea = x => String(x.inventario_id || x.descripcion || '');
                    const pedidoPor = new Map();
                    (lineasOC || []).forEach(l => pedidoPor.set(claveLinea(l), (pedidoPor.get(claveLinea(l)) || 0) + (parseFloat(l.cantidad) || 0)));
                    const recibidoPor = new Map();
                    (yaRecibido || []).forEach(r => recibidoPor.set(claveLinea(r), (recibidoPor.get(claveLinea(r)) || 0) + (parseFloat(r.recibido) || 0)));
                    const ahoraPor = new Map();
                    items.forEach(it => ahoraPor.set(claveLinea(it), (ahoraPor.get(claveLinea(it)) || 0) + (parseFloat(it.cantidad_recibida) || 0)));
                    for (const [k, ahora] of ahoraPor) {
                        if (!pedidoPor.has(k)) continue;
                        const saldo = pedidoPor.get(k) - (recibidoPor.get(k) || 0);
                        if (ahora > saldo + 1e-9) {
                            await conn.rollback();
                            return res.status(400).json({ error: `No se puede recepcionar más de lo pedido: de «${(items.find(it => claveLinea(it) === k) || {}).descripcion || k}» queda por recibir ${Math.max(0, saldo)} y se intentó ${ahora}.` });
                        }
                    }
                }

                const esUSD = oc ? oc.moneda === 'USD' : items.some(it => String(it.moneda || '').toUpperCase() === 'USD');
                let tipoCambio = parseFloat(req.body.tipo_cambio) || 0;
                // Si la compra en dólares tiene su propio TC (el de la entrada que generó la OC), la recepción usa ese:
                // así el costo del inventario y el total de la OC salen con el mismo tipo de cambio
                if (esUSD && oc) {
                    const [entOC] = await conn.query('SELECT tipo_cambio FROM entradas_inv WHERE id = ? LIMIT 1', [oc.codigo]);
                    const tcOC = parseFloat(entOC && entOC[0] && entOC[0].tipo_cambio) || 0;
                    if (tcOC > 0) tipoCambio = tcOC;
                }
                if (esUSD && !(tipoCambio > 0)) {
                    // Sin tipo de cambio: el de la SUNAT del día
                    tipoCambio = (await tipoCambioSunat()).venta;
                }
                const fechaDia = fechaHoraSQL.slice(0, 10);
                const idsInv = [...new Set(items.map(it => it.inventario_id).filter(Boolean))];
                const stockPrevio = new Map();
                if (idsInv.length) {
                    // Stock antes de esta recepción (mismo cálculo del inventario; se filtra por id dentro de la consulta)
                    const sqlIds = _stockSQL.replace(/WHERE i\.activo=1\s*ORDER BY i\.id\s*$/, 'WHERE i.activo=1 AND i.id IN (?) ORDER BY i.id');
                    const [filas] = await conn.query(sqlIds, [idsInv]);
                    (filas || []).forEach(fr => stockPrevio.set(String(fr.id), {
                        stock: Math.max(0, Number(fr.stock_actual) || 0),
                        costo: Number(fr.costo_soles) || Number(fr.costo_referencial) || 0,
                    }));
                }
                for (const it of items) {
                    const cant = parseFloat(it.cantidad_recibida) || 0;
                    if (!it.inventario_id || !(cant > 0)) continue;
                    const moneda = String(it.moneda || (oc && oc.moneda) || 'PEN').toUpperCase();
                    const unitarioSoles = (parseFloat(it.costo_unitario) || 0) * (moneda === 'USD' ? tipoCambio : 1);
                    const prev = stockPrevio.get(String(it.inventario_id)) || { stock: 0, costo: 0 };
                    const total = prev.stock + cant;
                    const promedio = total > 0 ? (prev.stock * prev.costo + cant * unitarioSoles) / total : unitarioSoles;
                    await conn.query(
                        'UPDATE inventario SET costo_soles = ?, tipo_cambio = COALESCE(?, tipo_cambio) WHERE id = ?',
                        [Math.round(promedio * 10000) / 10000, moneda === 'USD' ? tipoCambio : null, it.inventario_id]
                    );
                }
                if (oc) {
                    const vence = fechaVencimiento(fechaDia, oc.condicion_pago, oc.dias_credito);
                    const nuevoEstado = tipoRecepcion === 'TOTAL' ? 'RECIBIDA' : oc.estado;
                    await conn.query(
                        'UPDATE ordenes_compra SET fecha_vencimiento = COALESCE(fecha_vencimiento, ?), estado = ? WHERE id = ?',
                        [vence, nuevoEstado, oc.id]
                    );
                }

                // 1. Cabecera de la recepción
                const [cab] = await conn.query(
                    `INSERT INTO recepciones_oc (oc_id, fecha_recepcion, usuario, almacen, sustento_url, observacion, tipo_recepcion)
                     VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    [oc_id, fechaHoraSQL, usuario || 'Almacén Central', almacen || 'Principal', sustentoUrl, observacion || null, tipoRecepcion]
                );
                recepcionId = cab.insertId;

                // 2. Detalle de la recepción
                const detalleVals = items.map(it => [
                    recepcionId,
                    oc_id,
                    it.inventario_id || null,
                    it.descripcion || 'Ítem recepcionado',
                    parseFloat(it.cantidad_recibida) || 0,
                    parseFloat(it.costo_unitario) || 0,
                    it.moneda || 'PEN',
                    it.almacen || almacen || 'Principal'
                ]);
                await conn.query(
                    `INSERT INTO detalle_recepciones_oc (recepcion_id, oc_id, inventario_id, descripcion, cantidad_recibida, costo_unitario, moneda, almacen)
                     VALUES ?`,
                    [detalleVals]
                );

                // 2a. Lotes: cada línea recepcionada abre un lote NUEVO con su costo en soles (Lote 1, Lote 2…)
                for (const it of items) {
                    try {
                        const cantLote = parseFloat(it.cantidad_recibida) || 0;
                        if (!it.inventario_id || !(cantLote > 0)) continue;
                        const monLote = String(it.moneda || (oc && oc.moneda) || 'PEN').toUpperCase();
                        const unitLote = (parseFloat(it.costo_unitario) || 0) * (monLote === 'USD' ? tipoCambio : 1);
                        await lotesInv.crearLote(conn, { inventario_id: it.inventario_id, cantidad: cantLote, costo_unitario: unitLote, origen: 'RECEPCION', recepcion_id: recepcionId, entrada_id: oc_id, fecha: fechaHoraSQL });
                    } catch (eLote) { console.error('[lotes recepción]', eLote.message); }
                }

                // 2b. Orden de servicio de reencauche: cada llanta vuelve aprobada (R+1 a Reencauche, con el costo de la línea) o rechazada
                await resolverReencaucheDeRecepcion(conn, {
                    ocId: oc_id, recepcionId, items, usuario: usuario || 'Almacén Central', fecha: fechaHoraSQL, tipoRecepcion,
                    tipoCambio: esUSD ? tipoCambio : 1,
                });

                // 3. Llantas que llegan: cada unidad entra a Neumáticos como "Sin código de fuego" (flujo aprobado)
                const lineasLlanta = items.map((it, i) => ({ it, linea: i + 1 })).filter(x => x.it.inventario_id);
                if (lineasLlanta.length) {
                    const [arts] = await conn.query('SELECT id, familia, marca FROM inventario WHERE id IN (?)', [lineasLlanta.map(x => x.it.inventario_id)]);
                    const porId = new Map(arts.map(a => [a.id, a]));
                    for (const { it, linea } of lineasLlanta) {
                        const art = porId.get(it.inventario_id);
                        if (!art || String(art.familia || '').trim().toUpperCase() !== 'NEUMATICOS') continue;
                        // Solo si es de verdad una llanta (con medida y sin ser servicio); parches, válvulas y aros no crean llantas
                        await crearLlantasDeRecepcion(conn, {
                            recepcionId, linea, inventarioId: art.id, familia: art.familia, marca: art.marca,
                            cantidad: it.cantidad_recibida, costoUnitario: it.costo_unitario,
                            tipoCambio: String(it.moneda || (oc && oc.moneda) || 'PEN').toUpperCase() === 'USD' ? tipoCambio : 1,
                            usuario: usuario || 'Almacén Central', fecha: fechaHoraSQL,
                        });
                    }
                }

                await conn.commit();
            } catch (errTx) {
                await conn.rollback().catch(() => {});
                throw errTx;
            } finally {
                conn.release();
            }

            // 3. Auditoría del sistema ERP
            if (typeof logAudit === 'function' && usuario) {
                logAudit(usuario, 'almacen/recepcion-compras', 'CREÓ', `/api/almacen/recepciones-oc/registrar (${oc_id})`);
            }

            res.json({
                ok: true,
                mensaje: 'Recepción registrada y stock actualizado con éxito',
                recepcion_id: recepcionId,
                sustento_url: sustentoUrl,
                sustentos: urlsSustento
            });
        } catch (err) {
            console.error('Error al registrar recepción de OC:', err);
            res.status(err.aviso ? err.status : 500).json({ error: err.message });
        }
    });

    // ── Eliminar una entrega / recepción de OC ──────────────────────
    router.delete('/recepciones-oc/:id', async (req, res) => {
        const { id } = req.params;
        const { usuario } = req.body || {};
        const targetDb = req.db || db;

        try {
            targetDb.query('SELECT *, TIMESTAMPDIFF(MINUTE, created_at, NOW()) AS minutos_desde_registro FROM recepciones_oc WHERE id = ?', [id], async (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!rows || rows.length === 0) return res.status(404).json({ error: 'Registro de recepción no encontrado' });

                const rec = rows[0];
                const oc_id = rec.oc_id;

                // Norma: pasadas 24 horas la entrega ya no se revierte (ni parcial ni total). Se recepciona lo que falta y Sistemas corrige el error.
                if (Number(rec.minutos_desde_registro) > HORAS_PARA_REVERTIR_RECEPCION * 60 && !esAdminDeSesion(req)) {
                    return res.status(403).json({ error: 'Pasó más de un día desde que se registró esta entrega, así que ya no se puede revertir. Recepciona lo que falte y pide a Sistemas que corrija el error.' });
                }

                // Llantas que dio de alta esta recepción: se quitan solo si ninguna se ha movido
                try {
                    await borrarLlantasDeRecepcion(targetDb, rec.id);
                } catch (errLl) {
                    return res.status(409).json({ error: errLl.message });
                }
                try { await lotesInv.quitarRecepcion(promesa(targetDb), rec.id); } catch (eLote) { console.error('[lotes revertir recepción]', eLote.message); }

                // Borrar foto de S3 si existe
                if (rec.sustento_url) {
                    try {
                        const { deleteFromS3, s3KeyFromUrl } = require('../utils/s3');
                        for (const u of urlsDeSustento(rec.sustento_url)) {
                            const key = s3KeyFromUrl(u);
                            if (key) await deleteFromS3(key);
                        }
                    } catch (eS3) {
                        console.warn('Error al borrar sustento de S3:', eS3.message);
                    }
                }

                // Borrar detalle y cabecera
                targetDb.query('DELETE FROM detalle_recepciones_oc WHERE recepcion_id = ?', [id], (errDet) => {
                    if (errDet) return res.status(500).json({ error: errDet.message });

                    targetDb.query('DELETE FROM recepciones_oc WHERE id = ?', [id], (errCab) => {
                        if (errCab) return res.status(500).json({ error: errCab.message });

                        if (typeof logAudit === 'function' && usuario) {
                            logAudit(usuario, 'almacen/recepcion-compras', 'ELIMINÓ', `/api/almacen/recepciones-oc/${id} (OC: ${oc_id})`);
                        }

                        res.json({ ok: true, mensaje: 'Entrega eliminada y stock actualizado correctamente' });
                    });
                });
            });
        } catch (err) {
            console.error('Error al eliminar recepción de OC:', err);
            res.status(500).json({ error: err.message });
        }
    });

    // ============================================================
    // ALMACÉN DE FLOTA — almacén virtual por unidad (asignar / devolver)
    // ============================================================
    require('./almacen-flota')(router, { getDb, logAudit, generarCodigo: _generarCodigoAlmacen, stockSQL: _stockSQL, multer: _multerInv });

    router.use((err, req, res, next) => {
        console.error('Almacen Router Error:', err);
        res.status(500).json({ error: 'Router Error: ' + err.message, stack: err.stack });
    });

    return router;
};

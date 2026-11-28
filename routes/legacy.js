const express = require('express');
const zlib = require('zlib');
const { normalizarTipo } = require('../utils/tipo_unidad');
const { crearResolutorPlacas } = require('../services/wialon_placas');
const { hoyLima } = require('../services/horaLima');
const router = express.Router();


module.exports = (db, broadcast, logAudit) => {

// ── IN-MEMORY CACHE (HIGH PERFORMANCE ERP SPEEDUP) ───────────────
// Caché POR EMPRESA (antes era una sola para todas: una empresa podía recibir las inspecciones
// o las posiciones GPS de otra mientras la caché estaba vigente).
const _cachePorEmpresa = new Map();
// Direcciones ya geocodificadas, por posición redondeada (≈110 m): no se vuelven a pedir a Wialon
const _geoCache = new Map();
const claveGeo = (lat, lng) => `${Number(lat).toFixed(3)},${Number(lng).toFixed(3)}`;
const guardarGeo = (coord, texto) => { if (_geoCache.size > 20000) _geoCache.clear(); _geoCache.set(claveGeo(coord.lat, coord.lon), texto); };
const _ce = (req) => {
    const k = (req && (req.tenantSlug || (req.tenantInfo && req.tenantInfo.db_name))) || 'default';
    if (!_cachePorEmpresa.has(k)) _cachePorEmpresa.set(k, { insp: null, inspTime: 0, inspVuelo: null, wialon: null, wialonTime: 0, wialonVuelo: null });
    return _cachePorEmpresa.get(k);
};
const INSP_CACHE_TTL = 45000; // 45s
// Token y URL de Wialon de la empresa (integraciones_api; si no hay, el .env)
function credencialesWialon(tdb) {
    const leer = (clave) => new Promise((resolve) => {
        tdb.query("SELECT valor FROM integraciones_api WHERE clave = ? LIMIT 1", [clave], (err, rows) => resolve(rows && rows[0] && rows[0].valor ? String(rows[0].valor).trim() : ''));
    });
    return Promise.all([leer('wialon_token'), leer('wialon_url')]).then(([t, u]) => ({
        token: t || process.env.WIALON_TOKEN || '',
        baseUrl: u || 'https://hst-api.wialon.us/wialon/ajax.html'
    }));
}
// Sensores de nivel de combustible de una unidad (campo `sens` de Wialon, flag 4096).
// Solo cuentan los que miden en %: es el dato que entrega la telemetría. Se refleja tal cual, sin convertir ni calcular nada.
// Los de tanque en galones/litros (Tanque P/S, Combustible Total) NO se usan: si el sensor en % marca 0 la unidad no tiene telemetría
// y se deja vacío, en vez de inventar un porcentaje a partir de otro sensor.
function candidatosCombustible(sens) {
    const lista = Object.values(sens || {}).filter(x => x && x.id != null);
    const nombre = (x) => String(x.n || '').toLowerCase();
    const metrica = (x) => String(x.m || '').trim().toLowerCase();
    const malo = /consum|tasa|rate|rendim|acumul|presi|temp/i;
    const esComb = (x) => /(combust|fuel|diesel|tanque|tank)/i.test(nombre(x));
    const pct = lista.filter(x => !malo.test(nombre(x)) && esComb(x) && (metrica(x) === '%' || /%/.test(nombre(x))));
    // Sin sensor en %: el de nivel de combustible en galones o litros (por ejemplo el «Combustible Total» de los Thermo King)
    const enVolumen = lista.filter(x => x.t === 'fuel level' && /^(gal|gl|l|lt|lts|litros|galones)$/.test(metrica(x)) && !malo.test(nombre(x)) && !pct.includes(x));
    return [...pct, ...enVolumen];
}
// Temperaturas de las unidades refrigeradas (Thermo King): «Sensor T° - 1», «Sensor T° - 2». Puede marcar 0 o menos de cero.
const sensoresTemperatura = (sens) => Object.values(sens || {}).filter(x => x && x.id != null && /^sensor\s*t/i.test(String(x.n || '').trim())).sort((a, b) => String(a.n).localeCompare(String(b.n)));
async function valorTemperatura(baseUrl, sid, unitId, sensor) {
    try {
        const r = await (await fetch(`${baseUrl}?svc=unit/calc_last_message&params=${encodeURIComponent(JSON.stringify({ unitId, sensorId: sensor.id, flags: 0 }))}&sid=${sid}`)).json();
        let v = typeof r === 'number' ? r : (r && typeof r === 'object' ? (r[sensor.id] != null ? r[sensor.id] : Object.values(r)[0]) : null);
        if (Array.isArray(v)) v = v[0];
        // Wialon marca «sin lectura» con un número enorme (≈ -348201)
        if (typeof v === 'number' && isFinite(v) && v > -100 && v < 200) return Math.round(v * 10) / 10;
    } catch (e) { /* sin lectura */ }
    return null;
}
async function valorSensorUltimo(baseUrl, sid, unitId, sensor) {
    try {
        const r = await (await fetch(`${baseUrl}?svc=unit/calc_last_message&params=${encodeURIComponent(JSON.stringify({ unitId, sensorId: sensor.id, flags: 0 }))}&sid=${sid}`)).json();
        let v = typeof r === 'number' ? r : (r && typeof r === 'object' ? (r[sensor.id] != null ? r[sensor.id] : Object.values(r)[0]) : null);
        if (Array.isArray(v)) v = v[0];
        // 0,00 exacto = sensor sin lectura; en % no puede pasar de 100
        if (typeof v === 'number' && isFinite(v) && v > 0 && v > -1e5) return (String(sensor.m || '').trim() === '%' && v > 100) ? null : v;
    } catch (e) { /* sin lectura */ }
    return null;
}
// Sesión de Wialon que se reutiliza entre consultas seguidas del historial, UNA POR TOKEN (cada empresa tiene el suyo): se renueva sola a los 3 minutos
// sin uso o si Wialon la rechaza. Dentro de una sesión va una sola consulta a la vez: calc_sensors usa los mensajes que dejó cargados la última consulta.
const sesionesHistorial = new Map();
function sesionDe(clave) {
    let s = sesionesHistorial.get(clave);
    if (!s) { s = { sid: null, uso: 0, ok: 0, cola: Promise.resolve() }; sesionesHistorial.set(clave, s); }
    return s;
}
function tomarTurnoHistorial(clave) {
    const s = sesionDe(clave);
    let liberar;
    const anterior = s.cola;
    s.cola = new Promise(r => { liberar = r; });
    return anterior.then(() => liberar);
}
// Sensor de combustible de cada unidad: se guarda 30 minutos (cambia muy poco y buscarlo cuesta varias consultas a Wialon)
const sensorCombustibleCache = new Map();
async function sidHistorial(baseUrl, token, nueva) {
    const s = sesionDe(baseUrl + '|' + token);
    if (!nueva && s.sid && Date.now() - s.uso < 3 * 60 * 1000) {
        s.uso = Date.now();
        return s.sid;
    }
    const login = await (await fetch(`${baseUrl}?svc=token/login&params=${encodeURIComponent(JSON.stringify({ token }))}`)).json();
    if (!login || !login.eid) { s.sid = null; return null; }
    s.sid = login.eid; s.uso = Date.now(); s.ok = Date.now();
    return login.eid;
}

async function elegirSensorValido(baseUrl, sid, unitId, sens) {
    const c = candidatosCombustible(sens);
    for (const sensor of c) {
        const valor = await valorSensorUltimo(baseUrl, sid, unitId, sensor);
        if (valor != null) return { sensor, valor };
    }
    return { sensor: null, valor: null }; // el sensor en % marca 0 o no existe: sin telemetría de combustible
}
const WIALON_CACHE_TTL = 4000; // 4s de refresco ultra rápido para tiempo real y animación fluida

function parseMesInt(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'number') return isNaN(val) ? null : val;
    let n = parseInt(val, 10);
    if (!isNaN(n)) return n;
    const str = String(val).trim().toLowerCase();
    const meses = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
    const idx = meses.indexOf(str);
    if (idx !== -1) return idx + 1;
    return null;
}

function generarIdFleetrunUnico(placa, tipoMp, fecha, cb, tdb) {
    const anio = new Date().getFullYear();
    const prefix = `Prev-${anio}-`;
    (tdb || db).query(
        `SELECT idRegistro FROM fleetrun WHERE idRegistro LIKE ? ORDER BY idRegistro DESC LIMIT 1`,
        [`${prefix}%`],
        (err, rows) => {
            let seq = 1;
            if (!err && rows.length) {
                const lastId = rows[0].idRegistro;
                const lastSeq = parseInt(lastId.split('-').pop(), 10);
                if (!isNaN(lastSeq)) seq = lastSeq + 1;
            }
            cb(`${prefix}${String(seq).padStart(4, '0')}`);
        }
    );
}

// ── Sincronización Automática de Hallazgos hacia RF y OT activa (Exclusivo Marsisa) ──
async function procesarHallazgosInspeccion(tdb, req, nextId, datos) {
    try {
        const tenantSlug = (req.tenantSlug || (req.tenantInfo && req.tenantInfo.slug) || (req.headers && (req.headers['x-tenant-id'] || req.headers['x-tenant-slug'])) || '').toLowerCase();
        const host = (req.headers && req.headers.host ? req.headers.host : '').toLowerCase();
        const isMarsisa = tenantSlug.includes('marsisa') || host.includes('marsisa') || tenantSlug === 'master';
        
        if (!isMarsisa) {
            return;
        }

        let detalles = [];
        try {
            detalles = typeof datos.detalles_json === 'string' ? JSON.parse(datos.detalles_json) : (datos.detalles_json || []);
        } catch(e) {}

        const fallas = detalles.filter(d => {
            const st = String(d.estado || '').toUpperCase().trim();
            return st === 'FALLA' || st === 'MAL' || st === 'M' || st === 'NO CONFORME' || 
                   (d.observacion && d.observacion.trim().length > 2 && st !== 'OK' && st !== 'SIN DATOS' && st !== 'REGISTRADO');
        });

        if (!fallas.length) return;

        const placa = (datos.placa || '').trim().toUpperCase();
        if (!placa) return;

        let isRemolque = false;
        try {
            const [pRows] = await tdb.promise().query("SELECT motora, tipo FROM placas WHERE UPPER(placa) = ? LIMIT 1", [placa]);
            if (pRows && pRows.length > 0) {
                const p = pRows[0];
                const motora = String(p.motora || '').toLowerCase();
                const tipo = String(p.tipo || '').toLowerCase();
                if (motora.includes('no') || tipo.includes('remolque') || tipo.includes('carreta') || tipo.includes('semirremolque') || tipo.includes('furgon') || tipo.includes('plataforma') || tipo.includes('tolva') || tipo.includes('cisterna')) {
                    isRemolque = true;
                }
            }
        } catch(e) {}

        const fechaStr = new Date().toLocaleDateString('es-PE', { day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit' });
        const fallasParaRF = fallas.map(f => {
            const obsText = (f.observacion || f.obs || '').trim() || `Hallazgo en ${f.item} (${nextId})`;
            return {
                sistema: f.categoria || 'Inspección Mecánica',
                item: f.item || 'Componente inspeccionado',
                obs: obsText,
                observacion: obsText,
                estado: 'FALLA',
                foto: (f.foto && f.foto.startsWith('http') && f.foto.length > 30) ? f.foto : null,
                fecha: fechaStr,
                origen_inspeccion: nextId,
                backlog_id: null
            };
        });

        // 1. Revisar si la unidad tiene una OT activa
        const [otsActivas] = await tdb.promise().query(
            "SELECT ticket_entrada, id_ot, id_rampa, placa FROM ordenes_trabajo WHERE UPPER(placa) = ? AND estado IN ('Abierto', 'Pendiente', 'En Proceso', 'En Rampa', 'Pausada') ORDER BY fecha_ingreso DESC, ticket_entrada DESC LIMIT 1",
            [placa]
        );

        if (otsActivas && otsActivas.length > 0) {
            const ot = otsActivas[0];
            const otId = ot.id_ot || ot.ticket_entrada;
            console.log(`🔗 Auto-Sync Inspección: Placa ${placa} tiene OT activa (${otId}). Vinculando fallas a trabajos_ot...`);

            for (const f of fallasParaRF) {
                const descTrabajo = `[${f.sistema}] ${f.item}: ${f.obs}`;
                await tdb.promise().query(
                    `INSERT INTO trabajos_ot (ticket_visita, tipo_trabajo, sistema_vehiculo, detalle_trabajo, trabajo_realizado, tecnico, costo, placa, fecha_trabajo)
                     VALUES (?, 'Correctivo', ?, ?, ?, ?, 0, ?, CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00'))`,
                    [otId, f.sistema, descTrabajo, descTrabajo, datos.tecnico || '', placa]
                );
            }
            if (typeof broadcast === 'function') broadcast('taller', 'actualizar');
            return;
        }

        // 2. Revisar si la unidad tiene un Reporte de Fallas activo
        const [rfsActivos] = await tdb.promise().query(
            "SELECT id, folio, fallas_tracto_json, fallas_remolque_json, fallas_libres_text FROM reportes_fallas WHERE (UPPER(placa_tracto) = ? OR UPPER(placa_remolque) = ?) AND estado IN ('Pendiente', 'Registrado', 'En Espera') ORDER BY id DESC LIMIT 1",
            [placa, placa]
        );

        if (rfsActivos && rfsActivos.length > 0) {
            const rf = rfsActivos[0];
            if (isRemolque) {
                let existentesR = [];
                try { existentesR = JSON.parse(rf.fallas_remolque_json || '[]'); } catch(e) {}
                const unificadosR = [...existentesR, ...fallasParaRF];
                await tdb.promise().query(
                    "UPDATE reportes_fallas SET fallas_remolque_json = ? WHERE id = ?",
                    [JSON.stringify(unificadosR), rf.id]
                );
            } else {
                let existentesT = [];
                try { existentesT = JSON.parse(rf.fallas_tracto_json || '[]'); } catch(e) {}
                const unificadosT = [...existentesT, ...fallasParaRF];
                await tdb.promise().query(
                    "UPDATE reportes_fallas SET fallas_tracto_json = ? WHERE id = ?",
                    [JSON.stringify(unificadosT), rf.id]
                );
            }
            console.log(`🔗 Auto-Sync Inspección: Placa ${placa} anexada al RF ${rf.folio}`);
            if (typeof broadcast === 'function') broadcast('checklist', 'actualizar');
            return;
        }

        // 3. Crear nuevo Reporte de Fallas
        const anio = new Date().getFullYear();
        const prefix = `F-${anio}-`;
        const [rowsMax] = await tdb.promise().query(
            "SELECT folio FROM reportes_fallas WHERE folio LIKE ? ORDER BY id DESC LIMIT 1",
            [`${prefix}%`]
        );
        let nextSeq = 1;
        if (rowsMax && rowsMax.length > 0) {
            const lastFolio = rowsMax[0].folio;
            const lastNum = parseInt(lastFolio.split('-').pop(), 10);
            if (!isNaN(lastNum)) nextSeq = lastNum + 1;
        }
        const nuevoFolio = `${prefix}${String(nextSeq).padStart(4, '0')}`;
        const fotosUrls = fallasParaRF.map(f => f.foto).filter(Boolean);

        const sqlInsert = `
            INSERT INTO reportes_fallas (
                folio, orden_viaje, fecha_reporte, placa_tracto, placa_remolque, km_inicial, km_final,
                conductor, procedencia, fallas_tracto_json, fallas_remolque_json, fallas_libres_text,
                fotos_json, estado, creado_por, creado_en
            ) VALUES (?, NULL, CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00'), ?, ?, ?, ?, ?, 'Inspección Técnica en Patio', ?, ?, ?, ?, 'Pendiente', ?, CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '-05:00'))
        `;

        const [resIns] = await tdb.promise().query(sqlInsert, [
            nuevoFolio,
            isRemolque ? '' : placa,
            isRemolque ? placa : '',
            parseInt(datos.km_tablero) || 0,
            parseInt(datos.km_tablero) || 0,
            datos.tecnico || 'Inspector Técnico',
            isRemolque ? '[]' : JSON.stringify(fallasParaRF),
            isRemolque ? JSON.stringify(fallasParaRF) : '[]',
            '',
            JSON.stringify(fotosUrls),
            // Quien registró la inspección (la sesión); si no hay sesión, el técnico que se indicó
            (req && req.user && req.user.nombre) || datos.tecnico || 'Sistema'
        ]);

        console.log(`✅ Auto-Sync Inspección: Creado nuevo RF ${nuevoFolio} (ID ${resIns.insertId}) para placa ${placa}`);
        if (typeof broadcast === 'function') broadcast('checklist', 'crear');
    } catch(errSync) {
        console.error('⚠️ Error en procesarHallazgosInspeccion:', errSync);
    }
}



// ── IMPORTACIÓN MASIVA DE PLACAS (23 CAMPOS) ─────────────────────────────────


router.post('/importarPlacasMasivo', async (req, res) => {
    const { registros } = req.body;
    if (!Array.isArray(registros) || !registros.length) {
        return res.status(400).json({ ok: 0, errores: 0, msg: 'Sin registros' });
    }

    const query = `
        INSERT INTO placas (
            placa, cliente, ruc_dni, marca, modelo_uts, modelo_motor, tipo, sub_tipo, color,
            nro_motor, nro_caja, nro_corona, nro_vin, configuracion,
            tanque_1, tanque_2, tanque_3, capacidad_tanque,
            anio, combustible, tara, carga_util, peso_neto, peso_bruto, estado, uts, motora, llantas, en_uso
        ) VALUES ?
        ON DUPLICATE KEY UPDATE
            cliente=VALUES(cliente), ruc_dni=VALUES(ruc_dni), marca=VALUES(marca),
            modelo_uts=VALUES(modelo_uts), modelo_motor=VALUES(modelo_motor), tipo=VALUES(tipo), sub_tipo=VALUES(sub_tipo),
            color=VALUES(color), nro_motor=VALUES(nro_motor), nro_caja=VALUES(nro_caja),
            nro_corona=VALUES(nro_corona), nro_vin=VALUES(nro_vin), configuracion=VALUES(configuracion),
            tanque_1=VALUES(tanque_1), tanque_2=VALUES(tanque_2), tanque_3=VALUES(tanque_3), capacidad_tanque=VALUES(capacidad_tanque),
            anio=VALUES(anio), combustible=VALUES(combustible), tara=VALUES(tara), carga_util=VALUES(carga_util),
            peso_neto=VALUES(peso_neto), peso_bruto=VALUES(peso_bruto), estado=VALUES(estado),
            uts=VALUES(uts), motora=VALUES(motora), llantas=VALUES(llantas), en_uso=VALUES(en_uso)
    `;

    let ok = 0, errores = 0;
    const validos = registros.filter(r => {
        const placa = (r.placa || r.PLACA || '').toString().trim().toUpperCase();
        if (!placa) { errores++; return false; }
        return true;
    });

    if (validos.length > 0) {
        for (let i = 0; i < validos.length; i += 500) {
            const lote = validos.slice(i, i + 500);
            const vals = lote.map(r => {
                const t1 = parseFloat(r.tanque_1 || r['TANQUE 1'] || r['Tanque 1'] || r.tanque1 || r.TANQUE1 || 0) || 0;
                const t2 = parseFloat(r.tanque_2 || r['TANQUE 2'] || r['Tanque 2'] || r.tanque2 || r.TANQUE2 || 0) || 0;
                const t3 = parseFloat(r.tanque_3 || r['TANQUE 3'] || r['Tanque 3'] || r.tanque3 || r.TANQUE3 || 0) || 0;
                const sumT = (t1 + t2 + t3) > 0 ? String((t1 + t2 + t3) % 1 === 0 ? (t1 + t2 + t3) : (t1 + t2 + t3).toFixed(2)) : '';
                const capTanque = sumT || (r.capacidad_tanque || r['CAPACIDAD DE TANQUE TOTAL'] || r['Capacitad de Tanque Total'] || r['CAPACIDAD TANQUE TOTAL'] || r['Capacidad de Tanque Total'] || r['Capacidad Tanque Total'] || r['CAPACIDAD TOTAL'] || '').toString().trim();

                const combRaw = (r.combustible || r.COMBUSTIBLE || r.Combustible || '').toString().trim();
                let combClean = '';
                if (combRaw && combRaw !== '-' && combRaw.toLowerCase() !== 'null' && combRaw.toLowerCase() !== 'no aplica' && combRaw.toLowerCase() !== 'ninguno') {
                    combClean = combRaw.replace(/Di[íi]©?sel/gi, 'Diésel');
                }

                return [
                    (r.placa || r.PLACA || '').toString().trim().toUpperCase(),
                    r.cliente || r.CLIENTE || '',
                    r.ruc_dni || r['RUC / DNI'] || r['RUC/DNI'] || r.RUC_DNI || '',
                    r.marca || r.MARCA || '',
                    r.modelo_uts || r['MODELO UTS'] || r.MODELO_UTS || r.modelo || r.MODELO || '',
                    r.modelo_motor || r['MODELO MOTOR'] || r['MODELO DE MOTOR'] || r['Modelo Motor'] || r.motor || r.MOTOR || '',
                    normalizarTipo(r.tipo || r.TIPO || ''),
                    r.sub_tipo || r['SUB TIPO'] || r.SUB_TIPO || '',
                    r.color || r.COLOR || '',
                    r.nro_motor || r['Nº MOTOR'] || r['NRO MOTOR'] || r.NRO_MOTOR || '',
                    r.nro_caja || r['Nº CAJA'] || r['NRO CAJA'] || r.NRO_CAJA || '',
                    r.nro_corona || r['Nº CORONA'] || r['NRO CORONA'] || r.NRO_CORONA || '',
                    r.nro_vin || r['Nº VIN'] || r['NRO VIN'] || r.NRO_VIN || '',
                    r.configuracion || r.CONFIGURACION || r['CONFIGURACIÓN'] || '',
                    (t1 > 0 ? String(t1) : (r.tanque_1 || r['TANQUE 1'] || r['Tanque 1'] || '').toString().trim()),
                    (t2 > 0 ? String(t2) : (r.tanque_2 || r['TANQUE 2'] || r['Tanque 2'] || '').toString().trim()),
                    (t3 > 0 ? String(t3) : (r.tanque_3 || r['TANQUE 3'] || r['Tanque 3'] || '').toString().trim()),
                    capTanque,
                    r.anio || r.AÑO || r.ANIO || '',
                    combClean,
                    r.tara || r.TARA || r.Tara || '',
                    r.carga_util || r['CARGA UTIL'] || r['CARGA ÚTIL'] || r.CARGA_UTIL || '',
                    r.peso_neto || r['PESO NETO'] || r.PESO_NETO || '',
                    r.peso_bruto || r['PESO BRUTO'] || r.PESO_BRUTO || '',
                    r.estado || r.ESTADO || 'Activa',
                    r.uts || r.UTS || '',
                    r.motora || r.MOTORA || '',
                    r.llantas || r.LLANTAS || '',
                    r.en_uso || r['EN USO?'] || r['EN USO'] || r.EN_USO || ''
                ];
            });

            try {
                await new Promise((resolve, reject) => {
                    const targetDb = req.db || db;
                    targetDb.query(query, [vals], (err) => {
                        if (err) return reject(err);
                        ok += lote.length;
                        resolve();
                    });
                });
            } catch (e) {
                console.error('Import error bulk placas:', e.message);
                errores += lote.length;
            }
        }
        // Auto-poblar tabla de clientes con los nuevos clientes del Excel importado
        const targetDb = req.db || db;
        targetDb.query(`
            INSERT IGNORE INTO clientes (razon_social, ruc_dni)
            SELECT DISTINCT cliente, ruc_dni 
            FROM placas 
            WHERE cliente IS NOT NULL AND TRIM(cliente) <> '';
        `, () => {});
    }
    broadcast('placas', 'importar');
    res.json({ ok, errores });
});

// ============================================================
// 🔥 IMPORTACIÓN MASIVA DE INSPECCIONES (DESDE EXCEL)
// ============================================================
router.post('/importarInspeccionesMasivo', async (req, res) => {
    const targetDb = req.db || db;
    const registros = req.body.registros;
    if (!registros || !Array.isArray(registros)) {
        return res.status(400).json({ error: "Datos inválidos" });
    }

    // Sanitiza fecha a YYYY-MM-DD o null
    function sanitizarFecha(val) {
        if (!val || String(val).trim() === '') return null;
        let s = String(val).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
        // DD/MM/YYYY o DD-MM-YYYY
        let m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
        if (m) return `${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`;
        // Fallback: Date.parse
        let d = new Date(s);
        if (!isNaN(d.getTime())) return d.toISOString().split('T')[0];
        return null;
    }

    let okCount = 0;
    let errCount = 0;
    let primerError = null;

    const sql = `
        INSERT INTO inspecciones
        (id, fecha_ingreso, placa, km_tablero, cliente, tecnico, dias_propuestos, detalles_json)
        VALUES ?
        ON DUPLICATE KEY UPDATE
        fecha_ingreso=VALUES(fecha_ingreso), placa=VALUES(placa), km_tablero=VALUES(km_tablero),
        cliente=VALUES(cliente), tecnico=VALUES(tecnico), dias_propuestos=VALUES(dias_propuestos), detalles_json=VALUES(detalles_json)
    `;

    const validos = registros.filter(r => {
        const placa = r.PLACA || r.placa || '';
        if (!placa || placa === "") { errCount++; return false; }
        return true;
    });

    if (validos.length > 0) {
        for (let i = 0; i < validos.length; i += 500) {
            const lote = validos.slice(i, i + 500);
            const vals = lote.map(r => [
                r['ID (NO MODIFICAR)'] || r.ID || r.id || `INSP-${Date.now()}-${Math.floor(Math.random()*1000)}`,
                sanitizarFecha(r['FECHA INGRESO'] || r.FECHA || r.fecha_ingreso),
                (r.PLACA || r.placa || '').toString().toUpperCase().trim(),
                parseInt(r['KM TABLERO'] || r.KM || r.km_tablero || '0') || 0,
                (r.CLIENTE || r.cliente || '').toString().trim(),
                (r.TECNICO || r.tecnico || '').toString().trim(),
                parseInt(r['DIAS PROPUESTOS'] || r.DIAS || r.dias_propuestos || '30') || 30,
                r['DETALLES JSON'] || r.DETALLES || r.detalles_json || '[]'
            ]);

            try {
                await new Promise((resolve, reject) => {
                    targetDb.query(sql, [vals], (err) => {
                        if (err) return reject(err);
                        okCount += lote.length;
                        resolve();
                    });
                });
            } catch (e) {
                console.error("Error bulk inspecciones:", e.message);
                if (!primerError) primerError = e.message;
                errCount += lote.length;
            }
        }
    }

    broadcast('inspecciones', 'importar');
    res.json({ ok: okCount, errores: errCount, detalle: primerError || null });
});

// ============================================================
// 🔥 IMPORTACIÓN MASIVA DE FLEETRUN (DESDE EXCEL)
// ============================================================
router.post('/importarFleetrunMasivo', async (req, res) => {
    const targetDb = req.db || db;
    const registros = req.body.registros;
    if (!registros || !Array.isArray(registros)) return res.status(400).json({ error: "Datos inválidos" });

    let okCount = 0; let errCount = 0; let lastError = null;

    const sql = `
        INSERT INTO fleetrun
        (idRegistro, mes, anio, fecha, placa, marca, dueno, uts, tipo_mp, km_actual, frecuencia_km, km_proximo, km_gps, tecnico, observacion, combustible, modelo)
        VALUES ?
        ON DUPLICATE KEY UPDATE
        fecha=VALUES(fecha), placa=VALUES(placa), marca=VALUES(marca), dueno=VALUES(dueno), uts=VALUES(uts), tipo_mp=VALUES(tipo_mp), km_actual=VALUES(km_actual),
        frecuencia_km=VALUES(frecuencia_km), km_proximo=VALUES(km_proximo), km_gps=VALUES(km_gps), tecnico=VALUES(tecnico), observacion=VALUES(observacion),
        mes=VALUES(mes), anio=VALUES(anio), combustible=VALUES(combustible), modelo=VALUES(modelo)
    `;

    const validos = registros.filter(r => {
        if (!r.placa || String(r.placa).trim() === "") { errCount++; return false; }
        return true;
    });

    if (validos.length === 0 && registros.length > 0) {
        return res.json({ 
            ok: 0, 
            errores: errCount, 
            detalle: "No hay registros con PLACA válida. Primera fila recibida: " + JSON.stringify(registros[0]) 
        });
    }

    if (validos.length > 0) {
        // Obtener el último secuencial del año actual para generar IDs Prev-YYYY-XXXX
        const anio = new Date().getFullYear();
        const prefix = `Prev-${anio}-`;
        let startSeq = 1;
        try {
            const [rows] = await new Promise((resolve, reject) => {
                targetDb.query(
                    `SELECT idRegistro FROM fleetrun WHERE idRegistro LIKE ? ORDER BY idRegistro DESC LIMIT 1`,
                    [`${prefix}%`],
                    (err, rows) => {
                        if (err) return resolve([[]]);
                        resolve([rows]);
                    }
                );
            });
            if (rows.length) {
                const lastSeq = parseInt(rows[0].idRegistro.split('-').pop(), 10);
                if (!isNaN(lastSeq)) startSeq = lastSeq + 1;
            }
        } catch(e) { /* si falla, empezamos en 1 */ }

        for (let i = 0; i < validos.length; i += 500) {
            const lote = validos.slice(i, i + 500);
            
            const vals = lote.map((r, idx) => {
                const seqNum = startSeq + (i + idx);
                const idRegistro = `${prefix}${String(seqNum).padStart(4, '0')}`;
                let marca = r.marca || '';
                let dueno = r.dueno || '';
                let uts = r.uts || '';
                let comb = r.combustible || '';
                let mod = r.modelo || '';
                let wkm = (r.km_gps === '' || r.km_gps == null) ? null : (Number(r.km_gps) || null);
                let mes = parseMesInt(r.mes || r.MES);
                let anio = Number(r.anio) || null;
                let kmact = (r.kmact === '' || r.kmact == null || r.KM_ACTUAL === '' || r.KM_ACTUAL == null) ? null : Number(r.kmact || r.KM_ACTUAL);
                if (isNaN(kmact)) kmact = null;
                let freckm = (r.freckm === '' || r.freckm == null) ? null : (Number(r.freckm) || 0);
                let kmprox = (r.kmprox === '' || r.kmprox == null) ? null : (Number(r.kmprox) || 0);
                // Fecha: si viene vacía, usar la fecha de hoy como respaldo
                let fecha = r.fecha && String(r.fecha).trim() !== '' ? String(r.fecha).trim() : null;
                if (fecha) {
                    // Si viene como DD/MM/YYYY convertir a YYYY-MM-DD
                    if (/^\d{2}\/\d{2}\/\d{4}$/.test(fecha)) {
                        const partes = fecha.split('/');
                        fecha = `${partes[2]}-${partes[1]}-${partes[0]}`;
                    } else if (fecha.includes('T')) {
                        fecha = fecha.split('T')[0];
                    } else if (/^\d{5}$/.test(fecha)) {
                        // Número serial de Excel: días desde 1900-01-01
                        const excelEpoch = new Date(1899, 11, 30);
                        const jsDate = new Date(excelEpoch.getTime() + parseInt(fecha) * 86400000);
                        fecha = jsDate.toISOString().split('T')[0];
                    } else if (!/^\d{4}-\d{2}-\d{2}/.test(fecha)) {
                        fecha = null;
                    }
                }
                // Si fecha es null, se guarda como NULL en BD (es un plan inicial sin ejecución registrada)
                return [idRegistro, mes, anio, fecha, r.placa, marca, dueno, uts, r.tipomp || '', kmact, freckm, kmprox, wkm, r.tec || '', r.obs || '', comb, mod];
            });


            try {
                await new Promise((resolve, reject) => {
                    targetDb.query(sql, [vals], (err) => {
                        if (err) return reject(err);
                        okCount += lote.length;
                        resolve();
                    });
                });
            } catch (e) {
                console.error("Error bulk fleetrun:", e.message);
                errCount += lote.length;
                lastError = e.message;
            }
        }
    }
    broadcast('fleetrun', 'importar');
    res.json({ ok: okCount, errores: errCount, detalle: lastError || (okCount === 0 && errCount === 0 ? 'Sin datos válidos' : undefined) });
});

// ============================================================
// 🔥 ELIMINACIÓN MASIVA SEGURA (CON DESBLOQUEO DE LLAVES FORÁNEAS)
// ============================================================
router.post('/eliminarMasivo', (req, res) => {
    const { ids, coleccion } = req.body;
    if (!ids || !ids.length || !coleccion) return res.status(400).json({ error: "Datos incompletos" });

    // 🛡️ VALIDACIÓN DE ROLES PARA ELIMINACIÓN MASIVA
    if (req.user && req.user.rol !== 'Fundador') {
        try {
            let p = typeof req.user.permisos === 'string' ? JSON.parse(req.user.permisos) : req.user.permisos;
            if (!p.admin) {
                let mapPerm = { Placas:'placas', Fleetrun:'fleet', Mantenimientos:'fleet', Inspecciones:'insp', statusMant:'insp', StatusFlota:'status', statusFlota:'status', Usuarios:'seg' };
                let mod = mapPerm[coleccion];
                if (!mod || !p[mod] || (p[mod].d !== 1 && p[mod].d !== true)) {
                    console.warn(`[RBAC] Bloqueado eliminarMasivo en ${coleccion}`);
                    return res.status(403).json({ error: 'Permisos insuficientes para eliminar masivamente' });
                }
            }
        } catch(e) {}
    }

    let tabla = '';

    // Por defecto, busca 'idRegistro' (Fleetrun, Inspecciones, StatusFlota)
    let campoId = 'idRegistro';

    if (coleccion === 'Placas') { tabla = 'placas'; campoId = 'placa'; }
    else if (coleccion === 'Fleetrun' || coleccion === 'Mantenimientos') { tabla = 'fleetrun'; }
    else if (coleccion === 'Inspecciones' || coleccion === 'statusMant') { tabla = 'inspecciones'; campoId = 'id'; }
    else return res.status(400).json({ error: "Colección no válida" });

    const sql = `DELETE FROM ${tabla} WHERE ${campoId} IN (?)`;

    // Obtenemos una conexión exclusiva para apagar los seguros
    db.getConnection((err, connection) => {
        if (err) {
            console.error("Error obteniendo conexión:", err);
            return res.status(500).json({ error: "Error interno de servidor" });
        }

        // 1. Apagamos las llaves foráneas para que no bloquee el borrado
        connection.query('SET FOREIGN_KEY_CHECKS=0;', (err) => {
            if (err) {
                connection.release();
                return res.status(500).json({ error: "No se pudo apagar el seguro de MySQL" });
            }

            // 2. Eliminamos los registros
            connection.query(sql, [ids], (errDelete, result) => {

                // 3. Volvemos a prender las llaves foráneas (MUY IMPORTANTE)
                connection.query('SET FOREIGN_KEY_CHECKS=1;', () => {
                    connection.release();

                    if (errDelete) {
                        console.error("Error MySQL en eliminación masiva:", errDelete);
                        return res.status(500).json({ error: "MySQL dice: " + errDelete.message });
                    }

                    const COLECCION_MODULO2 = { Placas:'placas', Fleetrun:'fleetrun', Mantenimientos:'fleetrun', Inspecciones:'inspecciones', statusMant:'inspecciones', StatusFlota:'status', statusFlota:'status' };
                    broadcast(COLECCION_MODULO2[coleccion] || coleccion.toLowerCase(), 'eliminarMasivo');
                    res.json({ data: 'Éxito', afectados: result.affectedRows });
                });
            });
        });
    });
});

// ============================================================
// 🔥 MÓDULO TALLER V2 (CATÁLOGOS E IDs INTELIGENTES)
// ============================================================

// ── CRUD cat_rampas ──────────────────────────────────────────────



    
// --- RUTA COMODIN MOVIDA AL FINAL ---
router.post('/:metodo', async (req, res) => {
    const metodo = req.params.metodo;
    const reqDb = req.db || db;
    console.log(`📡 El sistema solicitó: ${metodo}`);

    if (metodo === 'obtenerDatosPlacas') {
        const sql = `SELECT * FROM placas`;
        reqDb.query(sql, (err, results) => {
            if (err) { console.error("Error leyendo placas:", err); return res.json({ data: [] }); }
            console.log(`✅ Se encontraron ${results.length} placas en MySQL`);

            const data = results.map(r => [
                r.placa || '',           // 0: Placa
                r.cliente || '',         // 1: Cliente
                r.ruc_dni || '',         // 2: Ruc/ Dni
                r.marca || '',           // 3: Marca
                r.modelo_uts || '',      // 4: Modelo
                r.tipo || '',            // 5: Tipo
                r.sub_tipo || '',        // 6: Sub tipo
                r.color || '',           // 7: Color
                r.nro_motor || '',       // 8: Nº Motor
                r.nro_caja || '',        // 9: Nº Caja
                r.nro_corona || '',      // 10: Nº Corona
                r.nro_vin || '',         // 11: Nº VIN
                r.configuracion || '',   // 12: Configuracion
                r.anio || '',            // 13: Año
                r.combustible || '',     // 14: Combustible
                r.carga_util || '',      // 15: Carga Util
                r.peso_neto || '',       // 16: Peso Neto
                r.peso_bruto || '',      // 17: Peso Bruto
                r.estado || 'Inactiva',  // 18: Estado
                r.uts || '',             // 19: Uts
                r.motora || '',          // 20: Motora O No Motora
                r.llantas || '',         // 21: Llantas
                r.en_uso || '',          // 22: En Uso?
                r.wialon_name || '',     // 23: Wialon Name
                r.tanque_1 || '',        // 24: Tanque 1
                r.tanque_2 || '',        // 25: Tanque 2
                r.tanque_3 || '',        // 26: Tanque 3
                r.capacidad_tanque || '',// 27: Capacidad Tanque Total
                r.tara || '',            // 28: Tara
                r.modelo_motor || '',    // 29: Modelo de Motor
                r.tuc || '',             // 30: TUC / CHV
                r.autorizacion_mtc || '' // 31: Autorización especial
            ]);
            return res.json({ data });
        });
        return;
    }

    if (metodo === 'obtenerDatosFleetrun') {
        reqDb.query('SELECT * FROM fleetrun', (err, results) => {
            if (err) return res.json({ data: [] });
            // fila[3] debe ser fecha DD/MM/YYYY — el módulo fleetrun la usa para ordenar y mostrar
            const _fmtFecha = (f) => {
                if (!f) return '';
                const d = f instanceof Date ? f : new Date(String(f));
                if (!isNaN(d.getTime())) {
                    return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`;
                }
                return String(f); // ya viene como "DD/MM/YYYY" (registros legacy)
            };
            const data = results.map(r => [
                r.idRegistro || r.IDREGISTRO || '',                        // [0] ID
                r.fecha || r.FECHA || '',                                   // [1] fecha ISO/raw
                r.mes || r.MES || '',                                       // [2] mes
                _fmtFecha(r.fecha || r.FECHA),                             // [3] fecha DD/MM/YYYY ← fix
                r.placa || r.PLACA || '', r.marca || r.MARCA || '',
                r.dueno || r.DUENO || '', r.uts || r.UTS || '',
                r.tipo_mp || r.TIPO_MP || '',
                r.km_actual || r.KM_ACTUAL || '',
                r.frecuencia_km || r.FRECUENCIA_KM || '',
                r.km_proximo || r.KM_PROXIMO || '',
                r.observacion || r.OBSERVACION || '',
                r.tecnico || r.TECNICO || '',
                r.km_gps || r.KM_GPS || '',
                r.id || 0                                                   // [15] DB auto-increment (tiebreaker de orden de inserción)
            ]);
            return res.json({ data });
        });
        return;
    }

    if (metodo === 'obtenerDatosUsuarios') {
        const query = `
            SELECT u.idUsuario, u.nombre, u.dni, u.cargo, u.correo, u.password, u.rol,
                   u.estado, u.permisos_json, u.rol_id,
                   u.ultimo_acceso, u.ultimo_ip, u.ultimo_dispositivo,
                   r.nombre AS rol_nombre, r.color AS rol_color, r.es_admin AS rol_es_admin
            FROM usuarios u
            LEFT JOIN roles r ON u.rol_id = r.id`;
        reqDb.query(query, (err, results) => {
            if (err) return res.status(500).json({ data: "Error BD: " + err.message });
            const filas = results.map(r => {
                let permisosFinales = {};
                let correoMin = (r.correo || '').trim().toLowerCase();
                let rolLabel = r.rol_nombre || r.rol || 'Personalizado';
                if (correoMin === 'admin@azkell.com') {
                    permisosFinales = { admin: true };
                    rolLabel = 'Fundador';
                } else if (r.rol_id && r.rol_es_admin) {
                    permisosFinales = { admin: true };
                } else {
                    try {
                        let raw = r.permisos_json || '{}';
                        permisosFinales = (typeof raw === 'string') ? JSON.parse(raw) : raw;
                        if (typeof permisosFinales === 'string') permisosFinales = JSON.parse(permisosFinales);
                    } catch (e) { permisosFinales = {}; }
                }
                // [0]id [1]nombre [2]cargo [3]correo [4]rol_label [5]estado [6]password_visible [7]permisos [8]rol_id [9]rol_color [10]ultimo_acceso [11]ultimo_ip [12]ultimo_dispositivo [13]dni
                return [
                    r.idUsuario, r.nombre, r.cargo, r.correo,
                    rolLabel, r.estado, '••••••••',
                    JSON.stringify(permisosFinales), r.rol_id || null, r.rol_color || null,
                    r.ultimo_acceso || null, r.ultimo_ip || null, r.ultimo_dispositivo || null,
                    r.dni || ''
                ];
            });
            return res.json({ data: filas });
        });
        return;
    }

    if (metodo === 'obtenerDatosInspecciones') {
        const now = Date.now();
        if (_ce(req).insp && (now - _ce(req).inspTime < INSP_CACHE_TTL)) {
            return res.json({ data: _ce(req).insp });
        }

        if (_ce(req).inspVuelo) {
            _ce(req).inspVuelo.then(data => {
                return res.json({ data });
            }).catch(err => {
                return res.json({ data: [] });
            });
            return;
        }

        _ce(req).inspVuelo = new Promise((resolve) => {
            reqDb.query('SELECT * FROM inspecciones', (err, results) => {
                _ce(req).inspVuelo = null;
                if (err) {
                    console.error('Error BD inspecciones:', err);
                    return resolve([]);
                }
                const _fmtFechaInsp = (f) => {
                    if (!f) return '';
                    const d = f instanceof Date ? f : new Date(String(f).split('T')[0]);
                    if (!isNaN(d.getTime())) {
                        return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`;
                    }
                    return String(f);
                };
                const data = results.map(r => Object.assign({}, r, {
                    fecha_ingreso: _fmtFechaInsp(r.fecha_ingreso)
                }));
                _ce(req).insp = data;
                _ce(req).inspTime = Date.now();
                resolve(data);
            });
        });

        _ce(req).inspVuelo.then(data => {
            return res.json({ data });
        });
        return;
    }

    if (metodo === 'guardarInspeccion') {
        const tdb = req.db || db;
        const datos = req.body.form || {};
        const isNew = !datos.id;

        if (isNew) {
            const anio = new Date().getFullYear();
            const prefix = 'INSP';
            const regex = `^${prefix}-${anio}-[0-9]{4}$`;

            const intentarInsertar = (intentoActual) => {
                tdb.query(`SELECT MAX(id) AS ultimo FROM inspecciones WHERE id REGEXP ?`, [regex], (err, rows) => {
                    let nextId = `${prefix}-${anio}-0001`;
                    if (!err && rows.length && rows[0].ultimo) {
                        const parts = String(rows[0].ultimo).split('-');
                        const num = parseInt(parts[parts.length - 1], 10) || 0;
                        nextId = `${prefix}-${anio}-${String(num + 1).padStart(4, '0')}`;
                    }

                    const insertQuery = `
                        INSERT INTO inspecciones
                        (id, placa, fecha_ingreso, cliente, tecnico, km_tablero, dias_propuestos, detalles_json, url_firma, id_ot, tipo_inspeccion)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `;
                    const values = [
                        nextId, datos.placa, datos.fecha_ingreso || null, datos.cliente, datos.tecnico,
                        parseInt(datos.km_tablero) || 0, parseInt(datos.dias_propuestos) || 0, datos.detalles_json, datos.firma_base64, datos.id_ot || null, datos.tipo_inspeccion || 'General'
                    ];

                    tdb.query(insertQuery, values, (insertErr) => {
                        if (insertErr) {
                            if (insertErr.code === 'ER_DUP_ENTRY') {
                                console.warn(`Colisión de ID en inspecciones (${nextId}). Reintento ${intentoActual}/5`);
                                if (intentoActual < 5) {
                                    return intentarInsertar(intentoActual + 1);
                                } else {
                                    console.error("Máximos reintentos alcanzados por colisión de ID en inspecciones.");
                                    return res.json({ data: "Error de concurrencia al crear inspección. Por favor, reintente." });
                                }
                            }
                            console.error("Error BD Inspecciones (INSERT):", insertErr);
                            return res.json({ data: "Error al guardar inspección" });
                        }
                        
                        _ce(req).insp = null;
                        console.log("✅ Inspección creada correctamente con ID:", nextId);
                        broadcast('inspecciones', metodo);
                        const usuario = (datos && (datos.tecnico || datos.usuarioAutor || datos.usuario)) || (req.body && (req.body.usuario || req.body.usuarioAutor)) || (req.user && (req.user.nombre || req.user.correo)) || 'NIXON PEREZ PEREZ';
                        logAudit(usuario, 'inspecciones', 'CREÓ', `${datos.placa || '?'} · ${datos.fecha_ingreso || '?'}`);
                        
                        // Sincronización automática de hallazgos hacia Reportes de Fallas y OT activa
                        procesarHallazgosInspeccion(tdb, req, nextId, datos).catch(e => console.warn('Sync insp error:', e));

                        return res.json({ data: "Éxito", id: nextId });
                    });
                });
            };
            
            intentarInsertar(1);

        } else {
            const updateQuery = `
                UPDATE inspecciones SET
                placa=?, fecha_ingreso=?, cliente=?, tecnico=?, km_tablero=?, dias_propuestos=?, detalles_json=?, url_firma=?, id_ot=?, tipo_inspeccion=?
                WHERE id=?
            `;
            const values = [
                datos.placa, datos.fecha_ingreso || null, datos.cliente, datos.tecnico,
                parseInt(datos.km_tablero) || 0, parseInt(datos.dias_propuestos) || 0, datos.detalles_json, datos.firma_base64, datos.id_ot || null, datos.tipo_inspeccion || 'General',
                datos.id
            ];

            tdb.query(updateQuery, values, (updateErr) => {
                if (updateErr) {
                    console.error("Error BD Inspecciones (UPDATE):", updateErr);
                    return res.json({ data: "Error al actualizar inspección" });
                }
                _ce(req).insp = null;
                console.log("✅ Inspección actualizada correctamente:", datos.id);
                broadcast('inspecciones', metodo);
                const usuario = (datos && (datos.tecnico || datos.usuarioAutor || datos.usuario)) || (req.body && (req.body.usuario || req.body.usuarioAutor)) || (req.user && (req.user.nombre || req.user.correo)) || 'NIXON PEREZ PEREZ';
                logAudit(usuario, 'inspecciones', 'MODIFICÓ', `${datos.placa || '?'} · ${datos.fecha_ingreso || '?'}`);
                
                // Sincronización automática de hallazgos hacia Reportes de Fallas y OT activa
                procesarHallazgosInspeccion(tdb, req, datos.id, datos).catch(e => console.warn('Sync insp error:', e));

                return res.json({ data: "Éxito", id: datos.id });
            });
        }
        return;
    }

    if (metodo === 'obtenerVehiculosFlota') {
        reqDb.query('SELECT * FROM vehiculos_flota ORDER BY placa ASC', (err, results) => {
            if (err) return res.json({ data: [] });
            return res.json({ data: results });
        });
        return;
    }

    if (metodo === 'guardarVehiculoFlota') {
        const d = req.body.args[0] || {};
        
        const formatearFecha = (f) => {
            if (!f) return null;
            if (/^\d{4}-\d{2}-\d{2}$/.test(f)) return f;
            if (f.includes('T')) return f.split('T')[0];
            const p = f.split('/');
            if (p.length === 3) return `${p[2]}-${p[1]}-${p[0]}`;
            return null;
        };

        const placa = d.placa?.toUpperCase() || '';
        if (!placa) return res.json({ data: "La placa es obligatoria" });

        const query = `
            INSERT INTO vehiculos_flota (
                placa, tipo, propiedad, empresa, fecha_entrega, anio, marca, modelo, color, chasis,
                tc_vencimiento,
                soat_constancia, soat_entidad, soat_pago, soat_vencimiento,
                matpel_constancia, matpel_emision, matpel_vencimiento,
                rt_emision, rt_vencimiento,
                boni_vencimiento,
                sv_entidad, sv_asesor, sv_vencimiento,
                sc_entidad, sc_asesor, sc_emision, sc_vencimiento,
                fum_emision, fum_vencimiento,
                ext_vencimiento, ext_cantidad
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
            ON DUPLICATE KEY UPDATE
                tipo=VALUES(tipo), propiedad=VALUES(propiedad), empresa=VALUES(empresa), fecha_entrega=VALUES(fecha_entrega), 
                anio=VALUES(anio), marca=VALUES(marca), modelo=VALUES(modelo), color=VALUES(color), chasis=VALUES(chasis),
                tc_vencimiento=VALUES(tc_vencimiento),
                soat_constancia=VALUES(soat_constancia), soat_entidad=VALUES(soat_entidad), soat_pago=VALUES(soat_pago), soat_vencimiento=VALUES(soat_vencimiento),
                matpel_constancia=VALUES(matpel_constancia), matpel_emision=VALUES(matpel_emision), matpel_vencimiento=VALUES(matpel_vencimiento),
                rt_emision=VALUES(rt_emision), rt_vencimiento=VALUES(rt_vencimiento),
                boni_vencimiento=VALUES(boni_vencimiento),
                sv_entidad=VALUES(sv_entidad), sv_asesor=VALUES(sv_asesor), sv_vencimiento=VALUES(sv_vencimiento),
                sc_entidad=VALUES(sc_entidad), sc_asesor=VALUES(sc_asesor), sc_emision=VALUES(sc_emision), sc_vencimiento=VALUES(sc_vencimiento),
                fum_emision=VALUES(fum_emision), fum_vencimiento=VALUES(fum_vencimiento),
                ext_vencimiento=VALUES(ext_vencimiento), ext_cantidad=VALUES(ext_cantidad)
        `;

        const values = [
            placa, d.tipo || null, d.propiedad || 'PROPIA', d.empresa || 'MARSISA', formatearFecha(d.fecha_entrega), d.anio || null, d.marca || null, d.modelo || null, d.color || null, d.chasis || null,
            formatearFecha(d.tc_vencimiento),
            d.soat_constancia || null, d.soat_entidad || null, d.soat_pago || null, formatearFecha(d.soat_vencimiento),
            d.matpel_constancia || null, formatearFecha(d.matpel_emision), formatearFecha(d.matpel_vencimiento),
            formatearFecha(d.rt_emision), formatearFecha(d.rt_vencimiento),
            formatearFecha(d.boni_vencimiento),
            d.sv_entidad || null, d.sv_asesor || null, formatearFecha(d.sv_vencimiento),
            d.sc_entidad || null, d.sc_asesor || null, formatearFecha(d.sc_emision), formatearFecha(d.sc_vencimiento),
            formatearFecha(d.fum_emision), formatearFecha(d.fum_vencimiento),
            formatearFecha(d.ext_vencimiento), d.ext_cantidad || null
        ];

        reqDb.query(query, values, (err) => {
            if (err) { console.error("❌ Error en BD vehiculos_flota:", err); return res.json({ data: "Error al guardar vehículo" }); }
            console.log("✅ Vehículo guardado correctamente:", placa);
            broadcast('vehiculos_flota', metodo);
            if (typeof logAudit === 'function') {
                logAudit(req, 'FLOTA', 'Placas / Unidades', 'MODIFICÓ', `Guardó/actualizó datos de unidad ${placa}`);
            }
            return res.json({ data: "Éxito" });
        });
        return;
    }


    if (metodo === 'eliminarDocumento' || metodo === 'eliminarRegistro') {
        const reqDb = req.db || db;
        let id = req.body.id;
        let ids = req.body.ids;
        let coleccion = req.body.coleccion;

        if (Array.isArray(req.body.args) && req.body.args.length > 0) {
            id = req.body.args[0];
            if (req.body.args[1]) coleccion = req.body.args[1];
        }

        const listaIds = ids && ids.length > 0 ? ids : (id ? [id] : []);
        if (listaIds.length === 0) return res.json({ ok: false, data: "No hay registros para procesar", message: "No hay registros para procesar" });

        let sql = '';

        if (coleccion === 'Placas') sql = 'DELETE FROM placas WHERE placa IN (?)';
        else if (coleccion === 'Inspecciones' || coleccion === 'statusMant') {
            sql = 'DELETE FROM inspecciones WHERE id IN (?)';
            _ce(req).insp = null;
        }
        else if (coleccion === 'Fleetrun' || coleccion === 'Mantenimientos') sql = 'DELETE FROM fleetrun WHERE idRegistro IN (?)';
        else if (coleccion === 'Usuarios') sql = 'DELETE FROM usuarios WHERE idUsuario IN (?)';
        else if (coleccion === 'VehiculosFlota') sql = 'DELETE FROM vehiculos_flota WHERE placa IN (?)';

        if (!sql) return res.json({ ok: false, data: "Colección no válida", message: "Colección no válida" });

        reqDb.query(sql, [listaIds], (err) => {
            if (err) { 
                console.error("❌ Error en BD al eliminar:", err); 
                return res.json({ ok: false, data: "Error al procesar registro", message: err.message }); 
            }
            console.log(`✅ Eliminados definitivamente ${listaIds.length} registros de ${coleccion}`);
            const COLECCION_MODULO = { Placas:'placas', Inspecciones:'inspecciones', statusMant:'inspecciones', Fleetrun:'fleetrun', Mantenimientos:'fleetrun', Usuarios:'usuarios', VehiculosFlota:'vehiculos_flota' };
            broadcast(COLECCION_MODULO[coleccion] || coleccion.toLowerCase(), 'eliminar');
            const usuario = (req.body && (req.body.usuario || req.body.usuarioAutor)) || (req.user && (req.user.nombre || req.user.correo)) || 'Sthefano Avila';
            logAudit(usuario, COLECCION_MODULO[coleccion] || coleccion.toLowerCase(), 'ELIMINÓ', `${listaIds.length} reg. de ${coleccion}`);

            // Al eliminar Fleetrun: revertir planes Completadas que referenciaban esos registros
            if ((coleccion === 'Fleetrun' || coleccion === 'Mantenimientos') && listaIds.length > 0) {
                reqDb.query(
                    `UPDATE planificacion
                     SET estado = 'Programada',
                         fleetrun_id_ejecutado = NULL,
                         fecha_real_ejecucion = NULL,
                         km_real_ejecucion = NULL
                     WHERE fleetrun_id_ejecutado IN (?) AND estado = 'Completada'`,
                    [listaIds],
                    (errRev) => {
                        if (errRev) console.error('⚠️ Error al revertir planificación tras eliminar Fleetrun:', errRev.message);
                        else broadcast('planificacion', 'revertir');
                    }
                );
            }

            return res.json({ ok: true, status: 'success', success: true, data: "Éxito" });
        });
        return;
    }

    if (metodo === 'guardarUsuario' || metodo === 'actualizarUsuario') {
        const form = req.body.args[0];
        const isEdit = (form.idUsuarioEdit && form.idUsuarioEdit.trim() !== '') ? true : false;

        const ejecutarGuardado = async (idFinal) => {
            const nombre = form.nombreUsuarioEdit || '';
            const cargo = form.cargoUsuarioEdit || '';
            const correo = form.correoUsuarioEdit || '';
            const passwordPlain = form.passwordUsuarioEdit || '';
            const password = passwordPlain ? await bcrypt.hash(passwordPlain, 10) : '';
            let estado = form.estadoUsuarioEdit || 'Activo';
            let permisos = form.permisos_json || "{}";
            let rol = "Personalizado";
            const rolIdRaw = form.rol_id || null;
            const rolId = (rolIdRaw && rolIdRaw !== '' && rolIdRaw !== 'null') ? parseInt(rolIdRaw) || null : null;

            if (correo.trim().toLowerCase() === 'admin@azkell.com') {
                permisos = JSON.stringify({ admin: true });
                estado = "Activo"; rol = "Fundador";
            }
            if (typeof permisos === 'object') permisos = JSON.stringify(permisos);

            if (isEdit) {
                if (passwordPlain) {
                    const sqlUpdate = "UPDATE usuarios SET nombre=?, cargo=?, correo=?, password=?, password_visible=?, estado=?, permisos_json=?, rol=?, rol_id=?, roles_ids=? WHERE idUsuario=?";
                    reqDb.query(sqlUpdate, [nombre, cargo, correo, password, '' /* nunca se guarda la clave en texto legible */, estado, permisos, rol, rolId, req.body.roles_ids || "[]", idFinal], (err) => {
                        if (err) return res.json({ data: "Error BD: " + err.message });
                        broadcast('usuarios', 'actualizar');
                        if (typeof logAudit === 'function') {
                            logAudit(req, 'SISTEMA', 'Usuarios', 'MODIFICÓ', `Actualizó usuario ${nombre} (${correo})`);
                        }
                        return res.json({ data: "Éxito" });
                    });
                } else {
                    const sqlUpdate = "UPDATE usuarios SET nombre=?, cargo=?, correo=?, estado=?, permisos_json=?, rol=?, rol_id=?, roles_ids=? WHERE idUsuario=?";
                    reqDb.query(sqlUpdate, [nombre, cargo, correo, estado, permisos, rol, rolId, req.body.roles_ids || "[]", idFinal], (err) => {
                        if (err) return res.json({ data: "Error BD: " + err.message });
                        broadcast('usuarios', 'actualizar');
                        if (typeof logAudit === 'function') {
                            logAudit(req, 'SISTEMA', 'Usuarios', 'MODIFICÓ', `Actualizó usuario ${nombre} (${correo})`);
                        }
                        return res.json({ data: "Éxito" });
                    });
                }
            } else {
                const sqlInsert = "INSERT INTO usuarios (idUsuario, nombre, cargo, correo, password, password_visible, rol, estado, permisos_json, rol_id, roles_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";
                reqDb.query(sqlInsert, [idFinal, nombre, cargo, correo, password, '' /* nunca se guarda la clave en texto legible */, rol, estado, permisos, rolId, req.body.roles_ids || "[]"], (err) => {
                    if (err) return res.json({ data: "Error BD: " + err.message });
                    broadcast('usuarios', 'guardar');
                    if (typeof logAudit === 'function') {
                        logAudit(req, 'SISTEMA', 'Usuarios', 'CREÓ', `Creó usuario ${nombre} (${correo})`);
                    }
                    return res.json({ data: "Éxito" });
                });
            }
        };

        if (isEdit) {
            ejecutarGuardado(form.idUsuarioEdit);
        } else {
            reqDb.query("SELECT idUsuario FROM usuarios", (err, results) => {
                let maxId = 1000;
                if (!err && results) {
                    results.forEach(r => {
                        if (r.idUsuario && r.idUsuario.startsWith('USR-')) {
                            let num = parseInt(r.idUsuario.split('-')[1]);
                            if (!isNaN(num) && num > maxId) maxId = num;
                        }
                    });
                }
                ejecutarGuardado(`USR-${maxId + 1}`);
            });
        }
        return;
    }

    if (metodo === 'guardarPlaca' || metodo === 'actualizarPlaca') {
        const form = req.body.args[0];
        const isEdit = metodo === 'actualizarPlaca';

        // Extracción de las variables del formulario HTML
        const rawPlaca = isEdit ? form.editP_placa : form.p_placa;
        const placa = (rawPlaca || '').toString().trim().substring(0, 100).toUpperCase();
        const cliente = isEdit ? form.editP_cliente : form.p_cliente;
        const ruc = isEdit ? form.editP_ruc : form.p_ruc;
        const marca = isEdit ? form.editP_marca : form.p_marca;
        const modelo = isEdit ? form.editP_modelo : form.p_modelo;
        const tipo = normalizarTipo(isEdit ? form.editP_tipo : form.p_tipo);
        const sub_tipo = isEdit ? form.editP_sub_tipo : form.p_sub_tipo;
        const color = isEdit ? form.editP_color : form.p_color;
        const nro_motor = isEdit ? form.editP_nro_motor : form.p_nro_motor;
        const nro_caja = isEdit ? form.editP_nro_caja : form.p_nro_caja;
        const nro_corona = isEdit ? form.editP_nro_corona : form.p_nro_corona;
        const nro_vin = isEdit ? form.editP_nro_vin : form.p_nro_vin;
        const conf = isEdit ? form.editP_conf : form.p_conf;
        const tanque_1 = isEdit ? form.editP_tanque_1 : form.p_tanque_1;
        const tanque_2 = isEdit ? form.editP_tanque_2 : form.p_tanque_2;
        const tanque_3 = isEdit ? form.editP_tanque_3 : form.p_tanque_3;
        const capacidad_tanque = isEdit ? form.editP_capacidad_tanque : form.p_capacidad_tanque;
        const anio = isEdit ? form.editP_anio : form.p_anio;
        const comb = isEdit ? form.editP_comb : form.p_comb;
        const tara = isEdit ? form.editP_tara : form.p_tara;
        const carga_util = isEdit ? form.editP_carga_util : form.p_carga_util;
        const peso_neto = isEdit ? form.editP_peso_neto : form.p_peso_neto;
        const peso_bruto = isEdit ? form.editP_peso_bruto : form.p_peso_bruto;
        const estado = isEdit ? form.editP_estado : form.p_estado;
        const uts = isEdit ? form.editP_uts : form.p_uts;
        const motora = isEdit ? form.editP_motora : form.p_motora;
        const llantas = isEdit ? form.editP_llantas : form.p_llantas;
        const enuso = isEdit ? form.editP_enuso : form.p_enuso;
        const wialon_name = isEdit ? form.editP_wialon_name : form.p_wialon_name;
        const modelo_motor = isEdit ? (form.editP_modelo_motor || form.modelo_motor || '') : (form.p_modelo_motor || form.modelo_motor || '');

        const t1 = parseFloat(tanque_1) || 0;
        const t2 = parseFloat(tanque_2) || 0;
        const t3 = parseFloat(tanque_3) || 0;
        const sumT = (t1 + t2 + t3) > 0 ? String((t1 + t2 + t3) % 1 === 0 ? (t1 + t2 + t3) : (t1 + t2 + t3).toFixed(2)) : '';
        const capFinal = sumT || (capacidad_tanque || '').toString().trim();

        const query = `
            INSERT INTO placas (
                placa, cliente, ruc_dni, marca, modelo_uts, tipo, sub_tipo, color,
                nro_motor, modelo_motor, nro_caja, nro_corona, nro_vin, configuracion,
                tanque_1, tanque_2, tanque_3, capacidad_tanque,
                anio, combustible, tara, carga_util, peso_neto, peso_bruto, estado, uts, motora, llantas, en_uso, wialon_name
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
            cliente=?, ruc_dni=?, marca=?, modelo_uts=?, tipo=?, sub_tipo=?, color=?,
            nro_motor=?, modelo_motor=?, nro_caja=?, nro_corona=?, nro_vin=?, configuracion=?,
            tanque_1=?, tanque_2=?, tanque_3=?, capacidad_tanque=?,
            anio=?, combustible=?, tara=?, carga_util=?, peso_neto=?, peso_bruto=?, estado=?, uts=?, motora=?, llantas=?, en_uso=?, wialon_name=?
        `;

        const valores = [
            placa, cliente, ruc, marca, modelo, tipo, sub_tipo, color,
            nro_motor, modelo_motor, nro_caja, nro_corona, nro_vin, conf,
            tanque_1 || '', tanque_2 || '', tanque_3 || '', capFinal,
            anio, comb || '', tara || '', carga_util, peso_neto, peso_bruto, estado, uts, motora, llantas, enuso, wialon_name
        ];
        const valoresUpdate = valores.slice(1);

        const targetDb = req.db || db;
        targetDb.query(query, [...valores, ...valoresUpdate], (err) => {
            if (err) return res.json({ data: "Error BD: " + err.message });
            broadcast('placas', metodo);
            const usuario = (req.body && req.body.usuario) || 'sistema';
            logAudit(usuario, 'placas', metodo === 'actualizarPlaca' ? 'MODIFICÓ' : 'CREÓ', `${placa} · ${cliente || '?'}`);
            return res.json({ data: "Éxito" });
        });
        return;
    }

    if (metodo === 'guardarFleetrun' || metodo === 'actualizarFleetrun') {
        const form = req.body.args[0];
        const isEdit = metodo === 'actualizarFleetrun';

        const _ejecutarGuardado = (idFinal) => {
            const rawFecha = isEdit ? form.editF_fecha : form.f_fecha;
            const fechaVal = rawFecha && String(rawFecha).trim() !== '' ? String(rawFecha).trim() : null;

            const rawKmAct = isEdit ? form.editF_kmact : form.f_kmact;
            let kmactVal = null;
            if (rawKmAct !== undefined && rawKmAct !== null && String(rawKmAct).trim() !== '') {
                kmactVal = parseFloat(rawKmAct);
                if (isNaN(kmactVal)) kmactVal = null;
            }

            const rawMes = isEdit ? form.editF_mes : form.f_mes;
            const mesVal = parseMesInt(rawMes);

            const rawAnio = isEdit ? form.editF_anio : form.f_anio;
            let anioVal = parseInt(rawAnio, 10);
            if (isNaN(anioVal)) anioVal = null;

            const values = [
                idFinal,
                fechaVal,
                mesVal,
                anioVal,
                ((isEdit ? form.editF_placa : form.f_placa) || '').toUpperCase(),
                isEdit ? form.editF_marca   : form.f_marca,
                isEdit ? form.editF_dueno   : form.f_dueno,
                isEdit ? form.editF_uts     : form.f_uts,
                isEdit ? form.editF_tipomp  : form.f_tipomp,
                kmactVal,
                (isEdit ? form.editF_freckm  : form.f_freckm) === '' || (isEdit ? form.editF_freckm : form.f_freckm) == null ? null : parseFloat(isEdit ? form.editF_freckm : form.f_freckm),
                (isEdit ? form.editF_kmprox  : form.f_kmprox) === '' || (isEdit ? form.editF_kmprox : form.f_kmprox) == null ? null : parseFloat(isEdit ? form.editF_kmprox : form.f_kmprox),
                isEdit ? form.editF_obs     : form.f_obs,
                isEdit ? form.editF_tec     : form.f_tec,
                (isEdit ? form.editF_kmgps   : form.f_kmgps) === '' || (isEdit ? form.editF_kmgps : form.f_kmgps) == null ? null : parseFloat(isEdit ? form.editF_kmgps : form.f_kmgps),
                isEdit ? form.editF_combustible : form.f_combustible,
                isEdit ? form.editF_modelo      : form.f_modelo
            ];
            const query = `
                INSERT INTO fleetrun (idRegistro, fecha, mes, anio, placa, marca, dueno, uts, tipo_mp, km_actual, frecuencia_km, km_proximo, observacion, tecnico, km_gps, combustible, modelo)\n                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)\n                ON DUPLICATE KEY UPDATE\n                fecha=?, mes=?, anio=?, placa=?, marca=?, dueno=?, uts=?, tipo_mp=?, km_actual=?, frecuencia_km=?, km_proximo=?, observacion=?, tecnico=?, km_gps=?, combustible=?, modelo=?
            `;
            reqDb.query(query, [...values, ...values.slice(1)], (err) => {
                if (err) return res.json({ data: "Error BD: " + err.message });
                broadcast('fleetrun', metodo);
                const placa   = ((isEdit ? form.editF_placa  : form.f_placa)  || '').toUpperCase();
                const tipomp  = (isEdit ? form.editF_tipomp : form.f_tipomp) || '';
                if (typeof logAudit === 'function') {
                    logAudit(req, 'MANTENIMIENTO', 'Fleetrun', isEdit ? 'MODIFICÓ' : 'CREÓ', `${isEdit ? 'Actualizó' : 'Registró'} mantenimiento preventivo ${tipomp} para ${placa} (${idFinal})`);
                }
                // Si es edición, sincronizar planificacion vinculada (fecha_real y km_real)
                if (isEdit) {
                    const newFecha = (isEdit ? form.editF_fecha : null) || null;
                    const newKmAct = parseFloat(isEdit ? form.editF_kmact : 0) || null;
                    reqDb.query(
                        `UPDATE planificacion SET fecha_real_ejecucion=?, km_real_ejecucion=?
                         WHERE fleetrun_id_ejecutado=? AND estado='Completada'`,
                        [newFecha, newKmAct, idFinal],
                        () => { broadcast('planificacion', 'actualizar'); }
                    );
                }
                // Auto-link a planificación si existe una activa
                if (placa && tipomp && !isEdit) {
                    reqDb.query(
                        `SELECT id FROM planificacion
                         WHERE UPPER(placa)=? AND tipo_mp=? AND estado NOT IN ('Completada','Cancelada')
                         ORDER BY fecha_inicio_ventana ASC LIMIT 1`,
                        [placa, tipomp],
                        (e2, plans) => {
                            if (!e2 && plans.length) {
                                reqDb.query(
                                    `UPDATE planificacion SET fleetrun_id_ejecutado=? WHERE id=?`,
                                    [idFinal, plans[0].id],
                                    () => {}
                                );
                            }
                        }
                    );
                }
                return res.json({ data: "Éxito", idRegistro: idFinal });
            });
        };

        const _continuar = () => {
        if (isEdit) {
            const placaEnviada = (form.editF_placa || '').trim();
            if (!placaEnviada) {
                // Safeguard: placa vacía → recuperar del propio registro en DB antes de sobrescribir
                reqDb.query('SELECT placa FROM fleetrun WHERE idRegistro=? LIMIT 1', [form.editF_id], (errP, rowsP) => {
                    if (!errP && rowsP.length && rowsP[0].placa) {
                        form.editF_placa = rowsP[0].placa;
                    }
                    _ejecutarGuardado(form.editF_id);
                });
            } else {
                _ejecutarGuardado(form.editF_id);
            }
        } else {
            // Para nuevos: generar código legible si no viene uno
            const placaNueva  = (form.f_placa  || '').toUpperCase();
            const tipoMpNuevo = form.f_tipomp  || '';
            const fechaNueva  = form.f_fecha   || hoyLima();
            if (form.f_id && !String(form.f_id).match(/^FL-\d{13}$/)) {
                // ID manual enviado por el frontend (no timestamp)
                _ejecutarGuardado(form.f_id);
            } else {
                generarIdFleetrunUnico(placaNueva, tipoMpNuevo, fechaNueva, _ejecutarGuardado);
            }
        }
        };

        // Solo se registra un preventivo cuyo tipo esté en la lista de tipos de preventivo (Frecuencias de mantenimiento)
        const tipoPedido = String((isEdit ? form.editF_tipomp : form.f_tipomp) || '').replace(/\s+/g, ' ').replace(/\s+,/g, ',').trim();
        if (isEdit) form.editF_tipomp = tipoPedido; else form.f_tipomp = tipoPedido;
        reqDb.query(
            `SELECT
                (SELECT COUNT(*) FROM tipos_preventivo WHERE activo = 1) AS en_catalogo_total,
                (SELECT COUNT(*) FROM tipos_preventivo WHERE activo = 1 AND UPPER(TRIM(REPLACE(REPLACE(nombre, '  ', ' '), ' ,', ','))) = UPPER(?)) AS en_catalogo,
                (SELECT COUNT(*) FROM tipos_mantenimiento WHERE UPPER(TRIM(REPLACE(REPLACE(tipo_mp, '  ', ' '), ' ,', ','))) = UPPER(?)) AS en_frecuencias`,
            [tipoPedido, tipoPedido],
            (errTipo, filasTipo) => {
                if (errTipo) return res.json({ data: 'Error BD: ' + errTipo.message });
                const f = filasTipo[0] || {};
                // Con catálogo: el tipo debe estar en el catálogo. Sin catálogo (empresa nueva): basta con que tenga frecuencia.
                const valido = tipoPedido && (f.en_catalogo_total > 0 ? f.en_catalogo > 0 : f.en_frecuencias > 0);
                if (!valido) {
                    return res.json({ data: `Error: el tipo de mantenimiento «${tipoPedido || 'vacío'}» no está en el catálogo de tipos de preventivo. Créalo primero en Catálogos › Tipos de preventivo.` });
                }
                _continuar();
            }
        );
        return;
    }

    if (metodo === 'obtenerDatosConductores') {
        reqDb.query('SELECT * FROM conductores', (err, results) => {
            if (err) return res.json({ data: [] });
            return res.json({ data: results });
        });
        return;
    }

    if (metodo === 'guardarConductor') {
        const form = req.body.args[0];
        const isEdit = form.idConductor ? true : false;
        const nombre = form.c_nombre || "";
        const empresa = form.c_empresa || "";
        const telefono = form.c_telefono || "";
        const dni = form.c_dni || "";
        const licencia = form.c_licencia || "";
        const estado = form.c_estado || "Activo";
        const foto = form.c_foto_base64 || "";
        // Cuenta bancaria: solo si la pantalla la envía (el formulario clásico no la manda y no debe borrarla)
        const cuenta = form.c_banco !== undefined || form.c_numero_cuenta !== undefined
            ? { banco: String(form.c_banco || "").slice(0, 50), numero_cuenta: String(form.c_numero_cuenta || "").slice(0, 50) }
            : null;

        if (isEdit) {
            let sql = 'UPDATE conductores SET nombre=?, empresa=?, telefono=?, dni=?, licencia=?, estado=?';
            let params = [nombre, empresa, telefono, dni, licencia, estado];
            if (foto) { sql += ', foto=?'; params.push(foto); }
            if (cuenta) { sql += ', banco=?, numero_cuenta=?'; params.push(cuenta.banco, cuenta.numero_cuenta); }
            sql += ' WHERE idConductor=?'; params.push(form.idConductor);
            reqDb.query(sql, params, (err) => {
                if (err) return res.json({ data: "Error BD: " + err.message });
                broadcast('conductores', 'actualizar');
                if (typeof logAudit === 'function') {
                    logAudit(req, 'FLOTA', 'Conductores', 'MODIFICÓ', `Actualizó conductor ${nombre} (DNI: ${dni})`);
                }
                return res.json({ data: "Éxito" });
            });
        } else {
            const columnasNuevas = cuenta ? ', banco, numero_cuenta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)' : ') VALUES (?, ?, ?, ?, ?, ?, ?)';
            const valoresNuevos = cuenta ? [nombre, empresa, telefono, dni, licencia, estado, foto, cuenta.banco, cuenta.numero_cuenta] : [nombre, empresa, telefono, dni, licencia, estado, foto];
            reqDb.query('INSERT INTO conductores (nombre, empresa, telefono, dni, licencia, estado, foto' + columnasNuevas,
            valoresNuevos, (err) => {
                if (err) return res.json({ data: "Error BD: " + err.message });
                broadcast('conductores', 'guardar');
                if (typeof logAudit === 'function') {
                    logAudit(req, 'FLOTA', 'Conductores', 'CREÓ', `Registró nuevo conductor ${nombre} (DNI: ${dni})`);
                }
                return res.json({ data: "Éxito" });
            });
        }
        return;
    }

    if (metodo === 'obtenerTiposMantenimiento') {
        reqDb.query('SELECT * FROM tipos_mantenimiento', (err, results) => {
            if (err) return res.json({ data: [] });
            return res.json({ data: results });
        });
        return;
    }

    if (metodo === 'obtenerTPMP') {
        reqDb.query('SELECT * FROM tp_mp', (err, results) => {
            if (err) return res.json({ data: [] });
            return res.json({ data: results.map(r => r.tipo_mant) });
        });
        return;
    }


    if (metodo === 'obtenerDatosWialon') {
        const now = Date.now();
        if (_ce(req).wialon && (now - _ce(req).wialonTime < WIALON_CACHE_TTL)) {
            if (_ce(req).wialon.data && Array.isArray(_ce(req).wialon.data)) {
                return res.json(_ce(req).wialon);
            }
            return res.json({ data: Array.isArray(_ce(req).wialon) ? _ce(req).wialon : [], grupos: [] });
        }

        if (_ce(req).wialonVuelo && !_ce(req).wialon) {
            try {
                const result = await _ce(req).wialonVuelo;
                if (result && result.data && Array.isArray(result.data)) {
                    return res.json(result);
                }
                const data = Array.isArray(result) ? result : [];
                return res.json({ data, grupos: [] });
            } catch(e) {
                const fallbackData = _ce(req).wialon && _ce(req).wialon.data ? _ce(req).wialon.data : (_ce(req).wialon || []);
                return res.json({ data: Array.isArray(fallbackData) ? fallbackData : [], grupos: (_ce(req).wialon && _ce(req).wialon.grupos) || [] });
            }
        }

        const refrescarWialon = (req) => (async () => {
            // Lee token desde DB; si no hay, cae en .env como fallback
            const obtenerTokenWialon = () => new Promise((resolve) => {
                reqDb.query(
                    "SELECT valor FROM integraciones_api WHERE clave = 'wialon_token' LIMIT 1",
                    (err, rows) => {
                        const tokenDB = rows && rows[0] && rows[0].valor ? rows[0].valor.trim() : null;
                        resolve(tokenDB || process.env.WIALON_TOKEN || '');
                    }
                );
            });
            const obtenerUrlWialon = () => new Promise((resolve) => {
                reqDb.query(
                    "SELECT valor FROM integraciones_api WHERE clave = 'wialon_url' LIMIT 1",
                    (err, rows) => {
                        const urlDB = rows && rows[0] && rows[0].valor ? rows[0].valor.trim() : null;
                        resolve(urlDB || 'https://hst-api.wialon.us/wialon/ajax.html');
                    }
                );
            });

            const [token, baseUrl] = await Promise.all([obtenerTokenWialon(), obtenerUrlWialon()]);
            if (!token) return { error: 'Token Wialon no configurado. Configúralo en Sistema → Integraciones.' };

            const controller = new AbortController();
            const timeoutId = setTimeout(() => controller.abort(), 6000);

            try {
                const loginRes = await fetch(`${baseUrl}?svc=token/login&params=${encodeURIComponent(JSON.stringify({token: token}))}`, {
                    signal: controller.signal
                });
                clearTimeout(timeoutId);
                if (!loginRes.ok) return { error: "Fallo HTTP en API Wialon." };
                const loginData = await loginRes.json();
                if (!loginData || !loginData.eid) return { error: "Fallo Login Wialon. Verifica el token en Sistema → Integraciones." };

                const sid = loginData.eid;
                const gisSid = loginData.gis_sid;
                const searchParams = { "spec": { "itemsType": "avl_unit", "propName": "sys_name", "propValueMask": "*", "sortType": "sys_name" }, "force": 1, "flags": 9221, "from": 0, "to": 0 };
                const groupParams = { "spec": { "itemsType": "avl_unit_group", "propName": "sys_name", "propValueMask": "*", "sortType": "sys_name" }, "force": 1, "flags": 1, "from": 0, "to": 0 };
                
                const searchController = new AbortController();
                const searchTimeout = setTimeout(() => searchController.abort(), 6000);
                
                const [searchRes, groupRes] = await Promise.all([
                    fetch(`${baseUrl}?svc=core/search_items&params=${encodeURIComponent(JSON.stringify(searchParams))}&sid=${sid}`, {
                        signal: searchController.signal
                    }).catch(() => null),
                    fetch(`${baseUrl}?svc=core/search_items&params=${encodeURIComponent(JSON.stringify(groupParams))}&sid=${sid}`, {
                        signal: searchController.signal
                    }).catch(() => null)
                ]);
                clearTimeout(searchTimeout);

                if (!searchRes || !searchRes.ok) return { data: [], grupos: [] };
                const searchData = await searchRes.json();
                if (!searchData || !searchData.items) return { data: [], grupos: [] };

                // Procesar grupos de Wialon
                let wialonGrupos = [];
                if (groupRes && groupRes.ok) {
                    try {
                        const groupData = await groupRes.json();
                        if (groupData && Array.isArray(groupData.items)) {
                            wialonGrupos = groupData.items.map(g => ({
                                id: g.id,
                                nombre: g.nm,
                                unitIds: Array.isArray(g.u) ? g.u : (Array.isArray(g.units) ? g.units : [])
                            }));
                        }
                    } catch(eGrp) {}
                }

                const vehiculosLive = [];
                const coordsToGeocode = [];
                const coordIndexMap = [];

                // ── Obtener Información de Flota desde MySQL para Enriquecer Telemetría ──
                let placasMap = {};
                let resolverPlaca = crearResolutorPlacas([]);
                try {
                    const [pRows] = await new Promise((resolve) => {
                        reqDb.query("SELECT placa, wialon_name, cliente, tipo, marca, modelo_uts FROM placas", (err, rows) => {
                            resolve([rows || []]);
                        });
                    });
                    resolverPlaca = crearResolutorPlacas(pRows);
                    pRows.forEach(p => {
                        const cleanP = String(p.placa || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
                        if (cleanP) placasMap[cleanP] = p;
                    });
                } catch(ePlacas) {}

                searchData.items.forEach(item => {
                    const rawName = item.nm ? item.nm.toUpperCase().trim() : "";
                    let placaLimpia = resolverPlaca(rawName).placa;

                    if (rawName) {
                        const lat = item.pos ? Number(item.pos.y) : 0;
                        const lng = item.pos ? Number(item.pos.x) : 0;
                        const speed = item.pos && item.pos.s != null ? Number(item.pos.s) : 0;
                        const course = item.pos && item.pos.c != null ? Number(item.pos.c) : 0;
                        const alt = item.pos && item.pos.z != null ? Number(item.pos.z) : 0;
                        const sats = item.pos && item.pos.sc != null ? Number(item.pos.sc) : 0;
                        // Hora del último mensaje de la unidad: el más reciente entre el de posición y el último mensaje
                        // de cualquier tipo (igual que "hace X min" del Monitoreo de Wialon). Una unidad detenida con el motor
                        // apagado puede seguir enviando mensajes sin posición nueva y no por eso está sin señal.
                        const tPosicion = item.pos && item.pos.t != null ? Number(item.pos.t) : null;
                        const tMensaje = item.lmsg && item.lmsg.t != null ? Number(item.lmsg.t) : null;
                        const timePos = [tPosicion, tMensaje].filter(v => v != null && Number.isFinite(v)).reduce((m, v) => Math.max(m, v), 0) || null;

                        // Telemetría de Ignición y Voltaje
                        const prms = (item.lmsg && item.lmsg.p) ? item.lmsg.p : {};
                        const pwrExt = prms.pwr_ext != null ? Number(prms.pwr_ext) : (prms.power != null ? Number(prms.power) / 1000 : null);
                        const hasIgnParam = (prms.io_1 === 1 || prms.io_239 === 1 || prms.acc === 1 || prms.ign === 1 || (pwrExt && pwrExt > 24) || (prms.can_rpm && prms.can_rpm > 400));
                        const isIgnitionOn = (speed > 3) || Boolean(hasIgnParam);

                        let estadoMotor = 'offline';
                        if (lat && lng) {
                            if (speed > 3) {
                                estadoMotor = 'en_marcha';
                            } else if (isIgnitionOn) {
                                estadoMotor = 'ralenti';
                            } else {
                                estadoMotor = 'detenido';
                            }
                        }

                        const pInfo = placasMap[placaLimpia] || {};
                        const itemGroups = wialonGrupos.filter(g => g.unitIds.includes(item.id)).map(g => g.nombre);

                        const vObj = {
                            id: item.id,
                            nombre_wialon: rawName,
                            placa: placaLimpia,
                            km: item.cnm_km ? Math.round(item.cnm_km) : 0,
                            horas: item.cneh ? Math.round(item.cneh) : 0,
                            lat,
                            lng,
                            velocidad: speed,
                            curso: course,
                            altitud: alt,
                            satelites: sats,
                            tiempo_pos: timePos,
                            ignicion: isIgnitionOn ? 1 : 0,
                            estado_motor: estadoMotor,
                            voltaje: pwrExt ? pwrExt.toFixed(1) : null,
                            empresa: pInfo.cliente || (rawName.includes('TRAHESA') ? 'TRAHESA S.A.C.' : 'MARSISA S.A.C.'),
                            tipo_vehiculo: pInfo.tipo || (rawName.includes('CARRETA') ? 'Carreta' : (rawName.includes('VOLVO') || rawName.includes('SCANIA') ? 'Tracto' : 'Camión')),
                            marca_modelo: [pInfo.marca, pInfo.modelo_uts].filter(Boolean).join(' ') || '',
                            grupos: itemGroups,
                            ubicacion: ''
                        };

                        if (lat && lng) {
                            const claveG = claveGeo(lat, lng);
                            if (_geoCache.has(claveG)) { vObj.ubicacion = _geoCache.get(claveG); }
                            else { coordsToGeocode.push({ lat, lon: lng }); coordIndexMap.push(vehiculosLive.length); }
                        }

                        vehiculosLive.push(vObj);
                    }
                });

                // ── Geocodificación Inversa Wialon GIS en Lote ──
                // Sin esperar: la posición se responde ya y las direcciones nuevas llegan en la lectura siguiente (el logout espera a que termine)
                let geoPendiente = null;
                if (coordsToGeocode.length > 0 && gisSid) {
                    geoPendiente = (async () => { try {
                        const host = new URL(baseUrl).hostname;
                        const geoUrl = `https://geocode-maps.wialon.com/${host}/gis_geocode?coords=${encodeURIComponent(JSON.stringify(coordsToGeocode))}&flags=1255211008&gis_sid=${gisSid}`;
                        const geoController = new AbortController();
                        const geoTimeout = setTimeout(() => geoController.abort(), 4000);
                        const geoRes = await fetch(geoUrl, { signal: geoController.signal });
                        clearTimeout(geoTimeout);

                        if (geoRes.ok) {
                            const addresses = await geoRes.json();
                            if (Array.isArray(addresses)) {
                                addresses.forEach((addr, i) => {
                                    const targetIdx = coordIndexMap[i];
                                    if (vehiculosLive[targetIdx] && typeof addr === 'string') {
                                        vehiculosLive[targetIdx].ubicacion = addr.trim();
                                        guardarGeo(coordsToGeocode[i], addr.trim());
                                    }
                                });
                            }
                        }
                    } catch (geoErr) {
                        console.warn('Wialon Geocoding GIS aviso:', geoErr.message);
                    } })();
                }

                const cerrarSesionWialon = () => fetch(`${baseUrl}?svc=core/logout&params=%7B%7D&sid=${sid}`).catch(e=>{});
                if (geoPendiente) geoPendiente.finally(cerrarSesionWialon); else cerrarSesionWialon();

                // ── Snapshot automático de KM GPS (una vez por día por placa) ──
                const hoy = hoyLima();
                vehiculosLive.forEach(v => {
                    if (!v.placa || (!v.km && !v.horas)) return;
                    reqDb.query(
                        `INSERT IGNORE INTO km_snapshots (placa, fecha, km_gps, horas_motor)
                         VALUES (?, ?, ?, ?)`,
                        [v.placa, hoy, v.km || 0, v.horas || 0],
                        () => {}
                    );
                });

                const payload = { data: vehiculosLive, grupos: wialonGrupos };
                _ce(req).wialon = payload;
                _ce(req).wialonTime = Date.now();
                return payload;
            } catch(fetchErr) {
                console.warn('Advertencia Wialon Fetch:', fetchErr.message);
                if (_ce(req).wialon) {
                    return _ce(req).wialon;
                }
                return { error: 'No se pudo conectar con el servidor GPS: ' + fetchErr.message };
            }
        })();

        // Ya hay datos: se responden de inmediato y se refrescan en segundo plano (sin esperar a Wialon)
        if (_ce(req).wialon) {
            const ce = _ce(req);
            if (!ce.wialonVuelo) {
                ce.wialonVuelo = refrescarWialon(req).catch(e => { console.warn('Wialon en segundo plano:', e.message); return null; }).finally(() => { ce.wialonVuelo = null; });
            }
            const snap = ce.wialon;
            return res.json(snap && snap.data ? snap : { data: Array.isArray(snap) ? snap : [], grupos: [] });
        }

        _ce(req).wialonVuelo = refrescarWialon(req);

        try {
            const result = await _ce(req).wialonVuelo;
            _ce(req).wialonVuelo = null;
            if (result && result.data && Array.isArray(result.data)) {
                return res.json(result);
            }
            const data = Array.isArray(result) ? result : [];
            return res.json({ data, grupos: [] });
        } catch (error) {
            _ce(req).wialonVuelo = null;
            const data = _ce(req).wialon && _ce(req).wialon.data ? _ce(req).wialon.data : (_ce(req).wialon || []);
            return res.json({ data, grupos: (_ce(req).wialon && _ce(req).wialon.grupos) || [] });
        }
    }

    // ============================================================
    // ⏱️ HISTORIAL DE RECORRIDO / PLAYBACK TELEMETRÍA (WIALON)
    // ============================================================
    // Nivel de combustible actual (%) de una unidad: el sensor de nivel que tenga configurado en Wialon
    if (metodo === 'obtenerCombustibleWialon') {
        const pl = (req.body && req.body.args && req.body.args[0]) ? req.body.args[0] : (req.body || {});
        const unitId = Number(pl.unitId);
        if (!unitId) return res.json({ data: { nivel: null } });
        try {
            const { token, baseUrl } = await credencialesWialon(req.db || db);
            if (!token) return res.json({ data: { nivel: null } });
            const login = await (await fetch(`${baseUrl}?svc=token/login&params=${encodeURIComponent(JSON.stringify({ token }))}`)).json();
            if (!login || !login.eid) return res.json({ data: { nivel: null } });
            const sid = login.eid;
            let nivel = null, nombre = '', unidad = '%';
            const temperaturas = [];
            try {
                const it = await (await fetch(`${baseUrl}?svc=core/search_item&params=${encodeURIComponent(JSON.stringify({ id: unitId, flags: 4096 }))}&sid=${sid}`)).json();
                const { sensor, valor } = await elegirSensorValido(baseUrl, sid, unitId, it && it.item && it.item.sens);
                if (sensor) {
                    nombre = sensor.n || '';
                    unidad = String(sensor.m || '%').trim() || '%';
                    if (valor != null) nivel = Math.round(valor * 10) / 10;
                }
                for (const st of sensoresTemperatura(it && it.item && it.item.sens)) {
                    const v = await valorTemperatura(baseUrl, sid, unitId, st);
                    if (v != null) temperaturas.push({ nombre: st.n, valor: v });
                }
            } finally {
                fetch(`${baseUrl}?svc=core/logout&params=%7B%7D&sid=${sid}`).catch(() => {});
            }
            return res.json({ data: { nivel, nombre, unidad, temperaturas } });
        } catch (e) {
            return res.json({ data: { nivel: null, error: e.message } });
        }
    }

    // ============================================================
    // Nivel de combustible de TODAS las unidades (para el filtro y la alerta de reserva del mapa).
    // Wialon: una búsqueda de unidades con sus sensores y lecturas en lote (core/batch); con caché de 60 s por empresa.
    if (metodo === 'obtenerCombustibleWialonFlota') {
        const tdbF = req.db || db;
        const claveF = 'flota|' + (req.tenantSlug || (req.headers && req.headers.host) || '');
        global.__combFlotaCache = global.__combFlotaCache || new Map();
        const guardado = global.__combFlotaCache.get(claveF);
        if (guardado && Date.now() - guardado.t < 60000) return res.json({ data: guardado.datos });
        try {
            const { token, baseUrl } = await credencialesWialon(tdbF);
            if (!token) return res.json({ data: [] });
            const login = await (await fetch(`${baseUrl}?svc=token/login&params=${encodeURIComponent(JSON.stringify({ token }))}`)).json();
            if (!login || !login.eid) return res.json({ data: [] });
            const sid = login.eid;
            const salida = [];
            try {
                const busq = await (await fetch(`${baseUrl}?svc=core/search_items&params=${encodeURIComponent(JSON.stringify({ spec: { itemsType: 'avl_unit', propName: 'sys_name', propValueMask: '*', sortType: 'sys_name' }, force: 1, flags: 4097, from: 0, to: 0 }))}&sid=${sid}`)).json();
                const unidades = (busq && busq.items) || [];
                let resolverPlaca = crearResolutorPlacas([]);
                try {
                    const pRows = await new Promise(ok => tdbF.query('SELECT placa, wialon_name FROM placas', (e, rows) => ok(rows || [])));
                    resolverPlaca = crearResolutorPlacas(pRows);
                } catch (e) { /* sin placas: se usa el nombre */ }
                // Cada unidad con hasta 3 sensores candidatos; se prueba el primero y, si no da lectura, el siguiente (en lote)
                const pendientes = unidades.map(it => ({ it, cands: candidatosCombustible(it.sens).slice(0, 3), i: 0, sensor: null, valor: null })).filter(x => x.cands.length);
                for (let ronda = 0; ronda < 3; ronda++) {
                    const porHacer = pendientes.filter(x => x.valor == null && x.cands[x.i]);
                    if (!porHacer.length) break;
                    for (let k = 0; k < porHacer.length; k += 40) {
                        const trozo = porHacer.slice(k, k + 40);
                        const lote = trozo.map(x => ({ svc: 'unit/calc_last_message', params: { unitId: x.it.id, sensorId: x.cands[x.i].id, flags: 0 } }));
                        let res2 = [];
                        try { res2 = await (await fetch(`${baseUrl}?svc=core/batch&params=${encodeURIComponent(JSON.stringify({ params: lote, flags: 0 }))}&sid=${sid}`)).json(); } catch (e) { /* lote perdido */ }
                        trozo.forEach((x, j) => {
                            const sensor = x.cands[x.i];
                            let v = Array.isArray(res2) ? res2[j] : null;
                            v = typeof v === 'number' ? v : (v && typeof v === 'object' ? (v[sensor.id] != null ? v[sensor.id] : Object.values(v)[0]) : null);
                            if (Array.isArray(v)) v = v[0];
                            const enPct = String(sensor.m || '').trim() === '%';
                            if (typeof v === 'number' && isFinite(v) && v > 0 && v > -1e5 && !(enPct && v > 100)) { x.sensor = sensor; x.valor = v; } else { x.sensor = sensor; x.i++; }
                        });
                    }
                }
                pendientes.forEach(x => {
                    if (x.valor == null) return;
                    const nombre = String(x.it.nm || '').toUpperCase().trim();
                    const placa = String(resolverPlaca(nombre).placa || nombre).replace(/[^A-Z0-9]/gi, '').toUpperCase();
                    salida.push({ placa, id: x.it.id, nivel: Math.round(x.valor * 10) / 10, unidad: String(x.sensor.m || '%').trim() || '%', nombre: x.sensor.n || '' });
                });
            } finally {
                fetch(`${baseUrl}?svc=core/logout&params=%7B%7D&sid=${sid}`).catch(() => {});
            }
            global.__combFlotaCache.set(claveF, { t: Date.now(), datos: salida });
            return res.json({ data: salida });
        } catch (e) {
            return res.json({ data: [], error: e.message });
        }
    }

    if (metodo === 'obtenerHistorialGPS' || metodo === 'obtenerTrackGPS') {
        const payload = (req.body && req.body.args && req.body.args[0]) ? req.body.args[0] : (req.body || {});
        const placaParam = String(payload.placa || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
        let targetUnitId = payload.unitId || payload.id || null;
        const horas = parseInt(payload.horas || 24, 10);
        const fechaInicio = payload.fechaInicio || null;
        const fechaFin = payload.fechaFin || null;
        // completo:true (solo lo envía el mapa del viaje): recorre todo el rango por ventanas de tiempo y reduce los puntos en el servidor
        const completo = payload.completo === true;
        // forzar:true (solo el regenerador de recorridos): ignora la copia guardada y la reemplaza con un cálculo nuevo
        const forzar = payload.forzar === true;
        const tdb = req.db || db;

        if ((fechaInicio && isNaN(new Date(fechaInicio).getTime())) || (fechaFin && isNaN(new Date(fechaFin).getTime()))) {
            return res.json({ data: { error: 'Fechas inválidas para consultar el historial.' } });
        }

        const toSec = fechaFin ? Math.floor(new Date(fechaFin).getTime() / 1000) : Math.floor(Date.now() / 1000);
        const fromSec = fechaInicio ? Math.floor(new Date(fechaInicio).getTime() / 1000) : (toSec - (horas * 3600));

        if (!placaParam && !targetUnitId) {
            return res.json({ data: { error: 'Debe especificar placa o unitId para consultar el historial.' } });
        }
        // Hasta 7 días (el plan de Wialon conserva 400 días). Más de 72 h se consulta por ventanas de 6 h para no pasar del tope de llamadas.
        const MAX_HORAS_COMPLETO = 7 * 24;
        if (completo && (toSec <= fromSec || toSec - fromSec > MAX_HORAS_COMPLETO * 3600)) {
            return res.json({ data: { error: 'El rango del historial completo debe ser mayor a 0 y de máximo 7 días.' } });
        }

        // Día completo ya cerrado (de 00:00 a 00:00 hora de Lima): se lee de la copia guardada y, si no existe, se calcula y se guarda.
        // El día de hoy nunca se guarda. Una copia vacía o truncada tampoco: se vuelve a pedir.
        const pdb = (tdb && typeof tdb.promise === 'function') ? tdb.promise() : tdb;
        const inicioHoyLima = Math.floor((Date.now() / 1000 - 18000) / 86400) * 86400 + 18000;
        const diaCerrado = completo && placaParam && toSec - fromSec === 86400 && (fromSec - 18000) % 86400 === 0 && toSec <= inicioHoyLima;
        const fechaDia = diaCerrado ? new Date(fromSec * 1000).toLocaleDateString('en-CA', { timeZone: 'America/Lima' }) : null;
        if (diaCerrado && !forzar) {
            try {
                const [guardado] = await pdb.query('SELECT datos FROM gps_recorrido_dia WHERE placa = ? AND fecha = ? LIMIT 1', [placaParam, fechaDia]);
                if (guardado[0] && guardado[0].datos) {
                    const obj = JSON.parse(zlib.gunzipSync(guardado[0].datos).toString('utf8'));
                    obj.desdeCopia = true;
                    return res.json({ data: obj });
                }
            } catch (e) { /* sin la tabla o copia ilegible: se calcula normal */ }
        }

        let liberarTurno = null;
        try {
            const obtenerToken = () => new Promise((resolve) => {
                tdb.query("SELECT valor FROM integraciones_api WHERE clave = 'wialon_token' LIMIT 1", (err, rows) => {
                    resolve(rows && rows[0] && rows[0].valor ? rows[0].valor.trim() : (process.env.WIALON_TOKEN || ''));
                });
            });
            const obtenerUrl = () => new Promise((resolve) => {
                tdb.query("SELECT valor FROM integraciones_api WHERE clave = 'wialon_url' LIMIT 1", (err, rows) => {
                    resolve(rows && rows[0] && rows[0].valor ? rows[0].valor.trim() : 'https://hst-api.wialon.us/wialon/ajax.html');
                });
            });

            const [token, baseUrl] = await Promise.all([obtenerToken(), obtenerUrl()]);
            if (!token) return res.json({ data: { error: 'Token Wialon no configurado.' } });

            const claveSesion = baseUrl + '|' + token;
            liberarTurno = await tomarTurnoHistorial(claveSesion);
            let sid = await sidHistorial(baseUrl, token);
            if (!sid) return res.json({ data: { error: 'No se pudo iniciar sesión con Wialon.' } });
            // Si la sesión guardada ya no sirve (Wialon responde error 1), se inicia una nueva
            try {
                if (Date.now() - sesionDe(claveSesion).ok > 30000) {
                const prueba = await (await fetch(`${baseUrl}?svc=core/search_item&params=${encodeURIComponent(JSON.stringify({ id: targetUnitId || 0, flags: 1 }))}&sid=${sid}`)).json();
                if (prueba && prueba.error === 1) { sid = await sidHistorial(baseUrl, token, true); if (!sid) return res.json({ data: { error: 'No se pudo iniciar sesión con Wialon.' } }); }
                else sesionDe(claveSesion).ok = Date.now();
                }
            } catch (e) { /* si falla la prueba, se intenta con la sesión que hay */ }

            // Si no tenemos unitId, buscar por placa
            if (!targetUnitId && placaParam) {
                const searchParams = { spec: { itemsType: 'avl_unit', propName: 'sys_name', propValueMask: `*${placaParam}*`, sortType: 'sys_name' }, force: 1, flags: 1, from: 0, to: 5 };
                const searchRes = await fetch(`${baseUrl}?svc=core/search_items&params=${encodeURIComponent(JSON.stringify(searchParams))}&sid=${sid}`);
                const searchData = await searchRes.json();
                if (searchData && searchData.items && searchData.items.length > 0) {
                    targetUnitId = searchData.items[0].id;
                }
            }

            if (!targetUnitId) {
                return res.json({ data: { error: `No se encontró la unidad satelital para la placa ${placaParam}.` } });
            }

            // Sensor de nivel de combustible (%) de la unidad, si lo tiene configurado
            let sensorCombustible = null;
            // Odómetro de la unidad (sensor de tipo kilometraje, por lo general el CAN): Wialon mide el recorrido con él y no con la distancia entre puntos GPS
            let sensorOdo = null;
            const cacheSensor = sensorCombustibleCache.get(String(targetUnitId));
            if (cacheSensor && Date.now() - cacheSensor.en < 30 * 60 * 1000) {
                sensorCombustible = cacheSensor.sensor;
                sensorOdo = cacheSensor.odo || null;
            } else {
                try {
                    const itc = await (await fetch(`${baseUrl}?svc=core/search_item&params=${encodeURIComponent(JSON.stringify({ id: targetUnitId, flags: 4096 }))}&sid=${sid}`)).json();
                    sensorCombustible = (await elegirSensorValido(baseUrl, sid, targetUnitId, itc && itc.item && itc.item.sens)).sensor;
                    sensorOdo = Object.values((itc && itc.item && itc.item.sens) || {}).find(x => x && x.t === 'mileage') || null;
                    sensorCombustibleCache.set(String(targetUnitId), { en: Date.now(), sensor: sensorCombustible, odo: sensorOdo });
                } catch (e) { sensorCombustible = null; sensorOdo = null; }
            }

            // Consultar mensajes / telemetría en el rango
            // load_interval devuelve como máximo loadCount mensajes y, si el rango trae más, descarta los MÁS ANTIGUOS (se perdía el inicio del viaje).
            const cargarVentana = async (desde, hasta, cuantos) => {
                const msgParams = { itemId: targetUnitId, timeFrom: desde, timeTo: hasta, flags: 0x0000, flagsMask: 0xFF00, loadCount: cuantos };
                const msgRes = await fetch(`${baseUrl}?svc=messages/load_interval&params=${encodeURIComponent(JSON.stringify(msgParams))}&sid=${sid}`);
                const msgData = await msgRes.json();
                const msgs = (msgData && Array.isArray(msgData.messages)) ? msgData.messages : [];
                // Combustible y odómetro de cada mensaje de la ventana (calc_sensors usa los mensajes recién cargados).
                // Wialon devuelve un objeto { idSensor: valor } por mensaje (o un número, según la cuenta): se aceptan las dos formas.
                const leerSensor = async (sensor) => {
                    try {
                        const cp = { source: '', indexFrom: 0, indexTo: msgs.length - 1, unitId: targetUnitId, sensorId: sensor.id };
                        const arr = await (await fetch(`${baseUrl}?svc=unit/calc_sensors&params=${encodeURIComponent(JSON.stringify(cp))}&sid=${sid}`)).json();
                        if (!Array.isArray(arr)) return null;
                        return arr.map(v => {
                            let x = v;
                            if (x && typeof x === 'object' && !Array.isArray(x)) x = x[sensor.id] != null ? x[sensor.id] : Object.values(x)[0];
                            if (Array.isArray(x)) x = x[0];
                            return (typeof x === 'number' && isFinite(x) && x > -1e5) ? x : null;
                        });
                    } catch (e) { return null; }
                };
                if (sensorCombustible && msgs.length) {
                    const niveles = await leerSensor(sensorCombustible);
                    if (niveles) msgs.forEach((m, i) => { const v = niveles[i]; if (v != null) m.__f = String(sensorCombustible.m || '').trim() === '%' ? Math.max(0, Math.min(100, v)) : Math.max(0, v); });
                }
                if (sensorOdo && msgs.length) {
                    const odos = await leerSensor(sensorOdo);
                    const aKm = String(sensorOdo.m || '').trim().toLowerCase() === 'm' ? 0.001 : 1;
                    if (odos) msgs.forEach((m, i) => { const v = odos[i]; if (v != null && v > 0) m.__o = v * aKm; });
                }
                return msgs;
            };

            let rawMessages = [];
            let truncado = false;
            if (!completo) {
                rawMessages = await cargarVentana(fromSec, toSec, 2000);
            } else {
                // Ventanas de 6 h con tope de 5000 mensajes; si una ventana se satura se parte a la mitad (hasta 6 niveles).
                // Topes de seguridad: 80 consultas, 150000 mensajes y 45 s.
                const LOTE = 5000, VENTANA = 6 * 3600, MAX_LLAMADAS = 80, MAX_MENSAJES = 150000;
                const limite = Date.now() + 45000;
                let llamadas = 0;
                const cargar = async (desde, hasta, prof) => {
                    if (llamadas >= MAX_LLAMADAS || rawMessages.length >= MAX_MENSAJES || Date.now() > limite) { truncado = true; return; }
                    llamadas++;
                    const msgs = await cargarVentana(desde, hasta, LOTE);
                    if (msgs.length >= LOTE) {
                        if (hasta - desde > 120 && prof < 6) {
                            const mid = Math.floor((desde + hasta) / 2);
                            await cargar(desde, mid, prof + 1);
                            await cargar(mid + 1, hasta, prof + 1);
                            return;
                        }
                        truncado = true;
                    }
                    for (const m of msgs) rawMessages.push(m);
                };
                for (let a = fromSec; a <= toSec; a += VENTANA + 1) {
                    await cargar(a, Math.min(a + VENTANA, toSec), 0);
                }
            }
            // La sesión no se cierra: la siguiente consulta del historial la reutiliza (vence sola a los 3 minutos)

            // Helper de distancia Haversine (km)
            const calcDist = (lat1, lon1, lat2, lon2) => {
                const R = 6371;
                const dLat = (lat2 - lat1) * Math.PI / 180;
                const dLon = (lon2 - lon1) * Math.PI / 180;
                const a = Math.sin(dLat/2) * Math.sin(dLat/2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon/2) * Math.sin(dLon/2);
                return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
            };

            let totalKm = 0;
            let maxSpeed = 0;
            let speeds = [];
            let paradas = [];
            let excesos = [];
            let excesosIdx = []; // índice en `puntos` de cada exceso (para conservarlo al reducir)
            let currentStop = null;
            let puntos = [];

            for (let i = 0; i < rawMessages.length; i++) {
                const m = rawMessages[i];
                if (!m.pos || !m.pos.y || !m.pos.x) continue;
                const lat = Number(m.pos.y);
                const lng = Number(m.pos.x);
                const speed = Number(m.pos.s || 0);
                const course = Number(m.pos.c || 0);
                const alt = Number(m.pos.z || 0);
                const t = Number(m.t || 0);

                if (speed > maxSpeed) maxSpeed = speed;
                if (speed > 3) speeds.push(speed);

                // Excesos de velocidad (> 80 km/h)
                if (speed >= 80) {
                    excesos.push({ lat, lng, velocidad: speed, tiempo: t });
                    excesosIdx.push(puntos.length);
                }

                // Cálculo de distancia acumulada
                // Con odómetro, el recorrido es lo que avanzó el odómetro (igual que Wialon); sin él, o si el odómetro no se movió en un tramo largo, la distancia entre puntos GPS
                if (puntos.length > 0) {
                    const prev = puntos[puntos.length - 1];
                    const d = calcDist(prev.lat, prev.lng, lat, lng);
                    let paso = d < 50 ? d : 0; // descartar saltos anómalos
                    if (prev.odo != null && m.__o != null) {
                        const dO = m.__o - prev.odo;
                        if (dO >= 0 && dO < 50 && !(dO === 0 && d > 0.3)) paso = dO;
                    }
                    totalKm += paso;
                }

                // Detección de paradas (> 3 minutos detenidos)
                if (speed <= 3) {
                    if (!currentStop) {
                        currentStop = { startT: t, endT: t, lat, lng, _i0: puntos.length, _i1: puntos.length };
                    } else {
                        currentStop.endT = t;
                        currentStop._i1 = puntos.length;
                    }
                } else {
                    if (currentStop) {
                        const durMin = Math.round((currentStop.endT - currentStop.startT) / 60);
                        if (durMin >= 3) {
                            currentStop.durMin = durMin;
                            paradas.push(currentStop);
                        }
                        currentStop = null;
                    }
                }

                const prms = m.p || {};
                const pwrExt = prms.pwr_ext != null ? Number(prms.pwr_ext) : (prms.power != null ? Number(prms.power)/1000 : null);
                const isIgn = (speed > 3) || Boolean(prms.io_1 === 1 || prms.io_239 === 1 || prms.acc === 1 || prms.ign === 1 || (pwrExt && pwrExt > 24) || (prms.can_rpm && prms.can_rpm > 400));

                puntos.push({
                    lat,
                    lng,
                    velocidad: speed,
                    curso: course,
                    altitud: alt,
                    tiempo: t,
                    odo: m.__o != null ? Math.round(m.__o * 1000) / 1000 : null,
                    ignicion: isIgn ? 1 : 0,
                    // 0,00 con la unidad en marcha = sensor sin lectura, no un tanque vacío
                    combustible: (m.__f != null && !(m.__f === 0 && isIgn)) ? Math.round(m.__f * 10) / 10 : null
                });
            }

            if (currentStop) {
                const durMin = Math.round((currentStop.endT - currentStop.startT) / 60);
                if (durMin >= 3) {
                    currentStop.durMin = durMin;
                    paradas.push(currentStop);
                }
            }

            const avgSpeed = speeds.length ? Math.round(speeds.reduce((a,b)=>a+b, 0) / speeds.length) : 0;
            const tiempoMovMin = speeds.length; // aprox puntos por minuto

            const limpiarParada = (p) => ({ startT: p.startT, endT: p.endT, lat: p.lat, lng: p.lng, durMin: p.durMin });
            let paradasOut = paradas.slice(-20).map(limpiarParada);
            let excesosOut = excesos.slice(-20);
            let puntosOut = puntos;
            let extra = {};
            if (completo) {
                // Excesos consecutivos (huecos de hasta 3 min) = un evento con su velocidad máxima
                const eventos = [];
                let ev = null;
                excesos.forEach((e, k) => {
                    if (ev && e.tiempo - ev.tiempoFin <= 180) {
                        ev.tiempoFin = e.tiempo;
                        if (e.velocidad > ev.velocidad) { ev.velocidad = e.velocidad; ev.lat = e.lat; ev.lng = e.lng; ev._i = excesosIdx[k]; }
                    } else {
                        ev = { lat: e.lat, lng: e.lng, velocidad: e.velocidad, tiempo: e.tiempo, tiempoFin: e.tiempo, _i: excesosIdx[k] };
                        eventos.push(ev);
                    }
                });
                excesosOut = eventos.slice().sort((a, b) => b.velocidad - a.velocidad).slice(0, 100)
                    .sort((a, b) => a.tiempo - b.tiempo).map(e => ({ lat: e.lat, lng: e.lng, velocidad: e.velocidad, tiempo: e.tiempo, tiempoFin: e.tiempoFin }));
                paradasOut = paradas.slice().sort((a, b) => b.durMin - a.durMin).slice(0, 200)
                    .sort((a, b) => a.startT - b.startT).map(limpiarParada);
                // Reducir a ~2500 puntos conservando primero, último, inicio/fin de paradas y pico de cada exceso
                const MAX_OUT = 2500;
                if (puntos.length > MAX_OUT) {
                    const keep = new Set([0, puntos.length - 1]);
                    paradas.forEach(p => { keep.add(p._i0); keep.add(p._i1); });
                    eventos.forEach(e => keep.add(e._i));
                    const hueco = Math.max(0, MAX_OUT - keep.size);
                    const paso = (puntos.length - 1) / Math.max(1, hueco);
                    for (let x = 0; x < hueco; x++) keep.add(Math.round(x * paso));
                    puntosOut = Array.from(keep).filter(i => i >= 0 && i < puntos.length).sort((a, b) => a - b).map(i => puntos[i]);
                }
                extra = { completo: true, truncado, excesosEventos: eventos.length, puntosDevueltos: puntosOut.length };
            }

            const salidaHist = {
                data: Object.assign({
                    success: true,
                    version: 2, // 2 = kilómetros por odómetro y nivel de combustible leído bien; las copias sin esto son del cálculo anterior
                    placa: placaParam,
                    unitId: targetUnitId,
                    totalPuntos: puntos.length,
                    metricas: {
                        totalKm: Math.round(totalKm * 10) / 10,
                        maxSpeed: Math.round(maxSpeed),
                        avgSpeed: avgSpeed,
                        tiempoMovMin: tiempoMovMin,
                        tiempoDetenidoMin: paradas.reduce((a,b)=>a+(b.durMin||0), 0),
                        paradasTotal: paradas.length,
                        excesosTotal: excesos.length
                    },
                    paradas: paradasOut, // sin `completo`: últimas 20 paradas
                    excesos: excesosOut,
                    puntos: puntosOut,
                    sensorCombustible: sensorCombustible ? (sensorCombustible.n || 'Combustible') : null,
                    unidadCombustible: sensorCombustible ? (String(sensorCombustible.m || '%').trim() || '%') : null
                }, extra)
            };
            if (diaCerrado && !truncado && puntos.length > 0) {
                try {
                    const datos = zlib.gzipSync(Buffer.from(JSON.stringify(salidaHist.data), 'utf8'));
                    await pdb.query(
                        'INSERT INTO gps_recorrido_dia (placa, fecha, unit_id, puntos, km, datos) VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE unit_id = VALUES(unit_id), puntos = VALUES(puntos), km = VALUES(km), datos = VALUES(datos)',
                        [placaParam, fechaDia, Number(targetUnitId) || null, puntos.length, Math.round(totalKm * 10) / 10, datos]);
                } catch (e) { /* sin la tabla: no se guarda */ }
            }
            return res.json(salidaHist);

        } catch(histErr) {
            console.error('Error Historial GPS Wialon:', histErr);
            return res.json({ data: { error: 'Fallo al procesar historial GPS: ' + histErr.message } });
        } finally {
            if (liberarTurno) liberarTurno();
        }
    }

    res.json({ data: [] });
});

    // Snapshot diario de km y precarga de Wialon para una empresa (lo llama server.js: cron nocturno y arranque)
    // Precarga de recorridos: guarda el recorrido de cada día cerrado de cada unidad con GPS (de Wialon), entrando por el mismo camino que la pantalla.
    // Por defecto (noche): ayer y los 2 días anteriores que falten. Con { desde, hasta } ('AAAA-MM-DD') recorre ese rango del más reciente al más antiguo.
    // Va de a una unidad por vez (Wialon atiende una consulta a la vez por sesión) y se puede repartir entre procesos con { reparto: [n, de] }.
    router.precalcularRecorridos = async (tenantSlug, opciones = {}) => {
        const { listarUnidadesGps } = require('../services/wialon_unidades');
        const pdb = (db && typeof db.promise === 'function') ? db.promise() : db;
        let unidades = await listarUnidadesGps(db);
        if (!unidades.length) return { ok: false, error: 'Sin unidades con GPS' };
        if (opciones.reparto) { const [n, de] = opciones.reparto; unidades = unidades.filter((_, i) => i % de === n); }
        const inicioHoy = Math.floor((Date.now() / 1000 - 18000) / 86400) * 86400 + 18000;
        const limite = Date.now() + (opciones.limiteMs || 25 * 60 * 1000);
        const diaLima = (seg) => new Date(seg * 1000).toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
        const inicioDeFecha = (f) => Math.floor(new Date(f + 'T05:00:00Z').getTime() / 1000);   // 00:00 de Lima = 05:00 UTC
        const dias = [];
        if (opciones.desde) {
            const fin = opciones.hasta ? inicioDeFecha(opciones.hasta) : inicioHoy - 86400;
            for (let a = Math.min(fin, inicioHoy - 86400); a >= inicioDeFecha(opciones.desde); a -= 86400) dias.push(a);
        } else {
            for (let d = 1; d <= (opciones.dias || 3); d++) dias.push(inicioHoy - d * 86400);
        }
        let hechos = 0, yaEstaban = 0, conDatos = 0;
        for (const a of dias) {
            const b = a + 86400, fecha = diaLima(a);
            for (const u of unidades) {
                if (Date.now() > limite) return { ok: true, hechos, conDatos, yaEstaban, cortado: true, ultimoDia: fecha };
                try {
                    const [ya] = await pdb.query(opciones.regenerar ? 'SELECT datos FROM gps_recorrido_dia WHERE placa = ? AND fecha = ? LIMIT 1' : 'SELECT 1 FROM gps_recorrido_dia WHERE placa = ? AND fecha = ? LIMIT 1', [u.placa, fecha]);
                    if (ya.length) {
                        // Regenerar: solo se vuelven a calcular las copias del cálculo anterior (sin version 2)
                        let actual = !opciones.regenerar;
                        if (!actual) { try { actual = JSON.parse(zlib.gunzipSync(ya[0].datos).toString('utf8')).version === 2; } catch (e) { actual = false; } }
                        if (actual) { yaEstaban++; continue; }
                    }
                } catch (e) { return { ok: false, error: e.message }; }
                await new Promise((resolve) => {
                    const req = { method: 'POST', url: '/obtenerHistorialGPS', originalUrl: '/obtenerHistorialGPS', baseUrl: '', path: '/obtenerHistorialGPS', headers: {}, query: {}, params: {}, tenantSlug,
                        body: { args: [{ placa: u.placa, unitId: u.id, fechaInicio: new Date(a * 1000).toISOString(), fechaFin: new Date(b * 1000).toISOString(), completo: true, forzar: !!opciones.regenerar }] } };
                    let listo = false;
                    const fin = (r) => { if (listo) return; listo = true; if (r && r.puntos && r.puntos.length) conDatos++; resolve(); };
                    const res = {
                        statusCode: 200, locals: {},
                        status(c) { this.statusCode = c; return this; },
                        json(o) { fin(o && o.data); return this; }, send() { fin(); return this; }, end() { fin(); return this; },
                        set() { return this; }, setHeader() {}, getHeader() {}, removeHeader() {}, writeHead() {}, write() {}, on() {}, once() {},
                    };
                    router.handle(req, res, () => fin());
                    setTimeout(() => fin(), 90000);
                });
                hechos++;
                if (opciones.alAvanzar && hechos % 25 === 0) opciones.alAvanzar({ hechos, conDatos, yaEstaban, fecha, placa: u.placa });
            }
        }
        return { ok: true, hechos, conDatos, yaEstaban };
    };

    router.snapshotGpsEmpresa = (tenantSlug) => new Promise((resolve) => {
        const req = { method: 'POST', url: '/obtenerDatosWialon', originalUrl: '/obtenerDatosWialon', baseUrl: '', path: '/obtenerDatosWialon', headers: {}, query: {}, params: {}, body: { args: [] }, tenantSlug };
        let listo = false;
        const fin = (aviso) => { if (listo) return; listo = true; if (aviso) console.warn('Snapshot GPS', tenantSlug, aviso); resolve(); };
        const res = {
            statusCode: 200, locals: {},
            status(c) { this.statusCode = c; return this; },
            json() { fin(); return this; }, send() { fin(); return this; }, end() { fin(); return this; },
            set() { return this; }, setHeader() {}, getHeader() {}, removeHeader() {}, writeHead() {}, write() {}, on() {}, once() {},
        };
        router.handle(req, res, (err) => fin(err ? err.message : null));
        setTimeout(() => fin('tiempo agotado'), 120000);
    });

    return router;
};

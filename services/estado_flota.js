'use strict';
// Estado de la flota: una fila por placa (activa y en uso) con sus mantenimientos preventivos próximos o vencidos y su backlog abierto.
// Misma regla que la pantalla Mantenimiento preventivo (Fleetrun): último registro por placa y tipo de MP, km actual contra km próximo,
// y el umbral de aviso de «Umbrales Fleetrun». La única diferencia: el km actual sale de la última lectura diaria del GPS (km_snapshots).

const FINALIZADOS = ['Realizado', 'Completado', 'Anulado'];
const PRIORIDAD = { sin_datos: -1, vigente: 0, por_vencer: 1, vencido: 2 };

const limpia = p => String(p || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);

function umbralDe(uts, esHoras, umbrales) {
    const u = String(uts || '').toUpperCase();
    const c = umbrales[u + (esHoras ? '_HORAS' : '_KM')] ?? umbrales[u];
    if (c !== undefined) return Number(c);
    if (u === 'NACIONAL') return 1500;
    if (u === 'LOCAL') return 100;
    return 1000;
}

/** Estado y km que faltan de un registro de Fleetrun */
function estadoDe(f, uts, esHoras, kmGps, umbrales) {
    const kmC = num(f.km_actual);
    let kmP = num(f.km_proximo);
    const frec = num(f.frecuencia_km);
    if (!kmP && frec > 0 && kmC > 0) kmP = kmC + frec;
    if (!kmP) return { estado: 'sin_datos', kmP: 0, faltan: null };
    const actual = kmGps > 0 ? kmGps : kmC;
    const faltan = kmP - actual;
    if (faltan <= 0) return { estado: 'vencido', kmP, faltan };
    return { estado: faltan <= umbralDe(uts, esHoras, umbrales) ? 'por_vencer' : 'vigente', kmP, faltan };
}

const tiempo = f => (f ? new Date(f).getTime() : 0);
const idNum = r => parseInt((String(r.idRegistro || '').match(/\d+$/) || ['0'])[0], 10);

/** @param pool pool de la empresa (con .promise() o ya con promesas) */
async function calcularEstadoFlota(pool) {
    const p = typeof pool.promise === 'function' ? pool.promise() : pool;
    const [placas] = await p.query(
        `SELECT placa, cliente, tipo, sub_tipo, uts, marca, modelo_uts, metrica
         FROM placas WHERE LOWER(estado) = 'activa' AND LOWER(en_uso) IN ('si', 'sí') ORDER BY placa`);
    const [fleet] = await p.query('SELECT idRegistro, fecha, placa, tipo_mp, km_actual, frecuencia_km, km_proximo, km_gps FROM fleetrun');
    const [snaps] = await p.query(
        `SELECT s.placa, s.km_gps, s.horas_motor FROM km_snapshots s
         JOIN (SELECT placa, MAX(fecha) AS f FROM km_snapshots GROUP BY placa) m ON m.placa = s.placa AND m.f = s.fecha`)
        .catch(() => [[]]);
    const [cfg] = await p.query("SELECT valor FROM configuracion_erp WHERE clave = 'fleetrun_uts_umbrales' LIMIT 1").catch(() => [[]]);
    let umbrales = {};
    try { umbrales = JSON.parse((cfg[0] && cfg[0].valor) || '{}') || {}; } catch { umbrales = {}; }
    const [bl] = await p.query(
        `SELECT backlog_id, placa, tema, tarea, estado, fecha_reporte, ticket_ot FROM ot_backlog
         WHERE estado NOT IN (${FINALIZADOS.map(() => '?').join(',')}) ORDER BY placa, fecha_reporte, id`, FINALIZADOS);

    const snapDe = new Map();
    for (const s of snaps) snapDe.set(limpia(s.placa), s);

    // Último registro por placa y tipo de MP (las fechas futuras cuentan como las más viejas, igual que Fleetrun)
    const hoy = Date.now();
    const ordenadas = [...fleet].sort((a, b) => {
        const ta = tiempo(a.fecha), tb = tiempo(b.fecha);
        const aFut = ta > hoy + 86_400_000, bFut = tb > hoy + 86_400_000;
        if (aFut !== bFut) return aFut ? 1 : -1;
        if (tb !== ta) return tb - ta;
        return idNum(b) - idNum(a);
    });
    const ultimos = new Map();
    for (const f of ordenadas) {
        const k = `${limpia(f.placa)}__${String(f.tipo_mp || '').toUpperCase()}`;
        if (!ultimos.has(k)) ultimos.set(k, f);
    }
    const mpsDe = new Map();
    for (const f of ultimos.values()) {
        const k = limpia(f.placa);
        if (!mpsDe.has(k)) mpsDe.set(k, []);
        mpsDe.get(k).push(f);
    }
    const backlogDe = new Map();
    for (const b of bl) {
        const k = limpia(b.placa);
        if (!backlogDe.has(k)) backlogDe.set(k, []);
        backlogDe.get(k).push(b);
    }

    return placas.map((pl, i) => {
        const k = limpia(pl.placa);
        const esHoras = String(pl.metrica || '').toLowerCase() === 'horas';
        const snap = snapDe.get(k);
        const mps = [];
        let peor = 'sin_datos';
        for (const f of mpsDe.get(k) || []) {
            const kmSnap = snap ? num(esHoras ? snap.horas_motor : snap.km_gps) : 0;
            const r = estadoDe(f, pl.uts, esHoras, kmSnap || num(f.km_gps), umbrales);
            if (PRIORIDAD[r.estado] > PRIORIDAD[peor]) peor = r.estado;
            if (r.estado === 'por_vencer' || r.estado === 'vencido') {
                mps.push({ tipo_mp: f.tipo_mp, estado: r.estado, km_proximo: r.kmP, faltan: r.faltan, unidad: esHoras ? 'h' : 'km' });
            }
        }
        mps.sort((a, b) => (PRIORIDAD[b.estado] - PRIORIDAD[a.estado]) || String(a.tipo_mp).localeCompare(String(b.tipo_mp), 'es', { numeric: true }));
        const backlog = (backlogDe.get(k) || []).map(b => ({
            backlog_id: b.backlog_id, tema: b.tema || '', tarea: b.tarea || '', estado: b.estado, ticket_ot: b.ticket_ot || '',
            fecha_reporte: b.fecha_reporte ? new Date(b.fecha_reporte).toISOString().slice(0, 10) : '',
        }));
        return {
            n: i + 1, placa: pl.placa, empresa: pl.cliente || '', tipo: pl.tipo || '', sub_tipo: pl.sub_tipo || '', uts: pl.uts || '',
            marca: pl.marca || '', modelo: pl.modelo_uts || '',
            estado_preventivo: peor === 'vigente' ? 'al_dia' : peor, mps, backlog,
        };
    });
}

const ETIQUETA = { vencido: 'VENCIDO', por_vencer: 'POR VENCER' };

/** Texto numerado «1. MP1 · POR VENCER (faltan 800 km)» */
function textoMps(mps) {
    return mps.map((m, i) => {
        const cant = Math.round(Math.abs(m.faltan)).toLocaleString('es-PE');
        const falt = m.faltan >= 0 ? `faltan ${cant} ${m.unidad}` : `pasado ${cant} ${m.unidad}`;
        return `${i + 1}. ${m.tipo_mp} · ${ETIQUETA[m.estado]} (${falt})`;
    }).join('\n');
}

/** Texto numerado «1. Tema: tarea» */
function textoBacklog(bl) {
    return bl.map((b, i) => `${i + 1}. ${[b.tema, b.tarea].filter(Boolean).join(': ')}${b.estado && b.estado !== 'Pendiente' ? ` [${b.estado}]` : ''}`).join('\n');
}

const ESTADO_TEXTO = { vencido: 'Vencido', por_vencer: 'Por vencer', al_dia: 'Al día', sin_datos: 'Sin datos' };

/** Forma de hoja de cálculo: encabezados y filas de texto */
function aHoja(filas) {
    return {
        encabezados: ['#', 'Placa', 'Empresa', 'Tipo de unidad', 'Estado preventivo', 'Mantenimiento preventivo', 'Backlog', 'Pendientes'],
        filas: filas.map(f => [f.n, f.placa, f.empresa, f.tipo, ESTADO_TEXTO[f.estado_preventivo],
            textoMps(f.mps) || (f.estado_preventivo === 'al_dia' ? 'Al día' : ''), textoBacklog(f.backlog), f.backlog.length]),
    };
}

module.exports = { calcularEstadoFlota, aHoja, textoMps, textoBacklog, umbralDe };

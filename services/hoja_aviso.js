'use strict';
// Aviso a la hoja de Google «Estado de flota»: cuando algo relevante cambia en el sistema, se le pide a la hoja que se refresque.
// La dirección del script y su secreto salen de Integraciones (integraciones_api: hoja_aviso_url y hoja_aviso_secreto), por empresa.
// Una empresa sin esas dos claves no avisa a nadie. Los cambios seguidos se juntan en un solo aviso (PAUSA_MS).

const PAUSA_MS = 20_000;
const CACHE_MS = 60_000;
const ESPERA_RESPUESTA_MS = 60_000;

const pendientes = new Set();          // empresas con un aviso programado
const configs = new Map();             // empresa → { t, url, secreto }

/** Rutas de escritura que cambian lo que muestra la hoja (preventivos, backlog, OT, fallas, placas, inspecciones) */
const RUTAS_RELEVANTES = /fleetrun|backlog|ordenes|\/ot\b|\/ot-|trabajos|falla|placa|checklist|planificacion|inspeccion|taller|\/script\//i;

async function leerConfig(slug, pool) {
    const hit = configs.get(slug);
    if (hit && Date.now() - hit.t < CACHE_MS) return hit;
    const p = typeof pool.promise === 'function' ? pool.promise() : pool;
    const [filas] = await p.query("SELECT clave, valor FROM integraciones_api WHERE clave IN ('hoja_aviso_url', 'hoja_aviso_secreto')").catch(() => [[]]);
    const v = Object.fromEntries(filas.map(f => [f.clave, String(f.valor || '').trim()]));
    const cfg = { t: Date.now(), url: v.hoja_aviso_url || '', secreto: v.hoja_aviso_secreto || '' };
    configs.set(slug, cfg);
    return cfg;
}

async function enviar(slug, cfg) {
    try {
        const r = await fetch(cfg.url, {
            method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ secreto: cfg.secreto }), signal: AbortSignal.timeout(ESPERA_RESPUESTA_MS),
        });
        if (!r.ok) console.warn(`[hoja-aviso] ${slug}: HTTP ${r.status}`);
    } catch (e) {
        console.warn(`[hoja-aviso] ${slug}: ${e.message}`);
    }
}

/** Programa un aviso para la empresa de la petición (si la tiene configurada) */
async function avisarHoja(req) {
    try {
        const slug = req && req.tenantSlug;
        if (!slug || !req.db || pendientes.has(slug)) return;
        const cfg = await leerConfig(slug, req.db);
        if (!cfg.url || !cfg.secreto) return;
        pendientes.add(slug);
        const t = setTimeout(async () => {
            pendientes.delete(slug);
            const actual = await leerConfig(slug, req.db).catch(() => cfg);
            if (actual.url && actual.secreto) await enviar(slug, actual);
        }, PAUSA_MS);
        if (typeof t.unref === 'function') t.unref();
    } catch (e) {
        console.warn('[hoja-aviso]', e.message);
    }
}

/** Middleware: tras una escritura correcta en una ruta relevante, avisa a la hoja */
function middlewareAviso(req, res, next) {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && RUTAS_RELEVANTES.test(req.path)) {
        res.on('finish', () => { if (res.statusCode < 400) avisarHoja(req); });
    }
    next();
}

module.exports = { avisarHoja, middlewareAviso };

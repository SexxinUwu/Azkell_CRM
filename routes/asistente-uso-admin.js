'use strict';
// Sistema › Uso de la IA: análisis del registro del asistente (tabla asistente_uso). Solo Administrador y Sistemas (rbac.js: SOLO_ADMIN).
//   GET /api/sistema/asistente-uso/resumen?desde=AAAA-MM-DD&hasta=AAAA-MM-DD   → totales, ranking por persona, series y preguntas repetidas
//   GET /api/sistema/asistente-uso/registros?...                               → listado filtrable (completo=1 trae los textos enteros, para Excel)
//   GET /api/sistema/asistente-uso/registros/:id                               → una interacción con TODO su detalle (queda en la auditoría)
const express = require('express');
const { audit: auditar, actorFrom: actorDe } = require('../services/auditoria');
const { PRECIO_ENTRADA, PRECIO_SALIDA, NOMBRE_ORIGEN } = require('../services/asistente_uso');

/** Modelos configurados (misma cadena que usa el asistente y las lecturas con IA) */
const modelosConfigurados = () => { try { return require('./asistente').MODELOS || []; } catch { return []; } };

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const CATEGORIAS = ['consulta_datos', 'duda_sistema', 'reporte', 'lectura_documento', 'fuera_de_tema', 'abuso', 'error', 'limite'];

const hoyLima = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
const sumarDias = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

/** Rango [desde, hasta+1día) en hora de Lima; sin fechas, los últimos 30 días */
function rango(q) {
    const hasta = FECHA.test(q.hasta || '') ? q.hasta : hoyLima();
    const desde = FECHA.test(q.desde || '') ? q.desde : sumarDias(hasta, -29);
    return { desde, hasta, ini: `${desde} 00:00:00`, fin: `${sumarDias(hasta, 1)} 00:00:00` };
}

const parse = txt => { try { return txt ? JSON.parse(txt) : null; } catch { return null; } };
const num = v => Number(v) || 0;

/** WHERE común de los filtros del registro */
function filtros(q, r) {
    const w = ['creado_en >= ?', 'creado_en < ?'];
    const p = [r.ini, r.fin];
    if (q.usuario) { w.push('usuario_id = ?'); p.push(String(q.usuario)); }
    if (q.categoria && CATEGORIAS.includes(String(q.categoria))) { w.push('categoria = ?'); p.push(String(q.categoria)); }
    if (q.estado) { w.push('estado = ?'); p.push(String(q.estado)); }
    if (q.origen) { w.push('origen = ?'); p.push(String(q.origen)); }
    if (q.alerta === '1') w.push('alerta IS NOT NULL');
    if (q.q) { w.push('(pregunta LIKE ? OR respuesta LIKE ?)'); const t = `%${String(q.q).slice(0, 100)}%`; p.push(t, t); }
    return { where: w.join(' AND '), params: p };
}

module.exports = function (defaultDb) {
    const router = express.Router();
    const P = req => { const d = req.db || defaultDb; return typeof d.promise === 'function' ? d.promise() : d; };
    const falla = (res, e) => res.status(500).json({ ok: false, error: e.code === 'ER_NO_SUCH_TABLE' ? 'El registro del asistente aún no está creado en esta empresa (falta aplicar la migración 61).' : e.message });

    router.get('/resumen', async (req, res) => {
        try {
            const r = rango(req.query);
            const p = P(req);
            const cond = 'creado_en >= ? AND creado_en < ?';
            const cuentas = CATEGORIAS.map(c => `SUM(categoria = '${c}') AS ${c}`).join(', ');
            const [totales] = await p.query(
                `SELECT COUNT(*) AS n, COUNT(DISTINCT usuario_id) AS personas, ${cuentas}, SUM(alerta IS NOT NULL) AS con_alerta,
                        SUM(tokens_entrada) AS tokens_entrada, SUM(tokens_salida) AS tokens_salida, SUM(tokens_pensamiento) AS tokens_pensamiento,
                        SUM(tokens_total) AS tokens, SUM(costo_usd) AS costo, ROUND(AVG(duracion_ms)) AS ms
                 FROM asistente_uso WHERE ${cond}`, [r.ini, r.fin]);
            const [personas] = await p.query(
                `SELECT usuario_id, MAX(usuario_nombre) AS nombre, MAX(usuario_correo) AS correo, MAX(rol) AS rol, COUNT(*) AS n, ${cuentas},
                        SUM(alerta IS NOT NULL) AS con_alerta, SUM(tokens_total) AS tokens, SUM(costo_usd) AS costo, ROUND(AVG(duracion_ms)) AS ms,
                        COUNT(DISTINCT DATE(creado_en)) AS dias_activos, MIN(creado_en) AS primera, MAX(creado_en) AS ultima
                 FROM asistente_uso WHERE ${cond} GROUP BY usuario_id ORDER BY n DESC`, [r.ini, r.fin]);
            const [dias] = await p.query(
                `SELECT DATE_FORMAT(creado_en, '%Y-%m-%d') AS dia, COUNT(*) AS n, SUM(tokens_total) AS tokens, SUM(costo_usd) AS costo,
                        SUM(categoria IN ('fuera_de_tema', 'abuso')) AS mal_uso, SUM(categoria = 'error') AS errores
                 FROM asistente_uso WHERE ${cond} GROUP BY dia ORDER BY dia`, [r.ini, r.fin]);
            const [horas] = await p.query(
                `SELECT HOUR(creado_en) AS hora, COUNT(*) AS n FROM asistente_uso WHERE ${cond} GROUP BY hora ORDER BY hora`, [r.ini, r.fin]);
            const [repetidas] = await p.query(
                `SELECT LOWER(TRIM(pregunta)) AS pregunta, COUNT(*) AS n, COUNT(DISTINCT usuario_id) AS personas, MAX(categoria) AS categoria, MAX(creado_en) AS ultima
                 FROM asistente_uso WHERE ${cond} AND origen = 'chat' AND pregunta IS NOT NULL
                 GROUP BY LOWER(TRIM(pregunta)) HAVING n >= 2 ORDER BY n DESC, ultima DESC LIMIT 30`, [r.ini, r.fin]);
            const [modelos] = await p.query(
                `SELECT COALESCE(modelo, '(sin modelo)') AS modelo, COUNT(*) AS n, SUM(tokens_total) AS tokens, SUM(costo_usd) AS costo, ROUND(AVG(duracion_ms)) AS ms
                 FROM asistente_uso WHERE ${cond} AND origen IN ('chat', 'sunarp') GROUP BY modelo ORDER BY n DESC`, [r.ini, r.fin]);
            const [herramientas] = await p.query(
                `SELECT subcategoria AS herramientas, COUNT(*) AS n FROM asistente_uso WHERE ${cond} AND categoria = 'consulta_datos' AND subcategoria IS NOT NULL
                 GROUP BY subcategoria ORDER BY n DESC LIMIT 20`, [r.ini, r.fin]);
            // Para qué se usa: cada función del sistema (chat, lecturas de documentos, reportes)
            const [funciones] = await p.query(
                `SELECT origen, COUNT(*) AS n, COUNT(DISTINCT usuario_id) AS personas, SUM(tokens_total) AS tokens, SUM(costo_usd) AS costo,
                        SUM(estado = 'ok' OR estado = 'fuera_tema') AS ok, ROUND(AVG(duracion_ms)) AS ms
                 FROM asistente_uso WHERE ${cond} GROUP BY origen ORDER BY n DESC`, [r.ini, r.fin]);
            // Cada intento con cada modelo (de llamadas_json): cuántas veces respondió, cuántas falló por cuota o por error, tiempos y tokens
            const [intentos] = await p.query(
                `SELECT llamadas_json FROM asistente_uso WHERE ${cond} AND llamadas_json IS NOT NULL ORDER BY id DESC LIMIT 50000`, [r.ini, r.fin]);
            const porModelo = {};
            for (const fila of intentos) {
                let lista = [];
                try { lista = JSON.parse(fila.llamadas_json) || []; } catch { lista = []; }
                for (const l of lista) {
                    const m = porModelo[l.modelo] || (porModelo[l.modelo] = { modelo: l.modelo, intentos: 0, respondio: 0, cuota_agotada: 0, otros_errores: 0, ms_total: 0, tokens: 0 });
                    m.intentos++;
                    if (Number(l.estado) === 200) { m.respondio++; m.ms_total += Number(l.ms) || 0; m.tokens += (Number(l.tokens_entrada) || 0) + (Number(l.tokens_salida) || 0) + (Number(l.tokens_pensamiento) || 0); }
                    else if (Number(l.estado) === 429 || l.estado === 'agotado_hoy') m.cuota_agotada++;
                    else m.otros_errores++;
                }
            }
            const configurados = modelosConfigurados();
            for (const m of configurados) if (!porModelo[m]) porModelo[m] = { modelo: m, intentos: 0, respondio: 0, cuota_agotada: 0, otros_errores: 0, ms_total: 0, tokens: 0 };
            const totalRespondio = Object.values(porModelo).reduce((a, m) => a + m.respondio, 0);
            const ias = Object.values(porModelo).map(m => ({
                modelo: m.modelo, configurado: configurados.includes(m.modelo), orden: configurados.indexOf(m.modelo) + 1 || null,
                intentos: m.intentos, respondio: m.respondio, cuota_agotada: m.cuota_agotada, otros_errores: m.otros_errores,
                porcentaje: totalRespondio ? Math.round((m.respondio / totalRespondio) * 1000) / 10 : 0,
                ms: m.respondio ? Math.round(m.ms_total / m.respondio) : null, tokens: m.tokens,
            })).sort((a, b) => b.respondio - a.respondio || (a.orden || 99) - (b.orden || 99));

            res.json({
                ok: true, desde: r.desde, hasta: r.hasta, categorias: CATEGORIAS,
                proveedor_ia: 'Google Gemini', ias, respuestas_de_ia: totalRespondio,
                funciones: funciones.map(f => ({ ...f, nombre: NOMBRE_ORIGEN[f.origen] || f.origen, usa_ia: !['reporte_directo', 'reporte_descarga'].includes(f.origen) })),
                precio: { entrada_por_millon: PRECIO_ENTRADA, salida_por_millon: PRECIO_SALIDA, nota: 'Costo estimado con estos precios; no es la factura del proveedor.' },
                totales: totales[0], personas, dias, horas, repetidas, modelos, herramientas,
            });
        } catch (e) { falla(res, e); }
    });

    router.get('/registros', async (req, res) => {
        try {
            const r = rango(req.query);
            const f = filtros(req.query, r);
            const completo = req.query.completo === '1';
            const porPagina = Math.min(Math.max(num(req.query.por_pagina) || 50, 1), completo ? 5000 : 200);
            const pagina = Math.max(num(req.query.pagina) || 1, 1);
            const p = P(req);
            const [[{ total }]] = await p.query(`SELECT COUNT(*) AS total FROM asistente_uso WHERE ${f.where}`, f.params);
            const columnas = completo
                ? 'id, creado_en, usuario_id, usuario_nombre, usuario_correo, rol, origen, pregunta, pregunta_enviada, respuesta'
                : 'id, creado_en, usuario_id, usuario_nombre, usuario_correo, rol, origen, LEFT(pregunta, 300) AS pregunta, LEFT(respuesta, 300) AS respuesta';
            const [filas] = await p.query(
                `SELECT ${columnas}, estado, categoria, subcategoria, alerta, modelo, rondas, tokens_entrada, tokens_salida, tokens_pensamiento, tokens_total,
                        costo_usd, duracion_ms, http_status, error_mensaje, reporte_tipo, reporte_formato, reporte_desde, reporte_hasta, consultas_dia, ip
                 FROM asistente_uso WHERE ${f.where} ORDER BY creado_en DESC, id DESC LIMIT ? OFFSET ?`,
                [...f.params, porPagina, (pagina - 1) * porPagina]);
            res.json({ ok: true, total, pagina, por_pagina: porPagina, data: filas });
        } catch (e) { falla(res, e); }
    });

    router.get('/registros/:id', async (req, res) => {
        try {
            const p = P(req);
            const [filas] = await p.query('SELECT * FROM asistente_uso WHERE id = ? LIMIT 1', [req.params.id]);
            if (!filas.length) return res.status(404).json({ ok: false, error: 'El registro no existe.' });
            const f = filas[0];
            auditar(req.db || defaultDb, actorDe(req), {
                action: 'VIEW', entity: 'asistente-uso', entityId: String(f.id),
                summary: `Vio la consulta ${f.id} de ${f.usuario_nombre || f.usuario_correo || f.usuario_id} al asistente de IA`,
            });
            res.json({ ok: true, data: { ...f, herramientas: parse(f.herramientas_json) || [], llamadas: parse(f.llamadas_json) || [], herramientas_json: undefined, llamadas_json: undefined } });
        } catch (e) { falla(res, e); }
    });

    return router;
};

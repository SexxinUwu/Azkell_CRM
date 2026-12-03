// Indicadores del menú: una cifra corta por sección (solo lectura). Si una consulta falla, la sección no muestra cifra.
const express = require('express');
const { hoyLima } = require('../services/horaLima');

// Documentos de la ficha de la unidad que cuenta la pantalla de Documentos (TUC, SOAT, CITV, MATPEL, bonificación, seguro vehicular, fumigación, extintores)
const VENC_FICHA = ['tc', 'soat', 'rt', 'matpel', 'boni', 'sv', 'fum', 'ext'].map(k => `${k}_vencimiento`);
// Tipos de documentos_flota que son los mismos de la ficha (no cuentan como personalizados)
const ESTANDAR = /^(SOAT|REV_TECNICA|CITV|REVISI[OÓ]N T[EÉ]CNICA|INSPECCI[OÓ]N T[EÉ]CNICA|TARJ|TUC|MATPEL|AUTORIZACI[OÓ]N (DE CIRCULACI[OÓ]N )?MATPEL|BONIFICACI|SEG_|SEGURO|P[OÓ]LIZA|POLIZA|CERT\.? FUMIGACI|CERTIFICADO DE FUMIGACI|FUMIGACI|INSP|EXTINTOR)/;
const dia = v => {
    if (!v) return '';
    if (v instanceof Date) return isNaN(v.getTime()) ? '' : v.toISOString().slice(0, 10);
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v).trim());
    return m ? m[1] : '';
};

// Unidades activas con algún documento vencido: la misma cuenta que «Vencidos» en Flota › Documentos
function unidadesVencidas(tdb) {
    return new Promise(resolve => {
        tdb.query(`SELECT p.placa, p.estado, ${VENC_FICHA.map(c => 'vf.' + c).join(', ')}
                   FROM placas p LEFT JOIN vehiculos_flota vf ON CONVERT(p.placa USING utf8mb4) = CONVERT(vf.placa USING utf8mb4)`, (err, filas) => {
            if (err || !Array.isArray(filas)) return resolve(null);
            tdb.query('SELECT placa, tipo_documento, fecha_vencimiento FROM documentos_flota ORDER BY fecha_vencimiento DESC, creado_en DESC', (errD, docs) => {
                const hoy = hoyLima();
                // El último de cada tipo por placa (como la ficha), sin los tipos estándar ni el TIVE (no vence)
                const vistos = new Set();
                const vencePersonalizado = new Set();
                (Array.isArray(docs) && !errD ? docs : []).forEach(d => {
                    const pl = String(d.placa || '').toUpperCase().trim();
                    const tipo = String(d.tipo_documento || '').toUpperCase().trim();
                    if (!pl || !tipo || vistos.has(pl + '|' + tipo)) return;
                    vistos.add(pl + '|' + tipo);
                    if (ESTANDAR.test(tipo) || /TIVE/.test(tipo)) return;
                    const v = dia(d.fecha_vencimiento);
                    if (v && v < hoy) vencePersonalizado.add(pl);
                });
                const n = filas.filter(f => !/^inactiv/i.test(String(f.estado || ''))
                    && (VENC_FICHA.some(c => { const v = dia(f[c]); return v && v < hoy; }) || vencePersonalizado.has(String(f.placa || '').toUpperCase().trim()))).length;
                resolve([{ n }]);
            });
        });
    });
}

module.exports = (db) => {
    const router = express.Router();
    const getDb = req => (req && req.db) ? req.db : db;
    const consulta = (tdb, sql) => new Promise(resolve => {
        tdb.query(sql, (err, rows) => resolve(err ? null : rows));
    });

    router.get('/indicadores', async (req, res) => {
        const tdb = getDb(req);
        const [caja, combOp, combMar, docs, ots, pap, salPend] = await Promise.all([
            consulta(tdb, "SELECT COUNT(*) AS n FROM tesoreria_caja WHERE DATE(fecha) = DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR) AND estado <> 'ANULADO'"),
            consulta(tdb, "SELECT ROUND(SUM(galones), 1) AS g FROM operaciones_combustible_vales WHERE DATE(fecha) = DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR) AND estado <> 'ANULADO'"),
            consulta(tdb, "SELECT ROUND(SUM(galones), 1) AS g FROM marsisa_combustible_vales WHERE DATE(fecha) = DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR) AND estado <> 'ANULADO'"),
            unidadesVencidas(tdb),
            consulta(tdb, "SELECT COUNT(*) AS n FROM ordenes_trabajo WHERE estado NOT LIKE '%final%' AND estado NOT LIKE '%cerr%' AND estado NOT LIKE '%anul%'"),
            // Papeletas pendientes de pago que ya vencieron o vencen en 3 días (plazo de pago o fin del descuento)
            consulta(tdb, "SELECT COUNT(*) AS n FROM papeletas WHERE estado IN ('PENDIENTE', 'EN_DESCARGO') AND ((fecha_limite_pago IS NOT NULL AND fecha_limite_pago <= DATE_ADD(DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR), INTERVAL 3 DAY)) OR (descuento_monto > 0 AND fecha_limite_descuento BETWEEN DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR) AND DATE_ADD(DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR), INTERVAL 3 DAY)))"),
            // Salidas por despachar (pedidos del taller): contador del menú y de la isla
            consulta(tdb, "SELECT COUNT(*) AS n FROM salidas_inv WHERE COALESCE(estado, '') NOT IN ('Despachado', 'Anulado')"),
        ]);
        const cifra = (filas, campo, texto) => (filas && filas[0] && filas[0][campo] != null ? texto(Number(filas[0][campo])) : null);
        res.json({
            ok: true,
            indicadores: {
                'Tesorería': cifra(caja, 'n', n => `${n} ${n === 1 ? 'movimiento' : 'movimientos'} hoy`),
                'Operaciones': cifra(combOp, 'g', g => `${g.toLocaleString('es-PE')} gal hoy`),
                'Operaciones Marsisa': cifra(combMar, 'g', g => `${g.toLocaleString('es-PE')} gal hoy`),
                'Flota': [cifra(docs, 'n', n => (n > 0 ? `${n} ${n === 1 ? 'unidad' : 'unidades'} con documentos vencidos` : null)), cifra(pap, 'n', n => (n > 0 ? `${n} papeletas por vencer` : null))].filter(Boolean).join(' · ') || null,
                'Mantenimiento': cifra(ots, 'n', n => `${n} OT ${n === 1 ? 'abierta' : 'abiertas'}`),
                'Almacén': cifra(salPend, 'n', n => (n > 0 ? `${n} ${n === 1 ? 'salida' : 'salidas'} por despachar` : null)),
            },
            // Contadores de opciones del menú (clave = badge de la opción)
            contadores: {
                'sal-pend': salPend && salPend[0] ? Number(salPend[0].n) || 0 : 0,
            },
        });
    });

    return router;
};

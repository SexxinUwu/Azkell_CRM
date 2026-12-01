// Resumen del Inicio: lo que necesita la atención de cada persona hoy (solo lectura).
// Cada cifra se calcula solo si la persona puede ver esa pantalla; si una consulta falla, esa línea no se muestra.
const express = require('express');
const { tienePermiso } = require('./asistente-reports');
const { STOCK_SQL } = require('../services/almacen_stock');

const HOY = 'DATE(UTC_TIMESTAMP() - INTERVAL 5 HOUR)';

module.exports = (db) => {
    const router = express.Router();
    const getDb = req => (req && req.db) ? req.db : db;
    const consulta = (tdb, sql) => new Promise(resolve => {
        tdb.query(sql, (err, rows) => resolve(err ? null : rows));
    });
    const numero = (filas, campo = 'n') => (filas && filas[0] && filas[0][campo] != null ? Number(filas[0][campo]) || 0 : null);

    router.get('/resumen', async (req, res) => {
        const tdb = getDb(req);
        const u = req.user;
        const puede = clave => tienePermiso(u, clave);
        const tareas = {};

        if (puede('docs_flota.ver')) {
            tareas.documentos = consulta(tdb, `SELECT COUNT(*) AS n FROM vehiculos_flota WHERE soat_vencimiento < ${HOY} OR rt_vencimiento < ${HOY}`);
            tareas.documentosPorVencer = consulta(tdb, `SELECT COUNT(*) AS n FROM vehiculos_flota
                WHERE (soat_vencimiento BETWEEN ${HOY} AND DATE_ADD(${HOY}, INTERVAL 15 DAY))
                   OR (rt_vencimiento BETWEEN ${HOY} AND DATE_ADD(${HOY}, INTERVAL 15 DAY))`);
        }
        if (puede('papeletas.ver')) {
            tareas.papeletas = consulta(tdb, `SELECT COUNT(*) AS n FROM papeletas WHERE estado IN ('PENDIENTE', 'EN_DESCARGO')
                AND ((fecha_limite_pago IS NOT NULL AND fecha_limite_pago <= DATE_ADD(${HOY}, INTERVAL 3 DAY))
                  OR (descuento_monto > 0 AND fecha_limite_descuento BETWEEN ${HOY} AND DATE_ADD(${HOY}, INTERVAL 3 DAY)))`);
        }
        if (puede('reportes_ot.ver')) {
            tareas.ots = consulta(tdb, "SELECT COUNT(*) AS n FROM ordenes_trabajo WHERE estado NOT LIKE '%final%' AND estado NOT LIKE '%cerr%' AND estado NOT LIKE '%anul%'");
        }
        if (puede('inv.ver')) {
            // El cálculo del stock es el mismo del inventario (no se puede envolver en una subconsulta): se cuenta aquí
            tareas.stock = consulta(tdb, STOCK_SQL).then(filas => {
                if (!filas) return null;
                const bajos = filas.filter(a => !/^SERV/i.test(a.id) && (!a.estado_art || a.estado_art === 'Activo')
                    && Number(a.stock_min) > 0 && Number(a.stock_actual) <= Number(a.stock_min));
                return [{ n: bajos.length, sin_stock: bajos.filter(a => Number(a.stock_actual) <= 0).length }];
            });
        }

        const claves = Object.keys(tareas);
        const filas = await Promise.all(claves.map(k => tareas[k]));
        const r = Object.fromEntries(claves.map((k, i) => [k, filas[i]]));

        res.json({
            ok: true,
            pendientes: {
                documentos_vencidos: r.documentos ? numero(r.documentos) : undefined,
                documentos_por_vencer: r.documentosPorVencer ? numero(r.documentosPorVencer) : undefined,
                papeletas_por_vencer: r.papeletas ? numero(r.papeletas) : undefined,
                ot_abiertas: r.ots ? numero(r.ots) : undefined,
                stock_bajo_minimo: r.stock ? numero(r.stock) : undefined,
                stock_sin_stock: r.stock ? numero(r.stock, 'sin_stock') : undefined,
            },
        });
    });

    return router;
};

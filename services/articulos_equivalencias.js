// Equivalencias de artículos por proveedor (migración 62_articulos_equivalencias).
// Al generar una orden con filas leídas de una cotización, se recuerda qué artículo nuestro es cada fila del proveedor;
// la próxima cotización de ese proveedor vincula esas filas sola. Si la tabla todavía no existe en una empresa, no hace nada.
const promesa = d => (typeof d.promise === 'function' ? d.promise() : d);
const sinTabla = e => e && (e.code === 'ER_NO_SUCH_TABLE' || e.errno === 1146);
const texto = (v, max) => { const t = String(v ?? '').trim(); return t ? t.slice(0, max) : null; };

/** Guarda (o refuerza) las equivalencias de una orden. lista: [{ clave, codigo, texto, inventario_id }]. No lanza. */
async function guardar(db, proveedorId, lista, usuario) {
    const prov = texto(proveedorId, 20);
    if (!prov || !Array.isArray(lista) || !lista.length) return 0;
    const filas = [];
    const vistas = new Set();
    for (const it of lista.slice(0, 200)) {
        const clave = texto(it && it.clave, 160);
        const inv = texto(it && it.inventario_id, 20);
        if (!clave || !inv || vistas.has(clave)) continue;
        vistas.add(clave);
        filas.push([prov, clave, texto(it.codigo, 60), texto(it.texto, 300), inv, texto(usuario, 150)]);
    }
    if (!filas.length) return 0;
    try {
        // Una clave ya conocida que ahora apunta a otro artículo se corrige (manda la última vinculación de la persona)
        const [r] = await promesa(db).query(
            `INSERT INTO articulos_equivalencias (proveedor_id, clave, codigo_proveedor, texto_proveedor, inventario_id, creado_por)
             VALUES ?
             ON DUPLICATE KEY UPDATE
               veces = IF(inventario_id = VALUES(inventario_id), veces + 1, 1),
               inventario_id = VALUES(inventario_id),
               codigo_proveedor = COALESCE(VALUES(codigo_proveedor), codigo_proveedor),
               texto_proveedor = COALESCE(VALUES(texto_proveedor), texto_proveedor)`,
            [filas]);
        return r.affectedRows || 0;
    } catch (e) {
        if (!sinTabla(e)) console.warn('[equivalencias] no se guardaron:', e.message);
        return 0;
    }
}

/** Equivalencias del proveedor con ese RUC: [{ clave, inventario_id }]. Vacío si no hay proveedor o tabla. */
async function dePorRuc(db, ruc) {
    const r = String(ruc || '').replace(/\D/g, '');
    if (r.length !== 11) return { proveedor_id: null, equivalencias: [] };
    try {
        const [prov] = await promesa(db).query('SELECT id FROM proveedores_inv WHERE numero_documento = ? LIMIT 1', [r]);
        if (!prov.length) return { proveedor_id: null, equivalencias: [] };
        const [eq] = await promesa(db).query(
            'SELECT clave, inventario_id FROM articulos_equivalencias WHERE proveedor_id = ? ORDER BY veces DESC LIMIT 2000', [prov[0].id]);
        return { proveedor_id: prov[0].id, equivalencias: eq };
    } catch (e) {
        if (!sinTabla(e)) console.warn('[equivalencias] no se leyeron:', e.message);
        return { proveedor_id: null, equivalencias: [] };
    }
}

module.exports = { guardar, dePorRuc };

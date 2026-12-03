// Retención del IGV (3 %) de las compras.
// La bandera por empresa se enciende en Tesorería › Detracciones › Configuración (nace apagada: Marsisa no es agente de retención).
// La orden calcula y guarda la retención (migración 63_retencion_proveedores). El descuento al pagar y el comprobante de retención
// todavía no están implementados: la orden solo deja anotado el monto.
const CLAVE = 'retencion_3_activa';
const NOTA = 'La retención del 3 % del IGV solo aplica si SUNAT designó a la empresa como agente de retención. Con la marca encendida, las órdenes calculan y guardan la retención; el descuento al pagar aún no está implementado.';

/** ¿La empresa está marcada como agente de retención? `p`: pool con promesas. Cualquier falla de lectura cuenta como apagada. */
async function retencionActiva(p) {
    try {
        const [r] = await p.query('SELECT valor FROM configuracion_erp WHERE clave = ? LIMIT 1', [CLAVE]);
        return !!r.length && ['1', 'true', 'si', 'sí'].includes(String(r[0].valor || '').trim().toLowerCase());
    } catch (e) { return false; }
}

async function guardarRetencion(p, activa) {
    await p.query('INSERT INTO configuracion_erp (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = VALUES(valor)', [CLAVE, activa ? '1' : '0']);
}

const PCT = 3;
const MINIMO_PEN = 700;
const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const sinColumna = e => e && (e.code === 'ER_BAD_FIELD_ERROR' || e.errno === 1054);

/** Condición del proveedor ante la SUNAT. Antes de la migración 63 (sin columnas) cuenta como no exceptuado. */
async function condicionProveedor(p, proveedorId) {
    const nada = { buen_contribuyente: false, agente_retencion: false, agente_percepcion: false };
    if (!proveedorId) return nada;
    try {
        const [r] = await p.query('SELECT buen_contribuyente, agente_retencion, agente_percepcion FROM proveedores_inv WHERE id = ? LIMIT 1', [proveedorId]);
        if (!r.length) return nada;
        return { buen_contribuyente: !!Number(r[0].buen_contribuyente), agente_retencion: !!Number(r[0].agente_retencion), agente_percepcion: !!Number(r[0].agente_percepcion) };
    } catch (e) {
        if (sinColumna(e)) return nada;
        throw e;
    }
}

/**
 * Retención de una orden. Aplica solo si: la empresa es agente, la persona no la quitó (modo 'no'), la orden no lleva detracción,
 * el proveedor no es buen contribuyente ni agente de retención o percepción, y el total con IGV supera S/ 700.
 * @returns {{ retencion_modo, retencion_pct, retencion_monto_pen, aplica: boolean, motivo: string }}
 */
async function calcularOrden(p, { modo, proveedorId, detraccionCodigo, totalPen }) {
    const m = modo === 'no' ? 'no' : 'auto';
    const nada = motivo => ({ retencion_modo: m, retencion_pct: null, retencion_monto_pen: 0, aplica: false, motivo });
    if (!(await retencionActiva(p))) return nada('La empresa no es agente de retención');
    if (m === 'no') return nada('Quitada a mano');
    if (String(detraccionCodigo || '').trim()) return nada('Lleva detracción');
    const c = await condicionProveedor(p, proveedorId);
    if (c.buen_contribuyente || c.agente_retencion || c.agente_percepcion) return nada('Proveedor exceptuado');
    const total = r2(totalPen);
    if (!(total > MINIMO_PEN)) return nada(`No supera S/ ${MINIMO_PEN}`);
    return { retencion_modo: m, retencion_pct: PCT, retencion_monto_pen: r2(total * PCT / 100), aplica: true, motivo: '' };
}

/** Guarda la retención de la orden. Antes de la migración 63 no hace nada. No lanza. */
async function guardarOrden(p, id, datos) {
    try {
        const c = await calcularOrden(p, datos);
        await p.query('UPDATE entradas_inv SET retencion_modo = ?, retencion_pct = ?, retencion_monto_pen = ? WHERE id = ?', [c.retencion_modo, c.retencion_pct, c.retencion_monto_pen, id]);
        return c;
    } catch (e) {
        if (!sinColumna(e)) console.error('[retención de la orden]', id, e.message);
        return null;
    }
}

/** Guarda la condición ante la SUNAT del proveedor (solo los campos que vengan). Antes de la migración 63 no hace nada. No lanza. */
async function guardarCondicionProveedor(p, proveedorId, body) {
    const campos = ['buen_contribuyente', 'agente_retencion', 'agente_percepcion'].filter(k => body && body[k] !== undefined);
    if (!proveedorId || !campos.length) return;
    try {
        await p.query(`UPDATE proveedores_inv SET ${campos.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, [...campos.map(k => (body[k] === true || body[k] === 1 || body[k] === '1' ? 1 : 0)), proveedorId]);
    } catch (e) {
        if (!sinColumna(e)) console.error('[condición SUNAT del proveedor]', proveedorId, e.message);
    }
}

module.exports = { CLAVE, NOTA, PCT, MINIMO_PEN, retencionActiva, guardarRetencion, condicionProveedor, calcularOrden, guardarOrden, guardarCondicionProveedor };

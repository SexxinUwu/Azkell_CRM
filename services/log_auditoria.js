// Registro firmado de Auditoría (tabla log_auditoria). El middleware de server.js registra cada escritura con sesión;
// las rutas públicas (por ejemplo el enlace de aprobación por WhatsApp) no tienen sesión y escriben aquí su propio registro.
const crypto = require('crypto');
const { ahoraLima } = require('./horaLima');

/** Firma HMAC de los valores, en orden (la misma del middleware: valores unidos por "|") */
function firmar(campos) {
    return crypto
        .createHmac('sha256', process.env.JWT_SECRET || 'audit')
        .update(Object.values(campos).join('|'))
        .digest('hex');
}

const resumir = (v, max) => {
    if (v === undefined || v === null) return null;
    const str = typeof v === 'string' ? v : JSON.stringify(v);
    return str.length > max ? str.slice(0, max - 1) + '…' : str;
};

/**
 * Agrega un registro a log_auditoria. No lanza: la auditoría no frena la operación.
 * @param conn conexión o pool con .query (promesa)
 */
async function registrar(conn, { usuario, correo = '', ip = '', metodo, ruta, modulo, accion, body, status = 200, antes = null, despues = null }) {
    try {
        const fechaStr = ahoraLima();
        const bodyResumen = resumir(body, 500) || '';
        const firma = firmar({ fechaStr, usuario, correo, ip, metodo, ruta, modulo, accion, bodyResumen });
        const a = resumir(antes, 4000);
        const d = resumir(despues, 4000);
        const firmaEstado = firmar({ firma, antes: a || '', despues: d || '' });
        await conn.query(
            `INSERT INTO log_auditoria (fecha, usuario, correo, ip, metodo, ruta, modulo, accion, body_resumen, status_codigo, firma, antes, despues, firma_estado)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [fechaStr, usuario, correo, ip, metodo, ruta, modulo, accion, bodyResumen || null, status, firma, a, d, firmaEstado]);
    } catch (e) {
        console.warn('[log_auditoria]', e.message);
    }
}

module.exports = { firmar, registrar };

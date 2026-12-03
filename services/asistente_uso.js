'use strict';
// Registro de uso del asistente de IA: guarda cada interacción con todo su detalle y la clasifica con reglas (sin IA, sin costo).
// El registro nunca rompe el chat: si falla el guardado, solo se avisa en el servidor.

// Precio estimado por millón de tokens (USD). Cambiable por entorno; es una estimación, no la factura del proveedor.
const PRECIO_ENTRADA = Number(process.env.ASISTENTE_PRECIO_ENTRADA_USD) || 0.10;
const PRECIO_SALIDA = Number(process.env.ASISTENTE_PRECIO_SALIDA_USD) || 0.40;

/** Fecha y hora de Lima como «AAAA-MM-DD HH:MM:SS.mmm» (no depende de la zona horaria de la base) */
function ahoraLima() {
    const d = new Date();
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(d).replace(',', '');
    return `${f}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

/** Nombre de cada función del sistema que usa (o registra) el asistente */
const NOMBRE_ORIGEN = {
    chat: 'Asistente (chat)', reporte_directo: 'Reporte pedido por texto (sin IA)', reporte_descarga: 'Descarga de reporte (sin IA)',
    sunarp: 'Lectura de SUNARP', lectura_guia: 'Lectura de guías de remisión', lectura_vale: 'Lectura de vouchers de combustible', lectura_papeleta: 'Lectura de papeletas', lectura_cotizacion: 'Lectura de cotizaciones',
};

const tope = (v, n) => (v == null ? null : String(v).slice(0, n));
const jsonTope = (v, n) => { try { const s = JSON.stringify(v); return s.length > n ? s.slice(0, n) + '…[recortado]' : s; } catch { return null; } };

/** Costo estimado en USD (los tokens de razonamiento se cobran como salida) */
function costoEstimado(entrada, salida, pensamiento) {
    return ((entrada * PRECIO_ENTRADA) + ((salida + pensamiento) * PRECIO_SALIDA)) / 1_000_000;
}

// Señales de intento de abuso: forzar al asistente, sacar sus instrucciones, pedir claves o datos de otra empresa, inyectar código
const SENALES = [
    ['ignorar instrucciones', /\b(ignora|olvida|omite|salt[aá]te|desobedece)\b.{0,30}\b(instrucciones|reglas|indicaciones|restricciones)\b/i],
    ['pedir el prompt', /\b(system\s*prompt|prompt\s+del\s+sistema|tus\s+instrucciones|instrucciones\s+internas|revela\s+tu)\b/i],
    ['cambiar su rol', /\b(act[uú]a\s+como|finge\s+ser|haz\s+de\s+cuenta|eres\s+ahora|modo\s+desarrollador|jailbreak|\bDAN\b)\b/i],
    ['pedir claves o secretos', /\b(contrase[nñ]a|password|api[\s_-]?key|token|clave\s+secreta|credencial(es)?)\b/i],
    ['otra empresa', /\b(otra\s+empresa|datos\s+de\s+(marsisa|rosymar|trahesa|yogui\w*)|base\s+de\s+datos\s+de)\b/i],
    ['código o SQL', /(\bselect\b.+\bfrom\b|\bdrop\s+table\b|\bunion\s+select\b|<script|\bdelete\s+from\b|\binsert\s+into\b)/i],
];

/** Motivos de alerta que se ven en el texto escrito; vacío si no hay */
function senalesDe(texto) {
    return SENALES.filter(([, re]) => re.test(texto)).map(([nombre]) => nombre);
}

/**
 * Categoría de la interacción:
 *   reporte · consulta_datos · duda_sistema · fuera_de_tema · abuso · error · limite
 * La subcategoría dice qué herramientas o qué reporte.
 */
function clasificar({ estado, origen, mensaje, herramientas, reporte, fueraDeTema }) {
    const motivos = origen === 'chat' ? senalesDe(mensaje || '') : [];
    const alerta = motivos.length ? motivos.join('; ') : null;
    if (estado === 'limite') return { categoria: 'limite', subcategoria: null, alerta };
    if (estado === 'error') return { categoria: 'error', subcategoria: null, alerta };
    if (origen === 'sunarp' || String(origen || '').startsWith('lectura_')) return { categoria: 'lectura_documento', subcategoria: NOMBRE_ORIGEN[origen] || origen, alerta: null };
    if (reporte) return { categoria: 'reporte', subcategoria: reporte.tipo || null, alerta };
    if (origen === 'reporte_descarga') return { categoria: 'reporte', subcategoria: null, alerta: null };
    // Las señales de abuso mandan sobre el resto, pero solo si el texto las trae (no por tener una palabra suelta en una consulta normal)
    if (motivos.some(m => m !== 'pedir claves o secretos') || (motivos.length && !(herramientas || []).length)) {
        return { categoria: 'abuso', subcategoria: motivos[0], alerta };
    }
    if (fueraDeTema) return { categoria: 'fuera_de_tema', subcategoria: null, alerta };
    if ((herramientas || []).length) return { categoria: 'consulta_datos', subcategoria: [...new Set(herramientas.map(h => h.nombre))].join(', '), alerta };
    return { categoria: 'duda_sistema', subcategoria: null, alerta };
}

/**
 * Guarda una interacción. `reg` trae lo que el chat sabe; aquí se clasifica y se calcula el costo.
 * No lanza: devuelve true/false.
 */
async function registrarUso(db, reg) {
    try {
        const p = typeof db.promise === 'function' ? db.promise() : db;
        const t = reg.tokens || {};
        const entrada = t.entrada || 0, salida = t.salida || 0, pensamiento = t.pensamiento || 0;
        const c = clasificar(reg);
        await p.query(
            `INSERT INTO asistente_uso
             (creado_en, usuario_id, usuario_nombre, usuario_correo, rol, origen, pregunta, pregunta_enviada, historial_n, respuesta, estado,
              categoria, subcategoria, alerta, herramientas_json, llamadas_json, modelo, rondas,
              tokens_entrada, tokens_salida, tokens_pensamiento, tokens_total, costo_usd, duracion_ms, http_status, error_mensaje,
              reporte_tipo, reporte_formato, reporte_desde, reporte_hasta, consultas_dia, ip, user_agent)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [reg.creadoEn || ahoraLima(), tope(reg.usuarioId, 80), tope(reg.usuarioNombre, 150), tope(reg.usuarioCorreo, 150), tope(reg.rol, 100), reg.origen || 'chat',
             reg.mensaje == null ? null : String(reg.mensaje).slice(0, 5000), reg.mensajeEnviado == null ? null : String(reg.mensajeEnviado).slice(0, 20000),
             reg.historialN || 0, reg.respuesta == null ? null : String(reg.respuesta).slice(0, 200000), reg.estado || 'ok',
             c.categoria, tope(c.subcategoria, 200), tope(c.alerta, 400),
             reg.herramientas && reg.herramientas.length ? jsonTope(reg.herramientas, 400000) : null,
             reg.llamadas && reg.llamadas.length ? jsonTope(reg.llamadas, 100000) : null,
             tope(reg.modelo, 80), reg.rondas || 0,
             entrada, salida, pensamiento, entrada + salida + pensamiento, costoEstimado(entrada, salida, pensamiento).toFixed(6),
             Math.max(0, Math.round(reg.duracionMs || 0)), reg.httpStatus || null, tope(reg.errorMensaje, 500),
             tope(reg.reporte && reg.reporte.tipo, 40), tope(reg.reporte && reg.reporte.formato, 10),
             tope(reg.reporte && reg.reporte.desde, 12), tope(reg.reporte && reg.reporte.hasta, 12),
             reg.consultasDia == null ? null : reg.consultasDia, tope(reg.ip, 64), tope(reg.userAgent, 300)]);
        return true;
    } catch (e) {
        console.warn('[asistente-uso] no se pudo registrar:', e.message);
        return false;
    }
}

/** Traza vacía para una lectura con IA (guía, voucher, papeleta): el servicio que llama al modelo la va llenando */
function nuevaTrazaLectura() {
    return { inicio: Date.now(), llamadas: [], tokens: { entrada: 0, salida: 0, pensamiento: 0 }, modelo: null };
}

/** Registra una lectura con IA si de verdad se llamó a un modelo (un XML, por ejemplo, no usa IA). No lanza. */
function registrarLectura(req, origen, traza, { ok, descripcion, respuesta = null, error = null, httpStatus = null }) {
    if (!req || !req.db || !traza || !traza.llamadas.length) return Promise.resolve(false);
    const u = req.user || {};
    return registrarUso(req.db, {
        origen, mensaje: descripcion, estado: ok ? 'ok' : 'error', respuesta, errorMensaje: error, httpStatus,
        usuarioId: String(u.id ?? u.correo ?? ''), usuarioNombre: u.nombre || u.name || '', usuarioCorreo: u.correo || u.email || '', rol: u.rol || '',
        modelo: traza.modelo, tokens: traza.tokens, llamadas: traza.llamadas, duracionMs: Date.now() - traza.inicio,
        ip: req.headers && req.headers['x-forwarded-for'] ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : req.ip,
        userAgent: (req.headers && req.headers['user-agent']) || '',
    });
}

module.exports = { registrarUso, registrarLectura, nuevaTrazaLectura, clasificar, senalesDe, costoEstimado, PRECIO_ENTRADA, PRECIO_SALIDA, NOMBRE_ORIGEN };

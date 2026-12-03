// Padrones de la SUNAT: buenos contribuyentes, agentes de retención y agentes de percepción.
// Se descargan de ww1.sunat.gob.pe (zip con un txt separado por "|") y marcan a los proveedores con RUC en proveedores_inv.
// Para los proveedores con RUC el padrón manda: si el RUC está, la marca se enciende; si no está, se apaga.
// Los proveedores con DNI u otro documento no se tocan.
// Corre los domingos a las 04:00 (Lima) solo en producción. PADRONES_SUNAT=0 lo apaga; PADRONES_SUNAT=1 lo activa fuera de producción.
const https = require('https');
const zlib = require('zlib');

const PADRONES = [
    { campo: 'buen_contribuyente', nombre: 'Buenos contribuyentes', url: 'https://ww1.sunat.gob.pe/descarga/BueCont/BueCont_TXT.zip' },
    { campo: 'agente_retencion', nombre: 'Agentes de retención', url: 'https://ww1.sunat.gob.pe/descarga/AgentRet/AgenRet_TXT.zip' },
    { campo: 'agente_percepcion', nombre: 'Agentes de percepción', url: 'https://ww1.sunat.gob.pe/descarga/AgentRet/AgenPercVI_TXT.zip' },
];
const TOPE_BYTES = 60 * 1024 * 1024;

function descargar(url, saltos = 0) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 (padrones)' }, timeout: 120000 }, res => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && saltos < 4) {
                res.resume();
                return resolve(descargar(new URL(res.headers.location, url).toString(), saltos + 1));
            }
            if (res.statusCode !== 200) { res.resume(); return reject(new Error(`SUNAT respondió ${res.statusCode} en ${url}`)); }
            const partes = []; let total = 0;
            res.on('data', c => {
                total += c.length;
                if (total > TOPE_BYTES) { req.destroy(new Error('Archivo de la SUNAT demasiado grande')); return; }
                partes.push(c);
            });
            res.on('end', () => resolve(Buffer.concat(partes)));
            res.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new Error('La SUNAT no respondió a tiempo')));
        req.on('error', reject);
    });
}

/** Archivos de un zip (solo sin comprimir o deflate), leídos desde el directorio central. */
function leerZip(buf) {
    let fin = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) { fin = i; break; }
    }
    if (fin < 0) throw new Error('El archivo descargado no es un zip');
    const cantidad = buf.readUInt16LE(fin + 10);
    let pos = buf.readUInt32LE(fin + 16);
    const archivos = [];
    for (let n = 0; n < cantidad; n++) {
        if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('Zip dañado');
        const metodo = buf.readUInt16LE(pos + 10);
        const comprimido = buf.readUInt32LE(pos + 20);
        const largoNombre = buf.readUInt16LE(pos + 28);
        const largoExtra = buf.readUInt16LE(pos + 30);
        const largoComent = buf.readUInt16LE(pos + 32);
        const local = buf.readUInt32LE(pos + 42);
        const nombre = buf.toString('latin1', pos + 46, pos + 46 + largoNombre);
        pos += 46 + largoNombre + largoExtra + largoComent;
        const inicio = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        const datos = buf.subarray(inicio, inicio + comprimido);
        if (metodo === 0) archivos.push({ nombre, datos });
        else if (metodo === 8) archivos.push({ nombre, datos: zlib.inflateRawSync(datos) });
    }
    return archivos;
}

/** RUC (11 dígitos) al inicio de cada línea de los txt del zip. */
function rucsDelZip(buf) {
    const rucs = new Set();
    for (const a of leerZip(buf)) {
        if (!/\.txt$/i.test(a.nombre)) continue;
        for (const linea of a.datos.toString('latin1').split(/\r\n|\r|\n/)) {
            const m = /^\s*(\d{11})\s*\|/.exec(linea);
            if (m) rucs.add(m[1]);
        }
    }
    return rucs;
}

/** Descarga los tres padrones. Si alguno falla o viene vacío, lanza error: nunca se marca con un padrón incompleto. */
async function descargarPadrones() {
    const padrones = {};
    for (const p of PADRONES) {
        const rucs = rucsDelZip(await descargar(p.url));
        if (rucs.size < 100) throw new Error(`El padrón "${p.nombre}" vino vacío o incompleto (${rucs.size} RUC)`);
        padrones[p.campo] = rucs;
    }
    return padrones;
}

const rucDe = v => { const d = String(v || '').replace(/\D/g, ''); return d.length === 11 ? d : null; };

/**
 * Compara los proveedores con RUC de una empresa contra los padrones.
 * Con `aplicar`, actualiza en una transacción y revisa que cada UPDATE afecte exactamente 1 fila.
 * `pool`: pool de mysql2 (con o sin .promise()).
 */
async function revisarEmpresa(pool, padrones, { aplicar = false } = {}) {
    const p = typeof pool.promise === 'function' ? pool.promise() : pool;
    const [filas] = await p.query('SELECT id, nombre, numero_documento, buen_contribuyente, agente_retencion, agente_percepcion FROM proveedores_inv');
    const cambios = [];
    let conRuc = 0;
    for (const f of filas) {
        const ruc = rucDe(f.numero_documento);
        if (!ruc) continue;
        conRuc++;
        const nuevo = {};
        for (const { campo } of PADRONES) {
            const debe = padrones[campo].has(ruc) ? 1 : 0;
            if (Number(f[campo]) !== debe) nuevo[campo] = debe;
        }
        if (Object.keys(nuevo).length) cambios.push({ id: f.id, nombre: f.nombre, ruc, antes: { buen_contribuyente: Number(f.buen_contribuyente), agente_retencion: Number(f.agente_retencion), agente_percepcion: Number(f.agente_percepcion) }, nuevo });
    }
    const marcados = {};
    for (const { campo } of PADRONES) marcados[campo] = filas.filter(f => { const r = rucDe(f.numero_documento); return r && padrones[campo].has(r); }).length;
    const resumen = { proveedores: filas.length, conRuc, cambios: cambios.length, marcados, detalle: cambios, aplicado: false };
    if (!aplicar || !cambios.length) return resumen;

    const con = await p.getConnection();
    try {
        await con.beginTransaction();
        for (const c of cambios) {
            const campos = Object.keys(c.nuevo);
            const [r] = await con.query(`UPDATE proveedores_inv SET ${campos.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, [...campos.map(k => c.nuevo[k]), c.id]);
            if (r.affectedRows !== 1) throw new Error(`El proveedor ${c.id} afectó ${r.affectedRows} filas (se esperaba 1)`);
        }
        await con.commit();
        resumen.aplicado = true;
        return resumen;
    } catch (e) {
        await con.rollback().catch(() => {});
        throw e;
    } finally {
        con.release();
    }
}

/** Revisa todas las empresas. `listar()` devuelve [{ slug, pool }]. */
async function revisarTodas(listar, { aplicar = false } = {}) {
    const padrones = await descargarPadrones();
    const tamanos = Object.fromEntries(Object.entries(padrones).map(([k, v]) => [k, v.size]));
    const empresas = [];
    for (const t of await listar()) {
        try { empresas.push({ slug: t.slug, ...(await revisarEmpresa(t.pool, padrones, { aplicar })) }); }
        catch (e) { empresas.push({ slug: t.slug, error: e.message }); }
    }
    return { padrones: tamanos, empresas };
}

/** Domingo 04:00 de Lima, una vez por fecha. Solo en producción salvo PADRONES_SUNAT=1. */
function programar(listar) {
    if (process.env.PADRONES_SUNAT === '0') return;
    if (process.env.NODE_ENV !== 'production' && process.env.PADRONES_SUNAT !== '1') return;
    let ultimaFecha = null;
    const revisar = async () => {
        const lima = new Date(Date.now() - 5 * 3600 * 1000);
        const fecha = lima.toISOString().slice(0, 10);
        if (lima.getUTCDay() !== 0 || lima.getUTCHours() !== 4 || ultimaFecha === fecha) return;
        ultimaFecha = fecha;
        try {
            const r = await revisarTodas(listar, { aplicar: true });
            console.log('[padrones SUNAT]', r.empresas.map(e => `${e.slug}: ${e.error ? 'error ' + e.error : e.cambios + ' cambios'}`).join(' · '));
        } catch (e) { console.warn('[padrones SUNAT]', e.message); }
    };
    setInterval(() => { revisar(); }, 10 * 60 * 1000);
}

module.exports = { PADRONES, descargarPadrones, rucsDelZip, revisarEmpresa, revisarTodas, programar };

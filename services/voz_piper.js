// Voz del asistente con Piper (síntesis de voz local, gratis, sin enviar texto a terceros).
// El programa y la voz se instalan en la imagen (Dockerfile): PIPER_BIN y PIPER_VOZ las ubican.
// Si no están (por ejemplo en desarrollo), disponible() es false y el navegador usa su propia voz.
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PIPER_BIN = process.env.PIPER_BIN || '/opt/piper/piper';
const PIPER_VOZ = process.env.PIPER_VOZ || '/opt/piper/voces/es_MX-claude-high.onnx';
const MAX_CARACTERES = 1500;
const MAX_SIMULTANEAS = 2;
const TIEMPO_MAXIMO_MS = 30000;
const CACHE_MAX = 60;

const cache = new Map(); // hash → Buffer WAV (las respuestas repetidas no se vuelven a generar)
let enCurso = 0;
const cola = [];

const disponible = () => fs.existsSync(PIPER_BIN) && fs.existsSync(PIPER_VOZ);

function limpiar(texto) {
    return String(texto || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CARACTERES);
}

function generar(texto) {
    return new Promise((resolve, reject) => {
        const salida = path.join(os.tmpdir(), `voz_${crypto.randomBytes(8).toString('hex')}.wav`);
        const p = spawn(PIPER_BIN, ['--model', PIPER_VOZ, '--output_file', salida], {
            cwd: path.dirname(PIPER_BIN), stdio: ['pipe', 'ignore', 'ignore'],
        });
        const reloj = setTimeout(() => { p.kill('SIGKILL'); }, TIEMPO_MAXIMO_MS);
        const borrar = () => fs.unlink(salida, () => {});
        p.on('error', e => { clearTimeout(reloj); borrar(); reject(e); });
        p.on('close', codigo => {
            clearTimeout(reloj);
            if (codigo !== 0) { borrar(); return reject(new Error(`Piper terminó con código ${codigo}`)); }
            fs.readFile(salida, (err, buf) => { borrar(); err ? reject(err) : resolve(buf); });
        });
        p.stdin.on('error', () => {});
        p.stdin.end(texto + '\n');
    });
}

function turno() {
    if (enCurso >= MAX_SIMULTANEAS || !cola.length) return;
    const { texto, resolve, reject } = cola.shift();
    enCurso++;
    generar(texto).then(resolve, reject).finally(() => { enCurso--; turno(); });
}

/** Devuelve el audio WAV del texto. Lanza si Piper no está o falla. */
async function sintetizar(textoOriginal) {
    const texto = limpiar(textoOriginal);
    if (!texto) throw Object.assign(new Error('Texto vacío'), { status: 400 });
    if (!disponible()) throw Object.assign(new Error('La voz del servidor no está instalada'), { status: 503 });
    const clave = crypto.createHash('sha1').update(texto).digest('hex');
    if (cache.has(clave)) { const b = cache.get(clave); cache.delete(clave); cache.set(clave, b); return b; }
    if (cola.length >= 10) throw Object.assign(new Error('La voz está ocupada, intenta de nuevo'), { status: 429 });
    const wav = await new Promise((resolve, reject) => { cola.push({ texto, resolve, reject }); turno(); });
    cache.set(clave, wav);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return wav;
}

module.exports = { sintetizar, disponible, MAX_CARACTERES };

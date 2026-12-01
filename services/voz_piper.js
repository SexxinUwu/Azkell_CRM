// Voz del asistente con Piper (síntesis de voz local, gratis, sin enviar texto a terceros).
// El programa y la voz se instalan en la imagen (Dockerfile): PIPER_BIN y PIPER_VOZ las ubican.
// Si no están (por ejemplo en desarrollo), disponible() es false y el navegador usa su propia voz.
//
// Rapidez: Piper queda abierto con la voz ya cargada y recibe una frase por línea, así que cada frase
// solo paga la síntesis (décimas de segundo) y no el arranque. El navegador pide la respuesta por frases
// y empieza a sonar con la primera mientras se generan las demás.
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PIPER_BIN = process.env.PIPER_BIN || '/opt/piper/piper';
const PIPER_VOZ = process.env.PIPER_VOZ || '/opt/piper/voces/es_MX-claude-high.onnx';
const MAX_CARACTERES = 1500;
const TIEMPO_MAXIMO_MS = 30000;
const CACHE_MAX = 200;
const COLA_MAX = 20;

const cache = new Map(); // hash → Buffer WAV (las frases repetidas no se vuelven a generar)
const cola = [];
let proc = null;   // proceso de Piper abierto
let activo = null; // trabajo que Piper está generando ahora

const disponible = () => fs.existsSync(PIPER_BIN) && fs.existsSync(PIPER_VOZ);

function limpiar(texto) {
    return String(texto || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CARACTERES);
}

function terminar(trabajo, error) {
    if (!trabajo) return;
    clearTimeout(trabajo.reloj);
    if (activo === trabajo) activo = null;
    if (error) {
        fs.unlink(trabajo.salida, () => {});
        trabajo.reject(error);
    } else {
        fs.readFile(trabajo.salida, (err, buf) => {
            fs.unlink(trabajo.salida, () => {});
            if (err) trabajo.reject(err); else trabajo.resolve(buf);
        });
    }
    turno();
}

function iniciar() {
    const p = spawn(PIPER_BIN, ['--model', PIPER_VOZ, '--json-input'], { cwd: path.dirname(PIPER_BIN), stdio: ['pipe', 'pipe', 'ignore'] });
    let resto = '';
    // Piper escribe la ruta del archivo (una línea) cuando termina cada frase
    p.stdout.on('data', d => {
        resto += d.toString();
        let n;
        while ((n = resto.indexOf('\n')) >= 0) {
            const linea = resto.slice(0, n).trim();
            resto = resto.slice(n + 1);
            if (linea) terminar(activo);
        }
    });
    p.stdin.on('error', () => {});
    p.on('error', e => { if (proc === p) proc = null; terminar(activo, e); });
    p.on('close', () => { if (proc === p) proc = null; terminar(activo, new Error('Piper se cerró')); });
    return p;
}

function turno() {
    if (activo || !cola.length) return;
    const trabajo = cola.shift();
    activo = trabajo;
    try {
        if (!proc) proc = iniciar();
        trabajo.reloj = setTimeout(() => {
            const p = proc; proc = null;
            if (p) p.kill('SIGKILL');
            terminar(trabajo, new Error('Piper tardó demasiado'));
        }, TIEMPO_MAXIMO_MS);
        proc.stdin.write(JSON.stringify({ text: trabajo.texto, output_file: trabajo.salida }) + '\n');
    } catch (e) { terminar(trabajo, e); }
}

/** Devuelve el audio WAV del texto. Lanza si Piper no está o falla. */
async function sintetizar(textoOriginal) {
    const texto = limpiar(textoOriginal);
    if (!texto) throw Object.assign(new Error('Texto vacío'), { status: 400 });
    if (!disponible()) throw Object.assign(new Error('La voz del servidor no está instalada'), { status: 503 });
    const clave = crypto.createHash('sha1').update(texto).digest('hex');
    if (cache.has(clave)) { const b = cache.get(clave); cache.delete(clave); cache.set(clave, b); return b; }
    if (cola.length >= COLA_MAX) throw Object.assign(new Error('La voz está ocupada, intenta de nuevo'), { status: 429 });
    const salida = path.join(os.tmpdir(), `voz_${crypto.randomBytes(8).toString('hex')}.wav`);
    const wav = await new Promise((resolve, reject) => { cola.push({ texto, salida, resolve, reject }); turno(); });
    cache.set(clave, wav);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return wav;
}

/** Abre Piper al arrancar el servidor para que la primera frase de la primera persona tampoco espere */
function precalentar() {
    if (disponible() && !proc) { try { proc = iniciar(); } catch { /* se abrirá cuando haga falta */ } }
}

module.exports = { sintetizar, disponible, precalentar, MAX_CARACTERES };

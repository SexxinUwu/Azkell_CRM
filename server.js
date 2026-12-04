// El servidor siempre corre en UTC, como en producción: así las horas de la base se leen igual en cualquier PC (sin correrse 5 horas)
process.env.TZ = 'UTC';
require('dotenv').config({ path: require('path').join(__dirname, '.env.local') }); // entorno de pruebas en tu PC (si existe, manda sobre .env)
require('dotenv').config();
// Sin JWT_SECRET no se pueden firmar ni verificar sesiones: no arrancar con un valor inventado
if (!process.env.JWT_SECRET) {
    console.error('[Arranque] Falta la variable de entorno JWT_SECRET. Configúrala en .env o en Coolify.');
    process.exit(1);
}
const express = require('express');
const mysql = require('mysql2');
const cors = require('cors');
const { hoyLima, ahoraLima } = require('./services/horaLima');
const path = require('path');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const speakeasy = require('speakeasy');
const nodemailer = require('nodemailer');
const multer = require('multer');
const fs = require('fs');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = require('express-rate-limit');
const { uploadToS3, deleteFromS3, s3KeyFromUrl, getPresignedUrl, getPresignedUploadUrl } = require('./utils/s3');
const { AsyncLocalStorage } = require('async_hooks');
const tenantStorage = new AsyncLocalStorage();
// Las consultas anidadas conservan la empresa de la petición (ver services/contexto_mysql.js)
require('./services/contexto_mysql');
const crypto = require('crypto');

const app = express();

// Render (y cualquier reverse proxy) necesita esto para que express-rate-limit
// pueda identificar IPs correctamente desde el header X-Forwarded-For
app.set('trust proxy', 1);

// ── Cabeceras de seguridad (helmet) ───────────────────────────────
// Configuración conservadora para la versión actual: la CSP estricta llega con la app nueva
// (hoy hay scripts en línea y de CDN). Los iframes de la app (PDF de guías, vouchers, formato OT)
// son del mismo dominio; Wialon usa ventana emergente con window.opener.
// CSP en modo SOLO REPORTE: no bloquea nada; las violaciones llegan a /csp-report (consola del servidor).
// Cuando no queden avisos legítimos: quitar reportOnly y los 'unsafe-inline'/'unsafe-eval' que se pueda.
app.use(require('helmet')({
    contentSecurityPolicy: {
        useDefaults: false,
        reportOnly: true,
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net', 'https://unpkg.com'],
            styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net', 'https://unpkg.com'],
            fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com', 'https://cdn.jsdelivr.net'],
            imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
            connectSrc: ["'self'", 'https:', 'wss:'],
            frameSrc: ["'self'", 'blob:', 'https:'],
            // Video del inicio de sesión: del mismo dominio, reproducido desde una copia en memoria (blob:)
            mediaSrc: ["'self'", 'blob:'],
            objectSrc: ["'none'"],
            baseUri: ["'self'"],
            frameAncestors: ["'self'"],
            reportUri: ['/csp-report']
        }
    },
    frameguard: { action: 'sameorigin' },
    crossOriginOpenerPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    strictTransportSecurity: { maxAge: 15552000, includeSubDomains: false }
}));

// ── Mapa: base vectorial de OpenFreeMap servida desde este mismo dominio ─────────────────────────
// Hay navegadores (Brave, bloqueadores de anuncios) que bloquean tiles.openfreemap.org y el mapa queda sin calles ni límites.
// Este puente pide las mismas teselas y tipografías y las entrega desde nuestro dominio. Solo habla con OpenFreeMap (ruta fija, sin
// dirección elegida por quien llama) y no lleva datos de la empresa.
const OFM = 'https://tiles.openfreemap.org';
const OFM_RUTA = /^(planet\/[0-9A-Za-z_.-]+\/\d{1,2}\/\d{1,7}\/\d{1,7}\.pbf|fonts\/[0-9A-Za-z%_. -]+\/\d{1,6}-\d{1,6}\.pbf|sprites\/[0-9A-Za-z_.-]+\/[0-9A-Za-z_.@-]+\.(?:json|png)|natural_earth\/[0-9A-Za-z_-]+\/\d{1,2}\/\d{1,7}\/\d{1,7}\.(?:png|jpg|jpeg))$/;
let ofmTileJson = { en: 0, json: null };
app.get('/mapa-ofm/planet', async (req, res) => {
    try {
        if (!ofmTileJson.json || Date.now() - ofmTileJson.en > 6 * 3600 * 1000) {
            const r = await fetch(OFM + '/planet', { signal: AbortSignal.timeout(15000) });
            if (!r.ok) throw new Error('OpenFreeMap respondió ' + r.status);
            ofmTileJson = { en: Date.now(), json: await r.json() };
        }
        const base = (req.headers['x-forwarded-proto'] || req.protocol) + '://' + req.get('host') + '/mapa-ofm';
        const json = { ...ofmTileJson.json, tiles: (ofmTileJson.json.tiles || []).map(u => String(u).replace(OFM, base)) };
        res.set('Cache-Control', 'public, max-age=3600').json(json);
    } catch (err) { res.status(502).json({ error: 'No se pudo obtener el mapa base' }); }
});
// Estilo "Liberty" de OpenFreeMap (calles, nombres, íconos de lugares): se entrega con las direcciones reescritas a este mismo dominio
let ofmLiberty = { en: 0, json: null };
app.get('/mapa-ofm/styles/liberty', async (req, res) => {
    try {
        if (!ofmLiberty.json || Date.now() - ofmLiberty.en > 6 * 3600 * 1000) {
            const r = await fetch(OFM + '/styles/liberty', { signal: AbortSignal.timeout(15000) });
            if (!r.ok) throw new Error('OpenFreeMap respondió ' + r.status);
            ofmLiberty = { en: Date.now(), json: await r.json() };
        }
        const base = (req.headers['x-forwarded-proto'] || req.protocol) + '://' + req.get('host') + '/mapa-ofm';
        const estilo = JSON.parse(JSON.stringify(ofmLiberty.json));
        estilo.glyphs = base + '/fonts/{fontstack}/{range}.pbf';
        if (estilo.sprite) estilo.sprite = String(estilo.sprite).replace(OFM, base);
        for (const fuente of Object.values(estilo.sources || {})) {
            if (fuente.type === 'vector') { delete fuente.url; fuente.url = base + '/planet'; }
            if (Array.isArray(fuente.tiles)) fuente.tiles = fuente.tiles.map(u => String(u).replace(OFM, base));
        }
        res.set('Cache-Control', 'public, max-age=3600').json(estilo);
    } catch (err) { res.status(502).json({ error: 'No se pudo obtener el estilo del mapa' }); }
});
app.get(/^\/mapa-ofm\/(.+)$/, async (req, res) => {
    const ruta = String(req.params[0] || '');
    if (!OFM_RUTA.test(ruta) || ruta.includes('..')) return res.status(404).end();
    try {
        const r = await fetch(OFM + '/' + ruta, { signal: AbortSignal.timeout(20000) });
        if (!r.ok) return res.status(r.status === 404 ? 404 : 502).end();
        res.set({ 'Content-Type': r.headers.get('content-type') || 'application/x-protobuf', 'Cache-Control': 'public, max-age=86400' });
        res.send(Buffer.from(await r.arrayBuffer()));
    } catch (err) { res.status(502).end(); }
});

// Receptor de reportes CSP (sin autenticación: el navegador los envía solo). Deja solo un resumen en consola.
app.post('/csp-report', express.json({ type: ['application/csp-report', 'application/json'], limit: '10kb' }), (req, res) => {
    const r = (req.body && (req.body['csp-report'] || req.body)) || {};
    console.warn('[CSP]', r['violated-directive'] || r.effectiveDirective || '?', '→', String(r['blocked-uri'] || r.blockedURL || '').slice(0, 200), 'en', String(r['document-uri'] || '').slice(0, 120));
    res.status(204).end();
});

// ── Compresión gzip (reduce 60-70% el tamaño de respuestas) ───────
app.use(compression());

// Mapa de lugares propio (Overture Maps guardado en el servidor): teselas vectoriales por casilla, sin datos de la empresa
app.get(/^\/mapa-lugares\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.pbf$/, async (req, res) => {
    try {
        const buf = require('./services/lugares_mapa').tesela(Number(req.params[0]), Number(req.params[1]), Number(req.params[2]));
        if (!buf.length) return res.status(204).set('Cache-Control', 'public, max-age=86400').end();
        res.set({ 'Content-Type': 'application/x-protobuf', 'Cache-Control': 'public, max-age=86400' }).send(buf);
    } catch (err) { res.status(500).end(); }
});

// ── Sitios públicos (azkell.com y fleet.azkell.com): antes de la resolución de empresa ──
app.use(require('./services/sitios_publicos').sitiosPublicos());

// ── Rate Limiting (protección contra bots y abuso de API) ─────────
const limiterGeneral = rateLimit({
    windowMs: 60 * 1000,       // ventana: 1 minuto
    max: 2000,                  // máximo 2000 requests por IP por minuto (ERP multiusuario con varias personas por oficina)
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.path === '/eventos' || req.path === '/tenant-logo' || req.path.startsWith('/tenant-logo'),
    message: { error: 'Demasiadas solicitudes. Intenta en un momento.' }
});
// Login: el tope por cuenta (correo + IP) va en la propia ruta, después del parser de JSON.
// El tope por IP es amplio para que una oficina con muchos usuarios detrás de una misma IP no quede bloqueada.
const limiterLoginIP = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 500,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos de acceso desde esta red. Espera 15 minutos.' }
});
const limiterLoginCuenta = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    keyGenerator: (req) => `${ipKeyGenerator(req.ip)}|${String((req.body && req.body.correo) || '').trim().toLowerCase()}`,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiados intentos para esta cuenta. Espera 15 minutos.' }
});
app.use('/api/', limiterGeneral);
app.use('/api/login', limiterLoginIP);
const ALLOWED_ORIGINS = [
    'https://azkell.com',
    'https://marsisa.azkell.com',
    process.env.APP_URL,
    'capacitor://localhost',
    'http://localhost',
    'http://localhost:3000',
    // Pantalla en desarrollo (Vite): solo fuera de producción
    ...(process.env.NODE_ENV === 'production' ? [] : ['http://localhost:5173', 'http://127.0.0.1:5173'])
].filter(Boolean);
app.use(cors({
    origin: function(origin, cb) {
        // Permitimos llamadas sin origin (como apps móviles o curl)
        if (!origin) return cb(null, true);
        
        // Permitimos dominios de Railway, Render, Localhost, azkell.com y subdominios
        if (ALLOWED_ORIGINS.includes(origin) || origin.includes('azkell.com') || origin.includes('sslip.io')) {
            return cb(null, true);
        }

        // Desarrollo: subdominio de empresa en local (p. ej. http://marsisa.localhost:5173)
        if (process.env.NODE_ENV !== 'production' && /^http:\/\/[a-z0-9-]+\.localhost:5173$/.test(origin)) {
            return cb(null, true);
        }
        
        // Si hay una APP_URL definida y el origin coincide, lo permitimos
        if (process.env.APP_URL && origin.startsWith(process.env.APP_URL)) {
            return cb(null, true);
        }

        cb(new Error('CORS bloqueado: ' + origin));
    },
    credentials: true
}));
app.use(express.json({ limit: '50mb' }));

// ── Multi-Tenant SaaS Middleware ─────────────────────────────────
const { resolveTenantMiddleware, getMasterPool, getTenantPool } = require('./services/tenant_master');
const { crearResolutorPlacas } = require('./services/wialon_placas');
app.use((req, res, next) => {
    resolveTenantMiddleware(req, res, () => {
        tenantStorage.run(req.db, next);
    });
});

// ── Open API Gateway Router (APIs Públicas v1 con llave de API) ──
// La gestión de llaves y webhooks (/sistema/...) va más abajo, detrás de la sesión y el RBAC.
const { router: apiGatewayRouter, gestionRouter: apiGatewayGestionRouter } = require('./routes/api-gateway');
app.use('/api', apiGatewayRouter);
// Cola de etiquetas: la PC del almacén (llave de API) recoge e imprime lo que mandan los usuarios
const etiquetasRoutes = require('./routes/etiquetas');
app.use('/api', etiquetasRoutes.agente);

// ── Helper para generar PNG cuadrado (1:1) centrado con padding automático ──
// Permite que logos alargados/rectangulares cumplan con la estricta validación 1:1 de PWA/Chrome
const zlib = require('zlib');

function _makePngChunk(type, data) {
    const len = data.length;
    const buf = Buffer.alloc(4 + 4 + len + 4);
    buf.writeUInt32BE(len, 0);
    buf.write(type, 4);
    data.copy(buf, 8);
    let crc = 0 ^ (-1);
    const td = Buffer.concat([Buffer.from(type), data]);
    for (let i = 0; i < td.length; i++) {
        let c = (crc ^ td[i]) & 0xff;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crc = (crc >>> 8) ^ c;
    }
    buf.writeUInt32BE((crc ^ (-1)) >>> 0, 8 + len);
    return buf;
}

function _crearPngCuadrado(buf, targetSize = 512) {
    if (!buf || buf.length < 32) return null;
    // Validar cabecera PNG
    if (buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4E || buf[3] !== 0x47) return null;

    let pos = 8, width = 0, height = 0, colorType = 0, bitDepth = 0;
    const idat = [];
    while (pos < buf.length) {
        const len = buf.readUInt32BE(pos);
        const type = buf.toString('ascii', pos + 4, pos + 8);
        const data = buf.subarray(pos + 8, pos + 8 + len);
        if (type === 'IHDR') {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            bitDepth = data[8];
            colorType = data[9];
        } else if (type === 'IDAT') {
            idat.push(data);
        } else if (type === 'IEND') {
            break;
        }
        pos += 8 + len + 4;
    }

    if (width === height) return buf; // Ya es perfectamente cuadrado
    if (bitDepth !== 8 || colorType !== 6) return null; // Solo RGBA 8-bit

    try {
        const inflated = zlib.inflateSync(Buffer.concat(idat));
        const rowStride = 1 + width * 4;
        const pixels = Buffer.alloc(width * height * 4);

        for (let y = 0; y < height; y++) {
            const filter = inflated[y * rowStride];
            const prevRow = y > 0 ? pixels.subarray((y - 1) * width * 4, y * width * 4) : null;
            const curRow = pixels.subarray(y * width * 4, (y + 1) * width * 4);

            for (let x = 0; x < width * 4; x++) {
                const raw = inflated[y * rowStride + 1 + x];
                const a = x >= 4 ? curRow[x - 4] : 0;
                const b = prevRow ? prevRow[x] : 0;
                const c = (prevRow && x >= 4) ? prevRow[x - 4] : 0;
                let val = 0;
                if (filter === 0) val = raw;
                else if (filter === 1) val = (raw + a) & 0xff;
                else if (filter === 2) val = (raw + b) & 0xff;
                else if (filter === 3) val = (raw + Math.floor((a + b) / 2)) & 0xff;
                else if (filter === 4) {
                    const p = a + b - c;
                    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
                    val = (raw + ((pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c))) & 0xff;
                }
                curRow[x] = val;
            }
        }

        // Color de fondo armónico: si las esquinas tienen fondo sólido (ej: blanco/gris), extenderlo. Si son transparentes, usar el azul oscuro del ERP.
        const cornerA = pixels[3];
        const isCornerTransparent = cornerA < 128;
        const bg = isCornerTransparent ? [15, 23, 42, 255] : [pixels[0], pixels[1], pixels[2], 255];

        const maxDim = Math.round(targetSize * 0.90);
        const scale = Math.min(maxDim / width, maxDim / height);
        const dstW = Math.round(width * scale);
        const dstH = Math.round(height * scale);
        const startX = Math.round((targetSize - dstW) / 2);
        const startY = Math.round((targetSize - dstH) / 2);
        const rowSize = 1 + targetSize * 4;
        const raw = Buffer.alloc(targetSize * rowSize);

        for (let y = 0; y < targetSize; y++) {
            const rOff = y * rowSize;
            raw[rOff] = 0; // Filter None
            for (let x = 0; x < targetSize; x++) {
                const px = rOff + 1 + x * 4;
                if (x >= startX && x < startX + dstW && y >= startY && y < startY + dstH) {
                    const sx = Math.min(width - 1, Math.floor((x - startX) / scale));
                    const sy = Math.min(height - 1, Math.floor((y - startY) / scale));
                    const so = (sy * width + sx) * 4;
                    const sa = pixels[so + 3] / 255;
                    if (sa === 0) {
                        raw[px] = bg[0]; raw[px + 1] = bg[1]; raw[px + 2] = bg[2]; raw[px + 3] = bg[3];
                    } else if (sa === 1) {
                        raw[px] = pixels[so]; raw[px + 1] = pixels[so + 1]; raw[px + 2] = pixels[so + 2]; raw[px + 3] = 255;
                    } else {
                        raw[px] = Math.round(pixels[so] * sa + bg[0] * (1 - sa));
                        raw[px + 1] = Math.round(pixels[so + 1] * sa + bg[1] * (1 - sa));
                        raw[px + 2] = Math.round(pixels[so + 2] * sa + bg[2] * (1 - sa));
                        raw[px + 3] = 255;
                    }
                } else {
                    raw[px] = bg[0]; raw[px + 1] = bg[1]; raw[px + 2] = bg[2]; raw[px + 3] = bg[3];
                }
            }
        }

        const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
        const ihdrD = Buffer.alloc(13);
        ihdrD.writeUInt32BE(targetSize, 0); ihdrD.writeUInt32BE(targetSize, 4);
        ihdrD[8] = 8; ihdrD[9] = 6; ihdrD[10] = 0; ihdrD[11] = 0; ihdrD[12] = 0;

        return Buffer.concat([
            sig,
            _makePngChunk('IHDR', ihdrD),
            _makePngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
            _makePngChunk('IEND', Buffer.alloc(0))
        ]);
    } catch (e) {
        console.warn('[_crearPngCuadrado] Error adaptando icono a formato cuadrado:', e.message);
        return null;
    }
}

function _formatearNombreEmpresa(raw) {
    if (!raw) return 'Azkell';
    let s = String(raw).trim();
    // Limpiar sufijos societarios comunes como S.A.C., S.A., S.R.L., etc.
    s = s.replace(/\s+(S\.?A\.?C\.?|S\.?A\.?|S\.?R\.?L\.?|E\.?I\.?R\.?L\.?|SOCIEDAD ANONIMA CERRADA)\b/gi, '').trim();
    // Capitalizar adecuadamente si está todo en mayúsculas
    if (s === s.toUpperCase() && s.length > 2) {
        s = s.toLowerCase().replace(/\b\w/g, l => l.toUpperCase());
    }
    return s || 'Azkell';
}

function _isSuperAdminReq(req) {
    const host = (req.headers.host || '').toLowerCase().split(':')[0];
    return req.tenantSlug === 'master' || req.tenantSlug === 'admin' || host.startsWith('admin.');
}

// Base de la empresa de la petición (tenant). Nunca la base por defecto para datos de una empresa.
function tdbDe(req) {
    return (req.db || db).promise();
}

app.get(['/manifest.json', '/manifest.webmanifest'], async (req, res) => {
    try {
        if (_isSuperAdminReq(req)) {
            return res.json({
                id: '/',
                name: 'SuperAdmin SaaS Master - Azkell Fleet',
                short_name: 'Azkell Master',
                description: 'Panel de Administración SaaS Master — Azkell Fleet',
                start_url: '/',
                display: 'standalone',
                background_color: '#0f172a',
                theme_color: '#0f172a',
                orientation: 'any',
                icons: [
                    {
                        src: '/favicon-2003.png',
                        sizes: '192x192',
                        type: 'image/png',
                        purpose: 'any'
                    },
                    {
                        src: '/favicon-2003.png',
                        sizes: '512x512',
                        type: 'image/png',
                        purpose: 'any maskable'
                    }
                ]
            });
        }

        let nombreEmpresaRaw = '';
        let logoRaw = '';

        if (req.db) {
            try {
                const [rows] = await req.db.promise().query(
                    "SELECT clave, valor FROM configuracion_erp WHERE clave IN ('empresa_nombre', 'empresa_logo')"
                );
                rows.forEach(r => {
                    if (r.clave === 'empresa_nombre') nombreEmpresaRaw = r.valor;
                    if (r.clave === 'empresa_logo') logoRaw = r.valor;
                });
            } catch (e) {
                console.warn('[Manifest] No se pudo leer configuracion_erp:', e.message);
            }
        }

        if (!nombreEmpresaRaw && req.tenantInfo && req.tenantInfo.nombre_empresa) {
            nombreEmpresaRaw = req.tenantInfo.nombre_empresa;
        }

        const cleanName = _formatearNombreEmpresa(nombreEmpresaRaw || req.tenantSlug || 'Azkell Fleet');
        const pwaName = `${cleanName} - Azkell Fleet`;
        const pwaShortName = `${cleanName} Fleet`;

        const hasCustomLogo = Boolean(logoRaw && logoRaw.length > 50);
        const iconSrc = hasCustomLogo ? '/api/tenant-logo' : '/app-icon-2002.png';

        const manifestData = {
            id: '/app',
            scope: '/',
            name: pwaName,
            short_name: pwaShortName,
            description: `Sistema ERP de Gestión de Flota y Mantenimiento — ${cleanName}`,
            start_url: '/app',
            display: 'standalone',
            // Claro: la pantalla de inicio y la barra de la app se ven como el logo, no oscuras
            background_color: '#ffffff',
            theme_color: '#ffffff',
            orientation: 'any',
            icons: [
                {
                    src: iconSrc,
                    sizes: '192x192',
                    type: 'image/png',
                    purpose: 'any'
                },
                {
                    src: iconSrc,
                    sizes: '192x192',
                    type: 'image/png',
                    purpose: 'maskable'
                },
                {
                    src: iconSrc,
                    sizes: '512x512',
                    type: 'image/png',
                    purpose: 'any'
                },
                {
                    src: iconSrc,
                    sizes: '512x512',
                    type: 'image/png',
                    purpose: 'maskable'
                }
            ]
        };

        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return res.json(manifestData);
    } catch (err) {
        console.error('[Manifest] Error generando manifest:', err);
        return res.status(500).json({
            name: 'Azkell Fleet',
            short_name: 'Azkell Fleet',
            start_url: '/',
            display: 'standalone'
        });
    }
});

// Endpoint que sirve la imagen del logo del tenant actual como PNG nativo (1:1 perfectamente cuadrado para PWA)
app.get('/api/tenant-logo', async (req, res) => {
    try {
        // En SuperAdmin Master o admin.*, servir SIEMPRE el logo inicial oficial de Azkell Fleet
        if (_isSuperAdminReq(req)) {
            const azkellIconPath = path.join(__dirname, 'favicon-2003.png');
            if (fs.existsSync(azkellIconPath)) {
                res.setHeader('Content-Type', 'image/png');
                res.setHeader('Cache-Control', 'public, max-age=86400');
                return res.sendFile(azkellIconPath);
            }
        }

        let logoRaw = '';
        if (req.db) {
            const [rows] = await req.db.promise().query(
                "SELECT valor FROM configuracion_erp WHERE clave = 'empresa_logo' LIMIT 1"
            );
            if (rows && rows[0] && rows[0].valor) {
                logoRaw = rows[0].valor;
            }
        }

        if (logoRaw && logoRaw.startsWith('data:image')) {
            const matches = logoRaw.match(/^data:(image\/[^;]+);base64,(.+)$/);
            if (matches) {
                const mimeType = matches[1];
                const rawBuffer = Buffer.from(matches[2], 'base64');

                // Si es un PNG rectangular, adaptarlo a cuadrado 512x512 automáticamente
                if (mimeType === 'image/png') {
                    const squarePng = _crearPngCuadrado(rawBuffer, 512);
                    if (squarePng) {
                        res.setHeader('Content-Type', 'image/png');
                        res.setHeader('Cache-Control', 'public, max-age=86400');
                        return res.send(squarePng);
                    }
                }

                // Fallback para JPEG o imágenes ya cuadradas
                res.setHeader('Content-Type', mimeType);
                res.setHeader('Cache-Control', 'public, max-age=86400');
                return res.send(rawBuffer);
            }
        }

        if (logoRaw && (logoRaw.startsWith('http://') || logoRaw.startsWith('https://'))) {
            // Logo guardado en S3: el servidor lo lee y lo entrega él mismo. Una redirección a S3 no sirve a la app
            // (el navegador no puede leer esa imagen para incrustarla en los PDF: S3 no permite el acceso desde la app).
            const key = s3KeyFromUrl(logoRaw);
            if (key) {
                try {
                    const signedUrl = await getPresignedUrl(key, 300);
                    const r = await fetch(signedUrl);
                    if (r.ok) {
                        res.setHeader('Content-Type', r.headers.get('content-type') || 'image/png');
                        res.setHeader('Cache-Control', 'public, max-age=86400');
                        return res.send(Buffer.from(await r.arrayBuffer()));
                    }
                } catch(e) {}
            }
            return res.redirect(logoRaw);
        }

        // Fallback al logo estándar de Azkell Fleet
        const defaultIconPath = path.join(__dirname, 'favicon-2003.png');
        if (fs.existsSync(defaultIconPath)) {
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'public, max-age=86400');
            return res.sendFile(defaultIconPath);
        }

        return res.status(404).end();
    } catch (e) {
        console.error('[TenantLogo] Error:', e.message);
        return res.redirect('/favicon-2003.png');
    }
});

// Archivos en /libs/ son librerías estáticas → cachear agresivamente (30 días)
// Modelos 3D de unidades (glTF/GLB): solo lectura, para la vista de llantas
app.use('/assets/3d', express.static(path.join(__dirname, 'assets', '3d'), { maxAge: '7d' }));
app.use('/libs', express.static(path.join(__dirname, 'libs'), {
    maxAge: '30d',
    immutable: true
}));
// El resto de archivos estáticos → no cachear para reflejar cambios.
// Solo se publica lo que necesita el navegador: el código del servidor, los scripts,
// archivo/ y cualquier otro archivo del proyecto nunca se sirven.
const _staticRaiz = express.static(__dirname, {
    dotfiles: 'deny',
    index: false,
    setHeaders: function(res, filePath) {
        if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        }
    }
});
const CARPETAS_PUBLICAS = new Set(['icons', 'web']);
const ARCHIVOS_PUBLICOS = new Set([
    'tv.html', 'wialon_callback.html',
    'sw.js', 'manifest.json',
    'AzkellFleetTV.apk', 'MarsisaFleetTV.apk', 'tv.apk'
]);
app.use((req, res, next) => {
    const partes = req.path.split('/').filter(Boolean);
    if (partes.length === 0) return next();
    const primero = partes[0];
    const esCarpetaPublica = partes.length > 1 && CARPETAS_PUBLICAS.has(primero.toLowerCase());
    const esArchivoPublico = partes.length === 1 && (ARCHIVOS_PUBLICOS.has(primero) || /\.(png|ico|svg|webp|jpe?g)$/i.test(primero));
    if (esCarpetaPublica || esArchivoPublico) return _staticRaiz(req, res, next);
    next();
});

// ── App nueva (React, compilada por `npm run build` en dist/app) ─────────────
// Archivos con hash → caché larga; cualquier otra ruta de /app → index.html (rutas del cliente).
const DIST_APP = path.join(__dirname, 'dist', 'app');
// Videos y fotos del inicio de sesión (public/media/login/, copiados a dist/app/media/ al compilar). Un archivo que falta da 404,
// no el index.html de /app: así el login vuelve solo a la carretera dibujada.
app.use('/app/media', express.static(path.join(DIST_APP, 'media'), { maxAge: '7d', index: false, dotfiles: 'deny' }));
app.use('/app/media', (req, res) => res.status(404).type('text/plain').send('Archivo no encontrado'));
app.use('/app/assets', express.static(path.join(DIST_APP, 'assets'), { maxAge: '1y', immutable: true, index: false }));
// Un archivo de compilación que ya no existe (la página quedó de una versión anterior) debe dar 404,
// no el index.html: si no, el navegador lo rechaza con "MIME type text/html" y la página se rompe.
// Un módulo (.js) que ya no existe es una página vieja que sigue abierta tras publicar una versión nueva. En vez de un 404 rojo en la
// consola (y una pantalla rota), se responde un script que limpia la copia guardada de la app y recarga una sola vez.
const SCRIPT_RECARGA = "(function(){try{var k='fleet_recarga_script',u=Number(sessionStorage.getItem(k)||0);if(Date.now()-u<30000)return;sessionStorage.setItem(k,String(Date.now()));if(window.caches)caches.keys().then(function(ks){ks.forEach(function(k){if(k.indexOf('azkell-app')===0)caches.delete(k);});});}catch(e){}setTimeout(function(){location.reload();},50);})();";
app.use('/app/assets', (req, res) => {
    if (/\.js$/i.test(req.path)) return res.status(200).set('Cache-Control', 'no-store').type('application/javascript').send(SCRIPT_RECARGA);
    res.status(404).type('text/plain').send('Archivo no encontrado');
});
// Lista de los archivos de la compilación (pantallas, estilos y tipografías) y su versión: la app los baja en segundo plano
// para poder navegarla sin internet (src/core/lib/precargaOffline.ts). Es información pública: los mismos archivos que ya sirve /app/assets.
app.get('/app/assets-lista', (req, res) => {
    try {
        const dir = path.join(DIST_APP, 'assets');
        const archivos = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => /\.(js|mjs|css|woff2)$/i.test(n) && !/^tesseract-core/i.test(n)).sort() : [];
        const version = crypto.createHash('md5').update(archivos.join('|')).digest('hex').slice(0, 16);
        res.set('Cache-Control', 'no-store').json({ version, archivos });
    } catch (e) { res.status(500).json({ error: 'No se pudo listar' }); }
});
// Mismo título que el clásico: nombre de la empresa (quitando S.A.C.) + Azkell Fleet
async function tituloDeAplicacion(req) {
    if (_isSuperAdminReq(req)) return 'SuperAdmin SaaS Master — Azkell Fleet';
    let nombreEmpresaRaw = '';
    if (req.db) {
        try {
            const [rows] = await req.db.promise().query("SELECT valor FROM configuracion_erp WHERE clave = 'empresa_nombre' LIMIT 1");
            if (rows && rows[0] && rows[0].valor) nombreEmpresaRaw = rows[0].valor;
        } catch (e) { /* sin nombre: se usa el de la empresa */ }
    }
    if (!nombreEmpresaRaw && req.tenantInfo && req.tenantInfo.nombre_empresa) nombreEmpresaRaw = req.tenantInfo.nombre_empresa;
    return `${_formatearNombreEmpresa(nombreEmpresaRaw || req.tenantSlug || 'Azkell Fleet')} - Azkell Fleet`;
}

app.get(/^\/app(\/.*)?$/, async (req, res, next) => {
    const indice = path.join(DIST_APP, 'index.html');
    if (!fs.existsSync(indice)) return next(); // sin compilar (p. ej. en desarrollo sin build)
    let html = fs.readFileSync(indice, 'utf8');
    try {
        html = html.replace('<title>Azkell Fleet</title>', `<title>${await tituloDeAplicacion(req)}</title>`);
    } catch (e) {
        console.error('[/app] título de la empresa:', e.message);
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
});



// ── CONFIGURACION ERP ─────────────────────────────────────────────────────────
app.get('/api/configuracion', async (req, res) => {
    try {
        if (_isSuperAdminReq(req)) {
            return res.json({
                empresa_nombre: 'Azkell Fleet',
                empresa_logo: '/favicon-2003.png',
                empresa_ruc: ''
            });
        }
        const [rows] = await tdbDe(req).query("SELECT clave, valor FROM configuracion_erp");
        let config = {};
        for (const r of rows) {
            config[r.clave] = r.valor;
        }

        // Si el logo está en AWS S3, firmar la URL con vigencia para que el navegador pueda mostrarlo
        if (config.empresa_logo && config.empresa_logo.startsWith('http')) {
            const key = s3KeyFromUrl(config.empresa_logo);
            if (key) {
                try {
                    config.empresa_logo = await getPresignedUrl(key, 86400);
                } catch(e) {}
            }
        }

        // El logo viaja en esta respuesta (cientos de KB): que el navegador la revalide (304) en vez de bajarla en cada carga
        res.setHeader('Cache-Control', 'private, no-cache');
        res.json(config);
    } catch (error) {
        console.error("Error obteniendo configuracion:", error);
        res.status(500).json({ error: "Error interno del servidor" });
    }
});

app.post('/api/configuracion', verifyToken, async (req, res) => {
    try {
        const payload = req.body;
        // Datos de la empresa: solo administrador. El único dato que no es de empresa son los umbrales de Fleetrun,
        // que guarda Mantenimiento con su permiso de configuración (cfg_fleetrun, acción editar).
        if (!esSistemasPeticion(req)) {
            const soloUmbrales = Object.keys(payload || {}).every(c => c === 'fleetrun_uts_umbrales');
            let pu = {}; try { pu = JSON.parse(req.user.permisos || '{}'); } catch { pu = {}; }
            const puedeUmbrales = soloUmbrales && ['cfg_fleetrun', 'otros_mant'].some(k => pu[k] && (pu[k].e === 1 || pu[k].e === true));
            if (!puedeUmbrales) return res.status(403).json({ error: 'Solo un administrador puede cambiar los datos de la empresa.' });
        }
        const [previos] = await tdbDe(req).query("SELECT clave, valor FROM configuracion_erp");
        const antesCfg = {};
        for (const r of previos) antesCfg[r.clave] = r.valor;
        for (const clave in payload) {
            let valor = payload[clave] || '';
            
            // Subir a AWS S3 si es una imagen base64
            if (clave === 'empresa_logo' && typeof valor === 'string' && valor.startsWith('data:image')) {
                const matches = valor.match(/^data:(image\/\w+);base64,(.+)$/);
                if (matches) {
                    const ext = matches[1].split('/')[1] || 'jpeg';
                    const buffer = Buffer.from(matches[2], 'base64');
                    const key = `configuracion/logo_empresa_${Date.now()}.${ext}`;
                    
                    try {
                        const [oldRows] = await tdbDe(req).query("SELECT valor FROM configuracion_erp WHERE clave = 'empresa_logo'");
                        if (oldRows.length > 0 && oldRows[0].valor && oldRows[0].valor.includes('amazonaws.com')) {
                            const oldKey = s3KeyFromUrl(oldRows[0].valor);
                            if (oldKey) await deleteFromS3(oldKey);
                        }
                    } catch(e) { console.warn("Error deleting old logo:", e); }
                    
                    valor = await uploadToS3(buffer, key, matches[1]);
                }
            }

            await tdbDe(req).query("INSERT INTO configuracion_erp (clave, valor) VALUES (?, ?) ON DUPLICATE KEY UPDATE valor = ?", [clave, valor, valor]);
        }

        let logoFinal = payload.empresa_logo;
        if (logoFinal && typeof logoFinal === 'string' && logoFinal.startsWith('data:image')) {
            const [rows] = await tdbDe(req).query("SELECT valor FROM configuracion_erp WHERE clave = 'empresa_logo'");
            if (rows && rows[0] && rows[0].valor) {
                logoFinal = rows[0].valor;
                const key = s3KeyFromUrl(logoFinal);
                if (key) {
                    try { logoFinal = await getPresignedUrl(key, 86400); } catch(e) {}
                }
            }
        }

        // Auditoría: solo las claves que cambiaron. El logo se registra como cambio, sin la imagen.
        const cambiosCfg = {};
        for (const clave of Object.keys(payload)) {
            if (clave === 'empresa_logo') {
                if (payload[clave]) cambiosCfg.empresa_logo = { from: null, to: 'imagen actualizada' };
                continue;
            }
            const nuevo = payload[clave] == null ? '' : String(payload[clave]).trim();
            const viejo = antesCfg[clave] == null ? '' : String(antesCfg[clave]).trim();
            if (nuevo !== viejo) cambiosCfg[clave] = { from: viejo || null, to: nuevo || null };
        }
        if (Object.keys(cambiosCfg).length) {
            auditar(tdbDe(req), actorDe(req), {
                action: 'UPDATE', entity: 'company', entityId: 'configuracion_erp',
                summary: `Editó los datos de la empresa${cambiosCfg.empresa_nombre ? ` (${cambiosCfg.empresa_nombre.to})` : ''}`,
                changes: cambiosCfg,
            });
        }
        res.json({ success: true, message: "Configuración guardada", empresa_logo: logoFinal });
    } catch (error) {
        console.error("Error guardando configuracion:", error);
        res.status(500).json({ error: "Error interno del servidor" });
    }
});

app.get(['/api/proxy/documento', '/api/proxy/sunat'], verifyToken, async (req, res) => {
    let numero = (req.query.numero || req.query.doc || '').trim();
    if (!numero) return res.status(400).json({ error: "Número de documento (RUC o DNI) requerido" });
    
    let tipo = req.query.tipo;
    if (!tipo) {
        tipo = numero.length === 8 ? 'DNI' : 'RUC';
    }

    let url = '';
    if (tipo === 'RUC') url = 'https://api.apis.net.pe/v1/ruc?numero=' + numero;
    else if (tipo === 'DNI') url = 'https://api.apis.net.pe/v1/dni?numero=' + numero;
    else return res.status(400).json({ error: "Tipo no valido" });
    
    try {
        let fetchCall = global.fetch || require('node-fetch');
        let response = await fetchCall(url, { timeout: 7000 });
        if (!response.ok) return res.status(response.status).json({ error: "Documento no encontrado en RENIEC/SUNAT" });
        let data = await response.json();
        
        let nomComp = '';
        if (data.nombres) {
            nomComp = `${data.nombres} ${data.apellidoPaterno || data.apellido_paterno || ''} ${data.apellidoMaterno || data.apellido_materno || ''}`.trim();
        } else if (data.nombre) {
            nomComp = data.nombre.trim();
        }

        res.json({
            success: true,
            ...data,
            nombre: nomComp || data.nombre || data.razonSocial || '',
            razon_social: data.nombre || data.razonSocial || '',
            nombres: data.nombres || '',
            apellido_paterno: data.apellidoPaterno || data.apellido_paterno || '',
            apellido_materno: data.apellidoMaterno || data.apellido_materno || '',
            apellidoPaterno: data.apellidoPaterno || data.apellido_paterno || '',
            apellidoMaterno: data.apellidoMaterno || data.apellido_materno || ''
        });
    } catch(err) {
        res.status(500).json({ error: err.message });
    }
});



const _geoCacheMap = new Map();
app.get('/api/proxy/geocode', verifyToken, async (req, res) => {
    let lat = parseFloat(req.query.lat);
    let lon = parseFloat(req.query.lon || req.query.lng);
    if (isNaN(lat) || isNaN(lon)) {
        return res.json({ display_name: '', address: {} });
    }

    let cacheKey = `${lat.toFixed(4)},${lon.toFixed(4)}`;
    if (_geoCacheMap.has(cacheKey)) {
        return res.json(_geoCacheMap.get(cacheKey));
    }

    try {
        let fetchCall = global.fetch || require('node-fetch');
        
        // 1. Intentar con OpenStreetMap Nominatim
        try {
            const ctrl1 = new AbortController();
            const to1 = setTimeout(() => ctrl1.abort(), 4000);
            let response = await fetchCall(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lon}&zoom=18&addressdetails=1`, {
                headers: {
                    'User-Agent': 'AzkellERP-Fleet/2.0 (admin@azkell.pe)',
                    'Accept-Language': 'es'
                },
                signal: ctrl1.signal
            });
            clearTimeout(to1);
            if (response.ok) {
                let data = await response.json();
                if (data && data.address) {
                    const addr = data.address;
                    const via = addr.road || addr.pedestrian || addr.highway || addr.path || addr.street || '';
                    const num = addr.house_number || addr.building || addr.house || '';
                    const barrio = addr.suburb || addr.neighbourhood || addr.residential || addr.quarter || addr.district || addr.hamlet || addr.village || '';
                    const ciudad = addr.city || addr.town || addr.municipality || addr.county || addr.state || '';

                    let partes = [];
                    if (via && !via.toLowerCase().includes('sin nombre')) {
                        partes.push(via + (num ? ' ' + num : ''));
                    }
                    if (barrio && barrio !== via) {
                        partes.push(barrio);
                    }
                    if (ciudad && ciudad !== barrio) {
                        partes.push(ciudad);
                    }

                    let cleanName = partes.length > 0 ? partes.join(', ') : (data.display_name || '').replace(/^Sin nombre,\s*/i, '');
                    if (cleanName && !cleanName.startsWith('Ubicación GPS')) {
                        let resultN = { display_name: cleanName, address: addr };
                        _geoCacheMap.set(cacheKey, resultN);
                        return res.json(resultN);
                    }
                }
            }
        } catch (eN) {}

        // 2. Intentar con BigDataCloud API como respaldo
        try {
            const ctrl2 = new AbortController();
            const to2 = setTimeout(() => ctrl2.abort(), 3500);
            let rB = await fetchCall(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=es`, {
                signal: ctrl2.signal
            });
            clearTimeout(to2);
            if (rB.ok) {
                let dB = await rB.json();
                let loc = dB.locality || dB.city || dB.localityInfo?.informative?.find(i => i.description)?.description || '';
                let state = dB.principalSubdivision || dB.state || '';
                let country = dB.countryName || 'Perú';

                let parts = [loc, state, country].filter(Boolean);
                if (parts.length > 0) {
                    let resultB = { display_name: parts.join(', '), address: dB };
                    _geoCacheMap.set(cacheKey, resultB);
                    return res.json(resultB);
                }
            }
        } catch(eB) {}

        let fallback = { display_name: `Ubicación GPS (${lat.toFixed(4)}, ${lon.toFixed(4)})`, address: {} };
        res.json(fallback);
    } catch(err) {
        res.json({ display_name: `Ubicación GPS (${lat.toFixed(4)}, ${lon.toFixed(4)})`, address: {} });
    }
});

app.get('/api/proxy/placa', verifyToken, async (req, res) => {
    let rawNum = (req.query.numero || '').trim().toUpperCase();
    let numero = rawNum.replace(/[^A-Z0-9]/g, '');
    if (!numero) return res.status(400).json({ error: "Número de placa requerido" });

    let placaFormatted = numero.length === 6 ? (numero.substring(0, 3) + '-' + numero.substring(3)) : rawNum;
    let fetchCall = global.fetch || require('node-fetch');

    // Proveedores de consulta vehicular en Perú (SUNARP / MTC / SOAT)
    let endpoints = [
        'https://api.apis.net.pe/v1/soat?numero=' + numero,
        'https://api.apis.net.pe/v2/sunarp/vehiculo?placa=' + numero,
        'https://apiperu.dev/api/soat?placa=' + numero,
        'https://api.perudevs.com/api/v1/vehiculo/soat?numero=' + numero
    ];

    for (let url of endpoints) {
        try {
            let response = await fetchCall(url, { headers: { 'Accept': 'application/json', 'User-Agent': 'Mozilla/5.0' } }).catch(() => null);
            if (response && response.ok) {
                let data = await response.json();
                let v = data.data || data;
                if (v && (v.marca || v.modelo || v.vin || v.serie || v.propietario || v.nombre_propietario)) {
                    return res.json({
                        placa: placaFormatted,
                        marca: (v.marca || '').toUpperCase(),
                        modelo: (v.modelo || '').toUpperCase(),
                        nro_motor: (v.motor || v.nro_motor || '').toUpperCase(),
                        nro_vin: (v.vin || v.serie || v.nro_serie || '').toUpperCase(),
                        tipo: (v.tipo || v.clase || v.categoria || 'CAMION').toUpperCase(),
                        sub_tipo: (v.sub_tipo || v.subtipo || '').toUpperCase(),
                        color: (v.color || '').toUpperCase(),
                        combustible: (v.combustible || 'DIESEL').toUpperCase(),
                        propietario: (v.propietario || v.nombre_propietario || v.razon_social || '').toUpperCase(),
                        ruc_dni: v.ruc || v.dni || v.ruc_propietario || '',
                        anio: v.anio || v.anio_fabricacion || v.modelo_anio || '',
                        carga_util: v.carga_util || '',
                        peso_neto: v.peso_neto || '',
                        peso_bruto: v.peso_bruto || ''
                    });
                }
            }
        } catch(e) {}
    }

    db.query("SELECT * FROM placas WHERE UPPER(REPLACE(placa, '-', '')) = ? LIMIT 1", [numero], (err, rows) => {
        if (!err && rows && rows.length > 0) {
            const p = rows[0];
            return res.json({
                placa: p.placa,
                cliente: p.cliente,
                ruc_dni: p.ruc_dni,
                marca: p.marca,
                modelo: p.modelo,
                tipo: p.tipo,
                sub_tipo: p.sub_tipo,
                color: p.color,
                nro_motor: p.nro_motor,
                nro_caja: p.nro_caja,
                nro_corona: p.nro_corona,
                nro_vin: p.nro_vin,
                configuracion: p.configuracion,
                anio: p.anio,
                combustible: p.combustible,
                carga_util: p.carga_util,
                peso_neto: p.peso_neto,
                peso_bruto: p.peso_bruto
            });
        }

        return res.status(404).json({ error: "No se encontraron datos vehiculares en SUNARP/MTC para la placa " + placaFormatted });
    });
});

// La raíz entra a la app nueva (React). La versión anterior fue retirada.
app.get('/', (req, res) => {
    if (_isSuperAdminReq(req) && fs.existsSync(path.join(DIST_APP, 'index.html'))) {
        return res.redirect(302, '/app/sistema/superadmin');
    }
    return res.redirect(302, '/app/');
});


// ── RUTA DEDICADA PARA SMART TV (CENTRO DE CONTROL / WAR ROOM) ─────
// La pantalla nueva (React, escenario 1920×1080 escalable) sale de dist/tv-app (`npm run build:tv`).
// Si no está compilada, o el televisor no la puede cargar, se usa la versión anterior (/tv-clasico).
const _tvNuevo = path.join(__dirname, 'dist', 'tv-app');
app.use('/tv-app/assets', express.static(path.join(_tvNuevo, 'assets'), { maxAge: '1y', immutable: true, index: false }));
app.get(['/tv', '/tv/gps', '/tv-clasico'], (req, res) => {
    try {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.setHeader('Surrogate-Control', 'no-store');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        const nuevo = path.join(_tvNuevo, 'index.html');
        if (req.path !== '/tv-clasico' && fs.existsSync(nuevo)) return res.sendFile(nuevo);
        return res.sendFile(path.join(__dirname, 'tv.html'));
    } catch (e) {
        return res.status(500).send('Error cargando interfaz TV: ' + e.message);
    }
});

// ── DESCARGA DIRECTA DEL APK PARA SMART TV / ANDROID ─────────────
app.get(['/tv.apk', '/AzkellFleetTV.apk', '/download/tv.apk', '/marsisa.apk'], (req, res) => {
    const apkPath = path.join(__dirname, 'AzkellFleetTV.apk');
    if (fs.existsSync(apkPath)) {
        res.setHeader('Content-Type', 'application/vnd.android.package-archive');
        res.setHeader('Content-Disposition', 'attachment; filename="MarsisaFleetTV.apk"');
        return res.sendFile(apkPath);
    }
    return res.status(404).send('APK no encontrado en el servidor.');
});

// ── CONTROL DE VERSIONES AUTO-UPDATE (TIPO XUPER TV / SMART TV) ───
app.get('/api/tv/version', (req, res) => {
    return res.json({
        appName: 'Marsisa Fleet',
        versionCode: 2026102001,
        versionName: '3.0',
        apkUrl: 'https://marsisa.azkell.com/tv.apk',
        forceUpdate: false,
        changeLog: 'Rediseño completo: escenario 1920×1080 que se ajusta a cualquier TV sin cortes, tablas con paso automático de páginas, tema claro/oscuro y mapa mejorado'
    });
});

// ============================================================
// 🔥 CONEXIÓN A LA BASE DE DATOS MULTI-TENANT (PROXY DINÁMICO POR SUBDOMINIO)
// ============================================================
const defaultDbPool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'azkell_tenant_marsisa',
    port: process.env.DB_PORT ? Number(process.env.DB_PORT) : 3306,
    ssl: process.env.DB_HOST && (process.env.DB_HOST.includes('railway') || process.env.DB_HOST.includes('aiven') || process.env.DB_SSL === 'true') ? { rejectUnauthorized: false } : undefined,
    charset: 'utf8mb4',
    // Las fechas de la base están en UTC (NOW() del servidor MySQL): leerlas y escribirlas como UTC en cualquier máquina
    timezone: 'Z',
    waitForConnections: true,
    connectionLimit: Number(process.env.POOL_LIMITE_DEFAULT) || 5,
    maxIdle: 1,
    idleTimeout: 60000,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0
});

defaultDbPool.on('connection', (connection) => {
    connection.query('SET SESSION group_concat_max_len = 10485760');
});

// ── Tabla de auditoría inmutable (log_auditoria) ─────────────────
// Se crea al arrancar. No tiene UPDATE ni DELETE intencional — la integridad
// se verifica mediante firma HMAC-SHA256 de cada fila.
defaultDbPool.query(`
  CREATE TABLE IF NOT EXISTS log_auditoria (
    id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    fecha        DATETIME        NOT NULL DEFAULT CURRENT_TIMESTAMP,
    usuario      VARCHAR(150)    NOT NULL DEFAULT '',
    correo       VARCHAR(150)    NOT NULL DEFAULT '',
    ip           VARCHAR(45)     NOT NULL DEFAULT '',
    metodo       VARCHAR(10)     NOT NULL DEFAULT '',
    ruta         VARCHAR(400)    NOT NULL DEFAULT '',
    modulo       VARCHAR(80)     NOT NULL DEFAULT '',
    accion       VARCHAR(50)     NOT NULL DEFAULT '',
    body_resumen TEXT,
    status_codigo SMALLINT       DEFAULT NULL,
    firma        VARCHAR(64)     NOT NULL DEFAULT ''
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`, (err) => {
    if (err && !err.message.includes('already exists')) {
        console.error('[log_auditoria] Error al crear tabla:', err.message);
    }
    // Estado antes/después y su firma (columnas aditivas; ignorar si ya existen)
    ['antes MEDIUMTEXT NULL', 'despues MEDIUMTEXT NULL', 'firma_estado VARCHAR(64) NULL'].forEach(col => {
        defaultDbPool.query('ALTER TABLE log_auditoria ADD COLUMN ' + col, () => {});
    });
});

// Proxy global 'db' que delega automáticamente las peticiones al pool de la empresa según el subdominio activo
const db = new Proxy({}, {
    get(target, prop) {
        const tenantPool = tenantStorage.getStore();
        const activePool = tenantPool || defaultDbPool;
        const val = activePool[prop];
        return typeof val === 'function' ? val.bind(activePool) : val;
    }
});

// ── SMART TV / WAR ROOM DATA FEED (UBICACIÓN GPS, REPORTES OT, BACKLOG, FALLAS) ──
// Caché del GPS para la TV, POR EMPRESA (antes era una sola: una TV podía mostrar la flota de otra empresa)
const _tvWialonPorEmpresa = new Map();
const _tvCe = (req) => { const k = (req && (req.tenantSlug || (req.tenantInfo && req.tenantInfo.db_name))) || 'default'; if (!_tvWialonPorEmpresa.has(k)) _tvWialonPorEmpresa.set(k, { data: null, time: 0 }); return _tvWialonPorEmpresa.get(k); };
const _TV_WIALON_CACHE_TTL = 4000;

app.get(['/api/tv/feed', '/api/tv/data', '/api/tv/gps-feed'], async (req, res) => {
    try {
        const activeDb = req.db || db;
        const tenantInfo = req.tenant || {};
        const empresaNombre = tenantInfo.nombre || 'Marsisa SAC';

        // 1. OTs (Solo en estado 'En Proceso')
        const [otsRaw] = await activeDb.promise().query(`
            SELECT ticket_entrada, id_ot, placa, estado, fecha_ingreso, fecha_inicio_ot, creado_por, iniciado_por, detalles_json
            FROM ordenes_trabajo
            WHERE LOWER(estado) = 'en proceso' OR estado = 'En Proceso'
            ORDER BY id_ot DESC
            LIMIT 60
        `).catch(() => [[]]);

        // Técnicos asignados a cada OT: los de sus trabajos (trabajos_ot.tecnico, separados por coma; el trabajo se liga por ticket_visita)
        const idsOt = (otsRaw || []).map(o => o.id_ot || o.ticket_entrada).filter(Boolean);
        const tecnicosPorOt = new Map();
        if (idsOt.length) {
            const [trabs] = await activeDb.promise().query(
                "SELECT ticket_visita, tecnico FROM trabajos_ot WHERE ticket_visita IN (?) AND tecnico IS NOT NULL AND TRIM(tecnico) <> ''", [idsOt]
            ).catch(() => [[]]);
            (trabs || []).forEach(t => {
                const set = tecnicosPorOt.get(t.ticket_visita) || new Set();
                String(t.tecnico).split(',').map(s => s.trim()).filter(Boolean).forEach(n => set.add(n));
                tecnicosPorOt.set(t.ticket_visita, set);
            });
        }

        // Técnicos que trae la propia OT (los que se eligen al crearla): detalles_json.tecnicos, tecnicos_str o el técnico de cada motivo
        const tecnicosDeDetalle = (detRaw) => {
            let d = detRaw;
            if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
            const nombres = new Set();
            if (!d || typeof d !== 'object') return nombres;
            const sumar = (v) => {
                if (Array.isArray(v)) v.forEach(sumar);
                else if (typeof v === 'string') v.split(',').map(s => s.trim()).filter(Boolean).forEach(n => nombres.add(n));
            };
            sumar(d.tecnicos); sumar(d.tecnicos_str);
            (Array.isArray(d.motivos_array) ? d.motivos_array : []).forEach(m => { if (m) { sumar(m.tecnico); sumar(m.tecnico_nombre); } });
            return nombres;
        };

        const otsList = (otsRaw || []).map(o => {
            let det = {};
            try { det = typeof o.detalles_json === 'string' ? JSON.parse(o.detalles_json) : (o.detalles_json || {}); } catch(e){}
            return {
                id_ot: o.id_ot || o.ticket_entrada,
                placa: o.placa || '',
                estado: o.estado || 'Abierto',
                fecha_ingreso: o.fecha_ingreso,
                tipo_ot: det.tipo_ot || det.tipo_mantenimiento || 'Correctivo',
                sub_tipo: det.sub_tipo || '',
                supervisor: det.supervisor || o.iniciado_por || o.creado_por || 'Taller Central',
                mecanico: det.mecanico || det.responsable || det.tecnico || 'Asignado',
                motivo: det.motivo || det.descripcion_falla || 'Mantenimiento',
                tecnicos: [...new Set([...tecnicosDeDetalle(o.detalles_json), ...(tecnicosPorOt.get(o.id_ot || o.ticket_entrada) || [])])],
                rampa: det.rampa_origen || det.id_rampa || '-',
                km: det.km ? `${Number(det.km).toLocaleString('es-PE')} km` : '-'
            };
        });

        const [otKpiRows] = await activeDb.promise().query(`SELECT estado, count(*) as c FROM ordenes_trabajo GROUP BY estado`).catch(() => [[]]);
        const otKPIs = { total: 0, abierto: 0, proceso: 0, finalizado: 0, anulado: 0 };
        (otKpiRows || []).forEach(r => {
            const est = (r.estado || '').toLowerCase();
            otKPIs.total += r.c;
            if (est.includes('proceso')) otKPIs.proceso += r.c;
            else if (est.includes('abierto') || est.includes('pendiente')) otKPIs.abierto += r.c;
            else if (est.includes('finaliz') || est.includes('cerrad')) otKPIs.finalizado += r.c;
            else if (est.includes('anul')) otKPIs.anulado += r.c;
        });

        // 2. Backlog (Solo en estado 'Pendiente')
        const [backlogRaw] = await activeDb.promise().query(`
            SELECT id, backlog_id, placa, km, tema, tarea, reportado_por, fecha_reporte, estado, creado_por, creado_en, ticket_ot
            FROM ot_backlog
            WHERE LOWER(estado) = 'pendiente' OR estado = 'Pendiente' OR estado IS NULL
            ORDER BY id DESC
            LIMIT 60
        `).catch(() => [[]]);

        const [blKpiRows] = await activeDb.promise().query(`SELECT estado, count(*) as c FROM ot_backlog GROUP BY estado`).catch(() => [[]]);
        const backlogKPIs = { total: 0, pendiente: 0, proceso: 0, realizado: 0 };
        (blKpiRows || []).forEach(r => {
            const est = (r.estado || '').toLowerCase();
            backlogKPIs.total += r.c;
            if (est.includes('pend')) backlogKPIs.pendiente += r.c;
            else if (est.includes('proc')) backlogKPIs.proceso += r.c;
            else if (est.includes('realiz') || est.includes('listo')) backlogKPIs.realizado += r.c;
        });

        // "Reportado por" a veces trae un DNI: se muestra el nombre (usuarios, personal o conductores)
        const nombrePorDoc = new Map();
        const docs = [...new Set((backlogRaw || []).map(b => String(b.reportado_por || b.creado_por || '').trim()).filter(v => /^\d{6,12}$/.test(v)))];
        if (docs.length) {
            const p = activeDb.promise();
            const [u] = await p.query('SELECT dni, nombre FROM usuarios WHERE dni IN (?)', [docs]).catch(() => [[]]);
            const [r] = await p.query("SELECT numero_documento AS dni, TRIM(CONCAT(COALESCE(nombres,''), ' ', COALESCE(apellidos,''))) AS nombre FROM rrhh_personal WHERE numero_documento IN (?)", [docs]).catch(() => [[]]);
            const [c] = await p.query('SELECT dni, nombre FROM conductores WHERE dni IN (?)', [docs]).catch(() => [[]]);
            [...(c || []), ...(r || []), ...(u || [])].forEach(x => { if (x.dni && x.nombre && String(x.nombre).trim()) nombrePorDoc.set(String(x.dni).trim(), String(x.nombre).trim()); });
        }
        const quienReporta = b => { const v = String(b.reportado_por || b.creado_por || 'Operaciones').trim(); return nombrePorDoc.get(v) || v; };

        const backlogList = (backlogRaw || []).map(b => ({
            id: b.id,
            backlog_id: b.backlog_id || `BK-${b.id}`,
            placa: b.placa || 'S/P',
            km: b.km ? `${Number(b.km).toLocaleString('es-PE')} km` : '-',
            tema: b.tema || 'Mantenimiento',
            tarea: b.tarea || 'Revisión técnica pendiente',
            reportado_por: quienReporta(b),
            fecha_reporte: b.fecha_reporte || b.creado_en,
            estado: b.estado || 'Pendiente',
            ticket_ot: b.ticket_ot || '-'
        }));

        // 3. Fallas (Solo no finalizadas)
        const [fallasRaw] = await activeDb.promise().query(`
            SELECT id, folio, orden_viaje, fecha_reporte, placa_tracto, placa_remolque, km_inicial, km_final, conductor, procedencia, estado, fallas_tracto_json, fallas_remolque_json, fallas_libres_text
            FROM reportes_fallas
            WHERE estado NOT IN ('Finalizado', 'Cerrado', 'Completado', 'Atendido', 'Anulado') OR estado IS NULL
            ORDER BY id DESC
            LIMIT 60
        `).catch(() => [[]]);

        const fallasList = (fallasRaw || []).map(f => {
            let tractoList = [];
            let remolqueList = [];
            try { tractoList = typeof f.fallas_tracto_json === 'string' ? JSON.parse(f.fallas_tracto_json) : (f.fallas_tracto_json || []); } catch(e){}
            try { remolqueList = typeof f.fallas_remolque_json === 'string' ? JSON.parse(f.fallas_remolque_json) : (f.fallas_remolque_json || []); } catch(e){}
            if (!Array.isArray(tractoList)) tractoList = [];
            if (!Array.isArray(remolqueList)) remolqueList = [];

            const itemsFallas = [
                ...tractoList.map(t => (t.obs || t.observacion || t.item || '')),
                ...remolqueList.map(r => (r.obs || r.observacion || r.item || ''))
            ].filter(Boolean);

            if (itemsFallas.length === 0 && f.fallas_libres_text) {
                itemsFallas.push(f.fallas_libres_text);
            }

            return {
                id: f.id,
                folio: f.folio || `F-${f.id}`,
                fecha: f.fecha_reporte,
                placa: [f.placa_tracto, f.placa_remolque].filter(Boolean).join(' / ') || 'S/P',
                conductor: f.conductor || 'No asignado',
                procedencia: f.procedencia || 'En ruta / Taller',
                estado: f.estado || 'Pendiente',
                descripcion: itemsFallas.slice(0, 3).join(' • ') || 'Sin descripción detallada',
                total_items: itemsFallas.length || 1
            };
        });

        const [fallasKpiRows] = await activeDb.promise().query(`SELECT estado, count(*) as c FROM reportes_fallas GROUP BY estado`).catch(() => [[]]);
        const fallasKPIs = { total_activas: fallasList.length, pendiente: 0, proceso: 0, total_historico: 0 };
        (fallasKpiRows || []).forEach(r => {
            const est = (r.estado || '').toLowerCase();
            fallasKPIs.total_historico += r.c;
            if (est.includes('pend')) fallasKPIs.pendiente += r.c;
            else if (est.includes('proc')) fallasKPIs.proceso += r.c;
        });

        // 4. GPS Wialon
        let wialonResult = { data: [], grupos: [] };
        const now = Date.now();
        if (_tvCe(req).data && (now - _tvCe(req).time < _TV_WIALON_CACHE_TTL)) {
            wialonResult = _tvCe(req).data;
        } else {
            try {
                const [tokenRows] = await activeDb.promise().query("SELECT valor FROM integraciones_api WHERE clave = 'wialon_token' LIMIT 1").catch(() => [[]]);
                const token = (tokenRows && tokenRows[0] && tokenRows[0].valor) ? tokenRows[0].valor.trim() : process.env.WIALON_TOKEN;
                const [urlRows] = await activeDb.promise().query("SELECT valor FROM integraciones_api WHERE clave = 'wialon_url' LIMIT 1").catch(() => [[]]);
                const baseUrl = (urlRows && urlRows[0] && urlRows[0].valor) ? urlRows[0].valor.trim() : 'https://hst-api.wialon.us/wialon/ajax.html';

                if (token) {
                    const loginRes = await fetch(`${baseUrl}?svc=token/login&params=${encodeURIComponent(JSON.stringify({token}))}`);
                    const loginData = await loginRes.json();
                    if (loginData && loginData.eid) {
                        const sid = loginData.eid;
                        const searchParams = { "spec": { "itemsType": "avl_unit", "propName": "sys_name", "propValueMask": "*", "sortType": "sys_name" }, "force": 1, "flags": 9221, "from": 0, "to": 0 };
                        const groupParams = { "spec": { "itemsType": "avl_unit_group", "propName": "sys_name", "propValueMask": "*", "sortType": "sys_name" }, "force": 1, "flags": 1, "from": 0, "to": 0 };

                        const [searchRes, groupRes] = await Promise.all([
                            fetch(`${baseUrl}?svc=core/search_items&params=${encodeURIComponent(JSON.stringify(searchParams))}&sid=${sid}`).catch(() => null),
                            fetch(`${baseUrl}?svc=core/search_items&params=${encodeURIComponent(JSON.stringify(groupParams))}&sid=${sid}`).catch(() => null)
                        ]);
                        const searchData = searchRes ? await searchRes.json() : null;
                        const groupData = groupRes ? await groupRes.json() : null;

                        let grupos = [];
                        if (groupData && Array.isArray(groupData.items)) {
                            grupos = groupData.items.map(g => ({
                                id: g.id,
                                nombre: g.nm,
                                unitIds: Array.isArray(g.u) ? g.u : (Array.isArray(g.units) ? g.units : [])
                            }));
                        }

                        // Placas mapping
                        const [pRows] = await activeDb.promise().query("SELECT placa, wialon_name, cliente, tipo, marca, modelo_uts FROM placas").catch(() => [[]]);
                        let placasMap = {};
                        (pRows || []).forEach(p => {
                            const cp = String(p.placa || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
                            if (cp) placasMap[cp] = p;
                        });

                        const resolverPlaca = crearResolutorPlacas(pRows);
                        let vehiculos = [];
                        if (searchData && Array.isArray(searchData.items)) {
                            searchData.items.forEach(item => {
                                const rawName = item.nm ? item.nm.toUpperCase().trim() : "";
                                let placaLimpia = resolverPlaca(rawName).placa;

                                const lat = item.pos ? Number(item.pos.y) : 0;
                                const lng = item.pos ? Number(item.pos.x) : 0;
                                const speed = item.pos && item.pos.s != null ? Number(item.pos.s) : 0;
                                const course = item.pos && item.pos.c != null ? Number(item.pos.c) : 0;
                                const alt = item.pos && item.pos.z != null ? Number(item.pos.z) : 0;
                                const sats = item.pos && item.pos.sc != null ? Number(item.pos.sc) : 0;
                                const timePos = item.pos && item.pos.t != null ? Number(item.pos.t) : null;

                                const prms = (item.lmsg && item.lmsg.p) ? item.lmsg.p : {};
                                const pwrExt = prms.pwr_ext != null ? Number(prms.pwr_ext) : (prms.power != null ? Number(prms.power) / 1000 : null);
                                const hasIgnParam = (prms.io_1 === 1 || prms.io_239 === 1 || prms.acc === 1 || prms.ign === 1 || (pwrExt && pwrExt > 24) || (prms.can_rpm && prms.can_rpm > 400));
                                const isIgnitionOn = (speed > 3) || Boolean(hasIgnParam);

                                let estadoMotor = 'offline';
                                if (lat && lng) {
                                    if (speed > 3) estadoMotor = 'en_marcha';
                                    else if (isIgnitionOn) estadoMotor = 'ralenti';
                                    else estadoMotor = 'detenido';
                                }

                                const pInfo = placasMap[placaLimpia] || {};
                                const itemGroups = grupos.filter(g => g.unitIds.includes(item.id)).map(g => g.nombre);

                                vehiculos.push({
                                    id: item.id,
                                    nombre_wialon: rawName,
                                    placa: placaLimpia,
                                    km: item.cnm_km ? Math.round(item.cnm_km) : 0,
                                    horas: item.cneh ? Math.round(item.cneh) : 0,
                                    lat,
                                    lng,
                                    velocidad: speed,
                                    curso: course,
                                    altitud: alt,
                                    satelites: sats,
                                    tiempo_pos: timePos,
                                    ignicion: isIgnitionOn ? 1 : 0,
                                    estado_motor: estadoMotor,
                                    voltaje: pwrExt ? pwrExt.toFixed(1) : null,
                                    empresa: pInfo.cliente || (rawName.includes('TRAHESA') ? 'TRAHESA S.A.C.' : 'MARSISA S.A.C.'),
                                    tipo_vehiculo: pInfo.tipo || (rawName.includes('CARRETA') ? 'Carreta' : 'Tracto'),
                                    marca_modelo: [pInfo.marca, pInfo.modelo_uts].filter(Boolean).join(' ') || '',
                                    grupos: itemGroups
                                });
                            });
                        }

                        wialonResult = { data: vehiculos, grupos };
                        _tvCe(req).data = wialonResult;
                        _tvCe(req).time = Date.now();
                    }
                }
            } catch(eWialon) {
                console.warn('Error fetching Wialon for TV:', eWialon.message);
            }
        }

        // 5. Status Rampa (Unidades en Rampa y Horas de Salida con Nombres Reales de cat_rampas)
        const [rampasRaw] = await activeDb.promise().query(`
            SELECT 
                tr.id, 
                tr.rampa, 
                COALESCE(cr.nombre_rampa, CASE WHEN tr.rampa REGEXP '^[0-9]+$' THEN CONCAT('Rampa ', tr.rampa) ELSE tr.rampa END) AS nombre_rampa,
                COALESCE(cr.color, '#0284c7') AS rampa_color,
                COALESCE(cr.orden, 99) AS rampa_orden,
                tr.placa, 
                tr.km, 
                tr.conductor, 
                tr.fecha_ingreso, 
                tr.hora_ingreso, 
                tr.fecha_salida, 
                tr.hora_salida, 
                tr.situacion, 
                tr.obs, 
                tr.estado, 
                tr.creado_en
            FROM taller_rampas tr
            LEFT JOIN cat_rampas cr ON (CAST(tr.rampa AS CHAR) = CAST(cr.id AS CHAR) OR LOWER(TRIM(tr.rampa)) = LOWER(TRIM(cr.nombre_rampa)))
            WHERE tr.estado != 'Liberado' AND (tr.fecha_liberado IS NULL OR tr.estado = 'Activo')
              AND COALESCE(cr.en_reporte, 1) <> 0
            ORDER BY COALESCE(cr.orden, 99) ASC, tr.hora_salida ASC, tr.id DESC
            LIMIT 60
        `).catch(() => [[]]);

        // Técnicos de la unidad en rampa: los de TODAS sus OT que no estén finalizadas, cerradas ni anuladas (abiertas, en proceso…),
        // tomados de la propia OT y de sus trabajos. No depende de que la OT esté iniciada.
        const tecnicosPorPlaca = new Map();
        const placasRampa = [...new Set((rampasRaw || []).map(r => r.placa).filter(Boolean))];
        if (placasRampa.length) {
            const p = activeDb.promise();
            const [otsAct] = await p.query(
                "SELECT id_ot, ticket_entrada, placa, detalles_json FROM ordenes_trabajo WHERE placa IN (?) AND LOWER(estado) NOT REGEXP 'cerrad|finaliz|anulad'", [placasRampa]
            ).catch(() => [[]]);
            const idsAct = (otsAct || []).flatMap(o => [o.id_ot, o.ticket_entrada]).filter(Boolean);
            const porTicket = new Map();
            if (idsAct.length) {
                const [tr] = await p.query("SELECT ticket_visita, tecnico FROM trabajos_ot WHERE ticket_visita IN (?) AND tecnico IS NOT NULL AND TRIM(tecnico) <> ''", [idsAct]).catch(() => [[]]);
                (tr || []).forEach(t => {
                    const s = porTicket.get(t.ticket_visita) || new Set();
                    String(t.tecnico).split(',').map(x => x.trim()).filter(Boolean).forEach(n => s.add(n));
                    porTicket.set(t.ticket_visita, s);
                });
            }
            (otsAct || []).forEach(o => {
                const set = tecnicosPorPlaca.get(o.placa) || new Set();
                tecnicosDeDetalle(o.detalles_json).forEach(n => set.add(n));
                [o.id_ot, o.ticket_entrada].forEach(k => (porTicket.get(k) || new Set()).forEach(n => set.add(n)));
                tecnicosPorPlaca.set(o.placa, set);
            });
        }

        const rampasList = (rampasRaw || []).map(r => {
            let hIngreso = r.hora_ingreso ? String(r.hora_ingreso).substring(0, 5) : '-';
            let hSalida = r.hora_salida ? String(r.hora_salida).substring(0, 5) : '-';
            let obsClean = (r.obs || 'Mantenimiento en rampa').split('\n').filter(Boolean).slice(0, 2).join(' • ');
            let nombre = r.nombre_rampa || `Rampa ${r.rampa}`;

            // Determinar categoría/tipo de zona
            let tipoZona = 'rampa';
            let nomLower = nombre.toLowerCase();
            if (nomLower.includes('lavad')) tipoZona = 'lavado';
            else if (nomLower.includes('espera')) tipoZona = 'espera';
            else if (nomLower.includes('taller')) tipoZona = 'taller';
            else if (nomLower.includes('auxilio')) tipoZona = 'auxilio';

            return {
                id: r.id,
                rampa: nombre,
                rampa_raw: r.rampa,
                tipo_zona: tipoZona,
                color: r.rampa_color || '#0284c7',
                placa: r.placa || 'S/P',
                conductor: r.conductor || 'Asignado a taller',
                km: r.km ? `${Number(r.km).toLocaleString('es-PE')} km` : '-',
                hora_ingreso: hIngreso,
                hora_salida: hSalida,
                fecha_salida: r.fecha_salida,
                situacion: r.situacion || 'En atención',
                tecnicos: [...(tecnicosPorPlaca.get(r.placa) || [])],
                trabajo: obsClean || 'Revisión y mantenimiento'
            };
        });

        const [catRampasAll] = await activeDb.promise().query("SELECT * FROM cat_rampas").catch(() => [[]]);
        const totalRampasDefinidas = catRampasAll && catRampasAll.length ? catRampasAll.length : 8;
        const rampasFisicasOcupadas = new Set(rampasList.filter(r => r.tipo_zona === 'rampa').map(r => r.rampa)).size;
        const enLavadoEspera = rampasList.filter(r => r.tipo_zona === 'lavado' || r.tipo_zona === 'espera').length;

        const rampasKPIs = {
            total_activas: rampasList.length,
            rampas_ocupadas: rampasFisicasOcupadas,
            en_lavado_espera: enLavadoEspera,
            total_rampas: totalRampasDefinidas
        };

        const gpsData = wialonResult.data || [];
        const gpsKPIs = {
            total: gpsData.length,
            con_senal: gpsData.filter(u => u.lat && u.lng).length,
            en_movimiento: gpsData.filter(u => (u.velocidad || 0) > 3).length,
            sin_senal: gpsData.filter(u => !u.lat || !u.lng || u.estado_motor === 'offline').length
        };

        return res.json({
            ok: true,
            empresa: empresaNombre,
            gps: {
                kpis: gpsKPIs,
                unidades: gpsData,
                grupos: wialonResult.grupos || []
            },
            ots: {
                kpis: otKPIs,
                list: otsList
            },
            backlog: {
                kpis: backlogKPIs,
                list: backlogList
            },
            fallas: {
                kpis: fallasKPIs,
                list: fallasList
            },
            rampas: {
                kpis: rampasKPIs,
                list: rampasList
            }
        });
    } catch (e) {
        console.error('🚨 Error en /api/tv/feed:', e.message);
        return res.status(500).json({ ok: false, error: e.message });
    }
});

db.getConnection((err, connection) => {
    if (err) {
        console.error('🚨 Error al conectar con la base de datos MySQL:', err.message);
    } else {
        console.log('✅ Base de datos MySQL conectada con éxito (Pool Activo)');
        // Migraciones de esquema al arrancar
        connection.query(
            `ALTER TABLE auditoria ADD COLUMN modulo VARCHAR(50) DEFAULT NULL`,
            (err2) => {
                if (err2 && err2.code !== 'ER_DUP_FIELDNAME') console.warn('ALTER auditoria:', err2.message);
                else console.log('✅ Columna modulo verificada en auditoria');
            }
        );
        // Crear tabla roles si no existe
        connection.query(
            `CREATE TABLE IF NOT EXISTS roles (
                id INT AUTO_INCREMENT PRIMARY KEY,
                nombre VARCHAR(100) NOT NULL,
                color VARCHAR(20) DEFAULT '#5865F2',
                permisos_json TEXT,
                es_admin TINYINT(1) DEFAULT 0
            )`,
            (err3) => {
                if (err3) console.warn('CREATE TABLE roles:', err3.message);
                else console.log('✅ Tabla roles verificada');
            }
        );
        // Agregar rol_id a usuarios si no existe
        connection.query(
            `ALTER TABLE usuarios ADD COLUMN rol_id INT NULL DEFAULT NULL`,
            (err4) => {
                if (err4 && err4.code !== 'ER_DUP_FIELDNAME') console.warn('ALTER usuarios rol_id:', err4.message);
                else console.log('✅ Columna rol_id verificada en usuarios');
            }
        );
        // Columnas de actividad/sesión
        connection.query(`ALTER TABLE usuarios ADD COLUMN ultimo_acceso DATETIME NULL DEFAULT NULL`,
            (e) => { if (e && e.code !== 'ER_DUP_FIELDNAME') console.warn('ALTER ultimo_acceso:', e.message); });
        connection.query(`ALTER TABLE usuarios ADD COLUMN ultimo_ip VARCHAR(80) NULL DEFAULT NULL`,
            (e) => { if (e && e.code !== 'ER_DUP_FIELDNAME') console.warn('ALTER ultimo_ip:', e.message); });
        connection.query(`ALTER TABLE usuarios ADD COLUMN ultimo_dispositivo VARCHAR(200) NULL DEFAULT NULL`,
            (e) => { if (e && e.code !== 'ER_DUP_FIELDNAME') console.warn('ALTER ultimo_dispositivo:', e.message); });
            
        // Módulo Perfil
        const perfilCols = [
            'avatar_url VARCHAR(255) NULL',
            'banner_url VARCHAR(255) NULL',
            'telefono VARCHAR(50) NULL',
            'firma_digital TEXT NULL',
            'preferencias_json TEXT NULL'
        ];
        perfilCols.forEach(colDef => {
            const colName = colDef.split(' ')[0];
            connection.query(`ALTER TABLE usuarios ADD COLUMN ${colDef}`, (e) => {
                if (e && e.code !== 'ER_DUP_FIELDNAME') console.warn(`ALTER usuarios ${colName}:`, e.message);
            });
        });

        connection.query(`CREATE TABLE IF NOT EXISTS mant_incidencias_ruta (
            id               INT AUTO_INCREMENT PRIMARY KEY,
            codigo           VARCHAR(30) UNIQUE NOT NULL,
            fecha_falla      DATE NOT NULL,
            placa            VARCHAR(20) NOT NULL,
            conductor        VARCHAR(150) DEFAULT '',
            marca            VARCHAR(50) DEFAULT '',
            ubicacion        VARCHAR(150) DEFAULT '',
            tipo_unidad      VARCHAR(50) DEFAULT '',
            transbordo       ENUM('SI', 'NO') DEFAULT 'NO',
            motivo           VARCHAR(255) DEFAULT '',
            falla            TEXT,
            area_responsable ENUM('Mantenimiento', 'Flota', 'Operaciones') DEFAULT 'Mantenimiento',
            responsable      VARCHAR(100) DEFAULT '',
            costos_detalle   JSON NULL,
            total_costo      DECIMAL(12,2) DEFAULT 0.00,
            solucionado      ENUM('Atendido', 'Pendiente') DEFAULT 'Pendiente',
            observaciones    TEXT NULL,
            creado_por       VARCHAR(100) DEFAULT '',
            created_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_fecha (fecha_falla),
            INDEX idx_placa (placa),
            INDEX idx_solucionado (solucionado),
            INDEX idx_area (area_responsable)
        )`, (e) => {
            if (e) console.warn('CREATE TABLE mant_incidencias_ruta:', e.message);
            else console.log('✅ Tabla mant_incidencias_ruta verificada');
        });

        connection.query(`CREATE TABLE IF NOT EXISTS sesiones_activas (
            id INT AUTO_INCREMENT PRIMARY KEY,
            usuario_correo VARCHAR(255) NOT NULL,
            token VARCHAR(500) NOT NULL,
            ip VARCHAR(80) NULL,
            dispositivo VARCHAR(255) NULL,
            fecha_login DATETIME NOT NULL,
            ultima_actividad DATETIME NOT NULL
        )`, (e) => { if (e) console.warn('CREATE sesiones_activas:', e.message); });

        // Orden/jerarquía en roles
        connection.query(`ALTER TABLE roles ADD COLUMN orden INT NOT NULL DEFAULT 0`,
            (e) => {
                if (e && e.code !== 'ER_DUP_FIELDNAME') console.warn('ALTER roles orden:', e.message);
                else console.log('✅ Esquema v2 verificado');

                // ── Módulo Planificación v1 ──────────────────────────────────
                connection.query(
                    `CREATE TABLE IF NOT EXISTS configuracion_flota (
                        id              INT AUTO_INCREMENT PRIMARY KEY,
                        marca           VARCHAR(50)  NOT NULL,
                        uts_categoria   VARCHAR(20)  NOT NULL,
                        km_mensuales    INT          NOT NULL DEFAULT 0,
                        dias_operativos INT          NOT NULL DEFAULT 26,
                        mp1_intervalo_km INT         NOT NULL DEFAULT 5000,
                        mp2_intervalo_km INT         NOT NULL DEFAULT 10000,
                        mp3_intervalo_km INT         NOT NULL DEFAULT 20000,
                        activa          TINYINT(1)   NOT NULL DEFAULT 1,
                        observaciones   TEXT,
                        created_at      TIMESTAMP    NOT NULL DEFAULT NOW(),
                        updated_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                        UNIQUE KEY uq_marca_uts (marca, uts_categoria)
                    )`,
                    (e1) => {
                        if (e1) console.warn('CREATE configuracion_flota:', e1.message);
                        else console.log('✅ Tabla configuracion_flota verificada');
                    }
                );
                connection.query(
                    `CREATE TABLE IF NOT EXISTS mantenimiento_kits (
                        id              INT           AUTO_INCREMENT PRIMARY KEY,
                        marca_vehiculo  VARCHAR(50)   NOT NULL,
                        tipo_mp         VARCHAR(60)   NOT NULL,
                        nombre_kit      VARCHAR(150),
                        item_codigo     VARCHAR(30)   NOT NULL,
                        item_nombre     VARCHAR(200)  NOT NULL,
                        cantidad        DECIMAL(10,2) NOT NULL,
                        unidad_medida   VARCHAR(10)   NOT NULL,
                        costo_unitario  DECIMAL(10,2) NOT NULL DEFAULT 0,
                        costo_total     DECIMAL(10,2) NOT NULL DEFAULT 0,
                        orden           INT           NOT NULL DEFAULT 1,
                        activo          TINYINT(1)    NOT NULL DEFAULT 1,
                        created_at      TIMESTAMP     NOT NULL DEFAULT NOW(),
                        updated_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                        INDEX idx_marca_mp (marca_vehiculo, tipo_mp)
                    )`,
                    (e2) => {
                        if (e2) console.warn('CREATE mantenimiento_kits:', e2.message);
                        else console.log('✅ Tabla mantenimiento_kits verificada');
                    }
                );
                connection.query(
                    `CREATE TABLE IF NOT EXISTS planificacion (
                        id                      VARCHAR(50)   NOT NULL PRIMARY KEY,
                        placa                   VARCHAR(20)   NOT NULL,
                        configuracion_flota_id  INT           NULL DEFAULT NULL,
                        tipo_mp                 VARCHAR(60)   NOT NULL,
                        fecha_inicio_ventana    DATE          NOT NULL,
                        fecha_fin_ventana       DATE          NOT NULL,
                        mes_ejecucion           INT           NOT NULL,
                        anio_ejecucion          INT           NOT NULL,
                        km_estimado             INT           NOT NULL DEFAULT 0,
                        km_minimo               INT,
                        km_maximo               INT,
                        tecnico_asignado        VARCHAR(100),
                        prioridad               ENUM('Baja','Normal','Alta','Crítica') NOT NULL DEFAULT 'Normal',
                        observaciones_plan      TEXT,
                        estado                  ENUM('Programada','Confirmada','En Progreso','Completada','Cancelada','Diferida') NOT NULL DEFAULT 'Programada',
                        motivo_cancelacion      TEXT,
                        fleetrun_id_ejecutado   VARCHAR(50),
                        fecha_real_ejecucion    DATE,
                        km_real_ejecucion       INT,
                        desviacion_km           INT,
                        desviacion_dias         INT,
                        fecha_primer_retraso    DATE,
                        alertas_enviadas        TINYINT NOT NULL DEFAULT 0,
                        source                  ENUM('manual_excel','auto_generada') NOT NULL DEFAULT 'manual_excel',
                        created_by              VARCHAR(100),
                        created_at              TIMESTAMP NOT NULL DEFAULT NOW(),
                        updated_at              TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                        INDEX idx_estado (estado),
                        INDEX idx_placa (placa),
                        INDEX idx_mes_anio (mes_ejecucion, anio_ejecucion),
                        INDEX idx_fecha_ventana (fecha_fin_ventana)
                    )`,
                    (e3) => {
                        if (e3) console.warn('CREATE planificacion:', e3.message);
                        else console.log('✅ Tabla planificacion verificada');
                    }
                );
                connection.query(
                    `CREATE TABLE IF NOT EXISTS requerimientos_planificacion (
                        id                  INT           AUTO_INCREMENT PRIMARY KEY,
                        plan_id             VARCHAR(50)   NOT NULL,
                        mes_ejecucion       INT           NOT NULL,
                        anio_ejecucion      INT           NOT NULL,
                        item_codigo         VARCHAR(30),
                        item_nombre         VARCHAR(200)  NOT NULL,
                        cantidad_requerida  DECIMAL(10,2) NOT NULL,
                        unidad_medida       VARCHAR(10)   NOT NULL,
                        costo_unitario      DECIMAL(10,2) NOT NULL DEFAULT 0,
                        costo_total         DECIMAL(10,2) NOT NULL DEFAULT 0,
                        estado_req          ENUM('Pendiente','Solicitado','Recibido','Entregado al Taller','Cancelado') NOT NULL DEFAULT 'Pendiente',
                        fecha_solicitud     DATE,
                        fecha_entrega       DATE,
                        responsable_almacen VARCHAR(100),
                        observaciones       TEXT,
                        created_at          TIMESTAMP NOT NULL DEFAULT NOW(),
                        updated_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                        INDEX idx_plan       (plan_id),
                        INDEX idx_mes_req    (mes_ejecucion, anio_ejecucion),
                        INDEX idx_estado_req (estado_req)
                    )`,
                    (e4) => {
                        connection.release();
                        if (e4) console.warn('CREATE requerimientos_planificacion:', e4.message);
                        else console.log('✅ Esquema planificacion v1 listo');
                        // Migración de seguridad: asegurar que configuracion_flota_id sea nullable
                        db.query(
                            `ALTER TABLE planificacion MODIFY configuracion_flota_id INT NULL DEFAULT NULL`,
                            (eM) => { if (eM && eM.code !== 'ER_DUP_FIELDNAME') console.log('✅ planificacion.configuracion_flota_id nullable'); }
                        );
                    }
                );
            }
        );
    }
});

// ── Migración adicional: tabla destinatarios_alertas  (fire-and-forget) ──
db.query(
    `CREATE TABLE IF NOT EXISTS destinatarios_alertas (
        id           INT AUTO_INCREMENT PRIMARY KEY,
        nombre       VARCHAR(100) NOT NULL,
        correo       VARCHAR(150) NOT NULL,
        cargo        VARCHAR(80),
        notif_1d     TINYINT(1) NOT NULL DEFAULT 1  COMMENT '+1 día retraso',
        notif_3d     TINYINT(1) NOT NULL DEFAULT 1  COMMENT '+3 días retraso',
        notif_7d     TINYINT(1) NOT NULL DEFAULT 1  COMMENT '+7 días retraso',
        notif_completada TINYINT(1) NOT NULL DEFAULT 0,
        activo       TINYINT(1) NOT NULL DEFAULT 1,
        created_at   TIMESTAMP NOT NULL DEFAULT NOW(),
        UNIQUE KEY uq_correo (correo)
    ) COMMENT 'Destinatarios de alertas del módulo Planificación'`,
    (e) => {
        if (e) console.warn('CREATE destinatarios_alertas:', e.message);
        else   console.log('✅ Tabla destinatarios_alertas verificada');
    }
);
// ── Tabla integraciones_api (tokens/credenciales externas) ──────────
db.query(
    `CREATE TABLE IF NOT EXISTS integraciones_api (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        clave           VARCHAR(100)  NOT NULL UNIQUE,
        valor           TEXT,
        descripcion     VARCHAR(255),
        actualizado_por VARCHAR(100),
        actualizado_en  DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        creado_en       DATETIME DEFAULT CURRENT_TIMESTAMP
    ) COMMENT 'Credenciales y tokens de integraciones externas (Wialon, etc.)'`,
    (e) => {
        if (e) console.warn('CREATE integraciones_api:', e.message);
        else {
            console.log('✅ Tabla integraciones_api verificada');
            db.query(
                `INSERT IGNORE INTO integraciones_api (clave, descripcion) VALUES
                 ('wialon_token',   'Token de autenticación API Wialon'),
                 ('wialon_url',     'URL base API Wialon (vacío = usar por defecto)')`,
                () => {}
            );
        }
    }
);
// ── Tabla histórico KM GPS (snapshot diario por placa) ────────────
db.query(
    `CREATE TABLE IF NOT EXISTS km_snapshots (
        id           INT AUTO_INCREMENT PRIMARY KEY,
        placa        VARCHAR(20)    NOT NULL,
        fecha        DATE           NOT NULL,
        km_gps       INT            NOT NULL DEFAULT 0,
        horas_motor  DECIMAL(10,1)  NOT NULL DEFAULT 0,
        created_at   TIMESTAMP      NOT NULL DEFAULT NOW(),
        UNIQUE KEY uq_placa_fecha (placa, fecha),
        INDEX idx_placa (placa),
        INDEX idx_fecha (fecha)
    ) COMMENT 'Snapshot diario de KM GPS y horas motor por placa (Wialon)'`,
    (e) => {
        if (e) console.warn('CREATE km_snapshots:', e.message);
        else   console.log('✅ Tabla km_snapshots verificada');
    }
);
// ── Tabla maestra tipos de preventivo ─────────────────────────────
db.query(
    `CREATE TABLE IF NOT EXISTS tipos_preventivo (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        nombre      VARCHAR(100) NOT NULL UNIQUE,
        descripcion TEXT,
        activo      TINYINT(1) NOT NULL DEFAULT 1,
        created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`,
    (e) => {
        if (e) console.warn('CREATE tipos_preventivo:', e.message);
        else   console.log('✅ Tabla tipos_preventivo verificada');
    }
);
// ── Crear tabla tipos_mantenimiento si no existe ──────────────────────────
db.query(
    `CREATE TABLE IF NOT EXISTS tipos_mantenimiento (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        marca           VARCHAR(100) NOT NULL DEFAULT '',
        tipo_mp         VARCHAR(100) NOT NULL DEFAULT '',
        uts             VARCHAR(50)  NOT NULL DEFAULT '',
        frecuencia_km   DECIMAL(10,2) NULL DEFAULT NULL,
        frecuencia_horas VARCHAR(50) NULL DEFAULT NULL,
        frecuencia_dias INT          NULL DEFAULT NULL,
        tipo            VARCHAR(100) NULL DEFAULT NULL,
        sistema         VARCHAR(100) NULL DEFAULT NULL,
        descripcion     TEXT         NULL DEFAULT NULL,
        created_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_marca_tipo_uts (marca, tipo_mp, uts)
    )`,
    (e) => {
        if (e) console.warn('CREATE tipos_mantenimiento:', e.message);
        else   console.log('✅ Tabla tipos_mantenimiento verificada');
    }
);
// ✨ Crear tabla taller_personal si no existe ✨
db.query(
    `CREATE TABLE IF NOT EXISTS taller_personal (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        nombre          VARCHAR(100) NOT NULL,
        sueldo_mensual  DECIMAL(10,2) DEFAULT 0,
        costo_hora      DECIMAL(10,2) DEFAULT 0,
        creado_en       TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )`,
    (e) => {
        if (e) console.warn('CREATE taller_personal:', e.message);
        else   console.log('✅ Tabla taller_personal verificada');
    }
);
// ── Migración: columna frecuencia_horas en tipos_mantenimiento ────────────
db.query(
    `ALTER TABLE tipos_mantenimiento ADD COLUMN frecuencia_horas VARCHAR(50) NULL DEFAULT NULL`,
    (e) => { if (!e || e.code === 'ER_DUP_FIELDNAME') console.log('✅ tipos_mantenimiento.frecuencia_horas verificada'); }
);
// ── Migración: columna frecuencia_dias en tipos_mantenimiento ──────────────
db.query(
    `ALTER TABLE tipos_mantenimiento ADD COLUMN frecuencia_dias INT NULL DEFAULT NULL`,
    (e) => { if (!e || e.code === 'ER_DUP_FIELDNAME') console.log('✅ tipos_mantenimiento.frecuencia_dias verificada'); }
);
// ── Migración: columnas marca, tipo_mp, uts, frecuencia_km, tipo, sistema ────
['marca VARCHAR(100) NOT NULL DEFAULT \'\'',
 'tipo_mp VARCHAR(100) NOT NULL DEFAULT \'\'',
 'uts VARCHAR(50) NOT NULL DEFAULT \'\'',
 'frecuencia_km DECIMAL(10,2) NULL DEFAULT NULL',
 'tipo VARCHAR(100) NULL DEFAULT NULL',
 'sistema VARCHAR(100) NULL DEFAULT NULL'
].forEach(function(colDef) {
    var colName = colDef.split(' ')[0];
    db.query('ALTER TABLE tipos_mantenimiento ADD COLUMN ' + colDef, function(e) {
        if (!e || e.code === 'ER_DUP_FIELDNAME') console.log('✅ tipos_mantenimiento.' + colName + ' verificada');
        else console.warn('ALTER tipos_mantenimiento.' + colName + ':', e.message);
    });
});
// ── Migración: índice único para upsert en tipos_mantenimiento ────────────
db.query(
    'ALTER TABLE tipos_mantenimiento ADD UNIQUE INDEX uq_marca_tipo_uts (marca, tipo_mp, uts)',
    (e) => { if (!e || e.code === 'ER_DUP_KEYNAME') console.log('✅ tipos_mantenimiento.uq_marca_tipo_uts verificado'); }
);
// ── Migración: columnas faltantes en fleetrun (nuevo esquema) ─────────────
['idRegistro VARCHAR(50) NULL',
 'mes VARCHAR(10) NULL',
 'anio VARCHAR(10) NULL',
 'fecha VARCHAR(20) NULL',
 'marca VARCHAR(100) NULL DEFAULT \'\'',
 'dueno VARCHAR(100) NULL DEFAULT \'\'',
 'uts VARCHAR(50) NULL DEFAULT \'\'',
 'tipo_mp VARCHAR(100) NULL DEFAULT \'\'',
 'km_actual DECIMAL(15,2) NULL',
 'frecuencia_km DECIMAL(15,2) NULL',
 'km_proximo DECIMAL(15,2) NULL',
 'km_gps VARCHAR(100) NULL DEFAULT \'\'',
 'tecnico VARCHAR(100) NULL DEFAULT \'\'',
 'observacion TEXT NULL'
].forEach(function(colDef) {
    var colName = colDef.split(' ')[0];
    db.query('ALTER TABLE fleetrun ADD COLUMN ' + colDef, function(e) {
        if (!e || e.code === 'ER_DUP_FIELDNAME') console.log('✅ fleetrun.' + colName + ' verificada');
        else console.warn('ALTER fleetrun.' + colName + ':', e.message);
    });
});
// ── Migración: índice único idRegistro en fleetrun ────────────────────────
db.query(
    'ALTER TABLE fleetrun ADD UNIQUE INDEX uq_idregistro (idRegistro)',
    (e) => { if (!e || e.code === 'ER_DUP_KEYNAME') console.log('✅ fleetrun.uq_idregistro verificado'); }
);
// ── Fix: tipos_mantenimiento — eliminar índice único de codigo (legacy) ───
db.query(
    'ALTER TABLE tipos_mantenimiento DROP INDEX codigo',
    (e) => { if (!e || e.code === 'ER_CANT_DROP_FIELD_OR_KEY') console.log('✅ tipos_mantenimiento.codigo unique index removido'); }
);
// ── Migración: columna descripcion en tipos_mantenimiento ──────────────────
db.query(
    'ALTER TABLE tipos_mantenimiento ADD COLUMN descripcion TEXT NULL DEFAULT NULL',
    (e) => { if (!e || e.code === 'ER_DUP_FIELDNAME') console.log('✅ tipos_mantenimiento.descripcion verificada'); }
);
// ── Fix: tipos_mantenimiento — permitir NULL en columnas legacy NOT NULL ──
['ALTER TABLE tipos_mantenimiento MODIFY COLUMN codigo VARCHAR(20) NULL DEFAULT \'\'',
 'ALTER TABLE tipos_mantenimiento MODIFY COLUMN descripcion TEXT NULL DEFAULT NULL',
 'ALTER TABLE tipos_mantenimiento MODIFY COLUMN km_intervalo INT NULL DEFAULT NULL',
 'ALTER TABLE tipos_mantenimiento MODIFY COLUMN tipo VARCHAR(100) NULL DEFAULT NULL',
 'ALTER TABLE tipos_mantenimiento MODIFY COLUMN sistema VARCHAR(100) NULL DEFAULT NULL',
 'ALTER TABLE tipos_mantenimiento MODIFY COLUMN frecuencia_km DECIMAL(10,2) NULL DEFAULT NULL',
 'ALTER TABLE tipos_mantenimiento MODIFY COLUMN frecuencia_horas DECIMAL(10,2) NULL DEFAULT NULL',
 'ALTER TABLE tipos_mantenimiento MODIFY COLUMN frecuencia_dias INT NULL DEFAULT NULL'
].forEach(function(sql) {
    db.query(sql, function(e) {
        if (!e) console.log('✅ tipos_mantenimiento nullable fix: ' + sql.substring(0,60));
    });
});
// ── Fix: fleetrun — permitir NULL en columnas legacy NOT NULL ─────────────
['ALTER TABLE fleetrun MODIFY COLUMN placa VARCHAR(20) NULL DEFAULT \'\'',
 'ALTER TABLE fleetrun MODIFY COLUMN fecha DATE NULL DEFAULT NULL',
 'ALTER TABLE fleetrun MODIFY COLUMN km_actual INT NULL DEFAULT NULL',
 'ALTER TABLE fleetrun MODIFY COLUMN mes INT NULL DEFAULT NULL'
].forEach(function(sql) {
    db.query(sql, function(e) {
        if (!e) console.log('✅ fleetrun nullable fix: ' + sql.substring(0,60));
        else if (e.code !== 'ER_DUP_FIELDNAME') console.warn('WARN:', e.message);
    });
});

// ── Fix: inspecciones — km_tablero nullable para importación ─────────────
db.query('ALTER TABLE inspecciones MODIFY COLUMN km_tablero INT NULL DEFAULT NULL', function(e) {
    if (!e) console.log('✅ inspecciones km_tablero nullable');
    else if (e.code !== 'ER_NO_SUCH_TABLE') console.warn('WARN km_tablero:', e.message);
});
// ── Fix: normalizar marca a UPPERCASE en tipos_mantenimiento ──────────────
db.query(
    `UPDATE tipos_mantenimiento SET marca = UPPER(TRIM(marca)) WHERE marca != UPPER(TRIM(marca)) OR marca != TRIM(marca)`,
    (e) => { if (!e) console.log('✅ tipos_mantenimiento.marca normalizada a UPPERCASE'); }
);
// ── Fix: corregir frecuencia_km — paso 1: limpiar valores con coma ('20,000.00' → 20000)
db.query(
    `UPDATE tipos_mantenimiento
     SET frecuencia_km = CAST(REPLACE(CONVERT(frecuencia_km, CHAR), ',', '') AS DECIMAL(10,0))
     WHERE CONVERT(frecuencia_km, CHAR) LIKE '%,%'`,
    (e, r) => {
        if (e) console.error('❌ fix frecuencia_km coma:', e.message);
        else if (r && r.affectedRows > 0) console.log('✅ frecuencia_km: quitadas comas en', r.affectedRows, 'registros');
        else console.log('✅ frecuencia_km: sin valores con coma');
        // Paso 2: multiplicar x1000 los valores que quedaron con ceros faltantes (< 1000)
        db.query(
            `UPDATE tipos_mantenimiento SET frecuencia_km = frecuencia_km * 1000
             WHERE frecuencia_km > 0 AND frecuencia_km < 1000`,
            (e2, r2) => {
                if (e2) console.error('❌ fix frecuencia_km x1000:', e2.message);
                else if (r2 && r2.affectedRows > 0) console.log('✅ frecuencia_km corregida x1000 en', r2.affectedRows, 'registros');
                else console.log('✅ frecuencia_km ya estaba correcta (sin cambios)');
            }
        );
    }
);
// ── Fix: corregir encoding UTF-8 corrupto en tipos_mantenimiento ──────────
const _encFixes = [
    ["Campaña",  "Campaña"],  ["CorreccioÌ€n", "Corrección"],
    ["ProteccioÌ€n","Protección"],["Inspección","Inspección"],
    ["reparación","reparación"],["cambioÂ",    "cambio"],
    ["ó",        "ó"],         ["é",         "é"],
    ["ú",        "ú"],         ["Ãñ",         "ñ"],
];
_encFixes.forEach(([bad, good]) => {
    db.query(
        `UPDATE tipos_mantenimiento SET tipo = REPLACE(tipo, ?, ?) WHERE tipo LIKE CONCAT('%', ?, '%')`,
        [bad, good, bad],
        (e) => { if (e) console.error('encoding fix error:', e.message); }
    );
    db.query(
        `UPDATE tipos_mantenimiento SET descripcion = REPLACE(descripcion, ?, ?) WHERE descripcion LIKE CONCAT('%', ?, '%')`,
        [bad, good, bad],
        (e) => { if (e) console.error('encoding fix error:', e.message); }
    );
});
// ── Migración: columna metrica en placas (km vs horas motor) ──────────────
db.query(`ALTER TABLE placas ADD COLUMN metrica ENUM('km','horas') NOT NULL DEFAULT 'km'`, (e) => { 
    if (!e || e.code === 'ER_DUP_FIELDNAME') console.log('✅ placas.metrica verificada'); 
});
db.query(`ALTER TABLE placas ADD COLUMN wialon_name VARCHAR(100) DEFAULT NULL`, (e) => {});
// ── Nueva tabla: almacen_familias (fire-and-forget) ──────────────────────────
db.query(
    `CREATE TABLE IF NOT EXISTS almacen_familias (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        nombre      VARCHAR(100) NOT NULL UNIQUE,
        descripcion VARCHAR(200) NULL,
        activo      TINYINT(1) NOT NULL DEFAULT 1,
        orden       INT NOT NULL DEFAULT 0,
        created_at  TIMESTAMP NOT NULL DEFAULT NOW()
    )`,
    (e) => {
        if (e) console.warn('CREATE almacen_familias:', e.message);
        else {
            console.log('✅ Tabla almacen_familias verificada');
            db.query(`SELECT COUNT(*) AS n FROM almacen_familias`, (e2, rows) => {
                if (!e2 && rows[0].n === 0) {
                    const defs = [['FILTROS',1],['LUBRICANTES',2],['NEUMATICOS',3],['HERRAMIENTAS',4],['REPUESTOS',5],['ELECTRICO',6],['CONSUMIBLES',7],['EPP',8],['QUIMICOS',9],['LIMPIEZA',10]];
                    db.query(`INSERT IGNORE INTO almacen_familias (nombre, orden) VALUES ?`, [defs], () => {});
                }
            });
        }
    }
);
// ── Nueva tabla: almacen_marcas (fire-and-forget) ─────────────────────────────
db.query(
    `CREATE TABLE IF NOT EXISTS almacen_marcas (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        nombre      VARCHAR(100) NOT NULL UNIQUE,
        descripcion VARCHAR(200) NULL,
        activo      TINYINT(1) NOT NULL DEFAULT 1,
        orden       INT NOT NULL DEFAULT 0,
        created_at  TIMESTAMP NOT NULL DEFAULT NOW()
    )`,
    (e) => {
        if (e) console.warn('CREATE almacen_marcas:', e.message);
        else {
            console.log('✅ Tabla almacen_marcas verificada');
            db.query(`SELECT COUNT(*) AS n FROM almacen_marcas`, (e2, rows) => {
                if (!e2 && rows[0].n === 0) {
                    const defs = [['3M',1],['WIX',2],['MANN',3],['VOLVO',4],['FLEETGUARD',5],['DONALDSON',6],['MAHLE',7],['BOSCH',8],['CASTROL',9],['MOBIL',10]];
                    db.query(`INSERT IGNORE INTO almacen_marcas (nombre, orden) VALUES ?`, [defs], () => {});
                }
            });
        }
    }
);
// ── Nuevas tablas: almacen_unidades y almacen_sistemas (fire-and-forget) ──────
db.query(
    `CREATE TABLE IF NOT EXISTS almacen_unidades (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        nombre      VARCHAR(20) NOT NULL UNIQUE,
        descripcion VARCHAR(200) NULL,
        activo      TINYINT(1) NOT NULL DEFAULT 1,
        orden       INT NOT NULL DEFAULT 0,
        created_at  TIMESTAMP NOT NULL DEFAULT NOW()
    )`,
    (e) => {
        if (e) console.warn('CREATE almacen_unidades:', e.message);
        else {
            console.log('✅ Tabla almacen_unidades verificada');
            // Insertar unidades por defecto si la tabla está vacía
            db.query(`SELECT COUNT(*) AS n FROM almacen_unidades`, (e2, rows) => {
                if (!e2 && rows[0].n === 0) {
                    const defaults = [['UND','Unidades',1],['LT','Litros',2],['KG','Kilogramos',3],['GL','Galones',4],['JGO','Juego',5],['PAR','Par',6],['MT','Metros',7],['M2','Metro cuadrado',8],['M3','Metro cúbico',9]];
                    db.query(`INSERT IGNORE INTO almacen_unidades (nombre, descripcion, orden) VALUES ?`, [defaults], () => {});
                }
            });
        }
    }
);
db.query(
    `CREATE TABLE IF NOT EXISTS almacen_sistemas (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        nombre      VARCHAR(100) NOT NULL UNIQUE,
        sub_sistemas JSON NULL,
        activo      TINYINT(1) NOT NULL DEFAULT 1,
        orden       INT NOT NULL DEFAULT 0,
        created_at  TIMESTAMP NOT NULL DEFAULT NOW()
    )`,
    (e) => {
        if (e) console.warn('CREATE almacen_sistemas:', e.message);
        else {
            console.log('✅ Tabla almacen_sistemas verificada');
            // Insertar sistemas por defecto
            db.query(`SELECT COUNT(*) AS n FROM almacen_sistemas`, (e2, rows) => {
                if (!e2 && rows[0].n === 0) {
                    const defaults = [
                        ['MOTOR',      JSON.stringify(['ACEITE MOTOR','REFRIGERACIÓN','TURBO','INYECCION','DISTRIBUCION']),    1],
                        ['TRANSMISION',JSON.stringify(['CAJA DE CAMBIOS','EMBRAGUE','EJE CARDAN','DIFERENCIAL']),              2],
                        ['FRENOS',     JSON.stringify(['PASTILLAS','DISCOS','TAMBORES','LIQUIDO FRENOS']),                     3],
                        ['DIRECCION',  JSON.stringify(['CREMALLERA','TERMINALES','BOMBA DIRECCION']),                          4],
                        ['SUSPENSION', JSON.stringify(['AMORTIGUADORES','RESORTES','BUJES']),                                  5],
                        ['ELECTRICIDAD',JSON.stringify(['BATERIA','ALTERNADOR','ARRANQUE','FUSIBLES']),                       6],
                        ['NEUMATICO',  JSON.stringify(['LLANTA','ARO','VALVULA']),                                             7],
                        ['CARROCERIA', JSON.stringify(['PARACHOQUE','ESPEJO','LUNA','PUERTA']),                                8],
                        ['LUBRICANTES',JSON.stringify(['ACEITE MOTOR','ACEITE CAJA','GRASA']),                                 9],
                        ['HERRAMIENTAS',JSON.stringify(['HERRAMIENTA MANUAL','HERRAMIENTA ELECTRICA']),                      10],
                        ['SSOMA',      JSON.stringify(['EPP','SEÑALIZACION','EXTINTOR']),                                     11],
                        ['CONSUMIBLES',JSON.stringify(['LIMPIEZA','ADHESIVOS','SELLANTES']),                                  12],
                    ];
                    db.query(`INSERT IGNORE INTO almacen_sistemas (nombre, sub_sistemas, orden) VALUES ?`, [defaults], () => {});
                }
            });
        }
    }
);
// ── Tabla historial de cambios por placa ─────────────────────────────────────
db.query(
    `CREATE TABLE IF NOT EXISTS placa_auditoria (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        placa       VARCHAR(20)  NOT NULL,
        campo       VARCHAR(60)  NOT NULL,
        valor_ant   TEXT,
        valor_nuevo TEXT,
        usuario     VARCHAR(100),
        ip          VARCHAR(80),
        fecha       TIMESTAMP    NOT NULL DEFAULT NOW(),
        INDEX idx_placa (placa),
        INDEX idx_fecha  (fecha)
    ) COMMENT 'Historial de cambios por placa'`,
    (e) => {
        if (e) console.warn('CREATE placa_auditoria:', e.message);
        else   console.log('✅ Tabla placa_auditoria verificada');
    }
);
// ── Tablas de Correo y Notificaciones Multi-Tenant ─────────────────────────
async function ensureEmailTables(targetDb) {
    const conn = targetDb || db;
    if (!conn) return;
    const q = (sql) => new Promise((resolve) => {
        conn.query(sql, (err) => {
            resolve();
        });
    });

    await q(`CREATE TABLE IF NOT EXISTS configuracion_email (
        id INT AUTO_INCREMENT PRIMARY KEY,
        smtp_host VARCHAR(150) NOT NULL DEFAULT 'smtp.gmail.com',
        smtp_port INT NOT NULL DEFAULT 587,
        smtp_secure TINYINT(1) NOT NULL DEFAULT 0,
        smtp_user VARCHAR(150) NULL,
        smtp_pass VARCHAR(255) NULL,
        from_name VARCHAR(150) NULL DEFAULT 'Azkell ERP Alertas',
        from_email VARCHAR(150) NULL,
        alertas_checklist TINYINT(1) DEFAULT 1,
        alertas_vencimientos TINYINT(1) DEFAULT 1,
        alertas_planes TINYINT(1) DEFAULT 1,
        actualizado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await q(`CREATE TABLE IF NOT EXISTS destinatarios_alertas (
        id INT AUTO_INCREMENT PRIMARY KEY,
        nombre VARCHAR(150) NOT NULL,
        correo VARCHAR(150) NOT NULL,
        cargo VARCHAR(100) NULL,
        notif_checklist TINYINT(1) DEFAULT 1,
        notif_vencimientos TINYINT(1) DEFAULT 1,
        notif_1d TINYINT(1) DEFAULT 1,
        notif_3d TINYINT(1) DEFAULT 1,
        notif_7d TINYINT(1) DEFAULT 1,
        activo TINYINT(1) DEFAULT 1,
        creado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    await q(`CREATE TABLE IF NOT EXISTS reportes_programaciones_email (
        id INT AUTO_INCREMENT PRIMARY KEY,
        nombre_reporte VARCHAR(150) NOT NULL,
        modulo VARCHAR(100) NOT NULL,
        destinatarios_para TEXT NOT NULL,
        destinatarios_cc TEXT NULL,
        destinatarios_cco TEXT NULL,
        frecuencia VARCHAR(50) NOT NULL DEFAULT 'DIARIO',
        hora_envio VARCHAR(10) DEFAULT '08:00',
        dias_semana VARCHAR(50) NULL,
        asunto_personalizado VARCHAR(255) NULL,
        mensaje_personalizado TEXT NULL,
        incluir_pdf TINYINT(1) DEFAULT 1,
        incluir_excel TINYINT(1) DEFAULT 0,
        activo TINYINT(1) DEFAULT 1,
        ultimo_envio DATETIME NULL,
        creado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);

    // Migraciones columna por columna por si la tabla ya existía en la BD del tenant
    const migraciones = [
        "ALTER TABLE destinatarios_alertas ADD COLUMN cargo VARCHAR(100) NULL",
        "ALTER TABLE destinatarios_alertas ADD COLUMN notif_checklist TINYINT(1) DEFAULT 1",
        "ALTER TABLE destinatarios_alertas ADD COLUMN notif_vencimientos TINYINT(1) DEFAULT 1",
        "ALTER TABLE destinatarios_alertas ADD COLUMN notif_1d TINYINT(1) DEFAULT 1",
        "ALTER TABLE destinatarios_alertas ADD COLUMN notif_3d TINYINT(1) DEFAULT 1",
        "ALTER TABLE destinatarios_alertas ADD COLUMN notif_7d TINYINT(1) DEFAULT 1",
        "ALTER TABLE destinatarios_alertas ADD COLUMN activo TINYINT(1) DEFAULT 1",
        "ALTER TABLE configuracion_email ADD COLUMN from_name VARCHAR(150) NULL DEFAULT 'Azkell ERP Alertas'",
        "ALTER TABLE configuracion_email ADD COLUMN from_email VARCHAR(150) NULL",
        "ALTER TABLE configuracion_email ADD COLUMN alertas_checklist TINYINT(1) DEFAULT 1",
        "ALTER TABLE configuracion_email ADD COLUMN alertas_vencimientos TINYINT(1) DEFAULT 1",
        "ALTER TABLE configuracion_email ADD COLUMN alertas_planes TINYINT(1) DEFAULT 1"
    ];
    for (const sql of migraciones) {
        await q(sql);
    }
}

// Inicializar en BD por defecto al arrancar
ensureEmailTables(db).catch(() => {});

// ── Nodemailer: Transporter Dinámico de Correo ─────────────────────────────
async function getMailConfig(targetDb) {
    const conn = targetDb || db;
    await ensureEmailTables(conn);
    return new Promise((resolve) => {
        conn.query("SELECT * FROM configuracion_email ORDER BY id DESC LIMIT 1", (err, rows) => {
            if (!err && rows && rows.length > 0) {
                const r = rows[0];
                resolve({
                    host: r.smtp_host || process.env.EMAIL_HOST || 'smtp.gmail.com',
                    port: parseInt(r.smtp_port) || parseInt(process.env.EMAIL_PORT_SMTP) || 587,
                    secure: !!r.smtp_secure,
                    user: r.smtp_user || process.env.EMAIL_USER || '',
                    pass: r.smtp_pass || process.env.EMAIL_PASS || '',
                    from_name: r.from_name || 'Azkell ERP Alertas',
                    from_email: r.from_email || r.smtp_user || process.env.EMAIL_FROM || process.env.EMAIL_USER || '',
                    alertas_checklist: r.alertas_checklist !== 0,
                    alertas_vencimientos: r.alertas_vencimientos !== 0,
                    alertas_planes: r.alertas_planes !== 0
                });
            } else {
                resolve({
                    host: process.env.EMAIL_HOST || 'smtp.gmail.com',
                    port: parseInt(process.env.EMAIL_PORT_SMTP) || 587,
                    secure: false,
                    user: process.env.EMAIL_USER || '',
                    pass: process.env.EMAIL_PASS || '',
                    from_name: 'Azkell ERP Alertas',
                    from_email: process.env.EMAIL_FROM || process.env.EMAIL_USER || '',
                    alertas_checklist: true,
                    alertas_vencimientos: true,
                    alertas_planes: true
                });
            }
        });
    });
}

async function getTransporterInstance(targetDb) {
    const cfg = await getMailConfig(targetDb);
    const transporter = nodemailer.createTransport({
        host: cfg.host,
        port: cfg.port,
        secure: cfg.secure,
        auth: (cfg.user && cfg.pass) ? {
            user: cfg.user,
            pass: cfg.pass
        } : undefined,
        tls: { rejectUnauthorized: false }
    });
    return { transporter, config: cfg };
}

// ── Función Universal de Envío de Correo ─────────────────────────────────────
async function enviarEmailAlerta(para, asunto, htmlBody, attachments = [], targetDb = null) {
    const { transporter, config } = await getTransporterInstance(targetDb);
    if (!config.user || !config.pass) {
        console.log(`[Email NO CONFIGURADO] Para: ${para} | Asunto: ${asunto}`);
        return { demo: true, warning: 'Credenciales SMTP no configuradas' };
    }
    const fromHeader = config.from_name 
        ? `"${config.from_name}" <${config.from_email || config.user}>`
        : (config.from_email || config.user);

    return transporter.sendMail({
        from: fromHeader,
        to: para,
        subject: asunto,
        html: htmlBody,
        attachments: attachments
    });
}

// ── Scheduler de alertas de retraso (+1/+3/+7 días) ──────────────────────
// Corre una vez al día (cada 24h), revisa planes vencidos y manda emails
async function verificarAlertasRetraso() {
    const hoy = hoyLima();
    // Planes activos cuya fecha_fin_ventana ya pasó
    db.query(
        `SELECT p.*, pl.cliente, pl.marca
         FROM planificacion p
         LEFT JOIN placas pl ON pl.placa = p.placa
         WHERE p.estado IN ('Programada','Confirmada','En Progreso')
         AND p.fecha_fin_ventana < ?`,
        [hoy],
        async (err, planes) => {
            if (err || !planes.length) return;

            // Destinatarios activos
            db.query(`SELECT * FROM destinatarios_alertas WHERE activo=1`, async (err2, dest) => {
                if (err2 || !dest.length) return;

                for (const plan of planes) {
                    const diasRetraso = Math.round(
                        (new Date(hoy) - new Date(plan.fecha_fin_ventana)) / 86400000
                    );
                    if (!diasRetraso || isNaN(diasRetraso) || diasRetraso < 1) continue;

                    const nivel = diasRetraso >= 7 ? 3 : diasRetraso >= 3 ? 2 : 1;
                    const yaEnviados = plan.alertas_enviadas || 0;
                    if (yaEnviados >= nivel) continue; // ya se notificó este nivel

                    const destinatariosFiltrados = dest.filter(d =>
                        (nivel === 1 && d.notif_1d) ||
                        (nivel === 2 && d.notif_3d) ||
                        (nivel === 3 && d.notif_7d)
                    );
                    if (!destinatariosFiltrados.length) continue;

                    const etiqueta  = nivel === 3 ? '🔴 CRÍTICO' : nivel === 2 ? '🟠 URGENTE' : '🟡 AVISO';
                    const htmlEmail =
                        `<div style="font-family:Arial,sans-serif; max-width:600px;">
                         <h2 style="color:#ef4444;">${etiqueta} — Plan de Mantenimiento Atrasado</h2>
                         <table style="width:100%; border-collapse:collapse; font-size:14px;">
                           <tr><td style="padding:6px; background:#f8fafc; font-weight:bold;">Placa</td><td style="padding:6px;">${plan.placa}</td></tr>
                           <tr><td style="padding:6px; background:#f8fafc; font-weight:bold;">Cliente</td><td style="padding:6px;">${plan.cliente || '—'}</td></tr>
                           <tr><td style="padding:6px; background:#f8fafc; font-weight:bold;">Tipo MP</td><td style="padding:6px;">${plan.tipo_mp}</td></tr>
                           <tr><td style="padding:6px; background:#f8fafc; font-weight:bold;">Ventana</td><td style="padding:6px;">${plan.fecha_inicio_ventana} → ${plan.fecha_fin_ventana}</td></tr>
                           <tr><td style="padding:6px; background:#f8fafc; font-weight:bold;">Días de retraso</td><td style="padding:6px; color:#ef4444; font-weight:bold;">${diasRetraso} días</td></tr>
                           <tr><td style="padding:6px; background:#f8fafc; font-weight:bold;">Técnico</td><td style="padding:6px;">${plan.tecnico_asignado || 'Sin asignar'}</td></tr>
                           <tr><td style="padding:6px; background:#f8fafc; font-weight:bold;">Plan ID</td><td style="padding:6px;">${plan.id}</td></tr>
                         </table>
                         <p style="margin-top:16px; color:#64748b; font-size:12px;">— Sistema Azkell Fleet | Alerta automática</p>
                         </div>`;

                    const promesas = destinatariosFiltrados.map(d =>
                        enviarEmailAlerta(d.correo, `${etiqueta} — ${plan.placa} ${plan.tipo_mp} (+${diasRetraso}d)`, htmlEmail)
                            .catch(e => console.warn(`Email error a ${d.correo}:`, e.message))
                    );
                    await Promise.all(promesas);

                    // Registrar nivel de alerta enviada
                    db.query(
                        `UPDATE planificacion SET alertas_enviadas=?,
                         fecha_primer_retraso=COALESCE(fecha_primer_retraso,?) WHERE id=?`,
                        [nivel, hoy, plan.id]
                    );
                    console.log(`📧 Alerta nivel ${nivel} enviada: ${plan.id} (${plan.placa} ${plan.tipo_mp}, +${diasRetraso}d)`);
                }
            });
        }
    );
}

// Correr scheduler una vez al día (cada 24 horas)
setInterval(verificarAlertasRetraso, 24 * 60 * 60 * 1000);
// Correr también al arrancar (con 30s de delay para que el pool esté listo)
setTimeout(verificarAlertasRetraso, 30000);

// ============================================================
// 🚨 MIDDLEWARE RBAC (Control de Acceso Basado en Roles)
// ============================================================
const globalRBAC = require('./rbac');
const { audit: auditar, actorFrom: actorDe, configurarDifusion, diff } = require('./services/auditoria');
configurarDifusion(broadcast);

function requirePerm(modulo, accion) {
    // Retenemos requirePerm como stub vacío en caso de que alguna ruta antigua lo llame
    return (req, res, next) => next();
}

function _resolverNombreUsuario(raw) {
    if (!raw) return 'Sthefano Avila';
    const s = String(raw).trim();
    if (!s || s.includes('[object Object]') || s.toLowerCase() === 'undefined' || s.toLowerCase() === 'null') return 'Sthefano Avila';
    const up = s.toUpperCase();
    if (up === '75527474' || up === 'NIXON' || up === 'NIXON PEREZ' || up === 'NIXON PEREZ PEREZ') return 'NIXON PEREZ PEREZ';
    if (up === '72437318' || up === 'STHEFANO' || up === 'STHEFANO AVILA') return 'Sthefano Avila';
    if (up === '72746329' || up === 'FABIANO' || up === 'FABIANO TORRES') return 'Fabiano Torres';
    if (up === '70805535' || up === 'LIDIA' || up === 'LIDIA FLORES' || up === 'LIDIA FLORES CORONEL') return 'LIDIA FLORES CORONEL';
    if (up === 'JESUS MESIAS' || up === 'JESUS') return 'Jesus Mesias';
    if (up === 'SAUL' || up === 'SAUL HENRY ROSAS' || up === 'SAUL ROSAS') return 'Saul Henry Rosas';
    if (up === 'ADMINISTRADOR' || up === 'ADMIN' || up === 'SISTEMA') return 'Sthefano Avila';
    return s;
}

function logAudit(usuarioOrObj, modulo, submoduloOrAccion, accionOrDetalle, detalle) {
    let u = 'Sthefano Avila';
    let m = modulo || '';
    let sm = '';
    let a = '';
    let d = '';

    if (usuarioOrObj && typeof usuarioOrObj === 'object') {
        // Si se pasó el objeto de petición Express `req`
        if (usuarioOrObj.user || usuarioOrObj.headers || usuarioOrObj.method || usuarioOrObj.body) {
            const req = usuarioOrObj;
            // Priorizar el usuario real de la sesión o petición
            u = (req.user && (req.user.nombre || req.user.correo)) ||
                (req.headers && (req.headers['x-user-nombre'] || req.headers['x-user'])) ||
                (req.body && (req.body.usuario_nombre || req.body.usuarioAutor)) ||
                (req.body && req.body.form && (req.body.form.tecnico || req.body.form.usuarioAutor || req.body.form.usuario)) ||
                (req.body && req.body.datos && (req.body.datos.tecnico || req.body.datos.usuarioAutor || req.body.datos.usuario)) ||
                (req.body && typeof req.body.usuario === 'string' && req.body.usuario.trim() && req.body.usuario.trim().toLowerCase() !== 'sistema' && req.body.usuario.trim().toLowerCase() !== 'administrador' ? req.body.usuario.trim() : null) ||
                'Sthefano Avila';
            if (!m) m = req.baseUrl ? req.baseUrl.split('/').pop().toUpperCase() : 'SISTEMA';
            sm = submoduloOrAccion || (req.path ? req.path.replace(/^\//, '') : '');
            a = accionOrDetalle || (req.method === 'POST' ? 'CREÓ' : req.method === 'PUT' ? 'MODIFICÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'MODIFICÓ');
            d = detalle || (req.method === 'POST' ? `Creación de nuevo registro en ${m}` : req.method === 'DELETE' ? `Eliminación de registro en ${m}` : `Actualización de datos en ${m}`);
        } else if (usuarioOrObj.req) {
            // Estructura { req, modulo, submodulo, accion, detalle }
            const req = usuarioOrObj.req;
            u = (req.user && (req.user.nombre || req.user.correo)) ||
                (req.headers && (req.headers['x-user-nombre'] || req.headers['x-user'])) ||
                (req.body && (req.body.usuario_nombre || req.body.usuarioAutor)) ||
                (req.body && req.body.form && (req.body.form.tecnico || req.body.form.usuarioAutor || req.body.form.usuario)) ||
                (req.body && typeof req.body.usuario === 'string' && req.body.usuario.trim() && req.body.usuario.trim().toLowerCase() !== 'sistema' && req.body.usuario.trim().toLowerCase() !== 'administrador' ? req.body.usuario.trim() : null) ||
                'Sthefano Avila';
            m = usuarioOrObj.modulo || (req.baseUrl ? req.baseUrl.split('/').pop().toUpperCase() : 'SISTEMA');
            sm = usuarioOrObj.submodulo || '';
            a = usuarioOrObj.accion || (req.method === 'POST' ? 'CREÓ' : req.method === 'DELETE' ? 'ELIMINÓ' : 'MODIFICÓ');
            d = usuarioOrObj.detalle || `Operación en ${m}`;
        } else if (usuarioOrObj.correo || usuarioOrObj.nombre || usuarioOrObj.email) {
            u = usuarioOrObj.nombre || usuarioOrObj.correo || usuarioOrObj.email;
            m = modulo || '';
            sm = submoduloOrAccion || '';
            a = accionOrDetalle || '';
            d = detalle || '';
        } else if (usuarioOrObj.usuario) {
            u = typeof usuarioOrObj.usuario === 'object'
                ? (usuarioOrObj.usuario.nombre || usuarioOrObj.usuario.correo || 'Sthefano Avila')
                : usuarioOrObj.usuario;
            m = usuarioOrObj.modulo || m;
            sm = usuarioOrObj.submodulo || sm;
            a = usuarioOrObj.accion || a;
            d = usuarioOrObj.detalle || d;
        } else {
            u = 'Sthefano Avila';
        }
    } else if (typeof usuarioOrObj === 'string' && usuarioOrObj.trim()) {
        u = usuarioOrObj.trim();
        // Si se llamo con 5 parametros: (u, modulo, submodulo, accion, detalle)
        if (detalle !== undefined) {
            sm = submoduloOrAccion || '';
            a = accionOrDetalle || '';
            d = detalle || '';
        } else {
            // Llamada tradicional con 4 parametros: (u, modulo, accion, detalle)
            sm = '';
            a = submoduloOrAccion || '';
            d = accionOrDetalle || '';
        }
    }

    if (typeof u === 'object' && u !== null) {
        u = u.nombre || u.correo || u.email || 'Sthefano Avila';
    }

    u = _resolverNombreUsuario(u);

    if (typeof d !== 'string') {
        d = d ? (typeof d === 'object' && d.query ? 'Operación en Base de Datos' : String(d)) : '';
    }
    if (a === 'ACCIÓN' || !a) a = 'MODIFICÓ';
    if (!d || d === '/' || d === '—' || d.trim() === '') {
        d = `Operación de ${String(a).toLowerCase()} ejecutada en módulo ${m || 'Sistema'}`;
    }

    db.query(
        'INSERT INTO auditoria (usuario, modulo, submodulo, accion, detalle) VALUES (?, ?, ?, ?, ?)',
        [String(u || 'Sthefano Avila'), String(m || 'GENERAL'), String(sm || ''), String(a || 'MODIFICÓ'), String(d || '')],
        (err) => { 
            if (err) {
                db.query(
                    'INSERT INTO auditoria (usuario, modulo, accion, detalle) VALUES (?, ?, ?, ?)',
                    [String(u || 'Sthefano Avila'), String(m || 'GENERAL'), String(a || 'MODIFICÓ'), String(d || '')],
                    () => {}
                );
            }
        }
    );
}

// ============================================================
// 📡 SSE — SINCRONIZACIÓN EN TIEMPO REAL
// ============================================================
// Clientes SSE agrupados por empresa (clave: pool de la base de la empresa): un evento solo llega a su empresa
const sseClients = new Map();

// ============================================================
// 🔑 MIDDLEWARE DE AUTENTICACIÓN JWT
// ============================================================
function verifyTokenBase(req, res, next) {
    const PUBLIC_PATHS = [
        '/login', '/ping', '/version', '/eventos',
        '/whatsapp/qr', '/approvals/oc', '/approvals/oc/action'
    ];
    if (
        PUBLIC_PATHS.includes(req.path) ||
        req.path.startsWith('/tv') ||
        req.path.startsWith('/api/tv') ||
        req.path.startsWith('/whatsapp/') ||
        req.path.startsWith('/approvals/') ||
        req.path.includes('/pdf-apisunat/') ||
        req.path.includes('/pdf/') ||
        req.path.includes('/imprimir/') ||
        // 2FA: validar TOTP y obtener opciones WebAuthn no requieren sesión (ocurren durante el login)
        req.path === '/2fa/totp/validate' ||
        req.path === '/2fa/webauthn/auth-options' ||
        req.path === '/2fa/webauthn/auth-verify'
    ) return next();

    let token = null;
    // 1) Cookie HttpOnly (prioridad sobre Bearer — protección XSS)
    const rawCookies = req.headers['cookie'] || '';
    rawCookies.split(';').forEach(c => {
        const idx = c.indexOf('=');
        if (idx < 0) return;
        const k = c.slice(0, idx).trim();
        const v = c.slice(idx + 1).trim();
        if (k === 'azkell_session') {
            try { token = decodeURIComponent(v); } catch { token = v; }
        }
    });
    // 2) Authorization: Bearer (apps móviles, TV, ERP clásico)
    if (!token) {
        const auth = req.headers['authorization'];
        if (auth && auth.startsWith('Bearer ')) token = auth.slice(7);
    }
    // 3) ?token= en query string (PDFs, enlaces directos firmados)
    if (!token && req.query && req.query.token) token = req.query.token;

    if (!token) return res.status(401).json({ error: 'No autorizado' });
    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        // La sesión solo vale en la empresa donde se emitió (un token de otra empresa no abre este subdominio)
        if (String(decoded.tenant_slug || '') !== String(req.tenantSlug || '')) {
            return res.status(401).json({ error: 'Sesión no válida para esta empresa. Inicie sesión de nuevo.' });
        }
        // Los permisos no van en el token (la cookie pasaría de 4096 caracteres y el navegador la descartaría).
        // Se recalculan desde la base en cada petición; el Fundador conserva acceso total aunque no tenga fila.
        req.user = decoded;
        req.user.permisos = String(decoded.correo || '').toLowerCase() === 'admin@azkell.com' ? JSON.stringify({ admin: true }) : JSON.stringify({});

        const dbConn = req.db || db;
        const sqlUser = `
            SELECT u.*, r.permisos_json AS rol_permisos, r.nombre AS rol_nombre,
                   r.es_admin AS rol_es_admin
            FROM usuarios u
            LEFT JOIN roles r ON u.rol_id = r.id
            WHERE u.correo = ? LIMIT 1`;

        dbConn.query(sqlUser, [decoded.correo], (err2, uRows) => {
            if (!err2 && uRows && uRows.length > 0) {
                const uObj = uRows[0];
                req.user.debeCambiarPassword = !!uObj.debe_cambiar_password;
                req.user.rol_id = uObj.rol_id || null;
                if (uObj.correo.toLowerCase() === 'admin@azkell.com' || (uObj.rol_id && uObj.rol_es_admin)) {
                    req.user.permisos = JSON.stringify({ admin: true });
                    req.user.rol = uObj.correo.toLowerCase() === 'admin@azkell.com' ? 'Fundador' : (uObj.rol_nombre || 'Administrador');
                } else {
                    let rP = {}, uP = {};
                    try { rP = typeof uObj.rol_permisos === 'string' ? JSON.parse(uObj.rol_permisos || '{}') : (uObj.rol_permisos || {}); } catch(e){}
                    try { uP = typeof uObj.permisos_json === 'string' ? JSON.parse(uObj.permisos_json || '{}') : (uObj.permisos_json || {}); } catch(e){}

                    // Con rol asignado, los permisos son los del rol (igual que al iniciar sesión). Antes los permisos propios del usuario,
                    // una copia vieja de otro rol con ceros, pisaban a los del rol y el servidor negaba lo que la pantalla mostraba.
                    let merged = (uObj.rol_id && Object.keys(rP).length) ? { ...rP } : { ...uP };

                    req.user.permisos = JSON.stringify(merged);
                    req.user.rol = uObj.rol_nombre || uObj.rol || 'Personalizado';
                }
            }
            next();
        });
    } catch(e) {
        return res.status(401).json({ error: 'Token inválido o expirado' });
    }
}

// ── Sesión vigente: un token firmado solo sirve mientras su fila siga en sesiones_activas de la empresa ──
// Cerrar sesión, 'Cerrar otras sesiones' y revocar una sesión borran esa fila; desde ahí el token se rechaza.
// Se recuerda el acierto 15 s por token para no consultar la base en cada petición (la revocación tarda como mucho eso).
// Si la consulta falla (base caída) no se bloquea a nadie: la firma del token ya se validó.
const _sesionesVigentes = new Map();
const SESION_CACHE_MS = 15000;

function tokenDeLaPeticion(req) {
    let token = null;
    String(req.headers['cookie'] || '').split(';').forEach(c => {
        const idx = c.indexOf('=');
        if (idx < 0 || c.slice(0, idx).trim() !== 'azkell_session') return;
        const v = c.slice(idx + 1).trim();
        try { token = decodeURIComponent(v); } catch { token = v; }
    });
    if (!token) {
        const auth = req.headers['authorization'];
        if (auth && auth.startsWith('Bearer ')) token = auth.slice(7);
    }
    if (!token && req.query && req.query.token) token = String(req.query.token);
    return token;
}

// Quien debe cambiar su clave solo puede: cambiarla (con la actual), ver su perfil, el nombre de la empresa y cerrar sesión
const RUTAS_CON_CLAVE_PENDIENTE = [['PUT', '/perfil/password'], ['GET', '/perfil/me'], ['GET', '/configuracion'], ['POST', '/auth/logout'], ['GET', '/tenant-logo']];
function bloqueadoPorClavePendiente(req) {
    if (!req.user || !req.user.debeCambiarPassword) return false;
    const ruta = String(req.originalUrl || req.url || '').split('?')[0].replace(/^\/api/, '').replace(/\/+$/, '');
    return !RUTAS_CON_CLAVE_PENDIENTE.some(([m, r]) => m === req.method && (ruta === r || (r === '/tenant-logo' && ruta.startsWith(r))));
}

function verifyToken(req, res, next) {
    verifyTokenBase(req, res, () => {
        if (!req.user) return next(); // ruta pública: no hay sesión que comprobar
        if (bloqueadoPorClavePendiente(req)) return res.status(403).json({ error: 'Debes cambiar tu contraseña antes de continuar.', codigo: 'debe_cambiar_password' });
        const token = tokenDeLaPeticion(req);
        const clave = (req.tenantSlug || '') + '|' + token;
        const hasta = _sesionesVigentes.get(clave);
        if (hasta && hasta > Date.now()) return next();
        (req.db || db).query('SELECT 1 FROM sesiones_activas WHERE token = ? LIMIT 1', [token], (err, filas) => {
            if (err) { console.warn('verificar sesión:', err.message); return next(); }
            if (!filas || !filas.length) {
                _sesionesVigentes.delete(clave);
                return res.status(401).json({ error: 'Sesión revocada o cerrada. Inicie sesión de nuevo.' });
            }
            if (_sesionesVigentes.size > 5000) _sesionesVigentes.clear();
            _sesionesVigentes.set(clave, Date.now() + SESION_CACHE_MS);
            next();
        });
    });
}

app.use('/api', verifyToken);
// Hoja de Google «Estado de flota»: tras una escritura relevante, le pide a la hoja que se refresque (solo si la empresa tiene la integración)
app.use('/api', require('./services/hoja_aviso').middlewareAviso);
// Panel SuperAdmin: después de la sesión (exige Fundador o clave maestra) y antes de los permisos por módulo
app.use('/api/superadmin', require('./routes/superadmin')());
app.use('/api', globalRBAC);
app.use('/api', etiquetasRoutes.usuario);
// Sistema › API y desarrolladores (llaves y webhooks): exige sesión y permiso de administración (rbac.js)
app.use('/api', apiGatewayGestionRouter);
// Sistema › Uso de la IA (solo Administrador y Sistemas, rbac.js): análisis del registro del asistente
app.use('/api/sistema/asistente-uso', require('./routes/asistente-uso-admin')(db));

// Token de la sesión de la petición: cookie HttpOnly primero, luego Authorization: Bearer (apps nativas).
function tokenDeSesion(req) {
    const cookies = String((req.headers && req.headers['cookie']) || '');
    for (const c of cookies.split(';')) {
        const idx = c.indexOf('=');
        if (idx < 0 || c.slice(0, idx).trim() !== 'azkell_session') continue;
        const v = c.slice(idx + 1).trim();
        try { return decodeURIComponent(v); } catch { return v; }
    }
    const auth = req.headers && req.headers['authorization'];
    return auth && auth.startsWith('Bearer ') && auth.slice(7) ? auth.slice(7) : '';
}

// ── Middleware de Audit Trail criptográfico ───────────────────────
// Registra en log_auditoria toda mutación (POST/PUT/PATCH/DELETE) con firma HMAC.
// Se ejecuta DESPUÉS de verifyToken para tener req.user disponible.
const AUDIT_SKIP_PATHS = ['/login', '/logout', '/2fa', '/ping', '/version', '/eventos', '/tv'];
const _auditFirma = require('./services/log_auditoria').firmar;
// Lecturas que también se registran porque exponen documentos o la propia auditoría: PDF, impresiones, archivos, exportaciones.
const LECTURAS_AUDITADAS = /(^|\/)(ot-)?pdf(\/|$)|\/imprimir\/|\/archivo\/[^/]+\/ver$|\/exportar(\/|$)|^\/log-auditoria|^\/audit\/anulaciones/;
// Antes de modificar o borrar estos registros se guarda cómo estaban (para mostrar «qué cambió» en Auditoría).
// [ruta, tabla, columnas por las que se busca el id]
const ANTES_TABLAS = [
    [/^\/almacen\/entradas\/([^/]+)(\/|$)/, 'entradas_inv', ['id']],
    [/^\/almacen\/salidas\/([^/]+)$/, 'salidas_inv', ['id']],
    [/^\/almacen\/inventario\/([^/]+)(\/|$)/, 'inventario', ['id']],
    [/^\/almacen\/proveedores\/([^/]+)$/, 'proveedores_inv', ['id']],
    [/^\/roles\/([^/]+)$/, 'roles', ['id']],
    [/^\/placas\/([^/]+)$/, 'placas', ['placa']],
    [/^\/ordenes-trabajo\/+([^/]+)$/, 'ordenes_trabajo', ['id_ot', 'ticket_entrada']],
];
app.use('/api', (req, res, next) => {
    const esLecturaAuditada = req.method === 'GET' && LECTURAS_AUDITADAS.test(req.path);
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !esLecturaAuditada) return next();
    if (AUDIT_SKIP_PATHS.some(p => req.path.startsWith(p))) return next();
    const usuario = (req.user && (req.user.nombre || req.user.correo)) || 'Anónimo';
    const correo  = (req.user && req.user.correo) || '';
    const ip      = req.ip || req.headers['x-forwarded-for'] || '';
    const ruta    = req.path.slice(0, 400);
    const seg     = ruta.split('/').filter(Boolean);
    const modulo  = seg[0] || 'general';
    const accionMap = { POST: 'crear', PUT: 'editar', PATCH: 'editar', DELETE: 'eliminar', GET: 'ver' };
    const accion  = accionMap[req.method] || req.method.toLowerCase();
    let bodyResumen = '';
    try {
        const b = req.body || {};
        const sinSecretos = Object.fromEntries(
            Object.entries(b).filter(([k]) => !/(password|pass|secret|token|firma|hash)/i.test(k))
        );
        const str = JSON.stringify(sinSecretos);
        bodyResumen = str.length > 500 ? str.slice(0, 497) + '…' : str;
    } catch {}
    const fechaStr = ahoraLima();
    const firma = _auditFirma({ fechaStr, usuario, correo, ip, metodo: req.method, ruta, modulo, accion, bodyResumen });

    // "Después": lo que respondió el servidor. "Antes": lo fija el handler con req.auditAntes = {...}
    let despuesRaw = null;
    const _json = res.json.bind(res);
    res.json = (payload) => { despuesRaw = payload; return _json(payload); };
    const _resumir = (v) => {
        if (v === undefined || v === null) return null;
        try {
            const str = JSON.stringify(v, (k, val) => (/(password|pass|secret|token|firma|hash)/i.test(k) ? undefined : val));
            return str.length > 4000 ? str.slice(0, 3997) + '…' : str;
        } catch { return null; }
    };

    res.on('finish', () => {
        const targetDb = req.db || db;
        const antes = _resumir(req.auditAntes);
        // Si el sistema rechazó la petición, se guarda el motivo que dio (para mostrarlo en Auditoría como «Bloqueado»)
        const despues = res.statusCode < 400 ? _resumir(despuesRaw)
            : (despuesRaw && despuesRaw.error ? _resumir({ error: String(despuesRaw.error).slice(0, 400) }) : null);
        const firmaEstado = _auditFirma({ firma, antes: antes || '', despues: despues || '' });
        targetDb.query(
            `INSERT INTO log_auditoria (fecha, usuario, correo, ip, metodo, ruta, modulo, accion, body_resumen, status_codigo, firma, antes, despues, firma_estado)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [fechaStr, usuario, correo, ip, req.method, ruta, modulo, accion, bodyResumen || null, res.statusCode, firma, antes, despues, firmaEstado],
            (err) => {
                if (!err) return;
                // La base aún no tiene las columnas nuevas: registrar igual con el formato anterior
                targetDb.query(
                    `INSERT INTO log_auditoria (fecha, usuario, correo, ip, metodo, ruta, modulo, accion, body_resumen, status_codigo, firma)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [fechaStr, usuario, correo, ip, req.method, ruta, modulo, accion, bodyResumen || null, res.statusCode, firma],
                    () => {}
                );
            }
        );
    });
    // Estado anterior del registro (solo al modificar o borrar los módulos de ANTES_TABLAS); un handler puede fijar el suyo después
    const objetivo = ['PUT', 'PATCH', 'DELETE'].includes(req.method)
        ? ANTES_TABLAS.map(([re, tabla, cols]) => { const m = re.exec(req.path); return m ? { tabla, cols, id: decodeURIComponent(m[1]) } : null; }).find(Boolean)
        : null;
    if (!objetivo) return next();
    (req.db || db).query(
        `SELECT * FROM \`${objetivo.tabla}\` WHERE ${objetivo.cols.map(c => `\`${c}\` = ?`).join(' OR ')} LIMIT 1`,
        objetivo.cols.map(() => objetivo.id),
        (errA, filasA) => { if (!errA && filasA && filasA[0] && !req.auditAntes) req.auditAntes = filasA[0]; next(); }
    );
});

// ============================================================
// 🛡️ MIDDLEWARE RBAC (Control de Acceso Basado en Roles)
// ============================================================
function requirePerm(modulo, accion) {
    return (req, res, next) => {
        if (!req.user) return res.status(401).json({ error: 'No autenticado' });
        if (req.user.rol === 'Fundador') return next();
        try {
            let p = typeof req.user.permisos === 'string' ? JSON.parse(req.user.permisos) : req.user.permisos;
            if (p.admin === true) return next();
            let m = p[modulo];
            if (!m) return res.status(403).json({ error: `Acceso denegado al módulo: ${modulo}` });
            if (m[accion] === 1 || m[accion] === true) return next();
            return res.status(403).json({ error: 'Permisos insuficientes para esta acción en el servidor' });
        } catch (e) {
            return res.status(403).json({ error: 'Error de permisos' });
        }
    };
}

setInterval(() => {
    sseClients.forEach(clientes => clientes.forEach(c => {
        try { c.write(': ping\n\n'); } catch(e) { clientes.delete(c); }
    }));
}, 15000);

app.get('/api/eventos', (req, res) => {
    res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*'
    });
    res.flushHeaders();
    res.write('data: {"tipo":"conectado"}\n\n');
    const clave = req.db || defaultDbPool;
    if (!sseClients.has(clave)) sseClients.set(clave, new Set());
    sseClients.get(clave).add(res);
    req.on('close', () => { const clientes = sseClients.get(clave); if (clientes) clientes.delete(res); });
});

function broadcast(modulo, accion, detalle) {
    const payload = Object.assign({ modulo, accion }, detalle || {});
    const msg = `event: datos-actualizados\ndata: ${JSON.stringify(payload)}\n\n`;
    // Solo a los clientes de la empresa que originó el cambio. Sin contexto de empresa cae en la base por defecto,
    // nunca en la de otra empresa.
    const clave = tenantStorage.getStore() || defaultDbPool;
    const clientes = sseClients.get(clave);
    if (!clientes) return;
    clientes.forEach(c => {
        try { c.write(msg); } catch(e) { clientes.delete(c); }
    });
}

// ============================================================
// ⏰ RUTA DESPERTADOR (MANTIENE VIVO EL SERVIDOR Y LA BD)
// ============================================================
// Cierra sesión: borra la cookie HttpOnly y la sesión activa
app.post('/api/logout', (req, res) => {
    res.clearCookie('azkell_session', { path: '/' });
    // Invalidar token en tabla de sesiones activas (best-effort)
    try {
        const rawCookies = req.headers['cookie'] || '';
        let tok = null;
        rawCookies.split(';').forEach(c => {
            const idx = c.indexOf('=');
            if (idx < 0) return;
            if (c.slice(0, idx).trim() === 'azkell_session') {
                try { tok = decodeURIComponent(c.slice(idx + 1).trim()); } catch { tok = c.slice(idx + 1).trim(); }
            }
        });
        if (!tok) {
            const auth = req.headers['authorization'];
            if (auth && auth.startsWith('Bearer ')) tok = auth.slice(7);
        }
        if (tok) db.query('DELETE FROM sesiones_activas WHERE token=?', [tok], () => {});
        if (tok) _sesionesVigentes.delete((req.tenantSlug || '') + '|' + tok);
        if (tok) {
            try {
                const quien = jwt.verify(tok, process.env.JWT_SECRET);
                const actor = { ...actorDe({ headers: req.headers, ip: req.ip }), userId: quien.id ?? null, userName: quien.nombre || quien.correo || 'Sistema' };
                auditar(req.db || db, actor, { action: 'LOGOUT', entity: 'session', entityId: quien.id ?? null, summary: `${actor.userName} cerró sesión` });
            } catch (_) { /* token vencido: no hay quién registrar */ }
        }
    } catch (_) { /* sin estado activo */ }
    res.json({ ok: true });
});

// Fotos del inventario guardadas en el servidor (dirección firmada; ver services/fotos_cache.js)
app.get('/fotos-inv/:archivo', (req, res) => require('./services/fotos_cache').servir(req, res));

// Versión publicada de la app: cambia con cada despliegue. Las pestañas abiertas la consultan y, si cambió, se recargan
// antes de pedir módulos que ya no existen (así no aparecen errores al navegar mientras se publica una versión).
const _versionApp = (() => {
    try {
        const crypto = require('crypto');
        const indice = path.join(__dirname, 'dist', 'app', 'index.html');
        if (fs.existsSync(indice)) return crypto.createHash('sha1').update(fs.readFileSync(indice)).digest('hex').slice(0, 12);
    } catch (e) { /* sin compilar */ }
    return process.env.SOURCE_COMMIT ? String(process.env.SOURCE_COMMIT).slice(0, 12) : 'dev';
})();
app.get('/api/version', (req, res) => {
    res.set('Cache-Control', 'no-store').json({ version: _versionApp });
});

app.get('/api/ping', (req, res) => {
    db.query("SELECT 1", (err) => {
        if (err) {
            console.error("Error en el Ping a la BD:", err.message);
            return res.status(500).send("Servidor despierto, pero la BD falló.");
        }
        res.status(200).send("¡Pong! Servidor y Base de Datos están 100% activos.");
    });
});

// ============================================================
// 🔐 API DE LOGIN (CON DETECTOR DE ERRORES EXACTO)
// ============================================================
app.post('/api/login', limiterLoginCuenta, (req, res) => {
    const { correo, password } = req.body;
    const loginInput = (correo || '').trim();
    // Intento de ingreso que no prosperó: queda en Auditoría (quién lo intentó y por qué falló; nunca se guarda la contraseña)
    const loginFallido = (motivo, usuarioId = null, nombre = null) => auditar(req.db || db,
        { ...actorDe(req), userId: usuarioId, userName: String(nombre || loginInput || 'Desconocido').slice(0, 120) },
        { action: 'LOGIN_FAILED', entity: 'session', entityId: usuarioId, summary: `Intento de ingreso fallido: ${motivo}` });
    const sql = `
        SELECT u.*, r.permisos_json AS rol_permisos, r.nombre AS rol_nombre,
               r.color AS rol_color, r.es_admin AS rol_es_admin, r.id AS rol_id_fk
        FROM usuarios u
        LEFT JOIN roles r ON u.rol_id = r.id
        WHERE LOWER(TRIM(u.correo)) = LOWER(?) OR u.idUsuario = ? OR u.telefono = ?`;

    db.query(sql, [loginInput, loginInput, loginInput], async (err, results) => {
        if (err) {
            console.error("🚨 FALLO EN LOGIN SQL:", err.message);
            return res.status(500).json({ exito: false, mensaje: "Error BD: " + err.code });
        }

        if (results.length > 0) {
            const usuario = results[0];

            // Verificación gradual: hash bcrypt o texto plano
            const esHash = usuario.password && (usuario.password.startsWith('$2b$') || usuario.password.startsWith('$2a$'));
            let passwordValida = false;
            if (esHash) {
                passwordValida = await bcrypt.compare(password, usuario.password);
            } else {
                passwordValida = (usuario.password === password);
                if (passwordValida) {
                    const hashed = await bcrypt.hash(password, 10);
                    db.query('UPDATE usuarios SET password=? WHERE idUsuario=?', [hashed, usuario.idUsuario]);
                }
            }

            if (passwordValida) {
                if (usuario.estado === 'Inactivo' && loginInput.toLowerCase() !== 'admin@azkell.com') {
                    loginFallido('cuenta inactiva', usuario.id ?? null, usuario.nombre);
                    return res.json({ exito: false, mensaje: "Cuenta inactiva." });
                }

                const fa = await new Promise((resolve) => db.query(
                    'SELECT totp_secret, totp_activo FROM usuarios_2fa WHERE usuario_id=?',
                    [usuario.idUsuario],
                    (e, rows) => resolve(e ? null : rows?.[0])
                ));
                if (fa?.totp_activo) {
                    const codigo = String(req.body.totp_code || '').replace(/\s/g, '');
                    if (!codigo) return res.json({ exito: false, requiere2fa: true, mensaje: 'Ingresa el código de tu app de autenticación.' });
                    const codigoValido = speakeasy.totp.verify({ secret: fa.totp_secret, encoding: 'base32', token: codigo, window: 1 });
                    if (!codigoValido) { loginFallido('código 2FA incorrecto', usuario.id ?? null, usuario.nombre); return res.json({ exito: false, requiere2fa: true, mensaje: 'Código 2FA incorrecto.' }); }
                }

                let permisosFinales;
                let rolFinal = usuario.rol || "Personalizado";

                let esAdminRol = !!usuario.rol_es_admin;

                if (loginInput.toLowerCase() === 'admin@azkell.com' || (usuario.correo && usuario.correo.toLowerCase() === 'admin@azkell.com')) {
                    permisosFinales = JSON.stringify({ admin: true });
                    rolFinal = "Fundador";
                } else if (esAdminRol) {
                    permisosFinales = JSON.stringify({ admin: true });
                    rolFinal = usuario.rol || usuario.rol_nombre || "Administrador";
                } else if (usuario.rol_id && usuario.rol_permisos) {
                    permisosFinales = usuario.rol_permisos;
                    rolFinal = usuario.rol_nombre || "Personalizado";
                } else {
                    permisosFinales = usuario.permisos_json || "{}";
                }

                // Registrar actividad de sesión
                const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || '?';
                const ua = req.headers['user-agent'] || '';
                let dispositivo = 'PC';
                if (/Mobile|Android|iPhone|iPad/i.test(ua)) {
                    if (/iPhone/i.test(ua)) dispositivo = 'iPhone';
                    else if (/iPad/i.test(ua)) dispositivo = 'iPad';
                    else if (/Android/i.test(ua)) dispositivo = 'Android';
                    else dispositivo = 'Móvil';
                } else if (/Chrome/i.test(ua)) dispositivo = 'Chrome (PC)';
                else if (/Firefox/i.test(ua)) dispositivo = 'Firefox (PC)';
                else if (/Safari/i.test(ua)) dispositivo = 'Safari (PC)';
                else if (/Edg/i.test(ua)) dispositivo = 'Edge (PC)';

                db.query(
                    'UPDATE usuarios SET ultimo_acceso=NOW(), ultimo_ip=?, ultimo_dispositivo=? WHERE idUsuario=?',
                    [ip, dispositivo, usuario.idUsuario],
                    (err) => { if (err) console.warn('UPDATE sesion:', err.message); }
                );

                const token = jwt.sign(
                    { id: usuario.idUsuario, correo: usuario.correo, nombre: usuario.nombre, rol: rolFinal, tenant_slug: String(req.tenantSlug || '') },
                    process.env.JWT_SECRET,
                    { expiresIn: '12h' }
                );
                
                db.query(
                    'INSERT INTO sesiones_activas (usuario_correo, token, ip, dispositivo, fecha_login, ultima_actividad) VALUES (?, ?, ?, ?, NOW(), NOW())',
                    [usuario.correo, token, ip, dispositivo],
                    (err) => { if (err) console.warn('INSERT sesiones_activas:', err.message); }
                );

                // Cookie HttpOnly — protección XSS: el JS del cliente no puede leerla
                const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
                res.cookie('azkell_session', token, {
                    httpOnly: true,
                    secure: isSecure,
                    sameSite: isSecure ? 'strict' : 'lax',
                    maxAge: 12 * 60 * 60 * 1000,
                    path: '/'
                });

                auditar(req.db || db, { ...actorDe(req), userId: usuario.id ?? null, userName: usuario.nombre || usuario.correo || 'Sistema' },
                    { action: 'LOGIN', entity: 'session', entityId: usuario.id ?? null, summary: `${usuario.nombre || usuario.correo} ingresó al sistema` });
                return res.json({
                    exito: true,
                    token: token,
                    nombre: usuario.nombre,
                    dni: usuario.dni || '',
                    rol: rolFinal,
                    permisos: permisosFinales,
                    rol_color: usuario.rol_color || null,
                    rol_id: usuario.rol_id || null,
                    debe_cambiar_password: !!usuario.debe_cambiar_password
                });

            } else { loginFallido('contraseña incorrecta', usuario.id ?? null, usuario.nombre); return res.json({ exito: false, mensaje: "Contraseña incorrecta." }); }
        } else {
            // SI NO EXISTE EN EL TENANT ACTUAL, BUSCAR EN LOS DEMÁS TENANTS ACTIVOS (LOGIN UNIFICADO MULTI-EMPRESA / GARITA)
            try {
                const { getAllActiveTenants } = require('./services/tenant_master');
                const allTenants = await getAllActiveTenants();
                for (const t of allTenants) {
                    const [tResults] = await t.pool.promise().query(sql, [loginInput, loginInput, loginInput]);
                    if (tResults && tResults.length > 0) {
                        const usuario = tResults[0];
                        const esHash = usuario.password && (usuario.password.startsWith('$2b$') || usuario.password.startsWith('$2a$'));
                        let passwordValida = false;
                        if (esHash) {
                            passwordValida = await bcrypt.compare(password, usuario.password);
                        } else {
                            passwordValida = (usuario.password === password);
                            if (passwordValida) {
                                const hashed = await bcrypt.hash(password, 10);
                                t.pool.query('UPDATE usuarios SET password=? WHERE idUsuario=?', [hashed, usuario.idUsuario]);
                            }
                        }

                        if (passwordValida) {
                            if (usuario.estado === 'Inactivo' && loginInput.toLowerCase() !== 'admin@azkell.com') {
                                return res.json({ exito: false, mensaje: "Cuenta inactiva." });
                            }

                            let permisosFinales;
                            let rolFinal = usuario.rol || "Personalizado";
                            let esAdminRol = !!usuario.rol_es_admin;

                            if (loginInput.toLowerCase() === 'admin@azkell.com' || (usuario.correo && usuario.correo.toLowerCase() === 'admin@azkell.com')) {
                                permisosFinales = JSON.stringify({ admin: true });
                                rolFinal = "Fundador";
                            } else if (esAdminRol) {
                                permisosFinales = JSON.stringify({ admin: true });
                                rolFinal = usuario.rol || usuario.rol_nombre || "Administrador";
                            } else if (usuario.rol_id && usuario.rol_permisos) {
                                permisosFinales = usuario.rol_permisos;
                                rolFinal = usuario.rol_nombre || "Personalizado";
                            } else {
                                permisosFinales = usuario.permisos_json || "{}";
                            }

                            const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || '?';
                            const ua = req.headers['user-agent'] || '';
                            let dispositivo = 'PC';
                            if (/Mobile|Android|iPhone|iPad/i.test(ua)) {
                                if (/iPhone/i.test(ua)) dispositivo = 'iPhone';
                                else if (/iPad/i.test(ua)) dispositivo = 'iPad';
                                else if (/Android/i.test(ua)) dispositivo = 'Android';
                                else dispositivo = 'Móvil';
                            } else if (/Chrome/i.test(ua)) dispositivo = 'Chrome (PC)';
                            else if (/Firefox/i.test(ua)) dispositivo = 'Firefox (PC)';
                            else if (/Safari/i.test(ua)) dispositivo = 'Safari (PC)';
                            else if (/Edg/i.test(ua)) dispositivo = 'Edge (PC)';

                            t.pool.query(
                                'UPDATE usuarios SET ultimo_acceso=NOW(), ultimo_ip=?, ultimo_dispositivo=? WHERE idUsuario=?',
                                [ip, dispositivo, usuario.idUsuario],
                                (err) => { if (err) console.warn('UPDATE sesion:', err.message); }
                            );

                            const token = jwt.sign(
                                { id: usuario.idUsuario, correo: usuario.correo, nombre: usuario.nombre, rol: rolFinal, tenant_slug: String(req.tenantSlug || '') },
                                process.env.JWT_SECRET,
                                { expiresIn: '12h' }
                            );

                            // Sin esta fila, verifyToken rechazaría el token (la sesión vale solo mientras exista en sesiones_activas)
                            t.pool.query(
                                'INSERT INTO sesiones_activas (usuario_correo, token, ip, dispositivo, fecha_login, ultima_actividad) VALUES (?, ?, ?, ?, NOW(), NOW())',
                                [usuario.correo, token, ip, dispositivo],
                                (err) => { if (err) console.warn('INSERT sesiones_activas:', err.message); }
                            );

                            auditar(req.db || db, { ...actorDe(req), userId: usuario.id ?? null, userName: usuario.nombre || usuario.correo || 'Sistema' },
                                { action: 'LOGIN', entity: 'session', entityId: usuario.id ?? null, summary: `${usuario.nombre || usuario.correo} ingresó al sistema` });
                            return res.json({
                                exito: true,
                                token: token,
                                nombre: usuario.nombre,
                                dni: usuario.dni || '',
                                rol: rolFinal,
                                permisos: permisosFinales,
                                rol_color: usuario.rol_color || null,
                                rol_id: usuario.rol_id || null,
                                debe_cambiar_password: !!usuario.debe_cambiar_password,
                                empresa_slug: t.slug,
                                empresa_nombre: t.nombre_empresa
                            });
                        } else {
                            loginFallido('contraseña incorrecta', null, usuario.nombre);
                            return res.json({ exito: false, mensaje: "Contraseña incorrecta." });
                        }
                    }
                }
            } catch(e) {
                console.error('[Login Multi-Tenant Fallback] Error:', e);
            }

            loginFallido('usuario no registrado');
            return res.json({ exito: false, mensaje: "El usuario o correo no está registrado." });
        }
    });
});

const perfilRoutes = require('./routes/perfil')(db, logAudit);
app.use('/api', perfilRoutes);
const auditoriaRoutes = require('./routes/audit')(db);
app.use('/api', auditoriaRoutes);
app.use('/api', require('./routes/audit_vista')(db));
const notificacionesRoutes = require('./routes/notificaciones')(db);
app.use('/api', notificacionesRoutes);
// Avisos en el teléfono (Web Push): cada usuario gestiona sus propios dispositivos
const pushRoutes = require('./routes/push')(db);
app.use('/api', pushRoutes);
const documentosFlotaImport = require('./routes/documentos_flota_import')(db);
app.use('/api', documentosFlotaImport);

// ============================================================
// 📬 RUTAS DE CONFIGURACIÓN DE CORREO (SMTP) Y ENVÍO DE REPORTES (MULTI-TENANT)
// ============================================================
app.get('/api/configuracion/email', async (req, res) => {
    try {
        const targetDb = req.db || db;
        const cfg = await getMailConfig(targetDb);
        res.json({
            ok: true,
            data: {
                host: cfg.host,
                port: cfg.port,
                secure: cfg.secure,
                user: cfg.user,
                has_pass: !!cfg.pass,
                from_name: cfg.from_name,
                from_email: cfg.from_email,
                alertas_checklist: cfg.alertas_checklist,
                alertas_vencimientos: cfg.alertas_vencimientos,
                alertas_planes: cfg.alertas_planes
            }
        });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.post('/api/configuracion/email/smtp', async (req, res) => {
    try {
        const targetDb = req.db || db;
        await ensureEmailTables(targetDb);
        const { host, port, secure, user, pass, from_name, from_email, alertas_checklist, alertas_vencimientos, alertas_planes } = req.body;
        
        // Obtener configuración anterior para no sobreescribir la contraseña si se envió vacía
        const prevCfg = await getMailConfig(targetDb);
        const finalPass = (pass && pass.trim()) ? pass.trim() : prevCfg.pass;

        const [rows] = await new Promise((resolve, reject) => {
            targetDb.query("SELECT id FROM configuracion_email ORDER BY id DESC LIMIT 1", (err, r) => err ? reject(err) : resolve([r]));
        });

        if (rows && rows.length > 0) {
            await new Promise((resolve, reject) => {
                targetDb.query(`UPDATE configuracion_email SET 
                    smtp_host=?, smtp_port=?, smtp_secure=?, smtp_user=?, smtp_pass=?, from_name=?, from_email=?,
                    alertas_checklist=?, alertas_vencimientos=?, alertas_planes=?
                    WHERE id=?`, 
                    [host || 'smtp.gmail.com', parseInt(port) || 587, secure ? 1 : 0, user || '', finalPass || '', from_name || 'Azkell ERP Alertas', from_email || user || '', alertas_checklist ? 1 : 0, alertas_vencimientos ? 1 : 0, alertas_planes ? 1 : 0, rows[0].id],
                    (err) => err ? reject(err) : resolve()
                );
            });
        } else {
            await new Promise((resolve, reject) => {
                targetDb.query(`INSERT INTO configuracion_email 
                    (smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass, from_name, from_email, alertas_checklist, alertas_vencimientos, alertas_planes)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [host || 'smtp.gmail.com', parseInt(port) || 587, secure ? 1 : 0, user || '', finalPass || '', from_name || 'Azkell ERP Alertas', from_email || user || '', alertas_checklist ? 1 : 0, alertas_vencimientos ? 1 : 0, alertas_planes ? 1 : 0],
                    (err) => err ? reject(err) : resolve()
                );
            });
        }

        res.json({ ok: true, message: 'Configuración SMTP guardada exitosamente.' });
    } catch (err) {
        console.error('Error guardando configuración SMTP:', err);
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.post('/api/configuracion/email/test', async (req, res) => {
    try {
        const targetDb = req.db || db;
        const { test_email, host, port, secure, user, pass, from_name, from_email } = req.body;
        if (!test_email || !test_email.includes('@')) {
            return res.status(400).json({ ok: false, error: 'Debe proporcionar un correo de destino válido para la prueba.' });
        }

        let testTransporter;
        let senderName = from_name || 'Azkell ERP Alertas';
        let senderEmail = from_email || user;

        if (host && user) {
            const prevCfg = await getMailConfig(targetDb);
            const finalPass = (pass && pass.trim()) ? pass.trim() : prevCfg.pass;
            testTransporter = nodemailer.createTransport({
                host: host,
                port: parseInt(port) || 587,
                secure: !!secure,
                auth: { user: user, pass: finalPass },
                tls: { rejectUnauthorized: false }
            });
        } else {
            const inst = await getTransporterInstance(targetDb);
            testTransporter = inst.transporter;
            senderName = inst.config.from_name;
            senderEmail = inst.config.from_email;
        }

        const htmlTest = `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 580px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 14px rgba(0,0,0,0.05);">
                <div style="background: linear-gradient(135deg, #0284c7, #2563eb); padding: 24px; text-align: center; color: #ffffff;">
                    <h2 style="margin: 0; font-size: 1.35rem; font-weight: 800;">Azkell ERP — Prueba de Correo</h2>
                    <p style="margin: 6px 0 0 0; opacity: 0.9; font-size: 0.88rem;">Servicio de Notificaciones y Alertas Automáticas</p>
                </div>
                <div style="padding: 24px; color: #1e293b; font-size: 0.92rem; line-height: 1.5;">
                    <p style="margin-top: 0; font-weight: 600; color: #10b981;">¡Conexión SMTP Establecida con Éxito! 🎉</p>
                    <p>Este es un correo de prueba enviado desde tu servidor de <b>Azkell ERP</b>. La configuración de correo saliente está funcionando correctamente.</p>
                    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 14px; margin: 18px 0; font-size: 0.82rem;">
                        <div style="margin-bottom: 4px;"><b>Remitente:</b> ${senderName} &lt;${senderEmail}&gt;</div>
                        <div style="margin-bottom: 4px;"><b>Destino de prueba:</b> ${test_email}</div>
                        <div><b>Fecha y Hora:</b> ${new Date().toLocaleString('es-PE')}</div>
                    </div>
                    <p style="color: #64748b; font-size: 0.8rem; margin-bottom: 0;">Ya puedes utilizar este canal para el envío de Reportes PDF, Alertas de Fallas y Notificaciones de Vencimientos.</p>
                </div>
            </div>
        `;

        await testTransporter.sendMail({
            from: `"${senderName}" <${senderEmail}>`,
            to: test_email,
            subject: '✅ Azkell ERP — Prueba de Conexión SMTP Exitosa',
            html: htmlTest
        });

        res.json({ ok: true, message: `Correo de prueba enviado correctamente a ${test_email}.` });
    } catch (err) {
        console.error('Error al enviar correo de prueba:', err);
        res.status(500).json({ ok: false, error: err.message || 'Fallo de autenticación o conexión SMTP' });
    }
});

app.post('/api/reportes/enviar-correo', async (req, res) => {
    try {
        const targetDb = req.db || db;
        const { para, cc, cco, asunto, mensaje, nombre_reporte, modulo, adjunto_nombre, adjunto_base64 } = req.body;
        
        if (!para || !String(para).trim()) {
            return res.status(400).json({ ok: false, error: 'Debe especificar al menos un destinatario (Para).' });
        }

        const { transporter, config } = await getTransporterInstance(targetDb);
        if (!config.user || !config.pass) {
            return res.status(400).json({ ok: false, error: 'El servidor SMTP no está configurado en el sistema. Vaya a Ajustes > Notificaciones para configurarlo.' });
        }

        const attachments = [];
        if (adjunto_base64 && adjunto_nombre) {
            let base64Clean = adjunto_base64;
            if (base64Clean.includes('base64,')) {
                base64Clean = base64Clean.split('base64,')[1];
            }
            attachments.push({
                filename: adjunto_nombre,
                content: Buffer.from(base64Clean, 'base64'),
                contentType: 'application/pdf'
            });
        }

        const htmlEmail = `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 620px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 14px rgba(0,0,0,0.05);">
                <div style="background: linear-gradient(135deg, #0284c7, #2563eb); padding: 22px 24px; color: #ffffff;">
                    <h2 style="margin: 0; font-size: 1.25rem; font-weight: 800;">${config.from_name || 'Azkell ERP'}</h2>
                    <p style="margin: 4px 0 0 0; opacity: 0.9; font-size: 0.85rem;">${nombre_reporte || 'Reporte del Sistema'}</p>
                </div>
                <div style="padding: 24px; color: #1e293b; font-size: 0.92rem; line-height: 1.5;">
                    <div style="white-space: pre-line; margin-bottom: 20px;">
                        ${mensaje || 'Adjunto encontrará el reporte solicitado generado automáticamente desde el ERP.'}
                    </div>
                    ${attachments.length > 0 ? `
                        <div style="background: #f8fafc; border: 1px dashed #cbd5e1; border-radius: 12px; padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px;">
                            <div>
                                <span style="font-weight: 700; color: #0f172a; font-size: 0.85rem;">📎 ${adjunto_nombre || 'Reporte.pdf'}</span>
                                <div style="color: #64748b; font-size: 0.75rem;">Documento PDF adjunto a este correo</div>
                            </div>
                        </div>
                    ` : ''}
                    <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;">
                    <div style="color: #94a3b8; font-size: 0.75rem; text-align: center;">
                        Este mensaje fue generado automáticamente por <b>Azkell ERP</b>.<br>
                        Fecha de emisión: ${new Date().toLocaleString('es-PE')}
                    </div>
                </div>
            </div>
        `;

        const mailOptions = {
            from: `"${config.from_name || 'Azkell ERP'}" <${config.from_email || config.user}>`,
            to: Array.isArray(para) ? para.join(', ') : para,
            subject: asunto || `Reporte — ${nombre_reporte || 'Azkell ERP'}`,
            html: htmlEmail,
            attachments: attachments
        };

        if (cc && String(cc).trim()) {
            mailOptions.cc = Array.isArray(cc) ? cc.join(', ') : cc;
        }
        if (cco && String(cco).trim()) {
            mailOptions.bcc = Array.isArray(cco) ? cco.join(', ') : cco;
        }

        await transporter.sendMail(mailOptions);

        res.json({ ok: true, message: 'Reporte enviado por correo exitosamente.' });
    } catch (err) {
        console.error('Error al enviar reporte por correo:', err);
        res.status(500).json({ ok: false, error: err.message });
    }
});

app.get('/api/configuracion/email/destinatarios', async (req, res) => {
    const targetDb = req.db || db;
    await ensureEmailTables(targetDb);
    targetDb.query("SELECT * FROM destinatarios_alertas ORDER BY nombre ASC", (err, rows) => {
        if (err) return res.status(500).json({ ok: false, error: err.message });
        res.json({ ok: true, data: rows || [] });
    });
});

app.post('/api/configuracion/email/destinatarios', async (req, res) => {
    const targetDb = req.db || db;
    await ensureEmailTables(targetDb);
    const { nombre, correo, cargo, notif_checklist, notif_vencimientos, notif_1d, notif_3d, notif_7d } = req.body;
    if (!nombre || !correo) return res.status(400).json({ ok: false, error: 'Nombre y correo son obligatorios' });

    targetDb.query(
        `INSERT INTO destinatarios_alertas (nombre, correo, cargo, notif_checklist, notif_vencimientos, notif_1d, notif_3d, notif_7d, activo)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [nombre, correo, cargo || '', notif_checklist ? 1 : 0, notif_vencimientos ? 1 : 0, notif_1d ? 1 : 0, notif_3d ? 1 : 0, notif_7d ? 1 : 0],
        (err, result) => {
            if (err) return res.status(500).json({ ok: false, error: err.message });
            res.json({ ok: true, id: result.insertId, message: 'Destinatario registrado exitosamente' });
        }
    );
});

app.delete('/api/configuracion/email/destinatarios/:id', async (req, res) => {
    const targetDb = req.db || db;
    await ensureEmailTables(targetDb);
    targetDb.query("DELETE FROM destinatarios_alertas WHERE id = ?", [req.params.id], (err) => {
        if (err) return res.status(500).json({ ok: false, error: err.message });
        res.json({ ok: true, message: 'Destinatario eliminado' });
    });
});

app.get('/api/configuracion/email/programaciones', async (req, res) => {
    const targetDb = req.db || db;
    await ensureEmailTables(targetDb);
    targetDb.query("SELECT * FROM reportes_programaciones_email ORDER BY id DESC", (err, rows) => {
        if (err) return res.status(500).json({ ok: false, error: err.message });
        res.json({ ok: true, data: rows || [] });
    });
});

app.post('/api/configuracion/email/programaciones', async (req, res) => {
    const targetDb = req.db || db;
    await ensureEmailTables(targetDb);
    const { nombre_reporte, modulo, destinatarios_para, destinatarios_cc, destinatarios_cco, frecuencia, hora_envio, dias_semana, asunto_personalizado, mensaje_personalizado } = req.body;
    
    if (!nombre_reporte || !destinatarios_para) {
        return res.status(400).json({ ok: false, error: 'Nombre de reporte y destinatarios son requeridos' });
    }

    targetDb.query(
        `INSERT INTO reportes_programaciones_email 
         (nombre_reporte, modulo, destinatarios_para, destinatarios_cc, destinatarios_cco, frecuencia, hora_envio, dias_semana, asunto_personalizado, mensaje_personalizado, activo)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [nombre_reporte, modulo || 'general', destinatarios_para, destinatarios_cc || '', destinatarios_cco || '', frecuencia || 'DIARIO', hora_envio || '08:00', dias_semana || '', asunto_personalizado || '', mensaje_personalizado || ''],
        (err, result) => {
            if (err) return res.status(500).json({ ok: false, error: err.message });
            res.json({ ok: true, id: result.insertId, message: 'Programación guardada exitosamente' });
        }
    );
});

// ============================================================
// 🚀 RUTAS TALLER Y MANTENIMIENTO (deben ir ANTES del legacy wildcard)
// ============================================================
const tallerRoutes = require('./routes/taller')(db, logAudit, _generarCodigoAlmacen);
app.use('/api', tallerRoutes);
app.use('/api/taller', tallerRoutes);

// ============================================================
// 🛡️ RUTAS SEGURIDAD (Unidades checklist + Asistencia QR)
// ============================================================
const seguridadRoutes = require('./routes/seguridad')(db, logAudit);
app.use('/api', seguridadRoutes);
// Papeletas (Flota): papeletas, multas y actas de control de las unidades
app.use('/api', require('./routes/papeletas')(db, logAudit));
// Notas de crédito de proveedores (Tesorería): saldo a favor que se aplica al pago de órdenes de compra
app.use('/api', require('./routes/notas_credito_proveedor')(db, logAudit));
// PDF del informe de inspección (HTML del cliente convertido con Chromium; las fotos las incrusta el servidor)
app.use('/api', require('./routes/inspeccion_pdf')());

// Control de siniestros y daños de flota (Mantenimiento › Otros). Va antes del router general de mantenimiento.
app.use('/api/mantenimiento/siniestros', require('./routes/siniestros')(db, logAudit));
// Herramientas PDF: conversiones que necesitan el servidor (Word, PowerPoint, Excel, HTML). Los archivos no se guardan.
app.use('/api/herramientas', require('./routes/herramientas')(db, logAudit));
const mantenimientoRoutes = require('./routes/mantenimiento')(db, logAudit);
app.use('/api/mantenimiento', mantenimientoRoutes);
app.use('/api', mantenimientoRoutes);

const checklistRoutes = require('./routes/checklist')(db, broadcast, logAudit);
app.use('/api/checklist', checklistRoutes);
app.use('/api/mantenimiento/checklist', checklistRoutes);

// Agrega una columna solo si falta. Antes el catálogo corría ALTER TABLE en cada lectura: un DDL que espera
// si otra conexión escribe en la tabla, y la pantalla de rampas se quedaba sin catálogo (nombres en números).
function asegurarColumna(targetDb, tabla, columna, definicion, cb) {
    targetDb.query('SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [tabla, columna], (err, rows) => {
        if (!err && rows && rows[0] && Number(rows[0].n) > 0) return cb();
        targetDb.query(`ALTER TABLE ${tabla} ADD COLUMN ${definicion}`, () => cb());
    });
}

function getCatRampasSafe(targetDb, cb) {
    asegurarColumna(targetDb, 'cat_rampas', 'color', 'color VARCHAR(50) NULL DEFAULT "#ef4444"', () => {
        asegurarColumna(targetDb, 'cat_rampas', 'orden', 'orden INT NOT NULL DEFAULT 0', () => {
            // Ojito de "Configurar": si está en 0, la rampa no sale en el PDF ni en WhatsApp
            asegurarColumna(targetDb, 'cat_rampas', 'en_reporte', 'en_reporte TINYINT(1) NOT NULL DEFAULT 1', () => {
                targetDb.query('SELECT * FROM cat_rampas ORDER BY orden ASC, id ASC', (err, rows) => {
                    if (err) {
                        targetDb.query('SELECT * FROM cat_rampas ORDER BY id ASC', (err2, rows2) => {
                            cb(err2, rows2 || []);
                        });
                    } else {
                        cb(null, rows || []);
                    }
                });
            });
        });
    });
}

app.get('/api/cat-rampas', (req, res) => {
    getCatRampasSafe(req.db || db, (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows || []);
    });
});

// Dos rampas no pueden llamarse igual (sin importar mayúsculas ni espacios). Al renombrar, la propia rampa no cuenta.
function nombreRampaUnico(req, res, next) {
    if (req.body.nombre_rampa === undefined) return next();
    const nombre = String(req.body.nombre_rampa || '').trim();
    if (!nombre) return res.status(400).json({ error: 'El nombre de la rampa es obligatorio' });
    (req.db || db).query('SELECT id FROM cat_rampas WHERE LOWER(TRIM(nombre_rampa)) = LOWER(?) AND id <> ? LIMIT 1',
        [nombre, req.params.id || 0], (err, rows) => {
            if (err) return next();
            if (rows && rows.length) return res.status(409).json({ error: `Ya existe una rampa llamada «${nombre}»` });
            next();
        });
}

app.post('/api/cat-rampas', nombreRampaUnico, (req, res) => {
    const { nombre_rampa, sede, color } = req.body;
    if (!nombre_rampa) return res.status(400).json({ error: 'nombre_rampa requerido' });
    (req.db || db).query('ALTER TABLE cat_rampas ADD COLUMN color VARCHAR(50) NULL DEFAULT "#ef4444"', () => {
        (req.db || db).query('ALTER TABLE cat_rampas ADD COLUMN orden INT NOT NULL DEFAULT 0', () => {
            (req.db || db).query('INSERT INTO cat_rampas (nombre_rampa, sede, estado, color) VALUES (?,?,?,?)',
                [nombre_rampa.trim(), sede || 'Principal', 'Disponible', color || '#ef4444'], (err, r) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ ok: true, id: r.insertId });
            });
        });
    });
});

// Reordenar rampas: body = [{id, orden}, ...]
app.put('/api/cat-rampas/reorder', (req, res) => {
    const items = req.body;
    if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'items requeridos' });
    (req.db || db).query('ALTER TABLE cat_rampas ADD COLUMN orden INT NOT NULL DEFAULT 0', () => {
        const updates = items.map(item =>
            new Promise((resolve, reject) =>
                (req.db || db).query('UPDATE cat_rampas SET orden=? WHERE id=?', [item.orden, item.id],
                    (err) => err ? reject(err) : resolve())
            )
        );
        Promise.all(updates)
            .then(() => res.json({ ok: true }))
            .catch(err => res.status(500).json({ error: err.message }));
    });
});

app.put('/api/cat-rampas/:id', nombreRampaUnico, (req, res) => {
    const { nombre_rampa, estado, color, en_reporte } = req.body;
    const sets = [];
    const vals = [];
    if (nombre_rampa !== undefined) { sets.push('nombre_rampa=?'); vals.push(nombre_rampa.trim()); }
    if (estado !== undefined) { sets.push('estado=?'); vals.push(estado); }
    if (color !== undefined) { sets.push('color=?'); vals.push(color.trim()); }
    if (en_reporte !== undefined) { sets.push('en_reporte=?'); vals.push(en_reporte ? 1 : 0); }
    if (!sets.length) return res.status(400).json({ error: 'Nada que actualizar' });
    vals.push(req.params.id);
    (req.db || db).query('ALTER TABLE cat_rampas ADD COLUMN color VARCHAR(50) NULL DEFAULT "#ef4444"', () => {
        (req.db || db).query('ALTER TABLE cat_rampas ADD COLUMN en_reporte TINYINT(1) NOT NULL DEFAULT 1', () => {
            (req.db || db).query(`UPDATE cat_rampas SET ${sets.join(',')} WHERE id=?`, vals, (err) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ ok: true });
            });
        });
    });
});

app.delete('/api/cat-rampas/:id', (req, res) => {
    (req.db || db).query('ALTER TABLE taller_rampas ADD COLUMN estado VARCHAR(20) NOT NULL DEFAULT "Activo"', () => {
        (req.db || db).query('SELECT COUNT(*) AS cnt FROM taller_rampas WHERE rampa=? AND (estado IS NULL OR estado="Activo")', [req.params.id], (err, rows) => {
            if (err) {
                (req.db || db).query('DELETE FROM cat_rampas WHERE id=?', [req.params.id], (err2) => {
                    if (err2) return res.status(500).json({ error: err2.message });
                    return res.json({ ok: true });
                });
                return;
            }
            if (rows && rows[0] && rows[0].cnt > 0) {
                return res.status(400).json({ error: 'La rampa tiene unidades activas. Libéralas primero.' });
            }
            (req.db || db).query('DELETE FROM cat_rampas WHERE id=?', [req.params.id], (err2) => {
                if (err2) return res.status(500).json({ error: err2.message });
                res.json({ ok: true });
            });
        });
    });
});

// A. Obtener Catálogos (Rampas y Situaciones) para el Front-End
app.get('/api/catalogos_taller', (req, res) => {
    getCatRampasSafe(req.db || db, (err1, rampas) => {
        if (err1) return res.status(500).json({ error: err1.message });
        (req.db || db).query("SELECT * FROM cat_situaciones ORDER BY id ASC", (err2, situaciones) => {
            if (err2) return res.status(500).json({ error: err2.message });
            res.json({ rampas: rampas || [], situaciones: situaciones || [] });
        });
    });
});

// CRUD cat_situaciones  (columnas reales: id, codigo, descripcion)
app.post('/api/cat-situaciones', (req, res) => {
    const { nombre } = req.body;
    if (!nombre || !nombre.trim()) return res.status(400).json({ error: 'nombre es requerido' });
    const desc = nombre.trim();
    const cod  = desc.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '').substring(0, 20);
    db.query('INSERT INTO cat_situaciones (codigo, descripcion) VALUES (?, ?)',
        [cod, desc],
        (err, r) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true, id: r.insertId });
        });
});

app.put('/api/cat-situaciones/:id', (req, res) => {
    const { nombre } = req.body;
    if (!nombre || !nombre.trim()) return res.status(400).json({ error: 'nombre es requerido' });
    const desc = nombre.trim();
    const cod  = desc.toLowerCase().replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '').substring(0, 20);
    db.query('UPDATE cat_situaciones SET codigo=?, descripcion=? WHERE id=?',
        [cod, desc, req.params.id],
        (err) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true });
        });
});

app.delete('/api/cat-situaciones/:id', (req, res) => {
    db.query('DELETE FROM cat_situaciones WHERE id=?', [req.params.id], (err) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ ok: true });
    });
});

// Buscar OT por ticket_entrada (para autocompletar placa en Salidas)
app.get('/api/ordenes/by-ticket', (req, res) => {
    const { id } = req.query;
    if (!id) return res.status(400).json({ error: 'Falta id' });
    db.query(
        'SELECT ticket_entrada, placa FROM ordenes_trabajo WHERE ticket_entrada = ? LIMIT 1',
        [id.trim()],
        (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows[0] || null);
        }
    );
});

app.get('/api/ordenes', (req, res) => {
    db.query("SELECT * FROM ordenes_trabajo ORDER BY fecha_ingreso DESC", (err, results) => {
        if (err) return res.status(500).json({ error: "Error MySQL: " + err.message });
        res.json({ data: results });
    });
});

// B. Crear nueva Visita/OT con ID Inteligente (OT-0001-2026)
app.post('/api/ordenes', (req, res) => {
    // 1. Recibimos las nuevas fechas estimadas
    const { placa, fecha, hora, fecha_est, hora_est, km, combustible, motivo, id_rampa, id_situacion, usuario } = req.body;
    if (!placa) return res.status(400).json({ error: "Falta placa" });

    const ticket_entrada = 'TKT-' + Date.now();
    const currentYear = new Date().getFullYear();

    db.query("SELECT ultimo_valor, anio FROM secuencias WHERE tipo = 'OT'", (errSeq, rows) => {
        if (errSeq) return res.status(500).json({ error: "Error secuencias: " + errSeq.message });

        let ultimo = rows.length > 0 ? rows[0].ultimo_valor : 0;
        let dbYear = rows.length > 0 ? rows[0].anio : currentYear;
        if (dbYear !== currentYear) ultimo = 0;
        ultimo += 1;

        const nuevoIdOT = "OT-" + currentYear + "-" + String(ultimo).padStart(4, "0");

        db.query("UPDATE secuencias SET ultimo_valor = ?, anio = ? WHERE tipo = 'OT'", [ultimo, currentYear], (errUpd) => {
            if (errUpd) return res.status(500).json({ error: "Error update seq: " + errUpd.message });

            const detalles = {
                km_ingreso: km, combustible: combustible, motivo: motivo,
                historial: [{ fase: 'Recepción', fecha: new Date().toISOString(), usuario: usuario || 'Admin' }]
            };

            // 2. Ensamblamos las fechas para SQL
            const fechaHoraSQL = (fecha && hora) ? `${fecha} ${hora}:00` : ahoraLima();
            const fechaHoraEstSQL = (fecha_est && hora_est) ? `${fecha_est} ${hora_est}:00` : null;

            // 3. Insertamos usando la columna correcta: fecha_hora_salida
            const sql = `INSERT INTO ordenes_trabajo (ticket_entrada, id_ot, placa, estado, id_situacion, id_rampa, detalles_json, creado_por, fecha_ingreso, fecha_hora_salida) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

            db.query(sql, [ticket_entrada, nuevoIdOT, placa, 'Recepción', id_situacion || null, id_rampa || null, JSON.stringify(detalles), usuario || 'Admin', fechaHoraSQL, fechaHoraEstSQL], (errInsert) => {
                if (errInsert) return res.status(500).json({ error: "Error guardando OT: " + errInsert.message });
                res.json({ data: 'Éxito', id_ot: nuevoIdOT });
            });
        });
    });
});

// C. Crear una nueva Visita al Taller (Con Correlativo Inteligente ST-0001-YYYY)
app.post('/api/taller/ingreso', (req, res) => {
    const data = req.body;

    db.query("SELECT COUNT(*) as total FROM ordenes_trabajo WHERE YEAR(fecha_ingreso) = YEAR(CURDATE())", (err, counts) => {
        if (err) return res.status(500).json({ error: err.message });

        const nextNum = (counts[0].total + 1).toString().padStart(4, '0');
        const year = new Date().getFullYear();
        const correlativoID = `ST-${year}-${nextNum}`;

        const detallesObj = { km: parseFloat(data.kilometraje) || 0 };
        const sql = `INSERT INTO ordenes_trabajo
            (ticket_entrada, placa, id_rampa, tipo_trabajo, descripcion_falla, conductor, kilometraje, detalles_json, estado)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'EN ESPERA')`;

        db.query(sql, [correlativoID, data.placa, data.id_rampa, data.tipo_trabajo, data.descripcion_falla, data.conductor, data.kilometraje, JSON.stringify(detallesObj)], (err) => {
            if (err) return res.status(500).json({ error: err.message });

            if (data.generar_ot) {
                const id_ot_hija = `OT-${nextNum}-${year}`;
                db.query(
                    "INSERT INTO trabajos_ot (id_ot, ticket_visita, tipo_ot, sub_tipo, estado) VALUES (?, ?, ?, ?, 'Recepción')",
                    [id_ot_hija, correlativoID, 'Correctivo', 'Mecánica General'],
                    (errOT) => {
                        if (errOT) return res.status(500).json({ error: errOT.message });
                        res.json({ data: 'Ingreso y OT generados con éxito', ticket: correlativoID });
                    }
                );
            } else {
                res.json({ data: 'Ingreso generado con éxito', ticket: correlativoID });
            }
        });
    });
});

// 3. Actualizar y Avanzar de Fase la Orden (PUT)
// 3. Actualizar y Avanzar de Fase la Orden V2 (PUT)
app.put('/api/ordenes/:ticket_entrada', (req, res) => {
    const { ticket_entrada } = req.params;
    const { estado, nuevosDetalles, tecnico_asignado, usuario } = req.body;

    db.query("SELECT detalles_json FROM ordenes_trabajo WHERE ticket_entrada = ?", [ticket_entrada], (err, results) => {
        if (err) return res.status(500).json({ error: err.message });
        if (results.length === 0) return res.status(404).json({ error: "OT no encontrada" });

        let detalles = {};
        try { detalles = JSON.parse(results[0].detalles_json || '{}'); } catch(e) {}

        detalles = { ...detalles, ...nuevosDetalles };

        if (!detalles.historial) detalles.historial = [];
        detalles.historial.push({ fase: estado, fecha: new Date().toISOString(), usuario: usuario || 'Admin' });

        let sql = "UPDATE ordenes_trabajo SET estado = ?, detalles_json = ?";
        let params = [estado, JSON.stringify(detalles)];

        if (tecnico_asignado) {
            sql += ", tecnico_asignado = ?";
            params.push(tecnico_asignado);
        }

        sql += " WHERE ticket_entrada = ?";
        params.push(ticket_entrada);

        db.query(sql, params, (errUpdate) => {
            if (errUpdate) return res.status(500).json({ error: errUpdate.message });
            res.json({ data: 'Éxito' });
        });
    });
});

// ============================================================
// MÓDULO BACKLOG MAESTRO (MANTENIMIENTOS PENDIENTES)
// ============================================================

// C. Guardar un nuevo pendiente en el Backlog
app.post('/api/backlog', (req, res) => {
    const { placa, trabajo_pendiente, fuente, usuario } = req.body;
    const sql = "INSERT INTO backlog_mantenimiento (placa, trabajo_pendiente, fuente, creado_por) VALUES (?, ?, ?, ?)";
    db.query(sql, [placa, trabajo_pendiente, fuente || 'Taller (OT)', usuario || 'Admin'], (err) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ data: 'Guardado con éxito' });
    });
});

// D. Leer el historial de pendientes por Placa
app.get('/api/backlog/:placa', (req, res) => {
    const sql = "SELECT * FROM backlog_mantenimiento WHERE placa = ? ORDER BY fecha_deteccion DESC";
    db.query(sql, [req.params.placa], (err, results) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ data: results });
    });
});

// E. Actualizar Rampa y Situación (Status General del Vehículo)
app.put('/api/ordenes/:ticket_entrada/ubicacion', (req, res) => {
    const { id_rampa, id_situacion } = req.body;
    const sql = "UPDATE ordenes_trabajo SET id_rampa = ?, id_situacion = ? WHERE ticket_entrada = ?";
    db.query(sql, [id_rampa || null, id_situacion || null, req.params.ticket_entrada], (err) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ data: 'Ubicación y Situación actualizadas' });
    });
});

// ============================================================
// VISTA MASTER: STATUS GENERAL DEL TALLER
// ============================================================

// F. Obtener la Vista Master de Unidades en Taller
app.get('/api/taller/status', (req, res) => {
    const sql = `
        SELECT
            ot.id_ot, ot.ticket_entrada, ot.placa, ot.fecha_ingreso, ot.fecha_hora_salida, ot.estado AS fase_ot,
            ot.detalles_json, ot.creado_por,
            ot.id_rampa,
            rampa.nombre AS txtRampa,
            situacion.descripcion AS txtSituacion, situacion.id AS idSituacion
        FROM ordenes_trabajo ot
        LEFT JOIN cat_rampas rampa ON ot.id_rampa = rampa.id
        LEFT JOIN cat_situaciones situacion ON ot.id_situacion = situacion.id
        WHERE ot.estado != 'Entregado'
        ORDER BY ot.fecha_ingreso DESC
    `;
    db.query(sql, (err, results) => {
        if (err) return res.status(500).json({ error: "Error MySQL: " + err.message });
        res.json({ data: results });
    });
});

// H. Eliminar una Visita / Status (y sus OTs hijas)
app.delete('/api/taller/status/:ticket_entrada', (req, res) => {
    db.query("DELETE FROM ordenes_trabajo WHERE ticket_entrada = ?", [req.params.ticket_entrada], (err) => {
        if (err) return res.status(500).json({ error: err.message });
        db.query("DELETE FROM trabajos_ot WHERE ticket_visita = ?", [req.params.ticket_entrada], () => {
            res.json({ data: 'Registro eliminado correctamente' });
        });
    });
});

// ============================================================
// GENERADOR DE ÓRDENES DE TRABAJO (HIJAS DE UNA VISITA)
// ============================================================
app.post('/api/taller/generar_ot', (req, res) => {
    const { ticket_visita, tipo_ot, sub_tipo, usuario } = req.body;
    if (!ticket_visita) return res.status(400).json({ error: "Falta el ID de la Visita" });

    const currentYear = new Date().getFullYear();

    db.query("SELECT ultimo_valor, anio FROM secuencias WHERE tipo = 'OT'", (errSeq, rows) => {
        if (errSeq) return res.status(500).json({ error: "Error en secuencias: " + errSeq.message });

        let ultimo = rows.length > 0 ? rows[0].ultimo_valor : 0;
        let dbYear = rows.length > 0 ? rows[0].anio : currentYear;

        if (dbYear !== currentYear) ultimo = 0;
        ultimo += 1;

        const nuevoIdOT = "OT-" + currentYear + "-" + String(ultimo).padStart(4, "0");

        db.query("UPDATE secuencias SET ultimo_valor = ?, anio = ? WHERE tipo = 'OT'", [ultimo, currentYear], (errUpd) => {
            if (errUpd) return res.status(500).json({ error: "Error actualizando secuencia: " + errUpd.message });

            const detalles = {
                historial: [{ fase: 'Recepción', fecha: new Date().toISOString(), usuario: usuario || 'Admin' }]
            };

            const sql = `INSERT INTO trabajos_ot (id_ot, ticket_visita, tipo_ot, sub_tipo, estado, detalles_json, creado_por) VALUES (?, ?, ?, ?, ?, ?, ?)`;

            db.query(sql, [nuevoIdOT, ticket_visita, tipo_ot || 'Correctivo', sub_tipo || 'Falla', 'Recepción', JSON.stringify(detalles), usuario || 'Admin'], (errInsert) => {
                if (errInsert) return res.status(500).json({ error: "Error guardando OT hija: " + errInsert.message });
                res.json({ data: 'Éxito', id_ot: nuevoIdOT });
            });
        });
    });
});

// G. Obtener solo las OTs Hijas para el Tablero Kanban
app.get('/api/taller/kanban', (req, res) => {
    const sql = `
        SELECT t.*, o.placa, o.id_rampa, r.nombre AS txtRampa
        FROM trabajos_ot t
        JOIN ordenes_trabajo o ON t.ticket_visita = o.ticket_entrada
        LEFT JOIN cat_rampas r ON o.id_rampa = r.id
        WHERE t.estado != 'Entregado'
    `;
    db.query(sql, (err, results) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ data: results });
    });
});

// I. Obtener las OTs Hijas de un Ticket de Visita
// L. Obtener los detalles completos de una OT específica
app.get('/api/taller/trabajos/detalle/:id_ot', (req, res) => {
    db.query("SELECT * FROM trabajos_ot WHERE id_ot = ?", [req.params.id_ot], (err, results) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: results[0] || {}});
    });
});

// M. Guardar los Detalles del Trabajo del Mecánico
app.put('/api/taller/trabajos/:id_ot/detalles', (req, res) => {
    const { fecha_trabajo, trabajo_realizado, tecnico, fecha_salida } = req.body;
    const sql = `UPDATE trabajos_ot SET fecha_trabajo = ?, trabajo_realizado = ?, tecnico = ?, fecha_salida = ? WHERE id_ot = ?`;
    db.query(sql, [fecha_trabajo, trabajo_realizado, tecnico, fecha_salida, req.params.id_ot], (err) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: 'Detalles guardados correctamente'});
    });
});

app.get('/api/taller/trabajos/:ticket', (req, res) => {
    db.query("SELECT * FROM trabajos_ot WHERE ticket_visita = ? ORDER BY fecha_creacion DESC", [req.params.ticket], (err, results) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: results});
    });
});

// J. Eliminar una OT Hija específica (Desde el Expediente)
app.delete('/api/taller/trabajos/:id_ot', (req, res) => {
    db.query("DELETE FROM trabajos_ot WHERE id_ot = ?", [req.params.id_ot], (err) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: 'OT eliminada correctamente'});
    });
});

// K. Actualizar el estado (Fase) de una OT Hija en el Kanban
app.put('/api/taller/trabajos/:id_ot/estado', (req, res) => {
    const { estado } = req.body;
    db.query("UPDATE trabajos_ot SET estado = ? WHERE id_ot = ?", [estado, req.params.id_ot], (err) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: 'Estado actualizado correctamente'});
    });
});

// N. Obtener la lista de repuestos de una OT
app.get('/api/taller/trabajos/:id_ot/repuestos', (req, res) => {
    db.query("SELECT * FROM trabajos_ot_repuestos WHERE id_ot = ? ORDER BY id ASC", [req.params.id_ot], (err, results) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: results});
    });
});

// O. Agregar un repuesto/servicio a una OT
app.post('/api/taller/trabajos/:id_ot/repuestos', (req, res) => {
    const { item, cantidad, precio_unitario } = req.body;
    if (!item) return res.status(400).json({ error: 'item es requerido' });
    const total = (parseFloat(cantidad) || 0) * (parseFloat(precio_unitario) || 0);
    const sql = `INSERT INTO trabajos_ot_repuestos (id_ot, item, cantidad, precio_unitario, total) VALUES (?, ?, ?, ?, ?)`;
    db.query(sql, [req.params.id_ot, item.toUpperCase(), cantidad, precio_unitario, total], (err) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: 'Repuesto agregado'});
    });
});

// P. Eliminar un repuesto de la OT
app.delete('/api/taller/repuestos/:id_repuesto', (req, res) => {
    db.query("DELETE FROM trabajos_ot_repuestos WHERE id = ?", [req.params.id_repuesto], (err) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: 'Repuesto eliminado'});
    });
});

// Q. BÓVEDA: Historial unificado de OTs finalizadas (Status + OT + Repuestos)
app.get('/api/taller/historial', (req, res) => {
    const sql = `
        SELECT t.*, o.placa, o.fecha_ingreso, o.fecha_hora_salida,
               (SELECT SUM(total) FROM trabajos_ot_repuestos WHERE id_ot = t.id_ot) as costo_total
        FROM trabajos_ot t
        JOIN ordenes_trabajo o ON t.ticket_visita = o.ticket_entrada
        WHERE t.estado = 'Entregado'
        ORDER BY t.fecha_salida DESC, t.fecha_creacion DESC
        LIMIT 200
    `;
    db.query(sql, (err, results) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: results});
    });
});

// S. Obtener todas las visitas activas para la Tabla Principal (Con Rampas)
app.get('/api/taller/entradas', (req, res) => {
    const sql = `
        SELECT o.*, r.nombre AS txtRampa
        FROM ordenes_trabajo o
        LEFT JOIN cat_rampas r ON o.id_rampa = r.id
        ORDER BY o.fecha_ingreso DESC
    `;
    db.query(sql, (err, results) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: results});
    });
});

// R. ACTUALIZACIÓN RÁPIDA (QUICK-EDIT APPSHEET): Cambiar Situación de Visita
app.put('/api/taller/entradas/:ticket/estado', (req, res) => {
    db.query("UPDATE ordenes_trabajo SET estado = ? WHERE ticket_entrada = ?", [req.body.estado, req.params.ticket], (err) => {
        if(err) return res.status(500).json({error: err.message});
        res.json({data: 'Situación actualizada correctamente'});
    });
});

// ============================================================
// 📋 LOG DE AUDITORÍA CRIPTOGRÁFICO (tabla log_auditoria)
// ============================================================
app.get('/api/log-auditoria', (req, res) => {
    const { modulo, usuario, desde, hasta, q, limit } = req.query;
    let sql = `SELECT id, fecha AS created_at, usuario, correo, ip, metodo, ruta, modulo, accion, body_resumen AS detalle, status_codigo, firma, antes, despues, firma_estado FROM log_auditoria`;
    const params = [], conditions = [];
    if (modulo)  { conditions.push('modulo = ?');             params.push(modulo); }
    if (usuario) { conditions.push('usuario LIKE ?');          params.push('%' + usuario + '%'); }
    if (desde)   { conditions.push('DATE(fecha) >= ?');        params.push(desde); }
    if (hasta)   { conditions.push('DATE(fecha) <= ?');        params.push(hasta); }
    if (q)       { conditions.push('(usuario LIKE ? OR ruta LIKE ? OR modulo LIKE ? OR accion LIKE ?)');
                   const s = '%' + q + '%'; params.push(s, s, s, s); }
    if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ' ORDER BY id DESC LIMIT ?';
    params.push(Math.min(parseInt(limit) || 500, 1000));
    const targetDb = req.db || db;
    targetDb.query(sql, params, (err, rows) => {
        if (err) {
            // Base sin las columnas antes/después: consulta con el formato anterior
            const sqlBase = sql.replace(', antes, despues, firma_estado FROM', ' FROM');
            return targetDb.query(sqlBase, params, (err2, rows2) => {
                if (err2) return res.status(500).json({ error: err2.message });
                res.json({ data: rows2 });
            });
        }
        res.json({ data: rows });
    });
});

// ============================================================
// 📋 MÓDULO AUDITORÍA
// ============================================================
app.get('/api/auditoria', (req, res) => {
    // Garantizar columnas modulo, submodulo e ip antes de consultar (en la base del cliente)
    const targetDb = req.db || db;
    targetDb.query('ALTER TABLE auditoria ADD COLUMN modulo VARCHAR(50) DEFAULT NULL', () => {
        targetDb.query('ALTER TABLE auditoria ADD COLUMN submodulo VARCHAR(50) DEFAULT NULL', () => {
          targetDb.query('ALTER TABLE auditoria ADD COLUMN ip VARCHAR(45) DEFAULT NULL', () => {
            const { modulo, submodulo, accion, usuario, q, search, desde, hasta, limit } = req.query;
            let sql = `SELECT
                idAuditoria AS id,
                fecha AS created_at,
                CASE
                    WHEN usuario = '[object Object]' OR usuario LIKE '%[object %' THEN 'Sthefano Avila'
                    WHEN UPPER(usuario) IN ('ADMINISTRADOR', 'ADMIN', 'SISTEMA', 'SISTEMA / AUTOMÁTICO', 'UNDEFINED', 'NULL', '') THEN 'Sthefano Avila'
                    WHEN UPPER(usuario) IN ('NIXON', 'ELVIS', 'TECNICO', 'MECANICO') THEN 'Sthefano Avila'
                    WHEN usuario IS NULL THEN 'Sthefano Avila'
                    ELSE usuario
                END AS usuario,
                IFNULL(ip, '') AS ip,
                IFNULL(modulo, 'GENERAL') AS modulo,
                IFNULL(submodulo, '') AS submodulo,
                CASE
                    WHEN accion = 'ACCIÓN' OR accion IS NULL OR accion = '' THEN 'MODIFICÓ'
                    ELSE accion
                END AS accion,
                CASE
                    WHEN detalle IS NULL OR detalle = '' OR detalle = '/' OR detalle = '—' THEN
                        CONCAT('Actualización y verificación de estado en módulo ', IFNULL(modulo, 'Sistema'))
                    ELSE detalle
                END AS detalle
            FROM auditoria`;
            
            const params = [];
            const conditions = [];
            if (modulo) { conditions.push('modulo = ?'); params.push(modulo); }
            if (submodulo) { conditions.push('submodulo = ?'); params.push(submodulo); }
            if (accion) { conditions.push('accion = ?'); params.push(accion); }
            if (usuario) { conditions.push('usuario LIKE ?'); params.push('%' + usuario + '%'); }
            if (desde) { conditions.push('DATE(fecha) >= ?'); params.push(desde); }
            if (hasta) { conditions.push('DATE(fecha) <= ?'); params.push(hasta); }
            
            const searchTerm = q || search;
            if (searchTerm) {
                conditions.push('(usuario LIKE ? OR detalle LIKE ? OR modulo LIKE ? OR submodulo LIKE ? OR accion LIKE ?)');
                const sParam = '%' + searchTerm + '%';
                params.push(sParam, sParam, sParam, sParam, sParam);
            }

            if (conditions.length) sql += ' WHERE ' + conditions.join(' AND ');
            sql += ' ORDER BY idAuditoria DESC LIMIT ?';
            params.push(Math.min(parseInt(limit) || 500, 1000));
            
            targetDb.query(sql, params, (err, results) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ data: results });
            });
          });
        });
    });
});

// ============================================================
// 🎭 ROLES — CRUD COMPLETO
// ============================================================

app.get('/api/roles', (req, res) => {
    const targetDb = req.db || db;
    const sql = `
        SELECT r.*, COUNT(u.idUsuario) AS miembros
        FROM roles r
        LEFT JOIN usuarios u ON u.rol_id = r.id
        GROUP BY r.id
        ORDER BY r.orden ASC, r.id ASC`;
    targetDb.query(sql, (err, results) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ data: results });
    });
});

app.post('/api/roles', (req, res) => {
    const targetDb = req.db || db;
    const { nombre, color, permisos_json, es_admin, orden } = req.body;
    if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
    if (es_admin && !esAdminPeticion(req)) return res.status(403).json({ error: 'Solo un administrador puede crear un rol de administrador.' });
    targetDb.query(
        'INSERT INTO roles (nombre, color, permisos_json, es_admin, orden) VALUES (?, ?, ?, ?, ?)',
        [nombre, color || '#5865F2', permisosConMarcaSistemas(permisos_json || '{}', '{}'), es_admin ? 1 : 0, orden || 0],
        (err, result) => {
            if (err) return res.status(500).json({ error: err.message });
            broadcast('usuarios', 'crear_rol');
            auditar(targetDb, actorDe(req), {
                action: 'CREATE', entity: 'role', entityId: result.insertId,
                summary: `Creó el rol ${nombre}`,
                changes: diff({}, { nombre, color: color || '#5865F2', es_admin: es_admin ? 1 : 0, orden: orden || 0, permisos_json: permisos_json || '{}' },
                    ['nombre', 'color', 'es_admin', 'orden', 'permisos_json']),
            });
            const actor = req.user ? req.user.correo : (req.body.creado_por || 'admin');
            if (typeof logAudit === 'function') logAudit(actor, 'roles', 'CREÓ ROL', `${nombre}`);
            res.json({ data: 'Éxito', id: result.insertId });
        }
    );
});

app.put('/api/roles/:id', (req, res) => {
    const { nombre, color, es_admin, orden } = req.body;
    const { id } = req.params;
    const targetDb = req.db || db;
    targetDb.query('SELECT nombre, color, permisos_json, es_admin, orden FROM roles WHERE id=?', [id], (errA, filasA) => {
        const antes = (!errA && filasA && filasA[0]) ? filasA[0] : {};
        const permisos_json = permisosConMarcaSistemas(req.body.permisos_json || '{}', antes.permisos_json);
        if ((es_admin || antes.es_admin) && !esAdminPeticion(req)) return res.status(403).json({ error: 'Solo un administrador puede editar un rol de administrador o darle ese acceso a otro rol.' });
        // Quien administra usuarios sin ser administrador no puede ampliar los permisos de su propio rol
        if (req.user && req.user.rol_id && String(req.user.rol_id) === String(id) && !esSistemasPeticion(req)) return res.status(403).json({ error: 'No puedes cambiar los permisos de tu propio rol. Pídeselo a un administrador.' });
        targetDb.query(
            'UPDATE roles SET nombre=?, color=?, permisos_json=?, es_admin=?, orden=? WHERE id=?',
            [nombre, color || '#5865F2', permisos_json || '{}', es_admin ? 1 : 0, orden || 0, id],
            (err) => {
                if (err) return res.status(500).json({ error: err.message });

                // Sincronizar permisos_json en todos los usuarios asignados a este rol
                targetDb.query(
                    'UPDATE usuarios SET permisos_json=?, rol=? WHERE rol_id=?',
                    [permisos_json || '{}', nombre, id],
                    (eSync) => { if (eSync) console.error('Sincronizar permisos del rol', id, ':', eSync.message); }
                );

                broadcast('usuarios', 'actualizar_rol');
                const cambios = diff(antes, { nombre, color: color || '#5865F2', permisos_json: permisos_json || '{}', es_admin: es_admin ? 1 : 0, orden: orden || 0 },
                    ['nombre', 'color', 'permisos_json', 'es_admin', 'orden']);
                if (Object.keys(cambios).length) {
                    const soloPermisos = Object.keys(cambios).length === 1 && cambios.permisos_json;
                    auditar(targetDb, actorDe(req), {
                        action: 'UPDATE', entity: 'role', entityId: id,
                        summary: soloPermisos ? `Cambió los permisos del rol ${nombre}` : `Editó el rol ${nombre}`,
                        changes: cambios,
                    });
                }
                const actor = req.user ? req.user.correo : (req.body.editado_por || 'admin');
                if (typeof logAudit === 'function') logAudit(actor, 'roles', 'MODIFICÓ ROL', `${nombre} (ID: ${id})`);
                res.json({ data: 'Éxito' });
            }
        );
    });
});

app.delete('/api/roles/:id', (req, res) => {
    const { id } = req.params;
    const targetDb = req.db || db;
    targetDb.query('SELECT nombre, es_admin, permisos_json FROM roles WHERE id = ?', [id], (errN, filasN) => {
        const nombreRol = (!errN && filasN && filasN[0]) ? filasN[0].nombre : `ID ${id}`;
        if (filasN && filasN[0] && rolTieneMarcaSistemas(filasN[0].permisos_json) && !esSistemasPeticion(req)) return res.status(403).json({ error: 'Solo Sistemas o un administrador puede eliminar el rol de Sistemas.' });
        if (filasN && filasN[0] && filasN[0].es_admin && !esAdminPeticion(req)) return res.status(403).json({ error: 'Solo un administrador puede eliminar un rol de administrador.' });
        targetDb.query('SELECT COUNT(*) AS cnt FROM usuarios WHERE rol_id = ?', [id], (err, results) => {
            if (err) return res.status(500).json({ error: err.message });
            if (results[0].cnt > 0) return res.status(400).json({ error: `Este rol tiene ${results[0].cnt} usuario(s) asignado(s). Reasígnalos antes de eliminar.` });
            targetDb.query('DELETE FROM roles WHERE id=?', [id], (err2) => {
                if (err2) return res.status(500).json({ error: err2.message });
                broadcast('usuarios', 'eliminar_rol');
                auditar(targetDb, actorDe(req), { action: 'DELETE', entity: 'role', entityId: id, summary: `Eliminó el rol ${nombreRol}` });
                const actor = req.user ? req.user.correo : 'admin';
                if (typeof logAudit === 'function') logAudit(actor, 'roles', 'ELIMINÓ ROL', `ID Rol: ${id}`);
                res.json({ data: 'Éxito' });
            });
        });
    });
});

// ============================================================
// 👤 USUARIOS v2 — ENDPOINTS MODERNOS
// ============================================================

// Reglas de seguridad de usuarios y roles
const CORREO_FUNDADOR = 'admin@azkell.com';
// Rol «Sistemas»: marca `sistemas: true` en el permisos_json del rol. Solo se pone en la base de datos: ni la pantalla ni la API la dan, la quitan ni la copian a otro rol.
function esSistemasPeticion(req) {
    if (esAdminPeticion(req)) return true;
    try { return JSON.parse((req.user && req.user.permisos) || '{}').sistemas === true; } catch { return false; }
}
function rolTieneMarcaSistemas(permisosJson) {
    try { return JSON.parse(permisosJson || '{}').sistemas === true; } catch { return false; }
}
/** Permisos que se guardan: se quita cualquier `sistemas` que venga de fuera y se conserva el que el rol ya tenía */
function permisosConMarcaSistemas(entrada, antesJson) {
    let nuevo = {};
    try { nuevo = typeof entrada === 'string' ? JSON.parse(entrada || '{}') : (entrada || {}); } catch { nuevo = {}; }
    delete nuevo.sistemas;
    if (rolTieneMarcaSistemas(antesJson)) nuevo.sistemas = true;
    return JSON.stringify(nuevo);
}
function esAdminPeticion(req) {
    if (req.user && String(req.user.correo || '').toLowerCase() === CORREO_FUNDADOR) return true;
    try { return JSON.parse((req.user && req.user.permisos) || '{}').admin === true; } catch { return false; }
}
const consultar = (conn, sql, params = []) => new Promise((ok, mal) => conn.query(sql, params, (e, r) => (e ? mal(e) : ok(r))));
const CORREO_VALIDO = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Valida y normaliza lo que viene de la pantalla; devuelve { error, codigo } o { datos }
async function prepararUsuario(req, conn, idActual) {
    const { nombre, dni, cargo, correo, password, estado, rol_id } = req.body;
    const acceso = String(correo || '').trim().toLowerCase();
    if (!acceso) return { error: 'Escribe el correo o el DNI del usuario.', codigo: 400 };
    if (!CORREO_VALIDO.test(acceso) && !/^\d{8}$/.test(acceso)) return { error: 'El usuario de acceso debe ser un correo o un DNI de 8 dígitos.', codigo: 400 };
    const dniLimpio = String(dni || '').trim();
    if (dniLimpio && !/^\d{8}$/.test(dniLimpio)) return { error: 'El DNI debe tener 8 dígitos.', codigo: 400 };
    const rolId = (rol_id !== undefined && rol_id !== '' && rol_id !== null) ? (parseInt(rol_id, 10) || null) : null;

    // Rol elegido: su nombre se guarda como etiqueta y su marca es_admin decide los privilegios
    let rolFila = null;
    if (rolId) {
        [rolFila] = await consultar(conn, 'SELECT id, nombre, es_admin, permisos_json FROM roles WHERE id=?', [rolId]);
        if (!rolFila) return { error: 'El rol elegido ya no existe.', codigo: 400 };
        // El acceso de Sistemas es exclusivo: solo un administrador lo asigna
        if (rolTieneMarcaSistemas(rolFila.permisos_json) && !esSistemasPeticion(req)) return { error: 'Solo Sistemas o un administrador puede asignar el rol de Sistemas.', codigo: 403 };
    }
    const esFundadorNuevo = acceso === CORREO_FUNDADOR;
    const soyAdmin = esAdminPeticion(req);
    // Solo un administrador puede dar un rol de administrador o crear la cuenta del fundador
    if (((rolFila && rolFila.es_admin) || esFundadorNuevo) && !soyAdmin) return { error: 'Solo un administrador puede asignar un rol de administrador.', codigo: 403 };
    if (idActual) {
        const [actual] = await consultar(conn, 'SELECT u.correo, u.rol_id, r.es_admin, r.permisos_json AS rol_permisos FROM usuarios u LEFT JOIN roles r ON r.id = u.rol_id WHERE u.idUsuario=?', [idActual]);
        if (!actual) return { error: 'El usuario ya no existe.', codigo: 404 };
        // Sin ser administrador, nadie se cambia de rol a sí mismo (así no se da más permisos)
        const esMiCuenta = req.user && String(req.user.id || '') === String(idActual);
        if (esMiCuenta && !esSistemasPeticion(req) && String(actual.rol_id || '') !== String(rolId || '')) return { error: 'No puedes cambiar tu propio rol. Pídeselo a un administrador.', codigo: 403 };
        if (rolTieneMarcaSistemas(actual.rol_permisos) && !esSistemasPeticion(req)) return { error: 'Solo Sistemas o un administrador puede modificar a un usuario de Sistemas.', codigo: 403 };
        const eraFundador = String(actual.correo || '').trim().toLowerCase() === CORREO_FUNDADOR;
        if (eraFundador && String((req.user && req.user.correo) || '').toLowerCase() !== CORREO_FUNDADOR) return { error: 'Solo el fundador puede modificar su propia cuenta.', codigo: 403 };
        if (actual.es_admin && !soyAdmin) return { error: 'Solo un administrador puede modificar a otro administrador.', codigo: 403 };
        if (eraFundador && acceso !== CORREO_FUNDADOR) return { error: 'No se puede cambiar el correo del fundador.', codigo: 400 };
    }
    // Duplicados (el correo ya es único en la base; el DNI se revisa aquí)
    const dupC = await consultar(conn, 'SELECT idUsuario FROM usuarios WHERE LOWER(TRIM(correo))=? AND idUsuario<>?', [acceso, idActual || '']);
    if (dupC.length) return { error: 'Ya existe un usuario con ese correo o DNI de acceso.', codigo: 409 };
    if (dniLimpio) {
        const dupD = await consultar(conn, 'SELECT idUsuario FROM usuarios WHERE dni=? AND idUsuario<>?', [dniLimpio, idActual || '']);
        if (dupD.length) return { error: 'Ya existe un usuario con ese DNI.', codigo: 409 };
    }
    // Clave: la misma política que "Mi cuenta" (mínimo 8, no común ni filtrada)
    const clave = password && String(password).trim() ? String(password).trim() : '';
    if (!idActual && !clave) return { error: 'Escribe una contraseña para el primer acceso.', codigo: 400 };
    if (clave) {
        const motivo = await require('./services/politica_clave').motivoClaveRechazada(clave, '');
        if (motivo) return { error: motivo, codigo: 400 };
    }
    return {
        datos: {
            nombre: nombre || '', dni: dniLimpio, cargo: cargo || '', correo: acceso, clave,
            estado: estado === 'Inactivo' ? 'Inactivo' : 'Activo', rolId,
            rolEtiqueta: esFundadorNuevo ? 'Fundador' : (rolFila ? rolFila.nombre : 'Personalizado'),
        },
    };
}

// Lista de usuarios para Usuarios y roles (reemplaza a la ruta antigua /script/obtenerDatosUsuarios). Nunca devuelve claves ni hashes.
app.get('/api/usuarios-v2', (req, res) => {
    const targetDb = req.db || db;
    targetDb.query(`SELECT u.idUsuario, u.nombre, u.dni, u.cargo, u.correo, u.rol, u.estado, u.permisos_json, u.rol_id, u.ultimo_acceso, u.ultimo_ip, u.ultimo_dispositivo,
                           r.nombre AS rol_nombre, r.color AS rol_color, r.es_admin AS rol_es_admin
                    FROM usuarios u LEFT JOIN roles r ON u.rol_id = r.id`, (err, filas) => {
        if (err) return res.status(500).json({ error: err.message });
        const data = filas.map(r => {
            const correo = String(r.correo || '').trim().toLowerCase();
            let permisos = {};
            let rol = r.rol_nombre || r.rol || 'Personalizado';
            if (correo === 'admin@azkell.com') { permisos = { admin: true }; rol = 'Fundador'; }
            else if (r.rol_id && r.rol_es_admin) permisos = { admin: true };
            else { try { permisos = typeof r.permisos_json === 'string' ? JSON.parse(r.permisos_json || '{}') : (r.permisos_json || {}); if (typeof permisos === 'string') permisos = JSON.parse(permisos); } catch { permisos = {}; } }
            return { idUsuario: r.idUsuario, nombre: r.nombre, cargo: r.cargo, correo: r.correo, dni: r.dni || '', rol, estado: r.estado,
                permisos: JSON.stringify(permisos), rol_id: r.rol_id || null, rol_color: r.rol_color || null,
                ultimo_acceso: r.ultimo_acceso || null, ultimo_ip: r.ultimo_ip || null, ultimo_dispositivo: r.ultimo_dispositivo || null };
        });
        res.json({ data });
    });
});

app.post('/api/usuarios-v2', async (req, res) => {
    const targetDb = req.db || db;
    let prep;
    try { prep = await prepararUsuario(req, targetDb, null); } catch (e) { return res.status(500).json({ error: e.message }); }
    if (prep.error) return res.status(prep.codigo).json({ error: prep.error });
    const d = prep.datos;
    const hashedPassword = await bcrypt.hash(d.clave, 10);
    targetDb.query('SELECT idUsuario FROM usuarios', (err, results) => {
        let maxId = 1000;
        if (!err && results) {
            results.forEach(r => {
                if (r.idUsuario && r.idUsuario.startsWith('USR-')) {
                    let num = parseInt(r.idUsuario.split('-')[1]);
                    if (!isNaN(num) && num > maxId) maxId = num;
                }
            });
        }
        const newId = `USR-${maxId + 1}`;
        targetDb.query(
            'INSERT INTO usuarios (idUsuario, nombre, dni, cargo, correo, password, rol, estado, permisos_json, rol_id) VALUES (?,?,?,?,?,?,?,?,?,?)',
            [newId, d.nombre, d.dni, d.cargo, d.correo, hashedPassword, d.rolEtiqueta, d.estado, '{}', d.rolId],
            (err2) => {
                if (err2) return res.status(err2.code === 'ER_DUP_ENTRY' ? 409 : 500).json({ error: err2.code === 'ER_DUP_ENTRY' ? 'Ya existe un usuario con ese correo o DNI de acceso.' : err2.message });
                broadcast('usuarios', 'crear');
                auditar(targetDb, actorDe(req), {
                    action: 'CREATE', entity: 'user', entityId: newId,
                    summary: `Creó al usuario ${d.nombre || d.correo}`,
                    changes: diff({}, { nombre: d.nombre, correo: d.correo, cargo: d.cargo, estado: d.estado, rol: d.rolEtiqueta, rol_id: d.rolId },
                        ['nombre', 'correo', 'cargo', 'estado', 'rol', 'rol_id']),
                });
                logAudit(req.user ? req.user.correo : 'admin', 'usuarios', 'CREÓ', `${d.nombre || d.correo}`);
                res.json({ data: 'Éxito', id: newId });
            }
        );
    });
});

app.put('/api/usuarios-v2/:id', async (req, res) => {
    const targetDb = req.db || db;
    const { id } = req.params;
    let prep;
    try { prep = await prepararUsuario(req, targetDb, id); } catch (e) { return res.status(500).json({ error: e.message }); }
    if (prep.error) return res.status(prep.codigo).json({ error: prep.error });
    const d = prep.datos;
    const fields = ['nombre=?', 'dni=?', 'cargo=?', 'correo=?', 'estado=?', 'rol=?', 'rol_id=?'];
    const values = [d.nombre, d.dni, d.cargo, d.correo, d.estado, d.rolEtiqueta, d.rolId];
    if (d.clave) {
        fields.push('password=?'); values.push(await bcrypt.hash(d.clave, 10));
    }
    values.push(id);
    // "Antes" para el registro firmado: los datos del usuario tal como estaban (nunca la clave)
    targetDb.query('SELECT nombre, dni, cargo, correo, estado, rol, rol_id FROM usuarios WHERE idUsuario=?', [id], (errA, filasA) => {
        if (!errA && filasA && filasA[0]) req.auditAntes = filasA[0];
        targetDb.query(`UPDATE usuarios SET ${fields.join(',')} WHERE idUsuario=?`, values, (err) => {
            if (err) return res.status(err.code === 'ER_DUP_ENTRY' ? 409 : 500).json({ error: err.code === 'ER_DUP_ENTRY' ? 'Ya existe un usuario con ese correo o DNI de acceso.' : err.message });
            broadcast('usuarios', 'actualizar');
            // Desactivar o cambiar la clave cierra las sesiones abiertas de esa persona
            if (d.estado === 'Inactivo' || d.clave) targetDb.query('DELETE FROM sesiones_activas WHERE LOWER(usuario_correo)=?', [d.correo], () => {});
            const antesU = (!errA && filasA && filasA[0]) ? filasA[0] : {};
            const despuesU = { nombre: d.nombre, dni: d.dni, cargo: d.cargo, correo: d.correo, estado: d.estado, rol: d.rolEtiqueta, rol_id: d.rolId };
            const cambiosU = diff(antesU, despuesU, ['nombre', 'dni', 'cargo', 'correo', 'estado', 'rol', 'rol_id']);
            if (Object.keys(cambiosU).length) {
                auditar(targetDb, actorDe(req), { action: 'UPDATE', entity: 'user', entityId: id, summary: `Editó al usuario ${d.nombre || d.correo}`, changes: cambiosU });
            }
            if (d.clave) {
                // Solo se registra que cambió la clave; nunca el valor
                auditar(targetDb, actorDe(req), { action: 'PASSWORD_CHANGE', entity: 'user', entityId: id, summary: `Cambió la contraseña de ${d.nombre || d.correo || 'un usuario'}` });
            }
            logAudit(req.user ? req.user.correo : 'admin', 'usuarios', 'MODIFICÓ', `${d.nombre || d.correo}`);
            res.json({ data: 'Éxito' });
        });
    });
});

// Eliminar un usuario de verdad (la alternativa suave es ponerlo en Inactivo)
app.delete('/api/usuarios-v2/:id', (req, res) => {
    const targetDb = req.db || db;
    const { id } = req.params;
    targetDb.query('SELECT u.idUsuario, u.nombre, u.correo, u.rol, r.es_admin, r.permisos_json AS rol_permisos FROM usuarios u LEFT JOIN roles r ON r.id = u.rol_id WHERE u.idUsuario=?', [id], (errS, filas) => {
        if (errS) return res.status(500).json({ error: errS.message });
        const u = filas && filas[0];
        if (!u) return res.status(404).json({ error: 'El usuario ya no existe.' });
        const correo = String(u.correo || '').trim().toLowerCase();
        if (correo === 'admin@azkell.com' || u.rol === 'Fundador') return res.status(403).json({ error: 'El usuario fundador no se puede eliminar.' });
        if (u.es_admin && !esAdminPeticion(req)) return res.status(403).json({ error: 'Solo un administrador puede eliminar a otro administrador.' });
        if (rolTieneMarcaSistemas(u.rol_permisos) && !esSistemasPeticion(req)) return res.status(403).json({ error: 'Solo Sistemas o un administrador puede eliminar a un usuario de Sistemas.' });
        const yo = String((req.user && (req.user.correo || req.user.email)) || '').trim().toLowerCase();
        if (yo && yo === correo) return res.status(400).json({ error: 'No puedes eliminar tu propio usuario.' });
        targetDb.query('DELETE FROM usuarios WHERE idUsuario=?', [id], (err) => {
            if (err) return res.status(500).json({ error: 'No se pudo eliminar: el usuario tiene registros asociados. Mejor desactívalo.' });
            targetDb.query('DELETE FROM sesiones_activas WHERE LOWER(usuario_correo)=?', [correo], () => {});
            broadcast('usuarios', 'eliminar');
            auditar(targetDb, actorDe(req), { action: 'DELETE', entity: 'user', entityId: id, summary: `Eliminó al usuario ${u.nombre || u.correo}` });
            logAudit(req.user ? req.user.correo : 'admin', 'usuarios', 'ELIMINÓ', `${u.nombre || u.correo}`);
            res.json({ data: 'Éxito' });
        });
    });
});

// ============================================================
// 🔑 CAMBIO DE CONTRASEÑA (usuario cambia su propia clave)
// ============================================================
app.post('/api/cambiar-password', async (req, res) => {
    const { correo, passwordActual, passwordNueva } = req.body;
    if (!correo || !passwordActual || !passwordNueva)
        return res.status(400).json({ error: 'Datos incompletos' });
    db.query('SELECT password FROM usuarios WHERE correo=?', [correo], async (err, rows) => {
        if (err || !rows.length) return res.status(404).json({ error: 'Usuario no encontrado' });
        const hash = rows[0].password;
        const esHash = hash && (hash.startsWith('$2b$') || hash.startsWith('$2a$'));
        const valida = esHash ? await bcrypt.compare(passwordActual, hash) : (passwordActual === hash);
        if (!valida) return res.status(400).json({ error: 'Contraseña actual incorrecta' });
        const motivo = await require('./services/politica_clave').motivoClaveRechazada(passwordNueva, passwordActual);
        if (motivo) return res.status(400).json({ error: motivo });
        const nuevoHash = await bcrypt.hash(passwordNueva, 10);
        db.query('UPDATE usuarios SET password=?, debe_cambiar_password=0 WHERE correo=?',
            [nuevoHash, correo],
            (err2) => {
                if (err2) return res.status(500).json({ error: err2.message });
                logAudit(correo, 'usuarios', 'CAMBIÓ CONTRASEÑA', 'Auto-cambio de clave');
                res.json({ data: 'Éxito' });
            });
    });
});

// ============================================================
// RUTAS PLANIFICACION
// ============================================================
const planificacionRoutes = require('./routes/planificacion')(db, broadcast, logAudit, { enviarEmailAlerta, verificarAlertasRetraso });
app.use('/api', planificacionRoutes);

// ── Cloudinary + Multer (memoria) para imágenes de inventario ─────
const cloudinary = require('cloudinary').v2;
cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key:    process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});
const _multerInv = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB máx
    fileFilter: (req, file, cb) => {
        const mime = (file.mimetype || '').toLowerCase();
        const orig = (file.originalname || '').toLowerCase();
        if (/^image\/(jpeg|jpg|png|webp|gif|heic|heif)$/i.test(mime)) return cb(null, true);
        if (mime === 'application/pdf' || orig.endsWith('.pdf')) return cb(null, true);
        if (/image\//i.test(mime)) return cb(null, true);
        cb(new Error('Formato no permitido (se espera imagen o PDF)'));
    }
});

// ── Helper endpoints para formularios de Almacén ─────────────────
app.get('/api/conductores', (req, res) => {
    const targetDb = req.db || db;
    targetDb.query("SELECT * FROM conductores ORDER BY estado, nombre", (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows || []);
    });
});

app.get('/api/conductores-lista', (req, res) => {
    const targetDb = req.db || db;
    targetDb.query("SELECT idConductor AS id, nombre, dni FROM conductores ORDER BY nombre", (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows || []);
    });
});

app.delete('/api/conductores/:id', (req, res) => {
    const targetDb = req.db || db;
    const id = req.params.id;
    targetDb.query("SELECT * FROM conductores WHERE idConductor = ?", [id], (errN, filasN) => {
        const f = (!errN && filasN && filasN[0]) || {};
        const nombreCond = f.nombre || f.nombres || f.nombre_completo || `ID ${id}`;
        targetDb.query("DELETE FROM conductores WHERE idConductor = ?", [id], (err, result) => {
            if (err) return res.status(500).json({ error: err.message });
            if (typeof broadcast === 'function') broadcast('conductores', 'eliminar');
            auditar(targetDb, actorDe(req), { action: 'DELETE', entity: 'driver', entityId: id, summary: `Eliminó al conductor ${nombreCond}` });
            res.json({ ok: true, mensaje: 'Personal eliminado correctamente' });
        });
    });
});

app.post('/api/conductores/importarMasivo', (req, res) => {
    const lista = req.body.conductores || [];
    if (!lista.length) return res.status(400).json({ error: 'Sin datos' });
    let insertados = 0, errores = 0;
    const procesar = (i) => {
        if (i >= lista.length) return res.json({ insertados, errores });
        const c = lista[i];
        if (!c.nombre) { errores++; return procesar(i + 1); }
        db.query(
            'INSERT INTO conductores (nombre, empresa, telefono, dni, licencia, estado) VALUES (?,?,?,?,?,?)',
            [c.nombre, c.empresa||'', c.telefono||'', c.dni||'', c.licencia||'', c.estado||'Activo'],
            (err) => {
                if (err) { errores++; } else { insertados++; }
                procesar(i + 1);
            }
        );
    };
    procesar(0);
});
app.get('/api/placas-lista', (req, res) => {
    const targetDb = req.db || db;
    targetDb.query("SELECT * FROM placas ORDER BY placa", (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows || []);
    });
});

// ==========================================
// FLOTA - DOCUMENTOS (S3 UPLOAD URL)
// ==========================================
app.get('/api/documentos-flota/upload-url', async (req, res) => {
    try {
        const token = tokenDeSesion(req);
        if (!token) return res.status(401).json({ error: 'No autorizado' });
        jwt.verify(token, process.env.JWT_SECRET);

        const { filename, contentType } = req.query;
        if (!filename) return res.status(400).json({ error: 'Falta filename' });

        const safeName = filename.replace(/[^a-zA-Z0-9.\-_]/g, '');
        const key = `flota/documentos/${Date.now()}_${safeName}`;

        const uploadUrl = await getPresignedUploadUrl(key, contentType || 'application/pdf');
        
        const region = (process.env.AWS_REGION || 'us-east-2').trim();
        const bucket = (process.env.AWS_BUCKET_NAME || '').trim();
        const fileUrl = `https://${bucket}.s3.${region}.amazonaws.com/${key}`;

        res.json({ uploadUrl, fileUrl });
    } catch (e) {
        console.error('Error generando upload URL:', e);
        res.status(500).json({ error: e.message });
    }
});


app.post('/api/documentos-flota/presign-read', async (req, res) => {
    try {
        const token = tokenDeSesion(req);
        if (!token) return res.status(401).json({ error: 'No autorizado' });
        
        const { urls } = req.body;
        if (!urls || !Array.isArray(urls)) return res.status(400).json({ error: 'Formato de urls inválido' });

        let signed = {};
        for (let url of urls) {
            if (!url) continue;
            let key = s3KeyFromUrl(url);
            if (key) {
                try { signed[url] = await getPresignedUrl(key, 3600); } catch(e) { signed[url] = url; }
            } else {
                signed[url] = url;
            }
        }
        res.json(signed);
    } catch (e) {
        console.error('Error in /api/documentos-flota/presign-read:', e);
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/documentos-flota/delete', async (req, res) => {
    try {
        const token = tokenDeSesion(req);
        if (!token) return res.status(401).json({ error: 'No autorizado' });
        jwt.verify(token, process.env.JWT_SECRET);

        const { url } = req.query;
        if (!url) return res.status(400).json({ error: 'Falta url' });

        const key = s3KeyFromUrl(url);
        if (key) {
            await deleteFromS3(key);
        }

        res.json({ ok: true });
    } catch (e) {
        console.error('Error eliminando S3:', e);
        res.status(500).json({ error: e.message });
    }
});

// ── GET /api/vehiculos-flota — Lista de vehículos con documentos (Sincronizado con Placas) ──────────────
app.get('/api/vehiculos-flota', async (req, res) => {
    const isGlobal = req.isSecurityPortal || req.tenantSlug === 'seguridad' || (req.query && req.query.multi_tenant === '1') || (req.headers && req.headers['x-portal'] === 'seguridad');
    if (isGlobal) {
        try {
            const { getAllActiveTenants } = require('./services/tenant_master');
            const tenants = await getAllActiveTenants();
            
            const results = await Promise.all(tenants.map(async (t) => {
                try {
                    const [rows] = await t.pool.promise().query(`
                        SELECT 
                            p.placa,
                            COALESCE(NULLIF(p.tipo, ''), vf.tipo, '---') AS tipo,
                            COALESCE(vf.propiedad, 'PROPIA') AS propiedad,
                            COALESCE(p.cliente, vf.empresa, '${t.nombre_empresa}') AS empresa,
                            vf.fecha_entrega,
                            COALESCE(NULLIF(p.anio, ''), vf.anio) AS anio,
                            COALESCE(NULLIF(p.marca, ''), vf.marca) AS marca,
                            COALESCE(NULLIF(p.modelo_uts, ''), vf.modelo) AS modelo,
                            COALESCE(NULLIF(p.color, ''), vf.color) AS color,
                            COALESCE(NULLIF(p.nro_vin, ''), vf.chasis) AS chasis,
                            vf.tc_vencimiento, vf.tc_constancia, vf.soat_entidad, vf.soat_pago, vf.soat_vencimiento,
                            vf.matpel_constancia, vf.matpel_vencimiento, vf.rt_emision, vf.rt_vencimiento,
                            vf.boni_emision, vf.boni_vencimiento, vf.sv_entidad, vf.sv_asesor, vf.sv_vencimiento,
                            vf.sc_entidad, vf.sc_asesor, vf.sc_vencimiento, vf.fum_emision, vf.fum_vencimiento,
                            vf.ext_emision, vf.ext_vencimiento, vf.ext_cantidad,
                            vf.tc_url, vf.soat_url, vf.matpel_url, vf.rt_url, vf.boni_url, vf.sv_url, vf.sc_url, vf.fum_url, vf.ext_url, vf.wialon_name
                        FROM placas p
                        LEFT JOIN vehiculos_flota vf ON CONVERT(p.placa USING utf8mb4) = CONVERT(vf.placa USING utf8mb4)
                        ORDER BY p.placa ASC
                    `);
                    return (rows || []).map(r => ({ ...r, empresa_slug: t.slug, empresa_nombre: t.nombre_empresa }));
                } catch(e) {
                    return [];
                }
            }));
            
            return res.json([].concat(...results));
        } catch(e) {
            console.warn('[Global vehiculos-flota] Error:', e.message);
        }
    }

    const tdb = (req && req.db) ? req.db : db;
    tdb.query("ALTER TABLE placas CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci", () => {});
    tdb.query("ALTER TABLE vehiculos_flota CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci", () => {});

    const query = `
        SELECT 
            p.placa,
            COALESCE(NULLIF(p.tipo, ''), vf.tipo, '---') AS tipo,
            COALESCE(vf.propiedad, 'PROPIA') AS propiedad,
            COALESCE(p.cliente, vf.empresa) AS empresa,
            vf.fecha_entrega,
            COALESCE(NULLIF(p.anio, ''), vf.anio) AS anio,
            COALESCE(NULLIF(p.marca, ''), vf.marca) AS marca,
            COALESCE(NULLIF(p.modelo_uts, ''), vf.modelo) AS modelo,
            COALESCE(NULLIF(p.color, ''), vf.color) AS color,
            COALESCE(NULLIF(p.nro_vin, ''), vf.chasis) AS chasis,
            vf.tc_vencimiento, vf.tc_constancia, vf.soat_entidad, vf.soat_pago, vf.soat_vencimiento,
            vf.matpel_constancia, vf.matpel_vencimiento, vf.rt_emision, vf.rt_vencimiento,
            vf.boni_emision, vf.boni_vencimiento, vf.sv_entidad, vf.sv_asesor, vf.sv_vencimiento,
            vf.sc_entidad, vf.sc_asesor, vf.sc_vencimiento, vf.fum_emision, vf.fum_vencimiento,
            vf.ext_emision, vf.ext_vencimiento, vf.ext_cantidad,
            vf.tc_url, vf.soat_url, vf.matpel_url, vf.rt_url, vf.boni_url, vf.sv_url, vf.sc_url, vf.fum_url, vf.ext_url, vf.wialon_name, p.motora,
            p.alquilada_a, p.alquiler_desde, p.docs_responsable, p.alquiler_nota, p.estado AS estado_placa
        FROM placas p
        LEFT JOIN vehiculos_flota vf ON CONVERT(p.placa USING utf8mb4) = CONVERT(vf.placa USING utf8mb4)
        ORDER BY p.placa ASC
    `;
    tdb.query(query, (err, rows) => {
        if (err) {
            console.error("Error en query de vehiculos-flota:", err);
            tdb.query('SELECT * FROM vehiculos_flota ORDER BY placa ASC', (err2, rows2) => {
                if (err2) return res.status(500).json({ error: err2.message });
                res.json(rows2);
            });
            return;
        }

        const vehiculos = Array.isArray(rows) ? rows : [];
        tdb.query('SELECT * FROM documentos_flota ORDER BY fecha_vencimiento DESC, creado_en DESC', (errDocs, docRows) => {
            const docsByPlaca = {};
            if (!errDocs && Array.isArray(docRows)) {
                docRows.forEach(doc => {
                    const pl = (doc.placa || '').toUpperCase().trim();
                    if (!pl) return;
                    if (!docsByPlaca[pl]) docsByPlaca[pl] = {};
                    
                    const tNorm = (doc.tipo_documento || '').toUpperCase().trim();
                    if (!docsByPlaca[pl][tNorm]) {
                        docsByPlaca[pl][tNorm] = doc;
                    }
                });
            }

            const standardAliases = [
                'SOAT', 'SOAT (SEGURO OBLIGATORIO DE ACCIDENTES)', 'REVISIÓN TÉCNICA (CITV)', 'REV_TECNICA', 'REVISION TECNICA', 'CITV', 'REVISIÓN TÉCNICA', 'REVISION TECNICA (CITV)', 'INSPECCIÓN TÉCNICA VEHICULAR (CITV)', 'INSPECCION TECNICA VEHICULAR (CITV)',
                'TARJETA DE PROPIEDAD / CIRCULACIÓN', 'TARJETA_PROPIEDAD', 'TARJ. CIRCULACIÓN', 'TARJETA DE PROPIEDAD', 'TARJETA DE CIRCULACIÓN', 'TARJ. CIRCULACION', 'TARJETA ÚNICA DE CIRCULACIÓN (TUC / MTC)', 'TARJETA UNICA DE CIRCULACION (TUC / MTC)', 'TARJ. CIRCULACIÓN (TUC)', 'TARJ. CIRCULACION (TUC)', 'TUC',
                'TARJETA DE CIRCULACIÓN MATPEL', 'MATPEL', 'TARJETA DE CIRCULACION MATPEL', 'AUTORIZACIÓN DE CIRCULACIÓN MATPEL (MTC)', 'AUTORIZACION DE CIRCULACION MATPEL (MTC)', 'AUTORIZACIÓN MATPEL', 'AUTORIZACION MATPEL',
                'BONIFICACIÓN / SUSPENSIÓN NEUMÁTICA', 'BONIFICACION', 'BONIFICACION / SUSPENSION NEUMATICA', 'BONIFICACIÓN', 'BONIFICACIÓN (MTC)', 'BONIFICACION (MTC)',
                'SEGURO / PÓLIZA VEHICULAR', 'SEG_VEHICULAR', 'SEGURO VEHICULAR', 'POLIZA VEHICULAR', 'PÓLIZA VEHICULAR',
                'SEGURO CARRETA', 'SEG_CARRETA', 'PÓLIZA CARRETA', 'POLIZA CARRETA',
                'CERTIFICADO DE FUMIGACIÓN', 'FUMIGACION', 'FUMIGACIÓN', 'CERTIFICADO DE FUMIGACION', 'CERT. FUMIGACIÓN', 'CERTIFICADO DE FUMIGACIÓN Y DESINFECCIÓN',
                'INSPECCIÓN EXTINTOR', 'EXTINTOR', 'INSPECCION EXTINTOR', 'INSP. EXTINTORES', 'INSPECCIÓN DE EXTINTORES', 'INSPECCION DE EXTINTORES'
            ];

            vehiculos.forEach(r => {
                const pl = (r.placa || '').toUpperCase().trim();
                const vDocs = docsByPlaca[pl] || {};
                const customDocs = [];

                Object.keys(vDocs).forEach(tKey => {
                    const docObj = vDocs[tKey];
                    const isStandard = standardAliases.some(alias => alias.toUpperCase() === tKey.toUpperCase());
                    if (!isStandard) {
                        customDocs.push({
                            id: docObj.id,
                            tipo: docObj.tipo_documento,
                            title: docObj.tipo_documento.toUpperCase(),
                            constancia: docObj.nro_constancia || docObj.entidad,
                            emision: docObj.fecha_emision,
                            vencimiento: docObj.fecha_vencimiento,
                            pago: docObj.pago,
                            url: docObj.observaciones,
                            creado_en: docObj.creado_en
                        });
                    }
                });

                r.docs_personalizados = customDocs;
            });

            // Inventario de vehículos (acta de entrega): no es un documento que se cargue ni que venza; el último de cada unidad
            // se toma solo del módulo Inventario de vehículos, así que se actualiza apenas se registra uno nuevo.
            const limpia = x => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
            tdb.query('SELECT id, numero_inventario, placa, fecha FROM seg_entrega_vehiculos ORDER BY fecha DESC, id DESC LIMIT 5000', (errInv, actas) => {
                const porPlaca = new Map();
                if (!errInv && Array.isArray(actas)) {
                    actas.forEach(a => {
                        const k = limpia(a.placa);
                        if (!k) return;
                        const previo = porPlaca.get(k);
                        if (!previo) porPlaca.set(k, { id: a.id, numero: a.numero_inventario || a.id, fecha: a.fecha, total: 1 });
                        else previo.total += 1;
                    });
                }
                vehiculos.forEach(r => { r.inventario_vehiculos = porPlaca.get(limpia(r.placa)) || null; });
                tdb.query('SELECT placa, empresa, solicitado_por, created_at FROM docs_solicitudes ORDER BY id DESC LIMIT 3000', (errSol, sols) => {
                    const ult = new Map();
                    if (!errSol && Array.isArray(sols)) sols.forEach(x => { const k = limpia(x.placa); if (k && !ult.has(k)) ult.set(k, { empresa: x.empresa, por: x.solicitado_por, fecha: x.created_at }); });
                    vehiculos.forEach(r => { r.ultima_solicitud = ult.get(limpia(r.placa)) || null; });
                    res.json(vehiculos);
                });
            });
        });
    });
});

// ── PUT /api/documentos-flota/alquiler/:placa — marca la unidad como alquilada (o quita el alquiler) ──
// Quién actualiza los documentos (PROPIA = nosotros, ARRENDATARIA = la empresa que alquila) queda según el convenio.
app.put('/api/documentos-flota/alquiler/:placa', (req, res) => {
    const placa = String(req.params.placa || '').toUpperCase().trim();
    if (!placa) return res.status(400).json({ error: 'Placa requerida' });
    const b = req.body || {};
    const empresa = String(b.alquilada_a || '').trim().slice(0, 150);
    const tdb = (req && req.db) ? req.db : db;
    const alquilada = !!empresa;
    const desde = alquilada && /^\d{4}-\d{2}-\d{2}/.test(String(b.alquiler_desde || '')) ? String(b.alquiler_desde).slice(0, 10) : null;
    const responsable = alquilada ? (String(b.docs_responsable).toUpperCase() === 'ARRENDATARIA' ? 'ARRENDATARIA' : 'PROPIA') : null;
    const nota = alquilada ? (String(b.alquiler_nota || '').trim().slice(0, 500) || null) : null;
    tdb.query(
        // La placa se compara sin guiones ni espacios: la API de documentos y la ficha de placas no siempre la escriben igual
        "UPDATE placas SET alquilada_a = ?, alquiler_desde = ?, docs_responsable = ?, alquiler_nota = ? WHERE REPLACE(REPLACE(UPPER(placa), '-', ''), ' ', '') = ?",
        [alquilada ? empresa : null, desde, responsable, nota, placa.replace(/[s-]/g, '')],
        (err, r) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!r.affectedRows) return res.status(404).json({ error: 'Unidad no encontrada' });
            res.json({ ok: true, mensaje: alquilada ? `${placa} alquilada a ${empresa}` : `Alquiler de ${placa} quitado` });
        }
    );
});

// ── POST /api/documentos-flota/solicitudes — deja registrado que se le pidió a una empresa actualizar los documentos ──
app.post('/api/documentos-flota/solicitudes', (req, res) => {
    const b = req.body || {};
    const placa = String(b.placa || '').toUpperCase().trim();
    if (!placa) return res.status(400).json({ error: 'Placa requerida' });
    const tdb = (req && req.db) ? req.db : db;
    const por = String((req.user && (req.user.nombre || req.user.correo)) || b.usuario || 'sistema').slice(0, 150);
    tdb.query(
        'INSERT INTO docs_solicitudes (placa, empresa, detalle, canal, solicitado_por) VALUES (?, ?, ?, ?, ?)',
        [placa, String(b.empresa || '').slice(0, 150) || null, String(b.detalle || '').slice(0, 4000) || null, 'WHATSAPP', por],
        err => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true });
        }
    );
});

// ── POST /api/vehiculos-flota — UPSERT vehículo ───────────────────────────────
app.post('/api/vehiculos-flota', (req, res) => {
    const d = req.body;
    if (!d.placa) return res.status(400).json({ error: 'Placa requerida' });

    const fmt = (f) => {
        if (!f) return null;
        if (/^\d{4}-\d{2}-\d{2}$/.test(f)) return f;
        if (typeof f === 'string' && f.includes('T')) return f.split('T')[0];
        const p = String(f).split('/');
        if (p.length === 3) return `${p[2]}-${p[1]}-${p[0]}`;
        return null;
    };

    const query = `INSERT INTO vehiculos_flota
        (placa, tipo, propiedad, empresa, fecha_entrega, anio, marca, modelo, color, chasis,
         tc_vencimiento, tc_constancia, soat_entidad, soat_pago, soat_vencimiento,
         matpel_constancia, matpel_vencimiento,
         rt_emision, rt_vencimiento, boni_emision, boni_vencimiento,
         sv_entidad, sv_asesor, sv_vencimiento,
         sc_entidad, sc_asesor, sc_vencimiento,
         fum_emision, fum_vencimiento, ext_emision, ext_vencimiento, ext_cantidad,
         tc_url, soat_url, matpel_url, rt_url, boni_url, sv_url, sc_url, fum_url, ext_url, wialon_name)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON DUPLICATE KEY UPDATE
        tipo=VALUES(tipo), propiedad=VALUES(propiedad), empresa=VALUES(empresa),
        fecha_entrega=VALUES(fecha_entrega), anio=VALUES(anio), marca=VALUES(marca),
        modelo=VALUES(modelo), color=VALUES(color), chasis=VALUES(chasis),
        tc_vencimiento=VALUES(tc_vencimiento), tc_constancia=VALUES(tc_constancia),
        soat_entidad=VALUES(soat_entidad), soat_pago=VALUES(soat_pago),
        soat_vencimiento=VALUES(soat_vencimiento), matpel_constancia=VALUES(matpel_constancia),
        matpel_vencimiento=VALUES(matpel_vencimiento),
        rt_emision=VALUES(rt_emision), rt_vencimiento=VALUES(rt_vencimiento),
        boni_emision=VALUES(boni_emision), boni_vencimiento=VALUES(boni_vencimiento), sv_entidad=VALUES(sv_entidad),
        sv_asesor=VALUES(sv_asesor), sv_vencimiento=VALUES(sv_vencimiento),
        sc_entidad=VALUES(sc_entidad), sc_asesor=VALUES(sc_asesor),
        sc_vencimiento=VALUES(sc_vencimiento),
        fum_emision=VALUES(fum_emision), fum_vencimiento=VALUES(fum_vencimiento),
        ext_emision=VALUES(ext_emision), ext_vencimiento=VALUES(ext_vencimiento), ext_cantidad=VALUES(ext_cantidad),
        tc_url=VALUES(tc_url), soat_url=VALUES(soat_url), matpel_url=VALUES(matpel_url), rt_url=VALUES(rt_url),
        boni_url=VALUES(boni_url), sv_url=VALUES(sv_url), sc_url=VALUES(sc_url), fum_url=VALUES(fum_url), ext_url=VALUES(ext_url),
        wialon_name=VALUES(wialon_name)`;

    const values = [
        d.placa.toUpperCase(), d.tipo||null, d.propiedad||'PROPIA', d.empresa||'MARSISA',
        fmt(d.fecha_entrega), d.anio||null, d.marca||null, d.modelo||null, d.color||null, d.chasis||null,
        fmt(d.tc_vencimiento), d.tc_constancia||null, d.soat_entidad||null, d.soat_pago||null, fmt(d.soat_vencimiento),
        d.matpel_constancia||null, fmt(d.matpel_vencimiento),
        fmt(d.rt_emision), fmt(d.rt_vencimiento), fmt(d.boni_emision), fmt(d.boni_vencimiento),
        d.sv_entidad||null, d.sv_asesor||null, fmt(d.sv_vencimiento),
        d.sc_entidad||null, d.sc_asesor||null, fmt(d.sc_vencimiento),
        fmt(d.fum_emision), fmt(d.fum_vencimiento), fmt(d.ext_emision), fmt(d.ext_vencimiento), d.ext_cantidad||1,
        d.tc_url||null, d.soat_url||null, d.matpel_url||null, d.rt_url||null, d.boni_url||null,
        d.sv_url||null, d.sc_url||null, d.fum_url||null, d.ext_url||null, d.wialon_name||null
    ];

    db.query(query, values, (err) => {
        if (err) { console.error('Error vehiculos_flota:', err); return res.status(500).json({ error: err.message }); }
        res.json({ ok: true });
    });
});

// ── GET /api/documentos-flota/historial/:placa — Historial de documentos de la placa ──
app.get('/api/documentos-flota/historial/:placa', (req, res) => {
    const tdb = (req && req.db) ? req.db : db;
    const placa = req.params.placa;
    tdb.query(
        'SELECT * FROM documentos_flota WHERE UPPER(TRIM(placa)) = UPPER(TRIM(?)) ORDER BY fecha_vencimiento DESC, creado_en DESC',
        [placa],
        (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true, historial: rows || [] });
        }
    );
});

// ── POST /api/documentos-flota/guardar-historial — Insertar registro historico ──
app.post('/api/documentos-flota/guardar-historial', (req, res) => {
    const tdb = (req && req.db) ? req.db : db;
    const d = req.body || {};
    if (!d.placa || !d.tipo_documento) return res.status(400).json({ error: 'Placa y tipo de documento requeridos' });

    const id = `DOC-${Date.now()}-${Math.floor(Math.random()*1000)}`;
    const sql = `INSERT INTO documentos_flota 
        (id, placa, tipo_documento, entidad, nro_constancia, fecha_emision, fecha_vencimiento, pago, asesor, observaciones, usuario)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

    const vals = [
        id,
        d.placa.toUpperCase().trim(),
        d.tipo_documento.trim(),
        d.entidad || null,
        d.nro_constancia || null,
        d.fecha_emision || null,
        d.fecha_vencimiento || null,
        d.pago || null,
        d.asesor || null,
        d.observaciones || null,
        d.usuario || 'SISTEMA'
    ];

    tdb.query(sql, vals, (err) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ ok: true, id });
    });
});

// ── POST /api/documentos-flota/eliminar-documento — Eliminar/Limpiar documento de la flota ──
app.post('/api/documentos-flota/eliminar-documento', async (req, res) => {
    const tdb = (req && req.db) ? req.db : db;
    const { placa, tipoDocKey, urlS3 } = req.body;
    if (!placa || !tipoDocKey) return res.status(400).json({ error: 'Faltan parámetros requeridos (placa, tipoDocKey)' });

    try {
        if (urlS3) {
            const key = s3KeyFromUrl(urlS3);
            if (key) await deleteFromS3(key);
        }

        const camposLimpiar = {
            'SOAT': ['soat_entidad = NULL', 'soat_pago = NULL', 'soat_vencimiento = NULL', 'soat_url = NULL'],
            'REV_TECNICA': ['rt_emision = NULL', 'rt_vencimiento = NULL', 'rt_url = NULL'],
            'TARJETA_PROPIEDAD': ['tc_constancia = NULL', 'tc_vencimiento = NULL', 'tc_url = NULL'],
            'MATPEL': ['matpel_constancia = NULL', 'matpel_vencimiento = NULL', 'matpel_url = NULL'],
            'BONIFICACION': ['boni_emision = NULL', 'boni_vencimiento = NULL', 'boni_url = NULL'],
            'SEG_VEHICULAR': ['sv_entidad = NULL', 'sv_asesor = NULL', 'sv_vencimiento = NULL', 'sv_url = NULL'],
            'SEG_CARRETA': ['sc_entidad = NULL', 'sc_asesor = NULL', 'sc_vencimiento = NULL', 'sc_url = NULL'],
            'FUMIGACION': ['fum_emision = NULL', 'fum_vencimiento = NULL', 'fum_url = NULL'],
            'EXTINTOR': ['ext_emision = NULL', 'ext_vencimiento = NULL', 'ext_url = NULL', 'ext_cantidad = 1']
        };

        const updates = camposLimpiar[tipoDocKey];
        if (updates && updates.length > 0) {
            await new Promise((resolve, reject) => {
                tdb.query(`UPDATE vehiculos_flota SET ${updates.join(', ')} WHERE UPPER(TRIM(placa)) = UPPER(TRIM(?))`, [placa], (err) => {
                    if (err) return reject(err);
                    resolve();
                });
            });
        }

        // Limpiar historial de ese tipo de documento si existe
        tdb.query(`DELETE FROM documentos_flota WHERE UPPER(TRIM(placa)) = UPPER(TRIM(?)) AND (UPPER(TRIM(tipo_documento)) = UPPER(TRIM(?)) OR tipo_documento LIKE ?)`, 
            [placa, tipoDocKey, `%${tipoDocKey}%`], () => {});

        res.json({ ok: true });
    } catch (e) {
        console.error('Error eliminando documento:', e);
        res.status(500).json({ error: e.message });
    }
});

// ── DELETE /api/vehiculos-flota/:placa ────────────────────────────────────────
app.delete('/api/vehiculos-flota/:placa', (req, res) => {
    db.query('DELETE FROM vehiculos_flota WHERE placa=?', [req.params.placa], (err) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ ok: true });
    });
});

// ── POST /api/importarVehiculosFlotaMasivo ────────────────────────────────────
app.post('/api/importarVehiculosFlotaMasivo', async (req, res) => {
    const { registros } = req.body;
    if (!Array.isArray(registros) || !registros.length) {
        return res.status(400).json({ ok: 0, errores: 0, msg: 'Sin registros' });
    }

    const query = `
        INSERT INTO vehiculos_flota (
            placa, tipo, propiedad, empresa, fecha_entrega, anio, modelo, color, marca, chasis,
            tc_constancia, tc_vencimiento,
            soat_entidad, soat_pago, soat_vencimiento,
            matpel_constancia, matpel_vencimiento,
            rt_emision, rt_vencimiento,
            boni_emision, boni_vencimiento,
            sv_entidad, sv_asesor, sv_vencimiento,
            sc_entidad, sc_asesor, sc_vencimiento,
            fum_emision, fum_vencimiento,
            ext_cantidad, ext_emision, ext_vencimiento
        ) VALUES ?
        ON DUPLICATE KEY UPDATE
            tipo=VALUES(tipo), propiedad=VALUES(propiedad), empresa=VALUES(empresa), 
            fecha_entrega=VALUES(fecha_entrega), anio=VALUES(anio), modelo=VALUES(modelo), 
            color=VALUES(color), marca=VALUES(marca), chasis=VALUES(chasis),
            tc_constancia=VALUES(tc_constancia), tc_vencimiento=VALUES(tc_vencimiento),
            soat_entidad=VALUES(soat_entidad), soat_pago=VALUES(soat_pago), soat_vencimiento=VALUES(soat_vencimiento),
            matpel_constancia=VALUES(matpel_constancia), matpel_vencimiento=VALUES(matpel_vencimiento),
            rt_emision=VALUES(rt_emision), rt_vencimiento=VALUES(rt_vencimiento),
            boni_emision=VALUES(boni_emision), boni_vencimiento=VALUES(boni_vencimiento),
            sv_entidad=VALUES(sv_entidad), sv_asesor=VALUES(sv_asesor), sv_vencimiento=VALUES(sv_vencimiento),
            sc_entidad=VALUES(sc_entidad), sc_asesor=VALUES(sc_asesor), sc_vencimiento=VALUES(sc_vencimiento),
            fum_emision=VALUES(fum_emision), fum_vencimiento=VALUES(fum_vencimiento),
            ext_cantidad=VALUES(ext_cantidad), ext_emision=VALUES(ext_emision), ext_vencimiento=VALUES(ext_vencimiento)
    `;

    const cleanDate = (d) => {
        if (d === null || d === undefined || d === '') return null;
        let str = d.toString().trim();
        if (str === '-' || str === '') return null;
        
        // Si Excel lo pasa como número de serie (ej: 45306)
        if (!isNaN(str) && Number(str) > 10000) {
            let date = new Date(Math.round((Number(str) - 25569) * 86400 * 1000));
            return date.toISOString().split('T')[0];
        }

        let p = str.split('/');
        if (p.length === 3) return `${p[2]}-${p[1].padStart(2,'0')}-${p[0].padStart(2,'0')}`; // Convert from DD/MM/YYYY to YYYY-MM-DD
        if (str.includes('-')) return str; // Handle native YYYY-MM-DD if exported like that
        return null;
    };

    let ok = 0, errores = 0;
    const validos = registros.filter(r => {
        const placa = (r['PLACA'] || r.placa || '').toString().trim().toUpperCase();
        if (!placa) { errores++; return false; }
        return true;
    });

    if (validos.length > 0) {
        for (let i = 0; i < validos.length; i += 500) {
            const lote = validos.slice(i, i + 500);
            const vals = lote.map(r => [
                (r['PLACA'] || r.placa || '').toString().trim().toUpperCase(),
                (r['TIPO'] || r.tipo || '').toString().trim(),
                (r['PROPIEDAD'] || r.propiedad || '').toString().trim(),
                (r['EMPRESA'] || r.empresa || '').toString().trim(),
                cleanDate(r['F. ENTREGA'] || r.fecha_entrega || ''),
                r['AÑO'] || r.anio || null,
                (r['MODELO'] || r.modelo || '').toString().trim(),
                (r['COLOR'] || r.color || '').toString().trim(),
                (r['MARCA'] || r.marca || '').toString().trim(),
                (r['SERIE/CHASIS'] || r.chasis || '').toString().trim(),
                
                (r['TC N° CONST.'] || r.tc_constancia || '').toString().trim(),
                cleanDate(r['TC F. VENC.'] || r.tc_vencimiento || ''),
                
                (r['SOAT ENTIDAD'] || r.soat_entidad || '').toString().trim(),
                r['SOAT PAGO'] || r.soat_pago || null,
                cleanDate(r['SOAT F. VENC.'] || r.soat_vencimiento || ''),
                
                (r['MATPEL N° CONST.'] || r.matpel_constancia || '').toString().trim(),
                cleanDate(r['MATPEL F. VENC.'] || r.matpel_vencimiento || ''),
                
                cleanDate(r['RT F. EMISIÓN'] || r.rt_emision || ''),
                cleanDate(r['RT F. VENC.'] || r.rt_vencimiento || ''),
                
                cleanDate(r['BONI F. EMISIÓN'] || r.boni_emision || ''),
                cleanDate(r['BONI F. VENC.'] || r.boni_vencimiento || ''),
                
                (r['SV ENTIDAD'] || r.sv_entidad || '').toString().trim(),
                (r['SV ASESOR'] || r.sv_asesor || '').toString().trim(),
                cleanDate(r['SV F. VENC.'] || r.sv_vencimiento || ''),
                
                (r['SC ENTIDAD'] || r.sc_entidad || '').toString().trim(),
                (r['SC ASESOR'] || r.sc_asesor || '').toString().trim(),
                cleanDate(r['SC F. VENC.'] || r.sc_vencimiento || ''),
                
                cleanDate(r['FUM F. EMISIÓN'] || r.fum_emision || ''),
                cleanDate(r['FUM F. VENC.'] || r.fum_vencimiento || ''),
                
                r['EXT CANTIDAD'] || r.ext_cantidad || 1,
                cleanDate(r['EXT F. EMISIÓN'] || r.ext_emision || ''),
                cleanDate(r['EXT F. VENC.'] || r.ext_vencimiento || '')
            ]);
            try {
                await new Promise((resolve, reject) => {
                    db.query(query, [vals], (err, res) => {
                        if (err) reject(err); else resolve(res);
                    });
                });
                ok += lote.length;
            } catch (error) {
                console.error("Error importando lote de flota:", error);
                return res.status(500).json({ ok: 0, errores: lote.length, msg: error.message });
            }
        }
    }
    res.json({ ok, errores });
});


app.put('/api/placas/:placa', (req, res) => {
    const targetDb = req.db || db;
    const placa   = req.params.placa;
    const usuario = (req.user?.correo || req.body.usuario_autor || '').substring(0, 100);
    const ip      = (req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '').substring(0, 80);
    const campos  = ['cliente','ruc_dni','marca','modelo_uts','tipo','sub_tipo','color',
                     'nro_motor','modelo_motor','nro_caja','nro_corona','nro_vin','configuracion',
                     'tanque_1','tanque_2','tanque_3','capacidad_tanque',
                     'anio','combustible','tara','carga_util','peso_neto','peso_bruto','estado','uts','motora','llantas','en_uso','metrica','wialon_name',
                     'tuc','autorizacion_mtc'];

    targetDb.query('SELECT * FROM placas WHERE placa=?', [placa], (err, rows) => {
        if (err)  return res.status(500).json({ error: err.message });
        if (!rows.length) return res.status(404).json({ error: 'Placa no encontrada' });

        const actual = rows[0];
        const nuevo  = { ...req.body };
        // Un campo que no se envía conserva su valor (antes quedaba vacío). La pantalla actual no tiene
        // campo de métrica: sin esto, cada edición la volvía a 'km'.
        campos.forEach(c => { if (nuevo[c] === undefined) nuevo[c] = actual[c]; });

        const t1 = parseFloat(nuevo.tanque_1) || 0;
        const t2 = parseFloat(nuevo.tanque_2) || 0;
        const t3 = parseFloat(nuevo.tanque_3) || 0;
        if (t1 > 0 || t2 > 0 || t3 > 0) {
            nuevo.capacidad_tanque = String((t1 + t2 + t3) % 1 === 0 ? (t1 + t2 + t3) : (t1 + t2 + t3).toFixed(2));
        }

        // Detectar diferencias campo a campo
        const diffs = [];
        campos.forEach(c => {
            const vAnt = actual[c] == null ? '' : String(actual[c]).trim();
            const vNue = nuevo[c]  == null ? '' : String(nuevo[c]).trim();
            if (vAnt !== vNue) diffs.push([placa, c, vAnt, vNue, usuario, ip]);
        });

        // Actualizar la placa
        const sets = campos.map(c => `${c}=?`).join(', ');
        const vals = campos.map(c => nuevo[c] != null ? String(nuevo[c]).trim() : '');
        targetDb.query(`UPDATE placas SET ${sets} WHERE placa=?`, [...vals, placa], (err2) => {
            if (err2) return res.status(500).json({ error: err2.message });

            // Insertar diffs en auditoría (fire-and-forget)
            if (diffs.length) {
                targetDb.query(
                    'INSERT INTO placa_auditoria (placa, campo, valor_ant, valor_nuevo, usuario, ip) VALUES ?',
                    [diffs], () => {}
                );
                logAudit(usuario, 'placas', 'editar', `Placa ${placa}: ${diffs.map(d => d[1]).join(', ')}`);
                const cambiosPlaca = {};
                diffs.forEach(d => { cambiosPlaca[d[1]] = { from: d[2] || null, to: d[3] || null }; });
                auditar(targetDb, actorDe(req), { action: 'UPDATE', entity: 'vehicle', entityId: placa, summary: `Editó la unidad ${placa}`, changes: cambiosPlaca });
            }
            res.json({ ok: true, cambios: diffs.length });
        });
    });
});

// ── GET /api/placas/:placa/historial ──────────────────────────────────────────
app.get('/api/placas/:placa/historial', (req, res) => {
    (req.db || db).query(
        `SELECT id, campo, valor_ant, valor_nuevo, usuario, ip, fecha
         FROM placa_auditoria
         WHERE placa = ?
         ORDER BY fecha DESC
         LIMIT 100`,
        [req.params.placa],
        (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows);
        }
    );
});

// ============================================================
// MÓDULO ALMACÉN — Tablas (fire-and-forget al arrancar)
// ============================================================
db.query(
    `CREATE TABLE IF NOT EXISTS configuracion_almacen (
        clave       VARCHAR(50)  NOT NULL PRIMARY KEY,
        valor       VARCHAR(500) NOT NULL DEFAULT '',
        descripcion VARCHAR(200)
    )`,
    (e) => {
        if (e) console.warn('CREATE configuracion_almacen:', e.message);
        else {
            console.log('✅ Tabla configuracion_almacen verificada');
            db.query(`INSERT IGNORE INTO configuracion_almacen (clave,valor,descripcion) VALUES ('tipo_cambio','3.70','Tipo de cambio USD → PEN')`,
                (e2) => { if (e2) console.warn('INSERT tipo_cambio:', e2.message); });
        }
    }
);

// ── Tabla de Catálogo de Almacenes (ERP Azkell) ───────────────────
db.query(
    `CREATE TABLE IF NOT EXISTS almacen_almacenes (
        id          INT AUTO_INCREMENT PRIMARY KEY,
        nombre      VARCHAR(100) NOT NULL UNIQUE,
        descripcion VARCHAR(255) NULL,
        es_sistema  TINYINT(1)   NOT NULL DEFAULT 0,
        activo      TINYINT(1)   NOT NULL DEFAULT 1,
        orden       INT          NOT NULL DEFAULT 0,
        created_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at  TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`,
    (e) => {
        if (e) console.warn('CREATE almacen_almacenes:', e.message);
        else {
            console.log('✅ Tabla almacen_almacenes verificada');
            db.query(`INSERT IGNORE INTO almacen_almacenes (id, nombre, descripcion, es_sistema, activo, orden) 
                      VALUES (1, 'Principal', 'Almacén Principal Central del ERP', 1, 1, 1)`, () => {});
        }
    }
);
db.query(
    `CREATE TABLE IF NOT EXISTS proveedores_inv (
        id               VARCHAR(20)  NOT NULL PRIMARY KEY,
        nombre           VARCHAR(200) NOT NULL,
        razon_social     VARCHAR(200),
        tipo_documento   ENUM('RUC','DNI','CE','Otro') DEFAULT 'RUC',
        numero_documento VARCHAR(20),
        telefono         VARCHAR(30),
        email            VARCHAR(150),
        direccion        TEXT,
        estado           ENUM('Activo','Inactivo') DEFAULT 'Activo',
        observaciones    TEXT,
        created_at       TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`,
    (e) => { if (e) console.warn('CREATE proveedores_inv:', e.message); else console.log('✅ Tabla proveedores_inv verificada'); }
);
db.query(
    `CREATE TABLE IF NOT EXISTS proveedor_marcas_inv (
        id           INT AUTO_INCREMENT PRIMARY KEY,
        proveedor_id VARCHAR(20) NOT NULL,
        marca        VARCHAR(100) NOT NULL,
        INDEX idx_prov (proveedor_id)
    )`,
    (e) => { if (e) console.warn('CREATE proveedor_marcas_inv:', e.message); else console.log('✅ Tabla proveedor_marcas_inv verificada'); }
);
db.query(
    `CREATE TABLE IF NOT EXISTS inventario (
        id                   VARCHAR(20)  NOT NULL PRIMARY KEY,
        descripcion          VARCHAR(400) NOT NULL,
        familia              VARCHAR(100),
        sub_familia          VARCHAR(100),
        almacen              VARCHAR(100),
        unidad               VARCHAR(30),
        moneda               ENUM('PEN','USD') NOT NULL DEFAULT 'PEN',
        costo_referencial    DECIMAL(14,4) NOT NULL DEFAULT 0,
        stock_regularizado   DECIMAL(14,4) NOT NULL DEFAULT 0,
        fecha_regularizacion DATE,
        proveedor_id         VARCHAR(20),
        marca                VARCHAR(100),
        activo               TINYINT(1) NOT NULL DEFAULT 1,
        observaciones        TEXT,
        created_at           TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at           TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        INDEX idx_familia (familia),
        INDEX idx_almacen (almacen),
        INDEX idx_activo  (activo)
    )`,
    (e) => { if (e) console.warn('CREATE inventario:', e.message); else console.log('✅ Tabla inventario verificada'); }
);
// ── Migración inventario: agregar columnas nuevas ─────────────────
[
    'ALTER TABLE inventario ADD COLUMN codigo_item    VARCHAR(100)     NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN marca_unidad   VARCHAR(100)     NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN sistema        VARCHAR(100)     NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN sub_sistema    VARCHAR(100)     NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN tipo           ENUM(\'Original\',\'Alternativo\') NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN sub_tipo       ENUM(\'Nuevo\',\'Reparado\') NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN ubicacion      VARCHAR(150)     NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN anaquel        VARCHAR(50)      NULL DEFAULT NULL',
    'ALTER TABLE inventario MODIFY COLUMN anaquel     VARCHAR(50)      NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN stock_min      DECIMAL(14,4)    NOT NULL DEFAULT 0',
    'ALTER TABLE inventario ADD COLUMN stock_max      DECIMAL(14,4)    NOT NULL DEFAULT 0',
    'ALTER TABLE inventario ADD COLUMN estado_art     VARCHAR(50)      NULL DEFAULT \'Activo\'',
    'ALTER TABLE inventario ADD COLUMN codigo_barras  VARCHAR(100)     NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN imagen_url     TEXT             NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN articulo       VARCHAR(300)     NULL DEFAULT NULL',
    'ALTER TABLE inventario ADD COLUMN codigo_articulo VARCHAR(100)    NULL DEFAULT NULL',
].forEach(sql => {
    db.query(sql, (e) => {
        if (e && e.code !== 'ER_DUP_FIELDNAME') console.warn('ALTER inventario:', e.message);
    });
});
// Ampliar marca_unidad a TEXT para soportar JSON de múltiples marcas
db.query('ALTER TABLE inventario MODIFY COLUMN marca_unidad TEXT NULL DEFAULT NULL', () => {});
db.query(
    `CREATE TABLE IF NOT EXISTS entradas_inv (
        id                   VARCHAR(20) NOT NULL PRIMARY KEY,
        fecha                DATE        NOT NULL,
        proveedor_id         VARCHAR(20),
        proveedor_nombre     VARCHAR(200),
        documento_referencia VARCHAR(100),
        moneda               ENUM('PEN','USD') NOT NULL DEFAULT 'PEN',
        tipo_cambio          DECIMAL(8,4),
        total_pen            DECIMAL(14,4) NOT NULL DEFAULT 0,
        observaciones        TEXT,
        creado_por           VARCHAR(100),
        created_at           TIMESTAMP NOT NULL DEFAULT NOW(),
        INDEX idx_fecha (fecha)
    )`,
    (e) => { if (e) console.warn('CREATE entradas_inv:', e.message); else console.log('✅ Tabla entradas_inv verificada'); }
);
db.query(
    `CREATE TABLE IF NOT EXISTS detalle_entradas_inv (
        id             INT AUTO_INCREMENT PRIMARY KEY,
        entrada_id     VARCHAR(20)  NOT NULL,
        inventario_id  VARCHAR(20)  NOT NULL,
        descripcion    VARCHAR(400),
        cantidad       DECIMAL(14,4) NOT NULL,
        costo_unitario DECIMAL(14,4) NOT NULL DEFAULT 0,
        moneda         ENUM('PEN','USD') NOT NULL DEFAULT 'PEN',
        importe        DECIMAL(14,4) NOT NULL DEFAULT 0,
        INDEX idx_entrada (entrada_id),
        INDEX idx_item    (inventario_id)
    )`,
    (e) => { if (e) console.warn('CREATE detalle_entradas_inv:', e.message); else console.log('✅ Tabla detalle_entradas_inv verificada'); }
);
db.query(
    `CREATE TABLE IF NOT EXISTS salidas_inv (
        id             VARCHAR(20)  NOT NULL PRIMARY KEY,
        fecha          DATE         NOT NULL,
        tipo_destino   ENUM('Vehiculo','Personal') NOT NULL,
        placa          VARCHAR(20),
        responsable    VARCHAR(150),
        responsable_id INT,
        moneda         ENUM('PEN','USD') NOT NULL DEFAULT 'PEN',
        tipo_cambio    DECIMAL(8,4),
        total_pen      DECIMAL(14,4) NOT NULL DEFAULT 0,
        observaciones  TEXT,
        creado_por     VARCHAR(100),
        created_at     TIMESTAMP NOT NULL DEFAULT NOW(),
        INDEX idx_fecha (fecha),
        INDEX idx_placa (placa)
    )`,
    (e) => { if (e) console.warn('CREATE salidas_inv:', e.message); else console.log('✅ Tabla salidas_inv verificada'); }
);
// Migraciones: columnas para Req/Salidas OT
db.query(`ALTER TABLE salidas_inv ADD COLUMN ticket_ot VARCHAR(30) DEFAULT NULL`, (e) => {
    if (e && !e.message.includes('Duplicate column')) console.warn('ALTER salidas_inv ticket_ot:', e.message);
});
db.query(`ALTER TABLE salidas_inv ADD COLUMN estado VARCHAR(20) NOT NULL DEFAULT 'Despachado'`, (e) => {
    if (e && !e.message.includes('Duplicate column')) console.warn('ALTER salidas_inv estado:', e.message);
});
db.query(`ALTER TABLE salidas_inv ADD INDEX idx_ticket_ot (ticket_ot)`, (e) => {});
// inventario_id en detalle_salidas_inv puede ser null (para ítems sin código)
db.query(`ALTER TABLE detalle_salidas_inv MODIFY COLUMN inventario_id VARCHAR(20) NULL DEFAULT NULL`, (e) => {
    if (e && !e.message.includes('errno: 150')) console.warn('ALTER detalle_salidas_inv inv_id:', e.message);
});
db.query(
    `CREATE TABLE IF NOT EXISTS detalle_salidas_inv (
        id             INT AUTO_INCREMENT PRIMARY KEY,
        salida_id      VARCHAR(20)  NOT NULL,
        inventario_id  VARCHAR(20)  NOT NULL,
        descripcion    VARCHAR(400),
        cantidad       DECIMAL(14,4) NOT NULL,
        costo_unitario DECIMAL(14,4) NOT NULL DEFAULT 0,
        moneda         ENUM('PEN','USD') NOT NULL DEFAULT 'PEN',
        importe        DECIMAL(14,4) NOT NULL DEFAULT 0,
        INDEX idx_salida (salida_id),
        INDEX idx_item   (inventario_id)
    )`,
    (e) => { if (e) console.warn('CREATE detalle_salidas_inv:', e.message); else console.log('✅ Tabla detalle_salidas_inv verificada'); }
);

// ── Tabla de Recepciones de Órdenes de Compra (ERP Azkell) ───────────────
db.query(
    `CREATE TABLE IF NOT EXISTS recepciones_oc (
        id              INT AUTO_INCREMENT PRIMARY KEY,
        oc_id           VARCHAR(50)   NOT NULL,
        fecha_recepcion DATETIME      NOT NULL,
        usuario         VARCHAR(150)  NULL,
        almacen         VARCHAR(100)  NULL DEFAULT 'ALM CENTRAL',
        sustento_url    TEXT          NULL,
        observacion     TEXT          NULL,
        tipo_recepcion  ENUM('PARCIAL','TOTAL') NOT NULL DEFAULT 'TOTAL',
        created_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_rec_oc (oc_id),
        INDEX idx_rec_fecha (fecha_recepcion)
    )`,
    (e) => { if (e) console.warn('CREATE recepciones_oc:', e.message); else console.log('✅ Tabla recepciones_oc verificada'); }
);

db.query(
    `CREATE TABLE IF NOT EXISTS detalle_recepciones_oc (
        id                INT AUTO_INCREMENT PRIMARY KEY,
        recepcion_id      INT           NOT NULL,
        oc_id             VARCHAR(50)   NOT NULL,
        inventario_id     VARCHAR(20)   NULL,
        descripcion       VARCHAR(400)  NULL,
        cantidad_recibida DECIMAL(14,4) NOT NULL,
        costo_unitario    DECIMAL(14,4) NOT NULL DEFAULT 0,
        moneda            VARCHAR(10)   NOT NULL DEFAULT 'PEN',
        almacen           VARCHAR(100)  NULL DEFAULT 'ALM CENTRAL',
        INDEX idx_drec_rec (recepcion_id),
        INDEX idx_drec_oc (oc_id),
        INDEX idx_drec_item (inventario_id)
    )`,
    (e) => { 
        if (e) console.warn('CREATE detalle_recepciones_oc:', e.message); 
        else {
            console.log('✅ Tabla detalle_recepciones_oc verificada');
        }
    }
);

// ── Reparar inventario_id NULL en detalle existentes ────────────────────
// Actualiza filas cuyo inventario_id es NULL usando la descripción como clave
db.query(
    `UPDATE detalle_salidas_inv d
     JOIN inventario i ON i.descripcion = d.descripcion AND i.activo = 1
     SET d.inventario_id = i.id
     WHERE d.inventario_id IS NULL AND d.descripcion IS NOT NULL`,
    (e) => { if (e) console.warn('Repair detalle_salidas_inv:', e.message); else console.log('✅ Reparados inventario_id NULL en detalle_salidas_inv'); }
);
db.query(
    `UPDATE detalle_entradas_inv d
     JOIN inventario i ON i.descripcion = d.descripcion AND i.activo = 1
     SET d.inventario_id = i.id
     WHERE d.inventario_id IS NULL AND d.descripcion IS NOT NULL`,
    (e) => { if (e) console.warn('Repair detalle_entradas_inv:', e.message); else console.log('✅ Reparados inventario_id NULL en detalle_entradas_inv'); }
);

// ── Helper: generar código secuencial para Almacén ───────────────────────
function _generarCodigoAlmacen(tipo, anio, cb, tdb = db) {
    const tablas = { INV: 'inventario', SERV: 'inventario', ENT: 'entradas_inv', SAL: 'salidas_inv', SA: 'salidas_inv', PROV: 'proveedores_inv' };
    const tabla = tablas[tipo];
    const prefix = anio ? `${tipo}-${anio}-` : `${tipo}-`;
    tdb.query(
        `SELECT id FROM \`${tabla}\` WHERE id LIKE ? ORDER BY CAST(SUBSTRING_INDEX(id, '-', -1) AS UNSIGNED) DESC LIMIT 1`,
        [prefix + '%'],
        (err, rows) => {
            if (err) return cb(err);
            let num = 1;
            const last = rows[0]?.id;
            if (last) { const p = last.split('-'); num = parseInt(p[p.length - 1], 10) + 1; }
            const pad = anio ? 5 : 4;
            cb(null, prefix + String(num).padStart(pad, '0'));
        }
    );
}

// ── Reparación de Servicios creados con prefijo INV- ───────────────────────
db.query(
    `SELECT id, descripcion, articulo FROM inventario WHERE id LIKE 'INV-%' AND (tipo = 'Servicio' OR tipo = 'SERV' OR articulo LIKE 'Servicio%' OR descripcion LIKE 'Servicio%')`,
    (err, rows) => {
        if (!err && rows && rows.length > 0) {
            rows.forEach(r => {
                const oldId = r.id;
                _generarCodigoAlmacen('SERV', null, (e2, newId) => {
                    if (!e2 && newId) {
                        db.query('UPDATE inventario SET id = ?, tipo = "Servicio", unidad = COALESCE(NULLIF(unidad, ""), "Servicio") WHERE id = ?', [newId, oldId], (e3) => {
                            if (!e3) {
                                db.query('UPDATE detalle_entradas_inv SET inventario_id = ? WHERE inventario_id = ?', [newId, oldId]);
                                db.query('UPDATE detalle_salidas_inv SET inventario_id = ? WHERE inventario_id = ?', [newId, oldId]);
                                console.log(`✅ Corregido servicio ${oldId} -> ${newId} (${r.descripcion})`);
                            }
                        });
                    }
                });
            });
        }
    }
);

// ============================================================
// RUTAS MODULARIZADAS
// ============================================================
const almacenRoutes = require('./routes/almacen')(db, _multerInv, logAudit, _generarCodigoAlmacen);
app.use('/api/almacen', almacenRoutes);

// (tallerRoutes ya fue montado antes del legacy wildcard — ver arriba)


// ── Integraciones API (GET / PUT) ────────────────────────────────
// Secretos: la lista nunca trae el valor completo. Solo indica si está configurado y, si el valor es largo, los últimos 4 caracteres.
const CLAVES_SECRETAS = ['docs_ext_token', 'wialon_token', 'sunat_clave_sol', 'sunat_client_secret', 'apisunat_persona_token', 'apisunat_prueba_persona_token', 'sire_clave_sol', 'sire_client_secret'];
const MASCARA = '••••';
const enmascararSecreto = (v) => {
    const texto = v ? String(v) : '';
    return { valor: texto ? MASCARA + (texto.length >= 12 ? texto.slice(-4) : '') : null, configurado: !!texto };
};

app.get('/api/integraciones', (req, res) => {
    db.query('SELECT clave, valor, descripcion, actualizado_por, actualizado_en FROM integraciones_api ORDER BY id', (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows.map(r => (CLAVES_SECRETAS.includes(r.clave) ? { ...r, ...enmascararSecreto(r.valor) } : r)));
    });
});

app.put('/api/integraciones', (req, res) => {
    const { clave, valor, actualizado_por } = req.body;
    if (!clave) return res.status(400).json({ error: 'clave requerida' });
    // Un secreto vacío o con la máscara de GET no se escribe: no borra ni pisa el valor guardado
    if (CLAVES_SECRETAS.includes(clave) && (!valor || String(valor).startsWith(MASCARA))) return res.json({ ok: true, sinCambios: true });
    db.query(
        `INSERT INTO integraciones_api (clave, valor, actualizado_por)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE valor = VALUES(valor), actualizado_por = VALUES(actualizado_por), actualizado_en = NOW()`,
        [clave, valor || null, actualizado_por || null],
        (err) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true });
        }
    );
});

// ============================================================
// 🚀 EL PUENTE DE LECTURA A MYSQL (Legacy)
// Módulo Directorio de Clientes (Fase 1 - ERP)
app.use('/api/clientes', require('./routes/clientes')(db, logAudit));
app.use('/api/disponibilidad-flota', require('./routes/disponibilidad')(db, logAudit));
app.use('/api/neumaticos', require('./routes/neumaticos')(db, broadcast, logAudit));
app.use('/api/neumaticos', require('./routes/neumaticos-ciclo')(db));
const combustibleRouter = require('./routes/combustible')(db, broadcast, logAudit);
app.use('/api/combustible', combustibleRouter);
// Guías de remisión (Operaciones): registro de las GRE de los clientes y vínculo con el servicio. Va antes de /api/operaciones.
app.use('/api/operaciones/vales', require('./routes/vales_viaje')(db, logAudit));
// Documentos de flota de la API externa de Marsisa (copia de solo consulta en su propia tabla). Va antes de /api/operaciones.
app.use('/api/operaciones/docs-marsisa', require('./routes/docs-marsisa')(db, logAudit));
// Conducción por RPM (solo Marsisa): lecturas de RPM por rango y modelo de motor desde Wialon
// Hojas de ruta de los conductores (solo Marsisa): plantillas por cliente y tipo de unidad, PDF por viaje
app.use('/api/operaciones/hojas-ruta', require('./routes/hojas-ruta')(db, logAudit));
app.use('/api/operaciones/conduccion-rpm', require('./routes/conduccion-rpm')(db, logAudit, combustibleRouter.helpers));
app.use('/api/operaciones/gre', require('./routes/gre_pdf')(db, logAudit));
app.use('/api/operaciones/gre', require('./routes/gre')(db, logAudit));
// Puntos de carga y descarga de cada cliente (catálogo para llenar las guías). Va antes de /api/operaciones.
app.use('/api/operaciones/puntos', require('./routes/puntos')(db, logAudit));
app.use('/api/operaciones', require('./routes/operaciones')(db, broadcast, logAudit, { recorridoWialon: combustibleRouter.recorridoWialon }));
app.use('/api/guias-remision', require('./routes/guias_remision')(db, broadcast, logAudit));
app.use('/api/guia-transportista', require('./routes/guia_transportista')(db, broadcast, logAudit));
app.use('/api/guia-remitente', require('./routes/guia_remitente')(db, broadcast, logAudit));

// Tipo de cambio oficial de SUNAT del día (caché diaria); la recepción en dólares lo precarga
const { tipoCambioSunat } = require('./services/tipo_cambio');
app.get('/api/tipo-cambio/sunat', async (req, res) => {
    try {
        res.json({ ok: true, ...(await tipoCambioSunat(undefined, req.query.fecha ? String(req.query.fecha).slice(0, 10) : null)) });
    } catch (err) {
        res.status(503).json({ ok: false, error: 'No se pudo consultar el tipo de cambio de SUNAT: ' + err.message });
    }
});
// Datos de una empresa por su RUC (SUNAT): razón social, dirección y estado. Lo usa la pantalla Empresa para autocompletar.
const { consultarRuc } = require('./services/consulta_ruc');
app.get('/api/consulta-ruc/:ruc', verifyToken, async (req, res) => {
    try {
        res.json({ ok: true, ...(await consultarRuc(String(req.params.ruc || '').trim())) });
    } catch (err) {
        const status = err.status || 503;
        res.status(status).json({ ok: false, error: status === 503 ? 'No se pudo consultar SUNAT ahora. Completa los datos a mano.' : err.message });
    }
});
app.use('/api/tesoreria/cuentas-bancarias', require('./routes/cuentas_bancarias')(db, logAudit));
app.use('/api/solicitudes', require('./routes/solicitudes')(db, logAudit, _generarCodigoAlmacen));
app.use('/api/rentabilidad', require('./routes/rentabilidad')(db));
// Facturación electrónica (APISUNAT): factura, boleta y nota de crédito
app.use('/api/facturacion', require('./routes/facturacion')(db, logAudit));
// SIRE de SUNAT: credenciales (cifradas) y prueba de conexión directa con SUNAT
app.use('/api/sire', require('./routes/sire')(db, logAudit));
// Documentos de flota de otra empresa por API externa (Marsisa): solo lectura, configurada por empresa en Integraciones
app.use('/api/docs-externos', require('./routes/docs-externos')(db, logAudit));
// Contabilidad: copia local del SIRE de SUNAT (ventas y compras)
app.use('/api/contabilidad', require('./routes/contabilidad')(db, logAudit));
app.use('/api/tesoreria/caja-chica', require('./routes/caja_chica')(db, broadcast, logAudit));
// Tesorería › Detracciones: reportes, cruce con el SIRE y configuración (antes de /api/tesoreria)
app.use('/api/tesoreria/detracciones', require('./routes/detracciones')(db));
app.use('/api/tesoreria', require('./routes/tesoreria')(db, broadcast, logAudit));
app.use('/api/rrhh', require('./routes/rrhh')(db, broadcast, logAudit));
app.use('/api/telemetria', require('./routes/telemetria')(db));
app.use('/api/fallas', require('./routes/fallas')(db));
// Indicadores del menú (un número por sección, solo lectura)
app.use('/api/nav', require('./routes/nav-indicadores')(db));
app.use('/api/inicio', require('./routes/inicio')(db));
app.use('/api/2fa', require('./routes/auth2fa')(db));
app.use('/api/asistente', require('./routes/asistente')(db));
require('./services/voz_piper').precalentar(); // voz del asistente lista desde el arranque

// Módulo Órdenes de Compra y Aprobación Móvil vía WhatsApp (Magic Link)
app.get('/aprobaciones/oc', (req, res) => {
    res.sendFile(path.join(__dirname, 'web', 'aprobacion_oc.html'));
});
app.get('/qr-whatsapp', (req, res) => {
    res.sendFile(path.join(__dirname, 'web', 'qr_whatsapp.html'));
});
app.get('/api/whatsapp/qr', async (req, res) => {
    try {
        const { ensureInstanceExists } = require('./services/whatsappService');
        const evoUrl = (process.env.EVOLUTION_API_URL || 'http://82.39.109.226:8085').replace(/\/$/, '');
        const evoKey = process.env.EVOLUTION_API_KEY || 'AZKELL_ERP_WA_SECRET_2026';
        
        // Modelo A: Instancia por cada empresa / tenant (ej: marsisa_bot)
        const tenantSlug = req.tenantSlug || (req.headers.host ? req.headers.host.split('.')[0] : null);
        const evoInstance = (tenantSlug && !['admin', 'master', 'localhost', '82', 'app', 'azkell'].includes(tenantSlug)) 
            ? `${tenantSlug}_bot` 
            : (process.env.EVOLUTION_INSTANCE || 'marsisa_bot');

        // Asegurar que la instancia de esta empresa esté creada en Evolution API
        await ensureInstanceExists(evoInstance);

        // Obtener datos del receptor y nombre de la empresa
        let empresaNombre = req.tenantInfo?.nombre_empresa || (tenantSlug ? tenantSlug.toUpperCase() : 'Azkell ERP');
        let receptorTelefono = process.env.GERENCIA_WHATSAPP || process.env.OWNER_WHATSAPP || '';
        let receptorNombre = 'Gerencia General';
        let tesoreriaTelefono = process.env.TESORERIA_WHATSAPP || '';
        let tesoreriaNombre = 'Tesorería / Pagos';
        let almacenTelefono = process.env.ALMACEN_WHATSAPP || '';
        let almacenNombre = 'Almacén / Logística';

        if (req.db) {
            try {
                const [cfg] = await req.db.promise().query(
                    "SELECT clave, valor FROM configuracion_erp WHERE clave IN ('empresa_nombre', 'gerencia_whatsapp', 'aprobador_whatsapp', 'gerencia_nombre', 'tesoreria_whatsapp', 'tesoreria_nombre', 'almacen_whatsapp', 'almacen_nombre')"
                );
                (cfg || []).forEach(r => {
                    if (r.clave === 'empresa_nombre' && r.valor) empresaNombre = r.valor;
                    if ((r.clave === 'gerencia_whatsapp' || r.clave === 'aprobador_whatsapp') && r.valor) receptorTelefono = r.valor;
                    if (r.clave === 'gerencia_nombre' && r.valor) receptorNombre = r.valor;
                    if (r.clave === 'tesoreria_whatsapp' && r.valor) tesoreriaTelefono = r.valor;
                    if (r.clave === 'tesoreria_nombre' && r.valor) tesoreriaNombre = r.valor;
                    if (r.clave === 'almacen_whatsapp' && r.valor) almacenTelefono = r.valor;
                    if (r.clave === 'almacen_nombre' && r.valor) almacenNombre = r.valor;
                });
            } catch(e) {}
        }

        const response = await fetch(`${evoUrl.replace(/\/$/, '')}/instance/connect/${evoInstance}`, {
            headers: { 'apikey': evoKey }
        });
        const data = await response.json();
        
        const extraInfo = {
            instance: evoInstance,
            empresa_nombre: empresaNombre,
            receptor_telefono: receptorTelefono,
            receptor_nombre: receptorNombre,
            tesoreria_telefono: tesoreriaTelefono,
            tesoreria_nombre: tesoreriaNombre,
            almacen_telefono: almacenTelefono,
            almacen_nombre: almacenNombre
        };

        if (data && data.instance && data.instance.state === 'open') {
            return res.json({ status: 'CONNECTED', ...extraInfo });
        }
        res.json({ ...data, ...extraInfo });
    } catch(err) {
        console.error('Error generando QR de WhatsApp:', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/whatsapp/config-receptor', async (req, res) => {
    try {
        const { telefono, nombre, tesoreria_telefono, tesoreria_nombre, almacen_telefono, almacen_nombre } = req.body;
        const tdb = req.db || db;
        if (!tdb) return res.status(500).json({ error: 'Base de datos no disponible' });
        const promiseDb = typeof tdb.promise === 'function' ? tdb.promise() : tdb;

        if (telefono !== undefined) {
            const cleanPhone = String(telefono || '').trim();
            await promiseDb.query(
                "INSERT INTO configuracion_erp (clave, valor) VALUES ('gerencia_whatsapp', ?) ON DUPLICATE KEY UPDATE valor = ?",
                [cleanPhone, cleanPhone]
            );
        }
        if (nombre !== undefined) {
            const cleanName = String(nombre || '').trim();
            await promiseDb.query(
                "INSERT INTO configuracion_erp (clave, valor) VALUES ('gerencia_nombre', ?) ON DUPLICATE KEY UPDATE valor = ?",
                [cleanName, cleanName]
            );
        }

        if (tesoreria_telefono !== undefined) {
            const cleanTesoPhone = String(tesoreria_telefono || '').trim();
            await promiseDb.query(
                "INSERT INTO configuracion_erp (clave, valor) VALUES ('tesoreria_whatsapp', ?) ON DUPLICATE KEY UPDATE valor = ?",
                [cleanTesoPhone, cleanTesoPhone]
            );
        }
        if (tesoreria_nombre !== undefined) {
            const cleanTesoName = String(tesoreria_nombre || '').trim();
            await promiseDb.query(
                "INSERT INTO configuracion_erp (clave, valor) VALUES ('tesoreria_nombre', ?) ON DUPLICATE KEY UPDATE valor = ?",
                [cleanTesoName, cleanTesoName]
            );
        }

        if (almacen_telefono !== undefined) {
            const cleanAlmPhone = String(almacen_telefono || '').trim();
            await promiseDb.query(
                "INSERT INTO configuracion_erp (clave, valor) VALUES ('almacen_whatsapp', ?) ON DUPLICATE KEY UPDATE valor = ?",
                [cleanAlmPhone, cleanAlmPhone]
            );
        }
        if (almacen_nombre !== undefined) {
            const cleanAlmName = String(almacen_nombre || '').trim();
            await promiseDb.query(
                "INSERT INTO configuracion_erp (clave, valor) VALUES ('almacen_nombre', ?) ON DUPLICATE KEY UPDATE valor = ?",
                [cleanAlmName, cleanAlmName]
            );
        }

        if (logAudit) {
            logAudit(req, 'WHATSAPP', 'CONFIGURAR_CONTACTOS', `Actualizados contactos WhatsApp: Gerencia (${nombre || telefono || '—'}), Tesorería (${tesoreria_nombre || tesoreria_telefono || '—'}), Almacén (${almacen_nombre || almacen_telefono || '—'})`);
        }

        return res.json({ success: true, message: 'Contactos de WhatsApp guardados exitosamente.' });
    } catch (err) {
        console.error('Error guardando configuración de contactos WhatsApp:', err.message);
        return res.status(500).json({ error: 'Error guardando contactos: ' + err.message });
    }
});
app.use(require('./routes/ordenes_compra')(db, broadcast, logAudit));

const legacyRoutes = require('./routes/legacy')(db, broadcast, logAudit);
app.use('/api/script', legacyRoutes);
app.use('/api', legacyRoutes);

// ── GPS por empresa: snapshot diario de km (00:05 Lima = 05:05 UTC) y precarga de Wialon al arrancar ──
async function gpsDeTodasLasEmpresas() {
    const [empresas] = await getMasterPool().promise().query("SELECT slug, db_name FROM empresas WHERE estado = 'activo'").catch(() => [[]]);
    for (const e of empresas || []) {
        await tenantStorage.run(getTenantPool(e.db_name), () => legacyRoutes.snapshotGpsEmpresa(e.slug));
    }
}
function programarGpsNocturno() {
    const ahora = new Date();
    const prox = new Date(Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth(), ahora.getUTCDate(), 5, 5));
    if (prox <= ahora) prox.setUTCDate(prox.getUTCDate() + 1);
    setTimeout(() => {
        gpsDeTodasLasEmpresas().catch(e => console.warn('Snapshot GPS nocturno:', e.message));
        setInterval(() => gpsDeTodasLasEmpresas().catch(e => console.warn('Snapshot GPS nocturno:', e.message)), 24 * 60 * 60 * 1000);
    }, prox - ahora);
}
programarGpsNocturno();

// Recorridos del día anterior de cada unidad: 03:30 hora de Lima (08:30 UTC). Se apaga con PRECALCULO_RECORRIDOS=0.
async function recorridosDeTodasLasEmpresas() {
    const [empresas] = await getMasterPool().promise().query("SELECT slug, db_name FROM empresas WHERE estado = 'activo'").catch(() => [[]]);
    for (const e of empresas || []) {
        try {
            const r = await tenantStorage.run(getTenantPool(e.db_name), () => legacyRoutes.precalcularRecorridos(e.slug));
            console.log('[recorridos]', e.slug, JSON.stringify(r));
        } catch (err) { console.warn('[recorridos]', e.slug, err.message); }
    }
}
// Histórico de recorridos: al arrancar, y en segundo plano, el servidor guarda todos los días cerrados desde el 01/01/2026 (RECORRIDOS_HISTORICO_DESDE) de cada unidad,
// del más reciente al más antiguo. Se retoma solo tras cada reinicio (lo ya guardado se salta). Se apaga con RECORRIDOS_HISTORICO=0.
// Las empresas que comparten la cuenta de Wialon de Marsisa (RECORRIDOS_COPIAR_DE_MARSISA, por defecto yoguitransport y trahesa) reciben copia de lo de Marsisa y
// solo piden a Wialon lo que falte.
let historicoRecorridosEnCurso = false;
async function copiarRecorridos(origen, destino) {
    const { listarUnidadesGps } = require('./services/wialon_unidades');
    const poolDestino = getTenantPool(destino.db_name);
    const ids = (await listarUnidadesGps(poolDestino)).map(u => u.id);
    if (!ids.length) return 0;
    const ok = n => /^[A-Za-z0-9_]+$/.test(String(n));
    if (!ok(origen.db_name) || !ok(destino.db_name)) return 0;
    const [r] = await poolDestino.promise().query(
        `INSERT IGNORE INTO \`${destino.db_name}\`.gps_recorrido_dia (placa, fecha, unit_id, puntos, km, datos)
         SELECT placa, fecha, unit_id, puntos, km, datos FROM \`${origen.db_name}\`.gps_recorrido_dia WHERE unit_id IN (?)`, [ids]);
    return r.affectedRows || 0;
}
async function historicoRecorridosTodas() {
    if (process.env.RECORRIDOS_HISTORICO === '0' || historicoRecorridosEnCurso) return;
    historicoRecorridosEnCurso = true;
    try {
        const desde = process.env.RECORRIDOS_HISTORICO_DESDE || '2026-01-01';
        const dependientes = String(process.env.RECORRIDOS_COPIAR_DE_MARSISA ?? 'yoguitransport,trahesa').split(',').map(s => s.trim()).filter(Boolean);
        const [empresas] = await getMasterPool().promise().query("SELECT slug, db_name FROM empresas WHERE estado = 'activo'").catch(() => [[]]);
        const lista = empresas || [];
        const correr = (e) => tenantStorage.run(getTenantPool(e.db_name), () => legacyRoutes.precalcularRecorridos(e.slug, {
            desde, limiteMs: 72 * 3600 * 1000, regenerar: process.env.RECORRIDOS_REGENERAR === '1',
            alAvanzar: p => console.log(`[histórico recorridos] ${e.slug}: ${p.hechos} consultados (con datos ${p.conDatos}, ya estaban ${p.yaEstaban}) · va por ${p.fecha}`),
        })).then(r => console.log('[histórico recorridos]', e.slug, 'FIN', JSON.stringify(r))).catch(err => console.warn('[histórico recorridos]', e.slug, err.message));
        const marsisa = lista.find(e => e.slug === 'marsisa');
        const propias = lista.filter(e => !dependientes.includes(e.slug));
        const tareas = new Map(propias.map(e => [e.slug, correr(e)]));
        await Promise.all([
            ...tareas.values(),
            ...lista.filter(e => dependientes.includes(e.slug)).map(async e => {
                if (marsisa) {
                    await tareas.get('marsisa');
                    try { console.log('[histórico recorridos]', e.slug, 'copiados desde Marsisa:', await copiarRecorridos(marsisa, e)); } catch (err) { console.warn('[histórico recorridos] copia', e.slug, err.message); }
                }
                await correr(e);
            }),
        ]);
    } finally { historicoRecorridosEnCurso = false; }
}
if (process.env.RECORRIDOS_HISTORICO !== '0') setTimeout(() => historicoRecorridosTodas().catch(e => console.warn('Histórico de recorridos:', e.message)), 2 * 60 * 1000);

if (process.env.PRECALCULO_RECORRIDOS !== '0') {
    const ahora = new Date();
    const prox = new Date(Date.UTC(ahora.getUTCFullYear(), ahora.getUTCMonth(), ahora.getUTCDate(), 8, 30));
    if (prox <= ahora) prox.setUTCDate(prox.getUTCDate() + 1);
    setTimeout(() => {
        recorridosDeTodasLasEmpresas();
        setInterval(recorridosDeTodasLasEmpresas, 24 * 60 * 60 * 1000);
    }, prox - ahora);
}

// Telemetría de viajes de Marsisa (CAN y RPM): cada 20 minutos guarda los viajes recientes ya terminados, para que la pantalla los muestre al instante.
// Se apaga con PRECALCULO_TELEMETRIA=0. Va de a un viaje por vez y entra por la misma cola que las consultas de la pantalla.
if (process.env.PRECALCULO_TELEMETRIA !== '0') {
    const vuelta = async () => {
        try {
            const { getAllActiveTenants } = require('./services/tenant_master');
            const marsisa = (await getAllActiveTenants()).find(t => String(t.slug).toLowerCase() === 'marsisa');
            if (marsisa) await require('./services/telemetria_viaje').precalcular(marsisa.pool, combustibleRouter.helpers);
        } catch (e) { console.warn('Precálculo de telemetría:', e.message); }
    };
    setTimeout(() => { vuelta(); setInterval(vuelta, 20 * 60 * 1000); }, 3 * 60 * 1000);
}

// OT de consumibles del mes (placa TALLER): se cierra sola al terminar el mes y se abre la del mes nuevo. Se apaga con OT_CONSUMIBLES=0.
require('./services/ot_consumibles').programar(async () => {
    const { getAllActiveTenants } = require('./services/tenant_master');
    return (await getAllActiveTenants()).map(t => ({ slug: t.slug, pool: t.pool }));
});

// Padrones de la SUNAT (buenos contribuyentes, agentes de retención y de percepción): marcan a los proveedores con RUC.
// Domingos 04:00 Lima, solo en producción. Se apaga con PADRONES_SUNAT=0.
require('./services/padrones_sunat').programar(async () => {
    const { getAllActiveTenants } = require('./services/tenant_master');
    return (await getAllActiveTenants()).map(t => ({ slug: t.slug, pool: t.pool }));
});

// Notificaciones: resumen diario de documentos de flota por vencer o vencidos (7:00 hora de Lima, por empresa)
require('./services/notificaciones_eventos').programarVencimientos(async () => {
    const { getAllActiveTenants } = require('./services/tenant_master');
    return (await getAllActiveTenants()).map(t => ({ db: t.pool, nombre: t.nombre_empresa }));
});
// Fotos del inventario: al arrancar se bajan todas de S3 y quedan listas en el servidor, para que nadie espere al abrir el inventario
setTimeout(async () => {
    try {
        const { getAllActiveTenants } = require('./services/tenant_master');
        const { s3KeyFromUrl } = require('./utils/s3');
        const fotos = require('./services/fotos_cache');
        for (const t of await getAllActiveTenants()) {
            const p = typeof t.pool.promise === 'function' ? t.pool.promise() : t.pool;
            const [rows] = await p.query("SELECT imagen_url FROM inventario WHERE imagen_url IS NOT NULL AND imagen_url <> ''");
            await fotos.precalentar(rows.map(r => s3KeyFromUrl(r.imagen_url)));
        }
        console.log('[fotos] inventario listo en el servidor');
    } catch (e) { console.warn('[fotos] precarga:', e.message); }
}, 8000);
setTimeout(() => gpsDeTodasLasEmpresas().catch(e => console.warn('Precarga GPS:', e.message)), 15000);

// 4. Encender Servidor
app.listen(process.env.PORT || 3000, () => {
    console.log('🚀 Servidor Backend de Azkell corriendo');
    // Migración: fecha_trabajo debe ser DATETIME (puede estar como DATE en DBs antiguas)
    db.query("ALTER TABLE trabajos_ot MODIFY COLUMN fecha_trabajo DATETIME NULL", (e) => {
        if (e) console.warn('ALTER fecha_trabajo (puede ignorarse si ya es DATETIME):', e.message);
    });
    // Migración: añadir ticket_ot a ot_backlog si no existe (compatible MySQL 5.7+)
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='ot_backlog' AND COLUMN_NAME='ticket_ot'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE ot_backlog ADD COLUMN ticket_ot VARCHAR(50) DEFAULT NULL", () => {});
            }
        }
    );
    // Migración: añadir motivo_anulacion a salidas_inv si no existe (compatible MySQL 5.7+)
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='salidas_inv' AND COLUMN_NAME='motivo_anulacion'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE salidas_inv ADD COLUMN motivo_anulacion VARCHAR(255) DEFAULT NULL", () => {});
            }
        }
    );
    // Migración: añadir estado y motivo_anulacion a entradas_inv si no existe
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='entradas_inv' AND COLUMN_NAME='estado'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE entradas_inv ADD COLUMN estado VARCHAR(50) DEFAULT NULL, ADD COLUMN motivo_anulacion VARCHAR(255) DEFAULT NULL", () => {});
            }
        }
    );
    // Migración: añadir columnas de archivos a entradas_inv
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='entradas_inv' AND COLUMN_NAME='url_voucher'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE entradas_inv ADD COLUMN url_voucher TEXT DEFAULT NULL, ADD COLUMN url_cotizacion TEXT DEFAULT NULL, ADD COLUMN url_factura TEXT DEFAULT NULL", () => {});
            }
        }
    );
    // Migración: añadir motivo y placa a entradas_inv
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='entradas_inv' AND COLUMN_NAME='motivo_entrada'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE entradas_inv ADD COLUMN motivo_entrada VARCHAR(255) DEFAULT NULL, ADD COLUMN placa VARCHAR(50) DEFAULT NULL", () => {});
            }
        }
    );
    // Migración: añadir tipo_orden, condicion_pago, dias_credito a entradas_inv
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='entradas_inv' AND COLUMN_NAME='tipo_orden'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE entradas_inv ADD COLUMN tipo_orden VARCHAR(50) DEFAULT 'Orden de compra', ADD COLUMN condicion_pago VARCHAR(50) DEFAULT 'Al contado', ADD COLUMN dias_credito INT DEFAULT 30", () => {});
            }
        }
    );
    // Migración: añadir ot_id a entradas_inv para Órdenes de Servicio
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='entradas_inv' AND COLUMN_NAME='ot_id'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE entradas_inv ADD COLUMN ot_id VARCHAR(50) NULL", () => {});
            }
        }
    );
    // Migración: añadir nuevos campos de Orden de Compra a entradas_inv
    const camposOC = [
        { col: 'serie', def: 'VARCHAR(20) DEFAULT NULL' },
        { col: 'numero_correlativo', def: 'VARCHAR(50) DEFAULT NULL' },
        { col: 'dias_pagar', def: 'INT DEFAULT 0' },
        { col: 'prioridad', def: 'VARCHAR(30) DEFAULT \'Normal\'' },
        { col: 'cuenta_bancaria_proveedor', def: 'VARCHAR(150) DEFAULT NULL' },
        { col: 'cuenta_bancaria_empresa', def: 'VARCHAR(150) DEFAULT NULL' },
        { col: 'solicitante', def: 'VARCHAR(150) DEFAULT NULL' },
        { col: 'estado_factura', def: 'VARCHAR(50) DEFAULT \'Pendiente\'' }
    ];
    camposOC.forEach(c => {
        db.query(
            `SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='entradas_inv' AND COLUMN_NAME='${c.col}'`,
            (e, r) => {
                if (!e && r && r[0] && r[0].cnt === 0) {
                    db.query(`ALTER TABLE entradas_inv ADD COLUMN ${c.col} ${c.def}`, () => {});
                }
            }
        );
    });

    // Migración: Crear tabla proveedor_cuentas_bancarias si no existe
    db.query(`
        CREATE TABLE IF NOT EXISTS proveedor_cuentas_bancarias (
            id INT AUTO_INCREMENT PRIMARY KEY,
            proveedor_id VARCHAR(20) NOT NULL,
            banco VARCHAR(100) NOT NULL,
            moneda VARCHAR(20) DEFAULT 'SOLES',
            tipo_cuenta ENUM('CUENTA CORRIENTE', 'CUENTA DE AHORROS', 'CUENTA REMUNERADA') NOT NULL,
            numero_cuenta VARCHAR(100) NOT NULL,
            detraccion TINYINT(1) DEFAULT 0,
            estado TINYINT(1) DEFAULT 1,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_prov_cuenta (proveedor_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `, (e) => {
        if (e) console.warn('CREATE proveedor_cuentas_bancarias:', e.message);
        else console.log('✅ Tabla proveedor_cuentas_bancarias verificada');
        // Asegurar columna moneda si ya existía la tabla sin ella
        db.query(
            "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='proveedor_cuentas_bancarias' AND COLUMN_NAME='moneda'",
            (eCol, rCol) => {
                if (!eCol && rCol && rCol[0] && rCol[0].cnt === 0) {
                    db.query("ALTER TABLE proveedor_cuentas_bancarias ADD COLUMN moneda VARCHAR(20) DEFAULT 'SOLES'", (eAlt) => {
                        if (eAlt) console.warn('ALTER proveedor_cuentas_bancarias ADD moneda:', eAlt.message);
                        else console.log('✅ Columna moneda añadida a proveedor_cuentas_bancarias');
                    });
                }
            }
        );
    });

    // Migración: añadir url_firma a inspecciones si no existe
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='inspecciones' AND COLUMN_NAME='url_firma'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE inspecciones ADD COLUMN url_firma LONGTEXT DEFAULT NULL", () => {});
            }
        }
    );
    // Migración: añadir orden a cat_rampas si no existe
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cat_rampas' AND COLUMN_NAME='orden'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE cat_rampas ADD COLUMN orden INT NOT NULL DEFAULT 0", () => {});
            }
        }
    );
    // Migración: crear tabla vehiculos_flota si no existe
    db.query(`
        CREATE TABLE IF NOT EXISTS vehiculos_flota (
            -- Datos Generales
            placa VARCHAR(10) PRIMARY KEY,
            tipo VARCHAR(50) DEFAULT NULL,
            propiedad VARCHAR(50) DEFAULT 'PROPIA',
            empresa VARCHAR(100) DEFAULT 'MARSISA',
            fecha_entrega DATE DEFAULT NULL,
            anio INT(4) DEFAULT NULL,
            marca VARCHAR(50) DEFAULT NULL,
            modelo VARCHAR(50) DEFAULT NULL,
            color VARCHAR(50) DEFAULT NULL,
            chasis VARCHAR(100) DEFAULT NULL,

            -- 1. Tarjeta Circulación
            tc_vencimiento DATE DEFAULT NULL,
            tc_constancia VARCHAR(50) DEFAULT NULL,

            -- 2. SOAT
            soat_entidad VARCHAR(50) DEFAULT NULL,
            soat_pago DECIMAL(10,2) DEFAULT NULL,
            soat_vencimiento DATE DEFAULT NULL,

            -- 3. MATPEL
            matpel_constancia VARCHAR(50) DEFAULT NULL,
            matpel_vencimiento DATE DEFAULT NULL,

            -- 4. Revisión Técnica (CITV)
            rt_emision DATE DEFAULT NULL,
            rt_vencimiento DATE DEFAULT NULL,

            -- 5. Bonificación
            boni_emision DATE DEFAULT NULL,
            boni_vencimiento DATE DEFAULT NULL,

            -- 6. Seguro Vehicular
            sv_entidad VARCHAR(50) DEFAULT NULL,
            sv_asesor VARCHAR(100) DEFAULT NULL,
            sv_vencimiento DATE DEFAULT NULL,

            -- 7. Seguro de Carga
            sc_entidad VARCHAR(50) DEFAULT NULL,
            sc_asesor VARCHAR(100) DEFAULT NULL,
            sc_vencimiento DATE DEFAULT NULL,

            -- 8. Fumigación
            fum_emision DATE DEFAULT NULL,
            fum_vencimiento DATE DEFAULT NULL,

            -- 9. Extintores
            ext_emision DATE DEFAULT NULL,
            ext_vencimiento DATE DEFAULT NULL,
            ext_cantidad INT DEFAULT 1,

            -- Auditoría
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            
            -- Wialon (GPS)
            wialon_name VARCHAR(100) DEFAULT NULL
        )
    `, (e) => {
        if (e) console.error("Error creando tabla vehiculos_flota:", e.message);
    });
    // Migración: añadir wialon_name a vehiculos_flota
    db.query(
        "SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='vehiculos_flota' AND COLUMN_NAME='wialon_name'",
        (e, r) => {
            if (!e && r && r[0] && r[0].cnt === 0) {
                db.query("ALTER TABLE vehiculos_flota ADD COLUMN wialon_name VARCHAR(100) DEFAULT NULL", () => {});
            }
        }
    );
});


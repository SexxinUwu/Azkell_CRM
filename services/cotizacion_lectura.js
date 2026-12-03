// Lee la cotización de un proveedor (PDF o foto) con Gemini y devuelve proveedor, condiciones y filas para llenar la orden de compra.
// No guarda nada: la persona revisa y vincula cada fila con un artículo del almacén antes de generar la orden.
const MODELOS = (process.env.GEMINI_MODEL && process.env.GEMINI_MODEL.trim() || 'gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-3.8-flash')
    .split(',').map(m => m.trim()).filter(Boolean);

const aviso = (mensaje, status = 400) => Object.assign(new Error(mensaje), { status });
const texto = (v, max = 200) => { const t = v == null ? '' : String(v).replace(/\s+/g, ' ').trim(); return t && t.toLowerCase() !== 'null' ? t.slice(0, max) : null; };
const numero = v => {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    const s = String(v ?? '').replace(/[^\d.,-]/g, '');
    if (!s) return null;
    // 1.234,56 → 1234.56 · 1,234.56 → 1234.56 · 12,5 → 12.5
    const normal = /,\d{1,2}$/.test(s) && !/\.\d{1,2}$/.test(s) ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
    const n = Number(normal);
    return Number.isFinite(n) ? n : null;
};
const r2 = n => Math.round(n * 100) / 100;
const r4 = n => Math.round(n * 10000) / 10000;
const fechaISO = v => { const m = /(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? '')); if (m) return `${m[1]}-${m[2]}-${m[3]}`; const n = /(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})/.exec(String(v ?? '')); return n ? `${n[3]}-${n[2].padStart(2, '0')}-${n[1].padStart(2, '0')}` : null; };

const INSTRUCCIONES = `Eres un lector de cotizaciones y proformas de proveedores del Perú (repuestos, filtros, llantas, lubricantes, servicios de taller). Devuelve SOLO un JSON con estas claves (null si no se ve):
{
 "proveedor_nombre": "razón social del proveedor que emite la cotización (no la del cliente)",
 "proveedor_ruc": "RUC de 11 dígitos del proveedor (no el del cliente)",
 "numero": "número de la cotización o proforma",
 "fecha": "AAAA-MM-DD",
 "moneda": "SOLES o DOLARES",
 "precios_incluyen_igv": true si los precios unitarios de las filas ya incluyen IGV, false si son valor de venta sin IGV (el IGV se suma al final),
 "condicion_pago": "CONTADO o CREDITO",
 "dias_credito": número de días de crédito si es a crédito,
 "subtotal": valor de venta total sin IGV,
 "igv": monto del IGV,
 "total": importe total a pagar,
 "items": [
   { "codigo": "código o número de parte del artículo tal como figura (ej. LF9009, P550881). null si no tiene",
     "descripcion": "descripción del artículo tal como figura",
     "marca": "marca si figura",
     "cantidad": número,
     "unidad": "UND, JGO, GLN, etc.",
     "precio_unitario": precio unitario tal como figura en la fila (después del descuento de la fila si lo hay),
     "importe": importe total de la fila tal como figura }
 ]
}
Reglas: copia lo que ves, no inventes ni completes. Una fila por artículo, en el mismo orden del documento; no incluyas filas de subtotal, IGV, total, flete ni notas. El cliente es quien recibe la cotización: no lo confundas con el proveedor. Si una fila no tiene código, deja "codigo" en null y no lo saques de la descripción salvo que sea claramente un número de parte. Comprueba cantidad × precio_unitario ≈ importe en cada fila. Para decidir precios_incluyen_igv compara la suma de importes con el subtotal (sin IGV) y con el total (con IGV). Números con punto decimal, sin símbolo de moneda ni separador de miles.`;

async function llamarIA(buffer, mimetype, traza) {
    const clave = process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim();
    if (!clave) throw aviso('La lectura con IA no está disponible (falta configurar GEMINI_API_KEY). Llena la orden a mano.', 503);
    const cuerpo = JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: INSTRUCCIONES }, { inlineData: { mimeType: mimetype, data: buffer.toString('base64') } }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0 },
    });
    let ultimo = 'No se pudo leer la cotización.';
    for (let ronda = 0; ronda < 3; ronda++) {
        let saturado = false;
        for (const modelo of MODELOS) {
            const t0 = Date.now();
            try {
                const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': clave }, body: cuerpo, signal: AbortSignal.timeout(45000),
                });
                const data = await res.json().catch(() => null);
                // Registro de uso de la IA (Sistema › Uso de la IA)
                if (traza) { const u = (data && data.usageMetadata) || {}; traza.llamadas.push({ modelo, estado: res.status, ms: Date.now() - t0, tokens_entrada: u.promptTokenCount || 0, tokens_salida: u.candidatesTokenCount || 0, tokens_pensamiento: u.thoughtsTokenCount || 0 }); if (res.ok) { traza.modelo = modelo; traza.tokens.entrada += u.promptTokenCount || 0; traza.tokens.salida += u.candidatesTokenCount || 0; traza.tokens.pensamiento += u.thoughtsTokenCount || 0; } }
                if (!res.ok) console.warn(`[cotizacion-ia] ${modelo} ronda ${ronda + 1}: HTTP ${res.status} ${data && data.error ? String(data.error.message).slice(0, 200) : ''}`);
                if (res.status === 429) { ultimo = 'La IA llegó a su límite por hoy. Llena la orden a mano.'; continue; }
                if (res.status === 503 || res.status === 500) { saturado = true; ultimo = 'La IA está saturada. Vuelve a intentarlo en un minuto o llena la orden a mano.'; continue; }
                if (!res.ok) { ultimo = (data && data.error && data.error.message) ? String(data.error.message).slice(0, 160) : `Error ${res.status}`; continue; }
                const textos = ((data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts) || []).filter(p => p.text && !p.thought).map(p => p.text).join('');
                return JSON.parse(textos.replace(/^```json\s*|```$/g, '').trim());
            } catch (e) {
                if (traza) traza.llamadas.push({ modelo, estado: `sin_respuesta (${e.name})`, ms: Date.now() - t0 });
                saturado = true;
                console.warn(`[cotizacion-ia] ${modelo} ronda ${ronda + 1}: ${e.name} ${String(e.message).slice(0, 120)}`);
                ultimo = e.name === 'TimeoutError' ? 'La IA tardó demasiado. Vuelve a intentarlo o llena la orden a mano.' : (e instanceof SyntaxError ? 'La IA respondió algo que no se pudo leer. Vuelve a intentarlo.' : (ultimo || e.message));
            }
        }
        if (!saturado) break;
        await new Promise(r => setTimeout(r, 4000 * (ronda + 1)));
    }
    throw aviso(ultimo, 502);
}

/** Deja solo las claves esperadas, con su tipo, y completa lo que se deduce en cada fila (importe = cantidad × precio) */
function limpiar(j) {
    j = j && typeof j === 'object' ? j : {};
    const items = (Array.isArray(j.items) ? j.items : []).slice(0, 200).map(it => {
        it = it && typeof it === 'object' ? it : {};
        let cantidad = numero(it.cantidad);
        let pu = numero(it.precio_unitario);
        let importe = numero(it.importe);
        if (importe == null && cantidad != null && pu != null) importe = r2(cantidad * pu);
        if (pu == null && cantidad && importe != null) pu = r4(importe / cantidad);
        if (cantidad == null && pu && importe != null) cantidad = r4(importe / pu);
        return {
            codigo: texto(it.codigo, 60),
            descripcion: texto(it.descripcion, 250),
            marca: texto(it.marca, 80),
            cantidad: cantidad != null && cantidad > 0 ? cantidad : 1,
            unidad: texto(it.unidad, 20),
            precio_unitario: pu != null && pu >= 0 ? pu : 0,
            importe: importe != null && importe >= 0 ? importe : 0,
        };
    }).filter(it => it.descripcion || it.codigo);
    const subtotal = numero(j.subtotal);
    const igv = numero(j.igv);
    const total = numero(j.total);
    let incluyeIgv = typeof j.precios_incluyen_igv === 'boolean' ? j.precios_incluyen_igv : null;
    // Se confirma con las sumas: si los importes suman el subtotal, los precios no tienen IGV; si suman el total, sí lo tienen
    const suma = items.reduce((a, it) => a + it.importe, 0);
    const cerca = (a, b) => a != null && b != null && b > 0 && Math.abs(a - b) <= Math.max(0.5, b * 0.01);
    if (cerca(suma, subtotal) && !cerca(suma, total)) incluyeIgv = false;
    else if (cerca(suma, total) && !cerca(suma, subtotal)) incluyeIgv = true;
    const credito = /CR[EÉ]D/i.test(String(j.condicion_pago || '')) || (numero(j.dias_credito) || 0) > 0;
    return {
        proveedor_nombre: texto(j.proveedor_nombre, 200),
        proveedor_ruc: (String(j.proveedor_ruc ?? '').replace(/\D/g, '').match(/^\d{11}$/) || [null])[0],
        numero: texto(j.numero, 60),
        fecha: fechaISO(j.fecha),
        moneda: /D[OÓ]L|USD|US\$/i.test(String(j.moneda || '')) ? 'USD' : 'PEN',
        precios_incluyen_igv: incluyeIgv,
        condicion_pago: credito ? 'A crédito' : (j.condicion_pago ? 'Al contado' : null),
        dias_credito: credito ? (Math.round(numero(j.dias_credito) || 0) || null) : null,
        subtotal, igv, total,
        items,
    };
}

async function leerCotizacion(buffer, mimetype, traza = null) {
    if (!/^image\/|application\/pdf/.test(mimetype || '')) throw aviso('Sube el PDF o una foto (JPG, PNG) de la cotización.');
    return limpiar(await llamarIA(buffer, mimetype, traza));
}

module.exports = { leerCotizacion, limpiar };

'use strict';
// Consultas del asistente (segunda tanda): taller y disponibilidad, compras, neumáticos, viajes, tesorería, combustible,
// personal, inspecciones e incidencias, recorridos, solicitudes y aprobaciones, siniestros y KPIs, facturación, terceros y permisos.
// Mismas reglas que asistente-consultas.js: SQL fijo escrito aquí, parámetros validados, permisos por consulta, solo lectura.
// Recibe los ayudantes de asistente-consultas.js para no duplicarlos.

const NOMBRE_MODULO = require('../services/permisos_nombres');

module.exports = function consultasExtra(h) {
  const { db_query, ErrorConsulta, placaDeArgs, limiteDeArgs, rangoDeArgs, rangoParams, texto, dinero, fechaCorta, SQL_PLACA } = h;

  const hoyLima = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Lima' });
  const sumarDias = (iso, n) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
  const FECHA = /^\d{4}-\d{2}-\d{2}$/;
  const fechaArg = (v) => (typeof v === 'string' && FECHA.test(v) ? v : hoyLima());
  const sinTabla = (e) => e && (e.code === 'ER_NO_SUCH_TABLE' || e.code === 'ER_BAD_FIELD_ERROR');
  const diasEntre = (a, b) => Math.round((new Date(b) - new Date(a)) / 86_400_000);
  const horas = (ms) => Math.round((ms / 3_600_000) * 10) / 10;

  // Situación de una llanta (misma regla que routes/neumaticos-ciclo.js › situacionLlanta)
  function situacionLlanta(codigo, ciclo, almacen, id) {
    if (!String(codigo || '').trim() && ciclo !== 'desechado') return String(id || '').startsWith('PROV-') ? 'provisional' : 'sin_codigo';
    if (ciclo === 'en_almacen') return 'disponible';
    if (ciclo === 'en_unidad') return 'en_actividad';
    if (ciclo === 'en_reencauche') return Number(almacen) === 1146 ? 'enviar_reforma' : 'en_reformadora';
    if (ciclo === 'desechado') return Number(almacen) === 1148 ? 'desactivacion' : 'esperando_descarte';
    return ciclo || 'desconocida';
  }
  const ALMACEN = { 100: 'Nuevas', 1142: 'Reencauche', 1144: 'Reparadas', 1146: 'Retén', 1148: 'Scrap' };

  const OT_ABIERTA = "('En Proceso','Pausada','Abierto','Pendiente')";

  return {
    // ─────────────────────────────── P1 ───────────────────────────────
    unidades_en_taller: {
      permiso: ['ot.ver', 'status_rampa.ver', 'trabajos_ot.ver', 'reportes_ot.ver', 'mant_dashboard.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver el taller. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'unidades_en_taller',
        description: 'Qué unidades están en el taller ahora: órdenes de trabajo abiertas de toda la flota (en proceso, pausadas, abiertas o pendientes) con desde cuándo y su motivo de pausa, y las rampas ocupadas en este momento.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      async ejecutar(args, db) {
        const ots = await db_query(db,
          `SELECT o.id_ot, o.placa, o.estado, o.fecha_ingreso, o.sistema, o.motivo_pausa1, o.motivo_pausa2, o.motivo_pausa3, c.nombre AS situacion
           FROM ordenes_trabajo o LEFT JOIN cat_situaciones c ON c.id = o.id_situacion
           WHERE o.estado IN ${OT_ABIERTA} ORDER BY o.fecha_ingreso`, []).catch(async () => db_query(db,
          `SELECT id_ot, placa, estado, fecha_ingreso, sistema, motivo_pausa1, motivo_pausa2, motivo_pausa3 FROM ordenes_trabajo WHERE estado IN ${OT_ABIERTA} ORDER BY fecha_ingreso`, []));
        const rampas = await db_query(db,
          `SELECT rampa, placa, situacion, fecha_ingreso, hora_ingreso, conductor FROM taller_rampas WHERE estado = 'Activo' ORDER BY rampa`, []).catch(() => []);
        const hoy = hoyLima();
        return {
          ot_abiertas: ots.length,
          por_estado: ots.reduce((a, o) => { a[o.estado] = (a[o.estado] || 0) + 1; return a; }, {}),
          ordenes: ots.slice(0, 40).map(o => ({
            ot: o.id_ot, placa: o.placa, estado: o.estado, sistema: texto(o.sistema, 60), situacion: o.situacion || null,
            desde: fechaCorta(o.fecha_ingreso), dias_en_taller: o.fecha_ingreso ? diasEntre(fechaCorta(o.fecha_ingreso), hoy) : null,
            motivo_pausa: o.estado === 'Pausada' ? texto(o.motivo_pausa3 || o.motivo_pausa2 || o.motivo_pausa1, 120) || null : null,
          })),
          rampas_ocupadas: rampas.length,
          rampas: rampas.map(r => ({ rampa: r.rampa, placa: r.placa, situacion: texto(r.situacion, 60), desde: fechaCorta(r.fecha_ingreso), conductor: texto(r.conductor, 60) || null })),
        };
      },
    },

    disponibilidad_flota: {
      permiso: ['disponibilidad.ver', 'placas.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver la disponibilidad. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'disponibilidad_flota',
        description: 'Disponibilidad de la flota según la pantalla Disponibilidad: cuántas unidades hay en cada estado (por ejemplo En Ruta, En Base, Disponible) y cuáles son, con su conductor y ubicación anotada.',
        parameters: {
          type: 'OBJECT',
          properties: {
            estado: { type: 'STRING', description: 'Solo las unidades en ese estado, por ejemplo "En Ruta", "En Base" o "Disponible". Omitir para ver todas.' },
            limite: { type: 'INTEGER', description: 'Cuántas unidades listar (por defecto 10, máximo 50).' },
          },
        },
      },
      async ejecutar(args, db) {
        const filas = await db_query(db,
          `SELECT placa_camion, placa_carreta, tipo_unidad, estado_unidad, conductor_asignado, conductor_eventual, ubicacion_manual, observaciones, fecha_actualizacion
           FROM flota_disponibilidad ORDER BY estado_unidad, placa_camion`, []).catch(e => { if (sinTabla(e)) return []; throw e; });
        if (!filas.length) throw new ErrorConsulta('La pantalla Disponibilidad no tiene unidades registradas en esta empresa.');
        const conteo = filas.reduce((a, f) => { const k = f.estado_unidad || 'Sin estado'; a[k] = (a[k] || 0) + 1; return a; }, {});
        const est = texto(args.estado, 30).toLowerCase();
        const lista = filas.filter(f => !est || String(f.estado_unidad || '').toLowerCase() === est);
        return {
          unidades: filas.length, por_estado: conteo, actualizado: fechaCorta(filas.reduce((m, f) => (f.fecha_actualizacion > m ? f.fecha_actualizacion : m), filas[0].fecha_actualizacion)),
          lista: lista.slice(0, limiteDeArgs(args)).map(f => ({
            placa: f.placa_camion || f.placa_carreta, carreta: f.placa_camion ? (f.placa_carreta || null) : null, tipo: f.tipo_unidad || null, estado: f.estado_unidad,
            conductor: texto(f.conductor_asignado || f.conductor_eventual, 60) || null, ubicacion: texto(f.ubicacion_manual, 100) || null,
          })),
        };
      },
    },

    orden_compra: {
      permiso: ['ent_inv.ver', 'rec_compras.ver', 'gerencia_aprobaciones_oc.ver', 'tesoreria_pago_req.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver órdenes de compra. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'orden_compra',
        description: 'Órdenes de compra y de servicio. Con un código (por ejemplo ENT-2026-00500) da su estado, proveedor, monto, si ya se pagó (total o en partes) y si ya se recibió. Sin código, lista las que están por aprobar, por pagar o por recibir. Estados: Registrado = por aprobar; Aprobado = aprobada y por pagar; Procesado = pagada; Rechazado y Anulado.',
        parameters: {
          type: 'OBJECT',
          properties: {
            codigo: { type: 'STRING', description: 'Código de la orden, por ejemplo ENT-2026-00500. También vale solo el número (500).' },
            pendiente: { type: 'STRING', enum: ['por_aprobar', 'por_pagar', 'por_recibir'], description: 'Qué lista de pendientes. Omitir si se da un código.' },
            proveedor: { type: 'STRING', description: 'Nombre o parte del nombre del proveedor para filtrar.' },
            limite: { type: 'INTEGER', description: 'Cuántas órdenes listar (por defecto 10, máximo 50).' },
          },
        },
      },
      async ejecutar(args, db) {
        const pagos = async (ids) => {
          if (!ids.length) return {};
          const r = await db_query(db, `SELECT entrada_id, COUNT(*) n, SUM(parte) parte FROM entradas_inv_pagos WHERE entrada_id IN (?) GROUP BY entrada_id`, [ids]).catch(() => []);
          return Object.fromEntries(r.map(x => [x.entrada_id, x]));
        };
        const recibidas = async (ids) => {
          if (!ids.length) return new Set();
          const r = await db_query(db, `SELECT DISTINCT oc_id FROM recepciones_oc WHERE oc_id IN (?)`, [ids]).catch(() => []);
          return new Set(r.map(x => x.oc_id));
        };
        const forma = (o, pg, rec) => ({
          codigo: o.id, tipo: o.tipo_orden, estado: o.estado, fecha: fechaCorta(o.fecha), proveedor: texto(o.proveedor_nombre, 80),
          moneda: o.moneda, total_soles: dinero(o.total_pen), motivo: texto(o.motivo_entrada, 80) || null, placa: o.placa || null, ot: o.ot_id || null,
          solicitante: texto(o.solicitante, 60) || null, aprobada_el: fechaCorta(o.fecha_aprobacion) || null,
          pagada_el: fechaCorta(o.fecha_pago) || null, pagos_parciales: pg ? Number(pg.n) : 0,
          recibida: o.tipo_orden === 'Orden de servicio' ? 'no aplica (servicio)' : rec.has(o.id) ? 'sí' : 'no',
          motivo_anulacion: texto(o.motivo_anulacion, 120) || null,
        });
        const cols = 'id, tipo_orden, estado, fecha, proveedor_nombre, moneda, total_pen, motivo_entrada, placa, ot_id, solicitante, fecha_aprobacion, fecha_pago, motivo_anulacion';
        if (args.codigo) {
          const raw = String(args.codigo).toUpperCase().replace(/\s+/g, '');
          const num = (raw.match(/(\d{1,5})$/) || [])[1];
          const filas = await db_query(db, `SELECT ${cols} FROM entradas_inv WHERE id = ? OR (? IS NOT NULL AND id LIKE CONCAT('%-', LPAD(?, 5, '0'))) ORDER BY created_at DESC LIMIT 3`, [raw, num || null, num || '']);
          if (!filas.length) throw new ErrorConsulta(`No encontré la orden ${args.codigo}.`);
          const ids = filas.map(f => f.id); const pg = await pagos(ids); const rec = await recibidas(ids);
          return { ordenes: filas.map(o => forma(o, pg[o.id], rec)) };
        }
        const w = []; const p = [];
        if (args.pendiente === 'por_aprobar') w.push("estado = 'Registrado'");
        else if (args.pendiente === 'por_pagar') w.push("estado = 'Aprobado'");
        else if (args.pendiente === 'por_recibir') w.push("estado IN ('Aprobado','Procesado') AND tipo_orden <> 'Orden de servicio' AND id NOT IN (SELECT oc_id FROM recepciones_oc WHERE oc_id IS NOT NULL)");
        else w.push("estado IN ('Registrado','Aprobado')");
        if (args.proveedor) { w.push('proveedor_nombre LIKE ?'); p.push(`%${texto(args.proveedor, 60)}%`); }
        const filas = await db_query(db, `SELECT ${cols} FROM entradas_inv WHERE ${w.join(' AND ')} ORDER BY fecha DESC`, p);
        const lim = filas.slice(0, limiteDeArgs(args));
        const ids = lim.map(f => f.id); const pg = await pagos(ids); const rec = await recibidas(ids);
        return {
          filtro: args.pendiente || 'por aprobar y por pagar', coincidencias: filas.length,
          total_soles: dinero(filas.reduce((a, f) => a + Number(f.total_pen || 0), 0)),
          ordenes: lim.map(o => forma(o, pg[o.id], rec)),
        };
      },
    },

    neumaticos_situacion: {
      permiso: ['neumaticos.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver neumáticos. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'neumaticos_situacion',
        description: 'Neumáticos de la empresa: cuántas llantas hay en cada situación (disponible, en actividad, enviar a reforma, en reformadora, esperando descarte, desactivación, sin código, provisional) y en cada almacén (100 Nuevas, 1142 Reencauche, 1144 Reparadas, 1146 Retén, 1148 Scrap); las montadas con poco remanente; una llanta buscada por su código de fuego; y el último código de fuego asignado.',
        parameters: {
          type: 'OBJECT',
          properties: {
            codigo: { type: 'STRING', description: 'Código de fuego o código de la llanta, por ejemplo R2600087 o PROV-ATD983-1.' },
            situacion: { type: 'STRING', enum: ['disponible', 'en_actividad', 'enviar_reforma', 'en_reformadora', 'esperando_descarte', 'desactivacion', 'sin_codigo', 'provisional'], description: 'Listar las llantas de esa situación.' },
            remanente_maximo_mm: { type: 'NUMBER', description: 'Listar las llantas montadas con remanente igual o menor a estos mm (por ejemplo 4 o 6).' },
            limite: { type: 'INTEGER', description: 'Cuántas llantas listar (por defecto 10, máximo 50).' },
          },
        },
      },
      async ejecutar(args, db) {
        const cols = 'id_neumatico, codigo_llanta, marca, modelo, medida, vida, remanente_actual, placa_actual, posicion_actual, estado_ciclo, almacen_id';
        const forma = (l) => ({
          codigo: l.codigo_llanta || l.id_neumatico, situacion: situacionLlanta(l.codigo_llanta, l.estado_ciclo, l.almacen_id, l.id_neumatico),
          almacen: l.almacen_id ? `${l.almacen_id} ${ALMACEN[l.almacen_id] || ''}`.trim() : null, placa: l.placa_actual || null, posicion: l.posicion_actual || null,
          marca: l.marca || '', modelo: l.modelo || '', medida: l.medida || '', vida: l.vida || '', remanente_mm: l.remanente_actual != null ? Number(l.remanente_actual) : null,
        });
        if (args.codigo) {
          const c = String(args.codigo).toUpperCase().trim();
          const r = await db_query(db, `SELECT ${cols} FROM neumaticos_hoja_vida WHERE UPPER(codigo_llanta) = ? OR UPPER(id_neumatico) = ? LIMIT 1`, [c, c]);
          if (!r.length) throw new ErrorConsulta(`No encontré la llanta ${args.codigo}.`);
          return { llanta: forma(r[0]) };
        }
        const todas = await db_query(db, `SELECT ${cols} FROM neumaticos_hoja_vida`, []);
        const conSit = todas.map(l => ({ l, s: situacionLlanta(l.codigo_llanta, l.estado_ciclo, l.almacen_id, l.id_neumatico) }));
        const porSituacion = conSit.reduce((a, x) => { a[x.s] = (a[x.s] || 0) + 1; return a; }, {});
        const porAlmacen = todas.filter(l => l.estado_ciclo !== 'en_unidad' && l.almacen_id).reduce((a, l) => { const k = `${l.almacen_id} ${ALMACEN[l.almacen_id] || ''}`.trim(); a[k] = (a[k] || 0) + 1; return a; }, {});
        const [sec] = await db_query(db, 'SELECT anio, ultimo FROM neumaticos_codigo_fuego_secuencia ORDER BY anio DESC LIMIT 1', []).catch(() => []);
        const [cfg] = await db_query(db, 'SELECT letra FROM neumaticos_codigo_fuego_config WHERE id = 1', []).catch(() => []);
        const ultimo = sec && cfg && cfg.letra ? `${cfg.letra}${String(sec.anio).slice(-2)}${String(sec.ultimo).padStart(5, '0')}` : null;
        let lista = [];
        if (args.situacion) lista = conSit.filter(x => x.s === args.situacion).map(x => x.l);
        else if (Number.isFinite(Number(args.remanente_maximo_mm))) {
          const mm = Number(args.remanente_maximo_mm);
          lista = todas.filter(l => l.estado_ciclo === 'en_unidad' && l.remanente_actual != null && Number(l.remanente_actual) > 0 && Number(l.remanente_actual) <= mm)
            .sort((a, b) => Number(a.remanente_actual) - Number(b.remanente_actual));
        }
        return {
          llantas_total: todas.length, por_situacion: porSituacion, en_almacenes: porAlmacen,
          ultimo_codigo_de_fuego: ultimo, retén_mm: 4,
          ...(lista.length || args.situacion || args.remanente_maximo_mm != null ? { coincidencias: lista.length, llantas: lista.slice(0, limiteDeArgs(args)).map(forma) } : {}),
        };
      },
    },

    viajes_del_dia: {
      permiso: ['op_programacion.ver', 'op_ordenes_viaje.ver', 'op_ordenes_servicio.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver Operaciones. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'viajes_del_dia',
        description: 'Viajes de un día (por defecto hoy, hora de Lima): órdenes de viaje con placa, conductor, ruta y estado (incluye las órdenes de viaje de Marsisa si la empresa las tiene), y los servicios que aún no se entregan.',
        parameters: {
          type: 'OBJECT',
          properties: {
            fecha: { type: 'STRING', description: 'Fecha AAAA-MM-DD. Omitir para hoy.' },
            placa: { type: 'STRING', description: 'Solo los viajes de esta placa.' },
          },
        },
      },
      async ejecutar(args, db) {
        const fecha = fechaArg(args.fecha);
        const placa = args.placa ? placaDeArgs(args) : null;
        const fp = placa ? ` AND (${SQL_PLACA('placa_tracto')} = ? OR ${SQL_PLACA('placa_remolque')} = ?)` : '';
        const pp = placa ? [placa, placa] : [];
        const ops = await db_query(db,
          `SELECT viaje, fecha_viaje, conductor, placa_tracto, placa_remolque, ruta, origen, destino, estado, fecha_inicio, fecha_fin
           FROM operaciones_ordenes_viaje WHERE DATE(fecha_viaje) = ?${fp} ORDER BY fecha_viaje`, [fecha, ...pp]).catch(e => { if (sinTabla(e)) return []; throw e; });
        const mar = await db_query(db,
          `SELECT viaje, fecha_viaje, conductor, placa_tracto, placa_remolque, ruta, origen, destino, estado
           FROM marsisa_ordenes_viaje WHERE DATE(fecha_viaje) = ?${fp} ORDER BY fecha_viaje`, [fecha, ...pp]).catch(e => { if (sinTabla(e)) return []; throw e; });
        const servicios = await db_query(db,
          `SELECT codigo_orden, cliente_nombre, origen, destino, fecha_entrega, estado_servicio FROM operaciones_ordenes_servicio
           WHERE COALESCE(estado_servicio, '') NOT IN ('Entregado','ENTREGADO','Anulado','ANULADO','Facturado','FACTURADO') ORDER BY fecha_entrega LIMIT 30`, []).catch(e => { if (sinTabla(e)) return []; throw e; });
        const forma = (v) => ({ viaje: v.viaje, hora: v.fecha_viaje ? new Date(v.fecha_viaje).toISOString().slice(11, 16) : null, placa: v.placa_tracto, carreta: v.placa_remolque || null, conductor: texto(v.conductor, 60), ruta: texto(v.ruta || `${v.origen || ''} - ${v.destino || ''}`, 100), estado: v.estado, iniciado: v.fecha_inicio ? fechaCorta(v.fecha_inicio) : undefined, terminado: v.fecha_fin ? fechaCorta(v.fecha_fin) : undefined });
        return {
          fecha, viajes: ops.length + mar.length,
          ordenes_de_viaje: ops.slice(0, 30).map(forma),
          ordenes_de_viaje_marsisa: mar.slice(0, 30).map(forma),
          servicios_sin_entregar: servicios.length,
          servicios: servicios.slice(0, 15).map(s => ({ codigo: s.codigo_orden, cliente: texto(s.cliente_nombre, 60), ruta: `${texto(s.origen, 40)} - ${texto(s.destino, 40)}`, entrega: fechaCorta(s.fecha_entrega) || null, estado: s.estado_servicio || null })),
        };
      },
    },

    // ─────────────────────────────── P2 ───────────────────────────────
    tesoreria_resumen: {
      permiso: ['tesoreria_caja.ver', 'tesoreria_movimientos.ver', 'tesoreria_pago_req.ver', 'tesoreria_cuentas.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver Tesorería. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'tesoreria_resumen',
        description: 'Tesorería: egresos e ingresos de caja en un rango (por moneda y por motivo), lo que falta pagar a proveedores (órdenes aprobadas aún no pagadas, en total y por proveedor) y las detracciones pendientes de depositar. Se puede filtrar por proveedor para saber cuánto se le debe.',
        parameters: {
          type: 'OBJECT',
          properties: {
            desde: { type: 'STRING', description: 'Fecha inicial AAAA-MM-DD (por defecto inicio de mes).' },
            hasta: { type: 'STRING', description: 'Fecha final AAAA-MM-DD (por defecto hoy).' },
            proveedor: { type: 'STRING', description: 'Nombre o parte del nombre del proveedor.' },
          },
        },
      },
      async ejecutar(args, db) {
        const r = rangoDeArgs(args);
        const prov = args.proveedor ? `%${texto(args.proveedor, 60)}%` : null;
        const mov = await db_query(db,
          `SELECT tipo_movimiento, moneda, COUNT(*) n, SUM(importe_total) total FROM tesoreria_caja
           WHERE fecha BETWEEN ? AND ? AND COALESCE(estado,'') NOT IN ('ANULADO','RECHAZADO')${prov ? ' AND persona LIKE ?' : ''}
           GROUP BY tipo_movimiento, moneda`, [r.fromKey, r.toKey, ...(prov ? [prov] : [])]);
        const motivos = await db_query(db,
          `SELECT motivo, moneda, SUM(importe_total) total, COUNT(*) n FROM tesoreria_caja
           WHERE fecha BETWEEN ? AND ? AND tipo_movimiento = 'EGRESO' AND COALESCE(estado,'') NOT IN ('ANULADO','RECHAZADO')${prov ? ' AND persona LIKE ?' : ''}
           GROUP BY motivo, moneda ORDER BY total DESC LIMIT 10`, [r.fromKey, r.toKey, ...(prov ? [prov] : [])]);
        const deuda = await db_query(db,
          `SELECT proveedor_nombre, COUNT(*) n, SUM(total_pen) total FROM entradas_inv WHERE estado = 'Aprobado'${prov ? ' AND proveedor_nombre LIKE ?' : ''}
           GROUP BY proveedor_nombre ORDER BY total DESC`, prov ? [prov] : []);
        const detr = await db_query(db,
          `SELECT COUNT(*) n, SUM(detraccion_monto_pen) total FROM entradas_inv WHERE detraccion_monto_pen > 0 AND detraccion_pagada_en IS NULL AND estado IN ('Aprobado','Procesado')`, []).catch(() => [{ n: 0, total: 0 }]);
        return {
          rango: { desde: r.fromKey, hasta: r.toKey }, proveedor: args.proveedor || null,
          caja: mov.map(m => ({ tipo: m.tipo_movimiento, moneda: m.moneda, movimientos: Number(m.n), total: dinero(m.total) })),
          nota_caja: 'La caja registra lo que se aprueba y procesa; sin ingresos registrados no hay saldo calculable.',
          egresos_por_motivo: motivos.map(m => ({ motivo: texto(m.motivo, 60) || 'Sin motivo', moneda: m.moneda, total: dinero(m.total), movimientos: Number(m.n) })),
          por_pagar_a_proveedores: { ordenes: deuda.reduce((a, d) => a + Number(d.n), 0), total_soles: dinero(deuda.reduce((a, d) => a + Number(d.total || 0), 0)), por_proveedor: deuda.slice(0, 10).map(d => ({ proveedor: texto(d.proveedor_nombre, 70), ordenes: Number(d.n), total_soles: dinero(d.total) })) },
          detracciones_por_depositar: { ordenes: Number(detr[0]?.n || 0), total_soles: dinero(detr[0]?.total) },
        };
      },
    },

    combustible_unidad: {
      permiso: ['combustible_analisis.ver', 'combustible_vales.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver combustible. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'combustible_unidad',
        description: 'Combustible por vales en un rango: galones, importe y número de vales de una placa o de las placas que más consumen; y el rendimiento en km por galón usando los km medidos por el GPS en ese mismo rango. También los galones de un viaje por su número.',
        parameters: {
          type: 'OBJECT',
          properties: {
            placa: { type: 'STRING', description: 'Placa de la unidad. Omitir para ver las que más consumen.' },
            viaje: { type: 'STRING', description: 'Número de viaje para ver sus vales.' },
            desde: { type: 'STRING', description: 'Fecha inicial AAAA-MM-DD (por defecto inicio de mes).' },
            hasta: { type: 'STRING', description: 'Fecha final AAAA-MM-DD (por defecto hoy).' },
          },
        },
      },
      async ejecutar(args, db) {
        const q = (sql, p) => db_query(db, sql, p).catch(e => { if (sinTabla(e)) throw new ErrorConsulta('Esta empresa no tiene vales de combustible registrados en el sistema.'); throw e; });
        if (args.viaje) {
          const v = texto(args.viaje, 30);
          const vales = await q(`SELECT fecha, vehiculo, estacion, galones, importe, moneda, kilometraje, tipo_combustible FROM marsisa_combustible_vales WHERE viaje = ? ORDER BY fecha`, [v]);
          if (!vales.length) throw new ErrorConsulta(`No hay vales del viaje ${v}.`);
          return { viaje: v, vales: vales.length, galones: dinero(vales.reduce((a, x) => a + Number(x.galones || 0), 0)), importe: dinero(vales.reduce((a, x) => a + Number(x.importe || 0), 0)), detalle: vales.slice(0, 20).map(x => ({ fecha: fechaCorta(x.fecha), placa: x.vehiculo, estacion: texto(x.estacion, 50), galones: dinero(x.galones), importe: dinero(x.importe), moneda: x.moneda, combustible: x.tipo_combustible })) };
        }
        const r = rangoDeArgs(args);
        const [d1, d2] = rangoParams(r.fromKey, r.toKey);
        if (args.placa) {
          const placa = placaDeArgs(args);
          const [t] = await q(`SELECT COUNT(*) n, SUM(galones) gal, SUM(importe) imp FROM marsisa_combustible_vales WHERE ${SQL_PLACA('vehiculo')} = ? AND fecha BETWEEN ? AND ? AND COALESCE(estado,'') NOT LIKE 'ANUL%'`, [placa, d1, d2]);
          const [km] = await db_query(db, `SELECT SUM(km) km, COUNT(*) dias FROM gps_recorrido_dia WHERE ${SQL_PLACA('placa')} = ? AND fecha BETWEEN ? AND ?`, [placa, r.fromKey, r.toKey]).catch(() => [{}]);
          const gal = Number(t.gal || 0); const kms = Number(km?.km || 0);
          return {
            placa, rango: { desde: r.fromKey, hasta: r.toKey }, vales: Number(t.n), galones: dinero(gal), importe: dinero(t.imp),
            km_gps: Math.round(kms), dias_con_gps: Number(km?.dias || 0),
            km_por_galon: gal > 0 && kms > 0 ? Math.round((kms / gal) * 100) / 100 : null,
            nota: 'Rendimiento = km medidos por el GPS en el rango ÷ galones de los vales del rango. Si falta GPS o vales, no se calcula.',
          };
        }
        const top = await q(`SELECT vehiculo, COUNT(*) n, SUM(galones) gal, SUM(importe) imp FROM marsisa_combustible_vales WHERE fecha BETWEEN ? AND ? AND COALESCE(estado,'') NOT LIKE 'ANUL%' GROUP BY vehiculo ORDER BY gal DESC LIMIT 10`, [d1, d2]);
        return { rango: { desde: r.fromKey, hasta: r.toKey }, placas: top.map(x => ({ placa: x.vehiculo, vales: Number(x.n), galones: dinero(x.gal), importe: dinero(x.imp) })) };
      },
    },

    buscar_personal: {
      permiso: ['rrhh_personal.ver', 'cond.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver el personal. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'buscar_personal',
        description: 'Busca a una persona del personal o un conductor por nombre, apellido o DNI: cargo, área, estado, teléfono, licencia y su vencimiento. Sin nombre, lista lo que vence pronto del personal: licencias de conducir, exámenes médicos (EMO) y fin de contrato.',
        parameters: {
          type: 'OBJECT',
          properties: {
            buscar: { type: 'STRING', description: 'Nombre, apellido o DNI. Omitir para ver vencimientos.' },
            dias: { type: 'INTEGER', description: 'Para vencimientos: cuántos días hacia adelante (por defecto 30).' },
          },
        },
      },
      async ejecutar(args, db) {
        const hoy = hoyLima();
        if (args.buscar) {
          const b = texto(args.buscar, 60); const like = `%${b}%`;
          const per = await db_query(db,
            `SELECT numero_documento, nombres, apellidos, cargo, area, estado, telefono, licencia_conducir, licencia_categoria, licencia_vencimiento, emo_fecha_vencimiento, fecha_fin_contrato
             FROM rrhh_personal WHERE numero_documento = ? OR CONCAT(nombres, ' ', apellidos) LIKE ? OR CONCAT(apellidos, ' ', nombres) LIKE ? LIMIT 10`, [b, like, like]).catch(() => []);
          const con = await db_query(db, `SELECT nombre, dni, telefono, licencia, estado, empresa FROM conductores WHERE dni = ? OR nombre LIKE ? LIMIT 10`, [b, like]).catch(() => []);
          if (!per.length && !con.length) throw new ErrorConsulta(`No encontré a nadie con «${b}».`);
          return {
            personal: per.map(p => ({ nombre: `${p.nombres || ''} ${p.apellidos || ''}`.trim(), dni: p.numero_documento, cargo: p.cargo, area: p.area, estado: p.estado, telefono: p.telefono || null, licencia: p.licencia_conducir ? `${p.licencia_conducir} ${p.licencia_categoria || ''}`.trim() : null, licencia_vence: fechaCorta(p.licencia_vencimiento) || null, emo_vence: fechaCorta(p.emo_fecha_vencimiento) || null, contrato_termina: fechaCorta(p.fecha_fin_contrato) || null })),
            conductores: con.map(c => ({ nombre: c.nombre, dni: c.dni, telefono: c.telefono || null, licencia: c.licencia || null, estado: c.estado, empresa: c.empresa || null })),
          };
        }
        const dias = Math.min(365, Math.max(1, Math.trunc(Number(args.dias)) || 30)); const lim = sumarDias(hoy, dias);
        const filas = await db_query(db,
          `SELECT nombres, apellidos, cargo, licencia_vencimiento, emo_fecha_vencimiento, fecha_fin_contrato FROM rrhh_personal
           WHERE COALESCE(estado,'') NOT IN ('CESADO','Cesado','INACTIVO','Inactivo')
             AND (licencia_vencimiento <= ? OR emo_fecha_vencimiento <= ? OR fecha_fin_contrato <= ?)`, [lim, lim, lim]).catch(e => { if (sinTabla(e)) return []; throw e; });
        const items = [];
        for (const f of filas) {
          const n = `${f.nombres || ''} ${f.apellidos || ''}`.trim();
          for (const [k, v] of [['licencia de conducir', f.licencia_vencimiento], ['examen médico (EMO)', f.emo_fecha_vencimiento], ['contrato', f.fecha_fin_contrato]]) {
            const d = fechaCorta(v); if (!d || d > lim) continue;
            items.push({ persona: n, cargo: f.cargo || null, que: k, vence: d, estado: d < hoy ? 'VENCIDO' : 'por vencer', dias: diasEntre(hoy, d) });
          }
        }
        items.sort((a, b) => a.vence.localeCompare(b.vence));
        return { hoy, ventana_dias: dias, vencidos: items.filter(i => i.estado === 'VENCIDO').length, por_vencer: items.filter(i => i.estado !== 'VENCIDO').length, lista: items.slice(0, 40) };
      },
    },

    inspecciones_e_incidencias: {
      permiso: ['insp.ver', 'incidencias_ruta.ver', 'fallas.ver', 'checklist.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver inspecciones ni fallas. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'inspecciones_e_incidencias',
        description: 'Inspecciones técnicas vencidas o por vencer (la última de cada placa activa: fecha + días propuestos), reportes de falla recientes o pendientes, e incidencias en ruta del período.',
        parameters: {
          type: 'OBJECT',
          properties: {
            que: { type: 'STRING', enum: ['inspecciones', 'fallas', 'incidencias'], description: 'Qué consultar. Omitir para las tres.' },
            desde: { type: 'STRING', description: 'Para fallas e incidencias: fecha inicial AAAA-MM-DD (por defecto inicio de mes).' },
            hasta: { type: 'STRING', description: 'Para fallas e incidencias: fecha final AAAA-MM-DD (por defecto hoy).' },
          },
        },
      },
      async ejecutar(args, db, user) {
        const { tienePermiso } = h;
        const out = {}; const hoy = hoyLima(); const que = args.que;
        if ((!que || que === 'inspecciones') && tienePermiso(user, 'insp.ver')) {
          const filas = await db_query(db,
            `SELECT i.placa, i.fecha_ingreso, i.dias_propuestos, i.tipo_inspeccion FROM inspecciones i
             JOIN (SELECT placa, MAX(fecha_ingreso) f FROM inspecciones GROUP BY placa) u ON u.placa = i.placa AND u.f = i.fecha_ingreso
             JOIN placas p ON ${SQL_PLACA('p.placa')} = ${SQL_PLACA('i.placa')} AND LOWER(p.estado) = 'activa'`, []).catch(() => []);
          const lista = filas.map(f => { const vence = sumarDias(fechaCorta(f.fecha_ingreso), Number(f.dias_propuestos) || 30); return { placa: f.placa, ultima: fechaCorta(f.fecha_ingreso), vence, dias: diasEntre(hoy, vence), tipo: f.tipo_inspeccion }; })
            .filter(x => x.dias <= 7).sort((a, b) => a.dias - b.dias);
          out.inspecciones = { vencidas: lista.filter(x => x.dias < 0).length, vencen_en_7_dias: lista.filter(x => x.dias >= 0).length, lista: lista.slice(0, 30) };
        }
        const r = rangoDeArgs(args); const [d1, d2] = rangoParams(r.fromKey, r.toKey);
        if ((!que || que === 'fallas') && (tienePermiso(user, 'fallas.ver') || tienePermiso(user, 'checklist.ver'))) {
          const f = await db_query(db, `SELECT folio, fecha_reporte, placa_tracto, placa_remolque, conductor, estado, critica FROM reportes_fallas WHERE fecha_reporte BETWEEN ? AND ? OR estado IN ('Pendiente','En Proceso') ORDER BY fecha_reporte DESC LIMIT 30`, [d1, d2]).catch(() => []);
          out.fallas = { pendientes: f.filter(x => x.estado === 'Pendiente' || x.estado === 'En Proceso').length, lista: f.map(x => ({ folio: x.folio, fecha: fechaCorta(x.fecha_reporte), placa: x.placa_tracto, carreta: x.placa_remolque || null, conductor: texto(x.conductor, 50), estado: x.estado, critica: !!x.critica })) };
        }
        if ((!que || que === 'incidencias') && tienePermiso(user, 'incidencias_ruta.ver')) {
          const i = await db_query(db, `SELECT codigo, fecha_falla, placa, conductor, motivo, solucionado, total_costo FROM mant_incidencias_ruta WHERE fecha_falla BETWEEN ? AND ? ORDER BY fecha_falla DESC LIMIT 30`, [r.fromKey, r.toKey]).catch(() => []);
          out.incidencias = { total: i.length, sin_solucionar: i.filter(x => String(x.solucionado || '').toUpperCase() !== 'SI').length, lista: i.map(x => ({ codigo: x.codigo, fecha: fechaCorta(x.fecha_falla), placa: x.placa, conductor: texto(x.conductor, 50), motivo: texto(x.motivo, 80), solucionado: x.solucionado, costo: dinero(x.total_costo) })) };
        }
        if (!Object.keys(out).length) throw new ErrorConsulta('No tienes permiso para esa parte. Pídelo al administrador.');
        return { rango: { desde: r.fromKey, hasta: r.toKey }, ...out };
      },
    },

    recorrido_unidad: {
      permiso: ['gps.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver el GPS. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'recorrido_unidad',
        description: 'Kilómetros recorridos por una placa cada día en un rango, según el GPS (recorridos guardados). Sirve para «cuántos km hizo ayer» o «cuánto recorrió esta semana».',
        parameters: {
          type: 'OBJECT',
          properties: {
            placa: { type: 'STRING', description: 'Placa de la unidad.' },
            desde: { type: 'STRING', description: 'Fecha inicial AAAA-MM-DD (por defecto inicio de mes).' },
            hasta: { type: 'STRING', description: 'Fecha final AAAA-MM-DD (por defecto hoy).' },
          },
          required: ['placa'],
        },
      },
      async ejecutar(args, db) {
        const placa = placaDeArgs(args); const r = rangoDeArgs(args);
        const dias = await db_query(db, `SELECT fecha, km, puntos FROM gps_recorrido_dia WHERE ${SQL_PLACA('placa')} = ? AND fecha BETWEEN ? AND ? ORDER BY fecha`, [placa, r.fromKey, r.toKey]);
        if (!dias.length) throw new ErrorConsulta(`No hay recorridos guardados de ${placa} en ese rango.`);
        const total = dias.reduce((a, d) => a + Number(d.km || 0), 0);
        return { placa, rango: { desde: r.fromKey, hasta: r.toKey }, km_total: Math.round(total), dias_con_datos: dias.length, promedio_km_dia: Math.round(total / dias.length), por_dia: dias.slice(-31).map(d => ({ fecha: fechaCorta(d.fecha), km: Math.round(Number(d.km || 0)) })) };
      },
    },

    // ─────────────────────────────── P3 ───────────────────────────────
    solicitudes_y_aprobaciones: {
      permiso: [],
      declaracion: {
        name: 'solicitudes_y_aprobaciones',
        description: 'Las solicitudes que hizo la persona que pregunta (alta de proveedor, cliente o cuenta) y su estado; y, si tiene permiso de Gerencia, cuántas aprobaciones esperan: solicitudes pendientes y órdenes de compra por aprobar.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      async ejecutar(args, db, user) {
        const { tienePermiso } = h;
        const nombre = String(user?.nombre || user?.name || '').trim();
        const mias = nombre ? await db_query(db, `SELECT codigo, tipo, titulo, estado, created_at, comentario_revision FROM solicitudes WHERE solicitante = ? ORDER BY created_at DESC LIMIT 15`, [nombre]).catch(() => []) : [];
        const out = { mis_solicitudes: mias.map(s => ({ codigo: s.codigo, tipo: s.tipo, que: texto(s.titulo, 80), estado: s.estado, fecha: fechaCorta(s.created_at), comentario: texto(s.comentario_revision, 120) || null })) };
        if (tienePermiso(user, 'gerencia_aprobaciones_solicitudes.ver')) {
          const [s] = await db_query(db, `SELECT COUNT(*) n FROM solicitudes WHERE estado = 'PENDIENTE'`, []).catch(() => [{ n: 0 }]);
          out.solicitudes_por_aprobar = Number(s?.n || 0);
        }
        if (tienePermiso(user, 'gerencia_aprobaciones_oc.ver')) {
          const [o] = await db_query(db, `SELECT COUNT(*) n, SUM(total_pen) t FROM entradas_inv WHERE estado = 'Registrado'`, []).catch(() => [{ n: 0 }]);
          out.ordenes_de_compra_por_aprobar = { ordenes: Number(o?.n || 0), total_soles: dinero(o?.t) };
        }
        return out;
      },
    },

    siniestros_y_kpis_taller: {
      permiso: ['siniestros.ver', 'mant_dashboard.ver', 'otros_mant.ver', 'pers_mant.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver siniestros ni indicadores del taller. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'siniestros_y_kpis_taller',
        description: 'Indicadores del taller en un rango: OT finalizadas, horas promedio en taller (de ingreso a salida), trabajos por técnico (productividad) y siniestros (cantidad, costo, por tipo y por placa).',
        parameters: {
          type: 'OBJECT',
          properties: {
            desde: { type: 'STRING', description: 'Fecha inicial AAAA-MM-DD (por defecto inicio de mes).' },
            hasta: { type: 'STRING', description: 'Fecha final AAAA-MM-DD (por defecto hoy).' },
          },
        },
      },
      async ejecutar(args, db, user) {
        const { tienePermiso } = h;
        const r = rangoDeArgs(args); const [d1, d2] = rangoParams(r.fromKey, r.toKey); const out = { rango: { desde: r.fromKey, hasta: r.toKey } };
        if (tienePermiso(user, ['mant_dashboard.ver', 'otros_mant.ver', 'pers_mant.ver'])) {
          const ots = await db_query(db, `SELECT fecha_ingreso, fecha_hora_salida FROM ordenes_trabajo WHERE estado = 'Finalizado' AND fecha_hora_salida BETWEEN ? AND ?`, [d1, d2]);
          const dur = ots.filter(o => o.fecha_ingreso && o.fecha_hora_salida).map(o => new Date(o.fecha_hora_salida) - new Date(o.fecha_ingreso)).filter(ms => ms > 0);
          const tec = await db_query(db, `SELECT tecnico, COUNT(*) n, SUM(costo) costo FROM trabajos_ot WHERE fecha_trabajo BETWEEN ? AND ? AND COALESCE(tecnico,'') <> '' GROUP BY tecnico ORDER BY n DESC LIMIT 10`, [d1, d2]).catch(() => []);
          out.taller = { ot_finalizadas: ots.length, horas_promedio_en_taller: dur.length ? horas(dur.reduce((a, b) => a + b, 0) / dur.length) : null, trabajos_por_tecnico: tec.map(t => ({ tecnico: texto(t.tecnico, 60), trabajos: Number(t.n), costo: dinero(t.costo) })) };
        }
        if (tienePermiso(user, ['siniestros.ver', 'otros_mant.ver'])) {
          const s = await db_query(db, `SELECT tipo_incidencia, placa, costo_total, horas_taller FROM mantenimiento_siniestros WHERE fecha BETWEEN ? AND ?`, [r.fromKey, r.toKey]).catch(() => []);
          const agrupa = (k) => Object.entries(s.reduce((a, x) => { const c = x[k] || 'Sin dato'; a[c] = a[c] || { n: 0, costo: 0 }; a[c].n++; a[c].costo += Number(x.costo_total || 0); return a; }, {})).map(([c, v]) => ({ [k === 'placa' ? 'placa' : 'tipo']: c, siniestros: v.n, costo: dinero(v.costo) })).sort((a, b) => b.costo - a.costo).slice(0, 8);
          out.siniestros = { cantidad: s.length, costo_total: dinero(s.reduce((a, x) => a + Number(x.costo_total || 0), 0)), por_tipo: agrupa('tipo_incidencia'), por_placa: agrupa('placa') };
        }
        return out;
      },
    },

    facturacion_resumen: {
      permiso: ['op_facturacion.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver la facturación. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'facturacion_resumen',
        description: 'Comprobantes electrónicos emitidos en un rango (facturas, boletas y notas de crédito): cantidad y total por tipo y moneda, por cliente, y los últimos emitidos con su estado en SUNAT.',
        parameters: {
          type: 'OBJECT',
          properties: {
            desde: { type: 'STRING', description: 'Fecha inicial AAAA-MM-DD (por defecto inicio de mes).' },
            hasta: { type: 'STRING', description: 'Fecha final AAAA-MM-DD (por defecto hoy).' },
            cliente: { type: 'STRING', description: 'Nombre o RUC del cliente para filtrar.' },
          },
        },
      },
      async ejecutar(args, db) {
        const r = rangoDeArgs(args); const cli = args.cliente ? `%${texto(args.cliente, 60)}%` : null;
        const f = await db_query(db, `SELECT tipo_doc, numero_completo, fecha_emision, cliente_nombre, cliente_doc, moneda, total, estado, apisunat_status FROM facturacion_comprobantes WHERE fecha_emision BETWEEN ? AND ?${cli ? ' AND (cliente_nombre LIKE ? OR cliente_doc LIKE ?)' : ''} ORDER BY fecha_emision DESC`, [r.fromKey, r.toKey, ...(cli ? [cli, cli] : [])]).catch(e => { if (sinTabla(e)) return []; throw e; });
        const porTipo = Object.values(f.reduce((a, x) => { const k = `${x.tipo_doc}|${x.moneda}`; a[k] = a[k] || { tipo: x.tipo_doc, moneda: x.moneda, cantidad: 0, total: 0 }; a[k].cantidad++; a[k].total += Number(x.total || 0); return a; }, {})).map(x => ({ ...x, total: dinero(x.total) }));
        return { rango: { desde: r.fromKey, hasta: r.toKey }, comprobantes: f.length, por_tipo: porTipo, ultimos: f.slice(0, 10).map(x => ({ numero: x.numero_completo, tipo: x.tipo_doc, fecha: fechaCorta(x.fecha_emision), cliente: texto(x.cliente_nombre, 60), moneda: x.moneda, total: dinero(x.total), estado: x.estado, sunat: x.apisunat_status || null })) };
      },
    },

    buscar_tercero: {
      permiso: ['clientes.ver', 'prov_inv.ver'],
      sinPermiso: 'Esta persona no tiene permiso para ver clientes ni proveedores. Dile que lo solicite al administrador.',
      declaracion: {
        name: 'buscar_tercero',
        description: 'Busca un cliente o proveedor por nombre o RUC: razón social, RUC, teléfono, correo, estado y cuántas cuentas bancarias tiene registradas.',
        parameters: { type: 'OBJECT', properties: { buscar: { type: 'STRING', description: 'Nombre, razón social o RUC.' } }, required: ['buscar'] },
      },
      async ejecutar(args, db, user) {
        const { tienePermiso } = h;
        const b = texto(args.buscar, 60); if (b.length < 3) throw new ErrorConsulta('Pídele al menos 3 letras del nombre o el RUC.');
        const like = `%${b}%`; const out = {};
        if (tienePermiso(user, 'prov_inv.ver')) {
          const p = await db_query(db, `SELECT p.id, p.nombre, p.razon_social, p.numero_documento, p.telefono, p.email, p.estado, (SELECT COUNT(*) FROM proveedor_cuentas_bancarias c WHERE c.proveedor_id = p.id) AS cuentas FROM proveedores_inv p WHERE p.numero_documento = ? OR p.nombre LIKE ? OR p.razon_social LIKE ? LIMIT 8`, [b, like, like])
            .catch(() => db_query(db, `SELECT id, nombre, razon_social, numero_documento, telefono, email, estado FROM proveedores_inv WHERE numero_documento = ? OR nombre LIKE ? OR razon_social LIKE ? LIMIT 8`, [b, like, like]));
          out.proveedores = p.map(x => ({ nombre: texto(x.razon_social || x.nombre, 80), ruc: x.numero_documento, telefono: x.telefono || null, correo: x.email || null, estado: x.estado, cuentas_bancarias: x.cuentas != null ? Number(x.cuentas) : undefined }));
        }
        if (tienePermiso(user, 'clientes.ver')) {
          const c = await db_query(db, `SELECT razon_social, ruc_dni, telefono, email, estado FROM clientes WHERE ruc_dni = ? OR razon_social LIKE ? LIMIT 8`, [b, like]).catch(() => []);
          out.clientes = c.map(x => ({ nombre: texto(x.razon_social, 80), ruc: x.ruc_dni, telefono: x.telefono || null, correo: x.email || null, estado: x.estado }));
        }
        if (!(out.proveedores || []).length && !(out.clientes || []).length) throw new ErrorConsulta(`No encontré clientes ni proveedores con «${b}».`);
        return out;
      },
    },

    mis_permisos: {
      permiso: [],
      declaracion: {
        name: 'mis_permisos',
        description: 'Qué módulos puede ver y qué puede hacer la persona que pregunta (ver, crear, editar, eliminar, aprobar), según su rol. Úsalo cuando pregunte qué permisos tiene o por qué no le aparece una pantalla.',
        parameters: { type: 'OBJECT', properties: {} },
      },
      async ejecutar(args, db, user) {
        let p = {};
        try { p = typeof user?.permisos === 'string' ? JSON.parse(user.permisos || '{}') : (user?.permisos || {}); } catch { p = {}; }
        const rol = user?.rol || 'sin rol';
        if (p.admin === true || String(rol).toLowerCase() === 'fundador') return { rol, acceso: 'Administrador: ve y hace todo.' };
        const acciones = { l: 'ver', c: 'crear', e: 'editar', d: 'eliminar', a: 'aprobar' };
        const modulos = Object.entries(p).filter(([, v]) => v && typeof v === 'object' && v.l)
          .map(([k, v]) => ({ modulo: NOMBRE_MODULO[k] || k, puede: Object.keys(acciones).filter(a => v[a]).map(a => acciones[a]).join(', ') }));
        return { rol, sistemas: p.sistemas === true ? 'Rol Sistemas: además administra usuarios, roles y configuración.' : undefined, modulos_que_ve: modulos.length, modulos, nota: 'Si falta un módulo, el administrador o Sistemas lo agrega en Usuarios y roles.' };
      },
    },
  };
};

// OT de consumibles del mes (placa TALLER): el sistema la abre y la cierra sola, ya no se crea desde Status de rampa.
// Cada mes tiene una OT que va del día 1 a las 07:00 al último día a las 23:59 (hora de Lima).
// Al pasar ese momento la OT se cierra y se abre la del mes nuevo. Solo en las empresas que ya usan la placa TALLER.
// Se apaga con OT_CONSUMIBLES=0.
const { ahoraLima, mesLima } = require('./horaLima');

const PLACA = 'TALLER';
const TRABAJO = 'Mantenimiento y consumo interno de taller';
const SISTEMA = 'Sistema';
const MESES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const CERRADAS = "('finalizado','cerrada','cerrado','anulado','anulada')";

const nombreMes = (ym) => `${MESES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const leerDet = (raw) => { try { return (typeof raw === 'string' ? JSON.parse(raw) : raw) || {}; } catch { return {}; } };

/** Inicio, fin y primer día del mes siguiente de un mes AAAA-MM */
function periodo(ym) {
  const anio = Number(ym.slice(0, 4));
  const mes = Number(ym.slice(5, 7));
  const ultimo = new Date(Date.UTC(anio, mes, 0)).getUTCDate();
  const sig = mes === 12 ? `${anio + 1}-01` : `${anio}-${String(mes + 1).padStart(2, '0')}`;
  return { anio, inicio: `${ym}-01 07:00:00`, fin: `${ym}-${String(ultimo).padStart(2, '0')} 23:59:00`, desde: `${ym}-01 00:00:00`, hasta: `${sig}-01 00:00:00` };
}

/**
 * Revisa una empresa: cierra las OT de consumibles cuyo mes ya terminó y abre la del mes en curso si falta.
 * Con `simular` solo devuelve lo que haría.
 */
async function revisarEmpresa(pool, { simular = false, ahora = ahoraLima() } = {}) {
  const p = pool.promise();
  const [[uso]] = await p.query('SELECT COUNT(*) AS n FROM ordenes_trabajo WHERE placa = ?', [PLACA]);
  if (!uso.n) return { omitida: true };

  const ym = mesLima(new Date(`${ahora.replace(' ', 'T')}-05:00`));
  const per = periodo(ym);
  const [vencidas] = await p.query(
    `SELECT ticket_entrada, detalles_json, DATE_FORMAT(fecha_hora_salida, '%Y-%m') AS mes FROM ordenes_trabajo
     WHERE placa = ? AND fecha_hora_salida IS NOT NULL AND fecha_hora_salida <= ? AND LOWER(estado) NOT IN ${CERRADAS}`, [PLACA, ahora]);
  const [delMes] = await p.query(
    'SELECT ticket_entrada FROM ordenes_trabajo WHERE placa = ? AND fecha_ingreso >= ? AND fecha_ingreso < ? LIMIT 1', [PLACA, per.desde, per.hasta]);
  const crear = !delMes.length;
  const plan = { cerrar: vencidas.map(v => v.ticket_entrada), crear: crear ? { mes: ym, inicio: per.inicio, fin: per.fin } : null };
  if (simular || (!vencidas.length && !crear)) return plan;

  // La OT nueva copia supervisor, tipo y motivo de la última OT de consumibles
  const [ult] = await p.query('SELECT detalles_json FROM ordenes_trabajo WHERE placa = ? ORDER BY fecha_ingreso DESC LIMIT 1', [PLACA]);
  const base = leerDet(ult[0] && ult[0].detalles_json);

  const cx = await p.getConnection();
  try {
    await cx.beginTransaction();
    for (const v of vencidas) {
      const det = leerDet(v.detalles_json);
      const obs = `Cierre automático de consumibles del mes de ${nombreMes(v.mes)}`;
      Object.assign(det, { aprobacion: 'Cerrada', situacion: 'Finalizado', obs_cierre: obs, tecnico_cierre: SISTEMA });
      const [r] = await cx.query(
        `UPDATE ordenes_trabajo SET estado = 'Finalizado', detalles_json = ?, comentario_cierre = ?, cerrado_por = ?
         WHERE ticket_entrada = ? AND LOWER(estado) NOT IN ${CERRADAS}`, [JSON.stringify(det), obs, SISTEMA, v.ticket_entrada]);
      if (r.affectedRows !== 1) throw new Error(`Cierre de ${v.ticket_entrada}: ${r.affectedRows} filas`);
    }

    if (crear) {
      const [[m]] = await cx.query(
        'SELECT MAX(id_ot) AS ultimo FROM ordenes_trabajo WHERE id_ot REGEXP ? FOR UPDATE', [`^OT-${per.anio}-[0-9]{4}$`]);
      const num = m && m.ultimo ? (parseInt(String(m.ultimo).split('-').pop(), 10) || 0) : 0;
      const id = `OT-${per.anio}-${String(num + 1).padStart(4, '0')}`;
      const supervisor = String(base.supervisor || '').trim();
      const tipo = base.tipo_ot || 'Servicio';
      const sub = base.sub_tipo || 'Stock';
      const tecnicos = supervisor ? [supervisor] : [];
      const det = {
        origen: 'Consumibles del mes (automática)', consumibles_mes: ym, placa: PLACA, km: 0, km_tablero: 0,
        tipo_ot: tipo, tipo_mantenimiento: tipo, sub_tipo: sub, subtipo_ot: sub,
        supervisor, tecnico_lider: supervisor, tecnicos, tecnicos_str: tecnicos.join(', '),
        situacion: 'En atención', situacion_inicial: 'En atención',
        motivo: base.motivo || `1. ${TRABAJO}`,
        descripcion_falla: `• Consumibles del mes de ${nombreMes(ym)}`,
        trabajos_det: [{ desc: TRABAJO, tecnico: supervisor }],
        observaciones: null, chofer: '', reportado_por: SISTEMA,
        fecha_ingreso: per.inicio, fecha_inicio_ot: per.inicio, fecha_hora_salida: per.fin,
        historial: [{ fase: 'Recepción', fecha: new Date().toISOString(), usuario: SISTEMA }],
      };
      const [r] = await cx.query(
        `INSERT INTO ordenes_trabajo (ticket_entrada, id_ot, placa, estado, detalles_json, creado_por, iniciado_por, fecha_ingreso, fecha_inicio_ot, fecha_hora_salida, id_rampa)
         VALUES (?, ?, ?, 'En Proceso', ?, ?, ?, ?, ?, ?, NULL)`,
        [id, id, PLACA, JSON.stringify(det), SISTEMA, SISTEMA, per.inicio, per.inicio, per.fin]);
      if (r.affectedRows !== 1) throw new Error(`Alta de ${id}: ${r.affectedRows} filas`);
      const [t] = await cx.query(
        'INSERT INTO trabajos_ot (id_ot, ticket_visita, placa, trabajo_realizado, tecnico, estado, detalles_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [`${id}-1`, id, PLACA, TRABAJO, supervisor, 'En Proceso', JSON.stringify({ origen: 'consumibles', falla_reportada: TRABAJO, personal: supervisor })]);
      if (t.affectedRows !== 1) throw new Error(`Trabajo de ${id}: ${t.affectedRows} filas`);
      plan.creada = id;
    }
    await cx.commit();
    return plan;
  } catch (e) {
    await cx.rollback().catch(() => {});
    throw e;
  } finally {
    cx.release();
  }
}

let enCurso = false;
/** Recorre las empresas activas. `listar` devuelve [{ slug, pool }] */
async function revisarTodas(listar) {
  if (enCurso) return;
  enCurso = true;
  try {
    for (const e of await listar()) {
      try {
        const r = await revisarEmpresa(e.pool);
        if (r.creada || (r.cerrar && r.cerrar.length)) console.log('[OT consumibles]', e.slug, JSON.stringify(r));
      } catch (err) { console.warn('[OT consumibles]', e.slug, err.message); }
    }
  } finally { enCurso = false; }
}

/** Revisa al arrancar y luego cada 10 minutos: el cambio de mes se aplica a los pocos minutos de la medianoche */
function programar(listar) {
  if (process.env.OT_CONSUMIBLES === '0') return;
  const vuelta = () => revisarTodas(listar).catch(e => console.warn('[OT consumibles]', e.message));
  setTimeout(() => { vuelta(); setInterval(vuelta, 10 * 60 * 1000); }, 90 * 1000);
}

module.exports = { revisarEmpresa, revisarTodas, programar, periodo };

import './ce-detalle.css';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'motion/react';
import { ShieldAlert, ShieldCheck } from 'lucide-react';
import { FilePdf, MessageCircle, Pencil } from '../../core/ui/IconosArchivo';
import { Button } from '../../core/ui/Button';
import { LicensePlate } from '../../core/ui/LicensePlate';
import { SegmentedControl } from '../../core/ui/SegmentedControl';
import { Sheet } from '../../core/ui/Sheet';
import { VisorFotos } from '../../core/ui/VisorFotos';
import { formatFechaPe } from '../../core/lib/format';
import { spring } from '../../core/lib/motion';
import { CeCroquis } from './ce-croquis';
import { cargarPlantilla, leerPartes, PLANTILLA_FABRICA, resumenActa, type Calificacion } from './ce-plantilla';
import { codigoConfiguracion, estadoActa } from './ce-pdf';
import { normalizarConfig } from './croquisEntrega';
import type { EntregaVehiculo } from './ce-tipos';

const ETIQUETA: Record<Calificacion, string> = { B: 'OK', R: 'REG', M: 'MAL' };
type Filtro = 'todas' | 'novedades';

interface Props {
  acta: EntregaVehiculo | null;
  ocupado: boolean;
  puedeEditar: boolean;
  onClose: () => void;
  onEditar: (a: EntregaVehiculo) => void;
  onPdf: (a: EntregaVehiculo) => void;
  onWhatsApp: (a: EntregaVehiculo) => void;
}

/** Un identificador de la unidad en la línea de códigos (vacío si no se llenó) */
function Dato({ etiqueta, valor, mono }: { etiqueta: string; valor: unknown; mono?: boolean }) {
  const texto = String(valor ?? '').trim();
  return (
    <div className="ced-dato">
      <dt>{etiqueta}</dt>
      <dd className={`${mono ? 'ced-dato--mono' : ''}${texto ? '' : ' ced-dato--vacio'}`}>{texto || 'Sin dato'}</dd>
    </div>
  );
}

function Persona({ rol, nombre, firma }: { rol: string; nombre: string; firma?: string | null }) {
  return (
    <div className="ced-persona">
      <div className="ced-persona__firma">
        {firma ? <img src={firma} alt={`Firma de ${nombre}`} /> : <span>Sin firma</span>}
      </div>
      <strong className="ced-persona__nombre">{nombre || '—'}</strong>
      <span className="ced-persona__rol">{rol}</span>
    </div>
  );
}

/** Detalle del acta de entrega en una ventana: estado general, datos, inventario por categoría, croquis y firmas */
export function CeDetalle({ acta, ocupado, puedeEditar, onClose, onEditar, onPdf, onWhatsApp }: Props) {
  const reducir = useReducedMotion();
  const [filtro, setFiltro] = useState<Filtro>('todas');
  const [verTodas, setVerTodas] = useState(false);
  const [visor, setVisor] = useState<number | null>(null);
  const plantillaQ = useQuery({ queryKey: ['flota', 'ce-plantilla'], queryFn: cargarPlantilla, staleTime: 5 * 60_000, enabled: !!acta });
  const grupos = plantillaQ.data ?? PLANTILLA_FABRICA;

  const resumen = useMemo(() => resumenActa(acta ? leerPartes(acta.inventario_partes_json) : {}, grupos), [acta, grupos]);
  const novedades = resumen.regulares + resumen.malos;
  // Con novedades se ven primero; las partes en buen estado quedan al final de cada categoría
  const visibles = useMemo(() => {
    const orden = { M: 0, R: 1, B: 2 } as const;
    const grupos = resumen.grupos.map(g => ({ ...g, items: [...g.items].sort((a, b) => orden[a.estado] - orden[b.estado]) }));
    return filtro === 'todas' ? grupos : grupos.map(g => ({ ...g, items: g.items.filter(i => i.estado !== 'B') })).filter(g => g.items.length > 0);
  }, [resumen, filtro]);
  // Si todo está bien, la lista queda plegada hasta que la pidan
  const plegado = resumen.total > 0 && novedades === 0 && !verTodas;

  const estado = estadoActa(resumen.malos);
  const pct = (n: number) => (resumen.total ? (n / resumen.total) * 100 : 0);
  const trans = reducir ? { duration: 0 } : spring;
  const km = Number(acta?.kilometraje) || 0;
  const titulo = acta ? [acta.marca, acta.modelo].filter(Boolean).join(' ') : '';
  const clase = String(acta?.clase ?? '').trim();
  const tipo = String(acta?.tipo ?? '').trim();
  // Clase y tipo suelen repetirse ("Camión"): se muestra el tipo solo si aporta algo
  const subtitulo = acta ? [clase, tipo && tipo.toLowerCase() !== clase.toLowerCase() ? tipo : '', acta.color].filter(Boolean).join(' · ') : '';

  return (
    <Sheet open={!!acta} onClose={() => { setVerTodas(false); setFiltro('todas'); onClose(); }} ancho anclaAbajo ligera title={acta ? `Acta ${acta.numero_inventario || acta.id}` : ''}
      footer={acta ? (
        <>
          <Button variant="plain" icon={<FilePdf size={16} />} disabled={ocupado} onClick={() => onPdf(acta)}>PDF</Button>
          <Button variant="plain" icon={<MessageCircle size={16} />} disabled={ocupado} onClick={() => onWhatsApp(acta)}>WhatsApp</Button>
          {puedeEditar && <Button variant="accent" icon={<Pencil size={16} />} disabled={ocupado} onClick={() => onEditar(acta)}>Editar acta</Button>}
        </>
      ) : undefined}>
      {acta && (
        <div className="ced">
          <header className="ced-hero">
            <div className="ced-hero__fila">
              <LicensePlate plate={acta.placa} size="lg" />
              <div className="ced-hero__texto">
                <h3 className="ced-hero__unidad">{titulo || 'Unidad'}</h3>
                <span className="ced-hero__sub">{subtitulo}</span>
              </div>
              <div className="ced-km">
                {km > 0
                  ? <span className="ced-km__valor">{km.toLocaleString('es-PE')}<small> km</small></span>
                  : <span className="ced-km__valor ced-km__valor--vacio">Sin km</span>}
                <span className="ced-km__etq">al momento de la entrega</span>
              </div>
            </div>
            <dl className="ced-ids">
              <Dato etiqueta="Motor" valor={acta.numero_motor} mono />
              <Dato etiqueta="Serie / VIN" valor={acta.numero_serie} mono />
              <Dato etiqueta="Fecha" valor={formatFechaPe(acta.fecha)} />
              <Dato etiqueta="Motivo" valor={acta.motivo || 'Entrega de unidad'} />
            </dl>
          </header>

          <section className="ced-resumen" aria-label="Estado del inventario">
            <div className="ced-resumen__fila">
              <span className={`ced-estado${estado.conNovedades ? ' ced-estado--nov' : ''}`}>
                {estado.conNovedades ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />} {estado.texto}
              </span>
              <span className="ced-conteo">
                <b>{resumen.total}</b> revisadas
                <i aria-hidden>·</i><b className="ced-conteo--ok">{resumen.buenos}</b> buenas
                <i aria-hidden>·</i><b className={resumen.regulares ? 'ced-conteo--reg' : ''}>{resumen.regulares}</b> regulares
                <i aria-hidden>·</i><b className={resumen.malos ? 'ced-conteo--mal' : ''}>{resumen.malos}</b> malas
              </span>
            </div>
            <div className="ced-barra" role="img" aria-label={`${resumen.buenos} buenas, ${resumen.regulares} regulares, ${resumen.malos} malas`}>
              <motion.i className="ced-barra__ok" initial={{ width: 0 }} animate={{ width: `${pct(resumen.buenos)}%` }} transition={trans} />
              <motion.i className="ced-barra__reg" initial={{ width: 0 }} animate={{ width: `${pct(resumen.regulares)}%` }} transition={trans} />
              <motion.i className="ced-barra__mal" initial={{ width: 0 }} animate={{ width: `${pct(resumen.malos)}%` }} transition={trans} />
            </div>
          </section>

          <section className="ced-bloque">
            <h3 className="ced-titulo">Entrega y recepción</h3>
            <div className="ced-personas">
              <Persona rol="Entregó · Control de flota" nombre={acta.quien_entrega} firma={acta.firma_entrega} />
              <Persona rol="Recibió · Conductor asignado" nombre={acta.quien_recibe} firma={acta.firma_recibe} />
            </div>
          </section>

          <section className="ced-bloque">
            <div className="ced-titulo-fila">
              <h3 className="ced-titulo">Inventario de partes</h3>
              {novedades > 0 && (
                <SegmentedControl<Filtro> label="Filtrar partes" value={filtro} onChange={setFiltro}
                  options={[{ value: 'todas', label: 'Todas' }, { value: 'novedades', label: `Con novedades (${novedades})` }]} />
              )}
            </div>
            {plegado ? (
              <div className="ced-todo-ok">
                <ShieldCheck size={18} aria-hidden />
                <span>Las {resumen.total} partes revisadas están en buen estado.</span>
                <Button variant="plain" size="sm" onClick={() => setVerTodas(true)}>Ver las {resumen.total}</Button>
              </div>
            ) : visibles.length === 0 ? (
              <p className="ced-vacio">{resumen.total === 0 ? 'No se calificó ninguna parte en esta acta.' : 'Todas las partes están en buen estado.'}</p>
            ) : (
              <div className="ced-cats">
                {visibles.map(g => (
                  <article key={g.id} className="ced-cat">
                    <h4><span>{g.titulo}</span><em>{g.items.length}</em></h4>
                    <ul>
                      {g.items.map(it => (
                        <li key={it.nombre}>
                          <span>{it.nombre}</span>
                          {it.cantidad > 1 && <small>×{it.cantidad}</small>}
                          <span className={`ced-pill ced-pill--${it.estado}`}>{ETIQUETA[it.estado]}</span>
                        </li>
                      ))}
                    </ul>
                  </article>
                ))}
              </div>
            )}
          </section>

          <section className="ced-bloque">
            <h3 className="ced-titulo">Diagrama de la unidad</h3>
            <CeCroquis configuracion={normalizarConfig(codigoConfiguracion(acta))} estiloCabina={acta.estilo_cabina === 'trompa' ? 'trompa' : 'chata'}
              estiloCarroceria={acta.estilo_carroceria === 'plataforma' ? 'plataforma' : 'furgon'} editable={false} onChange={() => undefined} />
          </section>

          {(acta.evidencias?.length ?? 0) > 0 && (
            <section className="ced-bloque">
              <h3 className="ced-titulo">Evidencias fotográficas ({acta.evidencias?.length})</h3>
              <div className="ced-galeria">
                {acta.evidencias?.map((f, i) => (
                  <button key={f.key} type="button" className="ced-galeria__foto" aria-label={`Ver evidencia ${i + 1}`} onClick={() => setVisor(i)}>
                    <img src={f.url} alt={`Evidencia ${i + 1}`} loading="lazy" />
                  </button>
                ))}
              </div>
              <VisorFotos open={visor !== null} indiceInicial={visor ?? 0} onClose={() => setVisor(null)} titulo={`Evidencias · ${acta.placa}`}
                fotos={(acta.evidencias ?? []).map((f, i) => ({ url: f.url, titulo: `Evidencia ${i + 1}` }))} />
            </section>
          )}

          {String(acta.observaciones ?? '').trim() && (
            <section className="ced-bloque">
              <h3 className="ced-titulo">Observaciones</h3>
              <p className="ced-obs">{acta.observaciones}</p>
            </section>
          )}
        </div>
      )}
    </Sheet>
  );
}

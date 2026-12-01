import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import JsBarcode from 'jsbarcode';
import { Package, Printer, RefreshCw, Trash2 } from 'lucide-react';
import { Pencil } from '../../core/ui/IconosArchivo';
import { Button } from '../../core/ui/Button';
import { MenuOtros } from '../../core/ui/MenuOtros';
import { costoUnitarioSoles, stockTono, useKardex, valorEnStock, type ArticuloInv } from './api';
import { RegularizarSheet } from './RegularizarSheet';
import { api } from '../../core/api/client';
import { EtiquetaSheet } from './EtiquetaSheet';
import { LotesArticulo } from './LotesArticulo';
import { formatMoneda, formatSoles } from '../../core/lib/format';
import { KardexMovimientos } from './KardexMovimientos';
import { marcasCompatibles, marcaVisible, titulo } from './InventarioGrid';
import { UltimaCompraArticulo } from './UltimaCompraArticulo';
import './inventario-ficha.css';

interface Props {
  articulo: ArticuloInv;
  onEditar?: () => void;
  onEliminar?: () => void;
  onActualizado?: () => void;
}

interface DatosLlanta { medida: string | null; modelo: string | null; cocada_inicial: number | null; vida_inicial?: string | null }
type Pestana = 'detalle' | 'movimientos' | 'lotes';

const ESTADO_TEXTO = { ok: 'Stock suficiente', warning: 'Stock bajo, reponer', critical: 'Sin stock' } as const;

const num = (n: unknown) => {
  const v = Number(n ?? 0);
  return v.toLocaleString('es-PE', { maximumFractionDigits: 2 });
};

/** Fila de dato: etiqueta a la izquierda y valor a la derecha. Sin valor, no se muestra. */
function Dato({ etiqueta, valor, children }: { etiqueta: string; valor?: ReactNode; children?: ReactNode }) {
  const contenido = children ?? valor;
  if (contenido == null || contenido === '') return null;
  return (
    <div className="art-dato">
      <dt>{etiqueta}</dt>
      <dd>{contenido}</dd>
    </div>
  );
}

/** Código de barras CODE128 del artículo (la etiqueta que se escanea) */
function CodigoBarras({ valor }: { valor: string }) {
  const ref = useRef<SVGSVGElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    try {
      JsBarcode(ref.current, valor, { format: 'CODE128', width: 1.5, height: 40, displayValue: true, fontSize: 11, margin: 0, background: 'transparent' });
    } catch {
      // Un valor que CODE128 no puede codificar deja el recuadro vacío
    }
  }, [valor]);
  return <svg ref={ref} className="art-barras__svg" />;
}

/**
 * Detalle del artículo con diseño editorial: arriba la foto, el nombre y sus datos de identidad;
 * debajo tres cifras grandes (stock, costo y valor) separadas por líneas, sin casillas;
 * y en pestañas el detalle, los movimientos y los lotes.
 */
export function InventarioFicha({ articulo: a, onEditar, onEliminar, onActualizado }: Props) {
  const [regularizando, setRegularizando] = useState(false);
  const [etiquetando, setEtiquetando] = useState(false);
  const esServicioFicha = /^SERV/i.test(a.id);
  const [pestana, setPestana] = useState<Pestana>('detalle');

  // Llantas (familia NEUMATICOS): medida, modelo y cocada viven en neumaticos_articulo
  const esLlanta = (a.familia ?? '').trim().toUpperCase() === 'NEUMATICOS';
  const llantaQ = useQuery<{ data?: DatosLlanta | null }>({
    queryKey: ['almacen', 'neumaticos-articulo', a.id],
    queryFn: () => api('/almacen/neumaticos-articulo/' + encodeURIComponent(a.id)),
    enabled: esLlanta,
  });
  const llanta = llantaQ.data?.data;

  const { data: kardexData, isLoading: cargandoKardex } = useKardex(a.id);
  const kardex = kardexData?.items ?? [];

  const inactivo = !!a.estado_art && a.estado_art !== 'Activo';
  const tono = stockTono(a);
  const stock = Number(a.stock_actual);
  const unidad = (a.unidad ?? 'Unidades').toLowerCase();
  const codigoBarra = a.codigo_barras || a.id;
  const marcas = marcasCompatibles(a);
  const marca = marcaVisible(a.marca);
  const ubicacion = [a.almacen || '', a.anaquel ? `anaquel ${a.anaquel}` : '', a.ubicacion || ''].filter(Boolean).join(' · ');
  const sub = [marca, ubicacion].filter(Boolean).join(' · ');

  // Todo se valoriza en soles: ver costoUnitarioSoles y valorEnStock en api.ts
  const costoSolesUnit = costoUnitarioSoles(a);
  const valorStock = valorEnStock(a);
  const conLimites = Number(a.stock_max) > 0 || Number(a.stock_min) > 0;
  const pctStock = a.stock_max > 0 ? Math.min(100, Math.round((stock / a.stock_max) * 100)) : 0;

  return (
    <div className="art">
      {/* Identidad: foto, códigos, nombre, marca y dónde está */}
      <header className="art-hero">
        <div className={`art-hero__foto${a.imagen_url ? '' : ' art-hero__foto--vacia'}`}>
          {a.imagen_url
            ? <a href={a.imagen_url} target="_blank" rel="noreferrer" aria-label="Ver la foto completa"><img src={a.imagen_url} alt={a.articulo} /></a>
            : <Package size={30} strokeWidth={1.3} />}
        </div>
        <div className="art-hero__texto">
          <div className="art-hero__meta">
            <span className="art-mono">{a.id}</span>
            {a.codigo_articulo && <span className="art-mono">Cód. {a.codigo_articulo}</span>}
            {a.familia && <span>{titulo(a.familia)}</span>}
            {inactivo && <span className="art-hero__inactivo">{a.estado_art}</span>}
          </div>
          <h2 className="art-hero__titulo">{a.descripcion || a.articulo}</h2>
          {sub && <p className="art-hero__sub">{sub}</p>}
        </div>
      </header>

      <div className="art-acciones">
        <Button variant="secondary" size="sm" icon={<Printer size={15} />} onClick={() => setEtiquetando(true)}>Imprimir etiqueta</Button>
        {onEditar && <Button variant="secondary" size="sm" icon={<RefreshCw size={15} />} onClick={() => setRegularizando(true)}>Regularizar</Button>}
        {onEditar && <Button variant="primary" size="sm" icon={<Pencil size={15} />} onClick={onEditar}>Editar</Button>}
        <MenuOtros opciones={[
          onEliminar && { label: 'Eliminar artículo', icon: <Trash2 size={17} />, destructiva: true, onSelect: onEliminar },
        ]} />
      </div>

      {a.observaciones && <p className="art-nota">{a.observaciones}</p>}

      {/* Las tres cifras que importan, sin cajas */}
      <section className="art-cifras" aria-label="Stock y costos">
        <div className={`art-cifra art-cifra--${inactivo ? 'inactivo' : tono}`}>
          <span className="art-cifra__etq">Stock</span>
          <strong className="art-cifra__valor">{num(stock)} <small>{unidad}</small></strong>
          <span className="art-cifra__pie"><i aria-hidden="true" />{ESTADO_TEXTO[tono]}{conLimites ? ` · mín ${num(a.stock_min)} · máx ${num(a.stock_max)}` : ''}</span>
          {a.stock_max > 0 && <span className="art-cifra__barra" aria-hidden="true"><span style={{ width: `${pctStock}%` }} /></span>}
        </div>
        <div className="art-cifra">
          <span className="art-cifra__etq">Costo unitario</span>
          <strong className="art-cifra__valor">{formatSoles(costoSolesUnit)}</strong>
          <span className="art-cifra__pie">
            {a.moneda === 'USD'
              ? `${formatMoneda(Number(a.costo_referencial ?? 0), 'USD')} · TC ${Number(a.tipo_cambio ?? 0).toFixed(2)}`
              : `por ${unidad.replace(/s$/, '')}`}
          </span>
        </div>
        <div className="art-cifra">
          <span className="art-cifra__etq">Valor en stock</span>
          <strong className="art-cifra__valor">{formatSoles(valorStock)}</strong>
          <span className="art-cifra__pie">en soles</span>
        </div>
      </section>

      {/* De dónde vino: proveedor, orden y factura sin ir a Entradas */}
      {!esServicioFicha && <UltimaCompraArticulo articulo={a} />}

      <div className="art-pestanas" role="tablist" aria-label="Detalle del artículo">
        {([['detalle', 'Detalle'], ['movimientos', 'Movimientos'], ...(esServicioFicha ? [] : [['lotes', 'Lotes']])] as [Pestana, string][]).map(([k, t]) => (
          <button key={k} type="button" role="tab" aria-selected={pestana === k}
            className={`art-pestana${pestana === k ? ' art-pestana--activa' : ''}`}
            onClick={() => setPestana(k)}>{t}</button>
        ))}
      </div>

      {pestana === 'detalle' && (
        <div className="art-panel" role="tabpanel">
          <dl className="art-datos">
            <Dato etiqueta="Familia" valor={a.familia} />
            <Dato etiqueta="Marca" valor={marca} />
            <Dato etiqueta="Tipo" valor={a.tipo} />
            <Dato etiqueta="Sub-tipo" valor={a.sub_tipo} />
            <Dato etiqueta="Sistema" valor={a.sistema} />
            <Dato etiqueta="Subsistema" valor={a.sub_sistema} />
            <Dato etiqueta="Unidad de medida" valor={a.unidad ?? 'Unidades'} />
            <Dato etiqueta="Moneda" valor={a.moneda} />
            <Dato etiqueta="Almacén" valor={a.almacen || 'Sin almacén'} />
            <Dato etiqueta="Anaquel" valor={a.anaquel} />
            <Dato etiqueta="Ubicación" valor={a.ubicacion} />
            <Dato etiqueta="Código ítem" valor={a.codigo_item} />
            {esLlanta && <Dato etiqueta="Medida" valor={llanta?.medida} />}
            {esLlanta && <Dato etiqueta="Modelo" valor={llanta?.modelo} />}
            {esLlanta && <Dato etiqueta="Cocada inicial" valor={llanta?.cocada_inicial != null ? `${llanta.cocada_inicial} mm` : null} />}
            {esLlanta && <Dato etiqueta="Vida al comprar" valor={llanta?.vida_inicial && llanta.vida_inicial !== 'R0' ? `Reencauchada ${llanta.vida_inicial}` : 'Nueva'} />}
          </dl>

          {marcas.length > 0 && (
            <div className="art-seccion">
              <h3 className="art-seccion__titulo">Homologado para</h3>
              <p className="art-homologado">{marcas.join(' · ')}</p>
            </div>
          )}

          <div className="art-seccion">
            <h3 className="art-seccion__titulo">Código de barras</h3>
            <div className="art-barras"><CodigoBarras valor={codigoBarra} /></div>
          </div>
        </div>
      )}

      {pestana === 'movimientos' && (
        <div className="art-panel" role="tabpanel">
          {cargandoKardex
            ? <p className="art-vacio">Cargando movimientos…</p>
            : <KardexMovimientos items={kardex} />}
        </div>
      )}

      {pestana === 'lotes' && (
        <div className="art-panel" role="tabpanel">
          <LotesArticulo inventarioId={a.id} />
        </div>
      )}

      <EtiquetaSheet open={etiquetando} articulo={a} onClose={() => setEtiquetando(false)} />
      <RegularizarSheet
        open={regularizando}
        articulo={a}
        onClose={() => setRegularizando(false)}
        onGuardado={() => { setRegularizando(false); onActualizado?.(); }}
      />
    </div>
  );
}

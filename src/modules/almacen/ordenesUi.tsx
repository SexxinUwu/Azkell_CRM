import type { ReactNode } from 'react';
import { codigoLimpio, descripcionArticulo, esServicio } from './entradaReglas';
import { formatMoneda } from '../../core/lib/format';
import type { EntradaInv } from './api';
import { documentosDe } from './ordenesSeguimiento';

// Piezas compartidas por la lista y el detalle de órdenes de compra

/** Barra de recepción: lo que llegó de lo pedido (gris sin recibir, ámbar parcial, verde completo) */
export function BarraRecepcion({ recibido, pedido, compacta }: { recibido: number; pedido: number; compacta?: boolean }) {
  if (pedido <= 0) return <span className="c-secondary">—</span>;
  const pct = Math.min(100, Math.round((recibido / pedido) * 100));
  const tono = pct >= 100 ? 'verde' : pct > 0 ? 'ambar' : 'gris';
  const f = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''));
  const tip = pct >= 100 ? 'Llegó todo' : pct > 0 ? `Llegó ${pct} %: falta recibir` : 'Aún no llega nada';
  return (
    <span className={`oc-barra oc-barra--${tono}${compacta ? ' oc-barra--compacta' : ''}`} title={tip}>
      <span className="oc-barra__pista" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={tip}>
        <span className="oc-barra__relleno" style={{ width: `${pct}%` }} />
      </span>
      <span className="oc-barra__texto">{f(recibido)}/{f(pedido)}</span>
    </span>
  );
}

/** Tres marcas: cotización, factura y voucher. Llenas si están; punteadas si faltan (tocar abre los adjuntos; el voucher solo lo carga Tesorería) */
export function MarcasDocumentos({ orden, onSubir }: { orden: EntradaInv; onSubir?: () => void }) {
  const d = documentosDe(orden);
  const marcas: Array<{ letra: string; nombre: string; url: string | null; subible?: boolean }> = [
    { letra: 'C', nombre: 'Cotización', url: d.cotizacion, subible: true },
    { letra: 'F', nombre: 'Factura', url: d.factura, subible: true },
    { letra: 'V', nombre: 'Voucher', url: d.voucher },
  ];
  return (
    <span className="oc-docs-marcas">
      {marcas.map(m => m.url
        ? <a key={m.letra} href={m.url} target="_blank" rel="noreferrer" className="oc-marca oc-marca--ok" title={`Ver ${m.nombre.toLowerCase()}`} aria-label={`Ver ${m.nombre.toLowerCase()}`}>{m.letra}</a>
        : onSubir && m.subible
          ? <button key={m.letra} type="button" className="oc-marca oc-marca--falta" title={`Sin ${m.nombre.toLowerCase()}: subir`} aria-label={`Subir ${m.nombre.toLowerCase()}`} onClick={onSubir}>{m.letra}</button>
          : <span key={m.letra} className="oc-marca oc-marca--falta" title={`Sin ${m.nombre.toLowerCase()}`}>{m.letra}</span>)}
    </span>
  );
}

/** Resalta en el texto lo que se busca */
export function Resaltar({ texto, q }: { texto: string; q: string }) {
  const t = q.trim();
  if (!t || !texto) return <>{texto}</>;
  const i = texto.toLowerCase().indexOf(t.toLowerCase());
  if (i < 0) return <>{texto}</>;
  return <>{texto.slice(0, i)}<mark className="oc-marcado">{texto.slice(i, i + t.length)}</mark>{texto.slice(i + t.length)}</>;
}

/** Artículos de una orden con lo que llegó de cada uno */
export function ArticulosRecepcion({ orden: o, recibidos, q, debajo }: {
  orden: EntradaInv; recibidos: Array<number | null> | null; q: string;
  /** Detalle bajo una línea (las llantas de una línea de reencauche) */
  debajo?: (it: NonNullable<EntradaInv['items']>[number]) => ReactNode;
}) {
  const items = o.items ?? [];
  const moneda = o.moneda === 'USD' ? 'USD' : 'PEN';
  const f = (n: number) => n.toLocaleString('es-PE', { maximumFractionDigits: 3 });
  return (
    <div className="oc-recep-lineas" role="table" aria-label={`Artículos de la orden ${codigoLimpio(o.id)}`}>
      <div className="oc-recep-linea oc-recep-linea--cab" role="row">
        <span role="columnheader">Código</span><span role="columnheader">Artículo</span><span role="columnheader" className="oc-der">Pedido</span>
        <span role="columnheader">Llegó</span><span role="columnheader" className="oc-der">P. unit.</span><span role="columnheader" className="oc-der">Importe</span>
      </div>
      {items.map((it, i) => {
        const pedido = Number(it.cantidad) || 0;
        const rec = recibidos ? recibidos[i] : undefined;
        const importe = Number(it.importe) || pedido * (Number(it.costo_unitario) || 0);
        return (
          <div key={it.id ?? i} className="oc-recep-linea" role="row">
            <span className="oc-mono" role="cell"><Resaltar texto={it.inventario_id || '—'} q={q} /></span>
            <span role="cell"><Resaltar texto={descripcionArticulo(it.descripcion, it.inventario_id) || '—'} q={q} /></span>
            <span className="oc-der t-numeric" role="cell">{f(pedido)} {it.item_unidad || ''}</span>
            <span role="cell">
              {rec === undefined ? <span className="c-secondary">Cargando…</span>
                : rec === null ? <span className="c-secondary">{esServicio(o.tipo_orden) || /^SERV/i.test(String(it.inventario_id ?? '')) ? 'Servicio' : '—'}</span>
                : <BarraRecepcion recibido={rec} pedido={pedido} compacta />}
            </span>
            <span className="oc-der t-numeric" role="cell">{formatMoneda(Number(it.costo_unitario) || 0, moneda)}</span>
            <strong className="oc-der t-numeric" role="cell">{formatMoneda(importe, moneda)}</strong>
            {debajo && <div className="oc-recep-linea__debajo" role="cell">{debajo(it)}</div>}
          </div>
        );
      })}
    </div>
  );
}

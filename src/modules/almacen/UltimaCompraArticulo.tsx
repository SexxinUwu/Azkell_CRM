import { useState } from 'react';
import { FileText, ReceiptText } from 'lucide-react';
import { Button } from '../../core/ui/Button';
import { Sheet } from '../../core/ui/Sheet';
import { useAuth } from '../../core/auth/AuthProvider';
import { formatMoneda } from '../../core/lib/format';
import { mantenerUrl } from '../../core/lib/blobUrl';
import { descargarArchivo } from '../../core/lib/pdf';
import { useToast } from '../../core/ui/Toast';
import { errorMessage } from '../../core/api/client';
import { useEmpresaDocumentos, useEntradas, useUltimaCompra, type ArticuloInv, type EntradaInv } from './api';
import { codigoLimpio } from './entradaReglas';
import { EntradaDetalle } from './EntradaDetalle';
import { generarPdfOrdenCompra, ordenDesdeEntrada } from './ordenCompraPdf';

const fechaCorta = (f: string) => {
  const [a, m, d] = f.split('-');
  return a && m && d ? `${d}/${m}/${a}` : f;
};
const cant = (n: number) => n.toLocaleString('es-PE', { maximumFractionDigits: 2 });

/**
 * Última compra del artículo dentro de su detalle: a quién se le compró, cuándo, cuánto y a qué precio,
 * con la orden de compra y la factura a un clic (se abren encima, sin salir del artículo).
 */
export function UltimaCompraArticulo({ articulo: a }: { articulo: ArticuloInv }) {
  const { can } = useAuth();
  const puedeVer = can('ent_inv.ver');
  const q = useUltimaCompra(a.id);
  const [verOc, setVerOc] = useState(false);
  const c = q.data?.compra;
  const compras = q.data?.compras ?? 0;

  if (q.isLoading) return <p className="art-vacio">Buscando la última compra…</p>;
  if (q.isError) return null;
  if (!c) {
    return (
      <div className="art-compra art-compra--vacia">
        <h3 className="art-seccion__titulo">Última compra</h3>
        <p className="art-vacio">Este artículo aún no tiene compras registradas.{a.ultimo_proveedor ? ` Proveedor de referencia: ${a.ultimo_proveedor}.` : ''}</p>
      </div>
    );
  }

  const moneda = c.moneda_linea === 'USD' || c.moneda === 'USD' ? 'USD' : 'PEN';
  // "1 unidad", "3 unidades" (otras unidades se dejan como están)
  const plural = (a.unidad ?? 'unidades').toLowerCase();
  const unidad = c.cantidad === 1 && /des$/.test(plural) ? plural.slice(0, -2) : plural;

  return (
    <div className="art-compra">
      <div className="art-compra__cab">
        <h3 className="art-seccion__titulo">Última compra</h3>
        {compras > 1 && <span className="art-compra__total">{compras} compras en total</span>}
      </div>
      <p className="art-compra__proveedor">{c.proveedor_nombre || 'Proveedor sin nombre'}</p>
      <p className="art-compra__linea">
        {fechaCorta(c.fecha)} · {cant(c.cantidad)} {unidad} a {formatMoneda(c.costo_unitario, moneda)} c/u
        {moneda === 'USD' && c.tipo_cambio ? ` · TC ${c.tipo_cambio.toFixed(2)}` : ''}
      </p>
      <p className="art-compra__docs">
        <span className="art-mono">OC {codigoLimpio(c.id)}</span>
        {c.documento_referencia && <span className="art-mono">Factura {c.documento_referencia}</span>}
        {c.estado && <span>{c.estado}</span>}
      </p>
      {puedeVer && (
        <div className="art-compra__acciones">
          <Button variant="secondary" size="sm" icon={<FileText size={15} />} onClick={() => setVerOc(true)}>Ver OC</Button>
          {c.url_factura_ver
            ? <a className="art-compra__enlace" href={c.url_factura_ver} target="_blank" rel="noreferrer"><ReceiptText size={15} /> Ver factura</a>
            : <span className="art-compra__sin">Sin factura adjunta</span>}
        </div>
      )}

      {puedeVer && <OrdenEncima id={c.id} abierta={verOc} onCerrar={() => setVerOc(false)} unidad={a.unidad ?? null} articuloId={a.id} />}
    </div>
  );
}

/** La orden de compra completa, en una ventana encima del artículo (la misma vista que en Entradas) */
function OrdenEncima({ id, abierta, onCerrar, unidad, articuloId }: { id: string; abierta: boolean; onCerrar: () => void; unidad: string | null; articuloId: string }) {
  const entradasQ = useEntradas({ enabled: abierta });
  const empresaQ = useEmpresaDocumentos();
  const [generando, setGenerando] = useState(false);
  const toast = useToast();
  const orden = (entradasQ.data ?? []).find(e => e.id === id) ?? null;

  async function verPdf(o: EntradaInv, vistaPrevia: boolean) {
    const ventana = vistaPrevia ? window.open('', '_blank') : null;
    setGenerando(true);
    try {
      const blob = await generarPdfOrdenCompra(ordenDesdeEntrada({ entrada: o, empresa: empresaQ.data ?? null }));
      if (vistaPrevia) {
        const url = URL.createObjectURL(blob);
        if (ventana) ventana.location.href = url;
        else window.open(url, '_blank');
        mantenerUrl(url);
      } else {
        descargarArchivo(blob, `Orden_de_Compra_${codigoLimpio(o.id)}.pdf`);
      }
    } catch (err) {
      ventana?.close();
      toast(errorMessage(err), 'error');
    } finally {
      setGenerando(false);
    }
  }

  return (
    <Sheet open={abierta} onClose={onCerrar} title={`Orden de compra ${codigoLimpio(id)}`} ancho ligera>
      {entradasQ.isLoading ? <p className="art-vacio">Cargando la orden…</p>
        : !orden ? <p className="art-vacio">No se encontró la orden {codigoLimpio(id)}.</p>
        : (
          <EntradaDetalle
            entrada={orden}
            onVolver={onCerrar}
            onPdf={() => { void verPdf(orden, false); }}
            onVistaPrevia={() => { void verPdf(orden, true); }}
            generandoPdf={generando}
            unidadDe={inv => (inv === articuloId ? unidad : null)}
          />
        )}
    </Sheet>
  );
}

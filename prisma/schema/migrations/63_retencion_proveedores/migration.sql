-- Retención del 3 % del IGV (2026-12-03). Aditiva e idempotente: cada columna solo se agrega si falta. No toca datos existentes.
-- proveedores_inv: condición del proveedor ante la SUNAT. Si es buen contribuyente, agente de retención o agente de percepción,
--   la empresa no le retiene (régimen de retenciones del IGV). Todas nacen en 0 y se marcan en la ficha del proveedor.
-- entradas_inv: retención de la orden. Solo aplica si la empresa es agente de retención (configuracion_erp.retencion_3_activa),
--   la orden no lleva detracción, el proveedor no está exceptuado y el total supera S/ 700.
--   retencion_modo: 'auto' (la decide el sistema) o 'no' (la persona la quitó a mano). NULL en las órdenes anteriores.
--   retencion_monto_pen: 3 % del total con IGV, en soles (0 si no aplica).

SET @falta = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'proveedores_inv' AND COLUMN_NAME = 'buen_contribuyente');
SET @sql = IF(@falta = 0, 'ALTER TABLE `proveedores_inv` ADD COLUMN `buen_contribuyente` TINYINT(1) NOT NULL DEFAULT 0', 'DO 0');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

SET @falta = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'proveedores_inv' AND COLUMN_NAME = 'agente_retencion');
SET @sql = IF(@falta = 0, 'ALTER TABLE `proveedores_inv` ADD COLUMN `agente_retencion` TINYINT(1) NOT NULL DEFAULT 0', 'DO 0');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

SET @falta = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'proveedores_inv' AND COLUMN_NAME = 'agente_percepcion');
SET @sql = IF(@falta = 0, 'ALTER TABLE `proveedores_inv` ADD COLUMN `agente_percepcion` TINYINT(1) NOT NULL DEFAULT 0', 'DO 0');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

SET @falta = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'entradas_inv' AND COLUMN_NAME = 'retencion_modo');
SET @sql = IF(@falta = 0, 'ALTER TABLE `entradas_inv` ADD COLUMN `retencion_modo` VARCHAR(10) NULL', 'DO 0');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

SET @falta = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'entradas_inv' AND COLUMN_NAME = 'retencion_pct');
SET @sql = IF(@falta = 0, 'ALTER TABLE `entradas_inv` ADD COLUMN `retencion_pct` DECIMAL(5, 2) NULL', 'DO 0');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

SET @falta = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'entradas_inv' AND COLUMN_NAME = 'retencion_monto_pen');
SET @sql = IF(@falta = 0, 'ALTER TABLE `entradas_inv` ADD COLUMN `retencion_monto_pen` DECIMAL(14, 2) NULL', 'DO 0');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

-- Equivalencias de artículos por proveedor (2026-12-03). Aditiva e idempotente.
-- Cuando una fila de una cotización leída con IA se vincula con un artículo del almacén (por código, sugerencia o escaneo),
-- al generar la orden se recuerda: «lo que el proveedor X llama así es nuestro artículo Y». La próxima cotización de ese
-- proveedor vincula esa fila sola. La clave la arma el formulario: el N° de parte compacto (LF9009) o el texto normalizado.
-- Solo agrega una tabla; no toca datos existentes.

CREATE TABLE IF NOT EXISTS `articulos_equivalencias` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `proveedor_id` VARCHAR(20) NOT NULL,
  `clave` VARCHAR(160) NOT NULL,
  `codigo_proveedor` VARCHAR(60) NULL,
  `texto_proveedor` VARCHAR(300) NULL,
  `inventario_id` VARCHAR(20) NOT NULL,
  `veces` INTEGER NOT NULL DEFAULT 1,
  `creado_por` VARCHAR(150) NULL,
  `creado_en` DATETIME(0) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `actualizado_en` DATETIME(0) NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE INDEX `uq_equiv_proveedor_clave` (`proveedor_id`, `clave`),
  INDEX `idx_equiv_inventario` (`inventario_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

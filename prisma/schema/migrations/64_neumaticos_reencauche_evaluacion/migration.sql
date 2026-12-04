-- Evaluación de reencauche (2026-12-04). Aditiva e idempotente: solo crea la tabla si falta. No toca datos existentes.
-- La reformadora revisa la carcasa antes de cotizar: las llantas salen del Retén con guía y SIN orden de compra,
-- vuelven con su resultado y la orden se genera solo por las aptas.
--   en_evaluacion (despachada con guía) → apta | no_apta (resultado de la reformadora) → en_orden (la orden de las aptas, oc_id).
--   Si la orden se anula, las llantas vuelven a apta. no_apta: la llanta pasa al Retén esperando descarte.
-- abierta_id vale el id de la llanta solo mientras la evaluación sigue abierta (en_evaluacion o apta);
-- su índice UNIQUE impide que una llanta tenga dos evaluaciones abiertas a la vez.

CREATE TABLE IF NOT EXISTS `neumaticos_reencauche_eval` (
  `id` INTEGER NOT NULL AUTO_INCREMENT,
  `id_neumatico` VARCHAR(50) NOT NULL,
  `proveedor_id` VARCHAR(50) NULL,
  `proveedor_nombre` VARCHAR(200) NOT NULL,
  `guia` VARCHAR(100) NOT NULL,
  `estado` VARCHAR(20) NOT NULL DEFAULT 'en_evaluacion',
  `motivo` VARCHAR(200) NULL,
  `oc_id` VARCHAR(20) NULL,
  `usuario` VARCHAR(100) NULL,
  `evaluado_por` VARCHAR(100) NULL,
  `created_at` TIMESTAMP(0) NULL DEFAULT CURRENT_TIMESTAMP(0),
  `despachado_en` DATETIME(0) NULL,
  `evaluado_en` DATETIME(0) NULL,
  `abierta_id` VARCHAR(50) GENERATED ALWAYS AS (IF(`estado` IN ('en_evaluacion', 'apta'), `id_neumatico`, NULL)) STORED,

  PRIMARY KEY (`id`),
  UNIQUE INDEX `uq_eval_abierta`(`abierta_id`),
  INDEX `idx_eval_estado`(`estado`),
  INDEX `idx_eval_oc`(`oc_id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

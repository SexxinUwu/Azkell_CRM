-- Cambio de clave obligatorio (2026-11-29). Aditiva e idempotente.
-- usuarios.debe_cambiar_password: con 1, al entrar la persona solo puede cambiar su clave (la actual y una nueva) antes de usar el sistema.
SET @falta = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuarios' AND COLUMN_NAME = 'debe_cambiar_password');
SET @sql = IF(@falta = 0, 'ALTER TABLE `usuarios` ADD COLUMN `debe_cambiar_password` TINYINT(1) NOT NULL DEFAULT 0', 'DO 0');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

-- Se elimina la columna que guardaba la clave en texto legible (2026-11-29). Idempotente.
-- IMPORTANTE: se aplica DESPUÉS de desplegar el código que ya no la usa (el código anterior la escribe al crear usuarios o cambiar claves).
SET @existe = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'usuarios' AND COLUMN_NAME = 'password_visible');
SET @sql = IF(@existe > 0, 'ALTER TABLE `usuarios` DROP COLUMN `password_visible`', 'DO 0');
PREPARE st FROM @sql;
EXECUTE st;
DEALLOCATE PREPARE st;

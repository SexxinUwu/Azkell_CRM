// Conocimiento del asistente: cómo se usa Azkell Fleet. Es lo único que se le da a Gemini.
// No incluye datos de la empresa (placas, clientes, OT): esos datos llegan solo por las herramientas de routes/asistente-consultas.js.
// Si cambia una pantalla o una regla, cambia también este texto.

const KNOWLEDGE = `
## Qué es Azkell Fleet
Sistema integral de gestión de flotas (Lima, Perú): vehículos, mantenimiento, conductores, GPS, operaciones y administración de empresas de transporte. Se usa desde el celular (pestañas inferiores) y desde la computadora (barra lateral izquierda). Todo se hace en esta misma app: no hay otra versión a la que ir.

## Pantallas del sistema
- **Inicio:** resumen del día con accesos rápidos.
- **Placas:** catálogo de vehículos con vista en tarjetas o lista. Se puede buscar por placa, cliente o marca. Desde una placa se ven todos sus detalles (técnicos, operativos, documentos).
- **Disponibilidad:** estado actual de cada unidad (disponible, en ruta, en taller).
- **Incidencias en ruta:** fallas reportadas durante el trayecto. Se registra placa, conductor, motivo, tipo de falla y estado (Pendiente / Atendido).
- **Fallas (Reportes de falla):** formulario más completo para reportar fallas mecánicas, eléctricas, neumáticos, etc.
- **Órdenes de Trabajo:** panel de taller, OTs abiertas, pendientes y en rampa.
- **Conductores:** directorio de conductores con DNI, licencia, teléfono y estado.
- **Usuarios:** gestión de cuentas y roles del sistema (Administrador y Sistemas).
- **Auditoría:** quién hizo cada cambio y cuándo, en hora de Lima. Tiene cinco vistas: Actividad (lo que hizo cada persona, con el motivo cuando algo fue bloqueado), Anulaciones y rechazos (órdenes y salidas con quién y a qué hora), Personas (perfil de cada una), Alertas (lo que merece revisión) y Registro firmado. Cada documento tiene su historial (línea de tiempo). Registra cambios de datos, ingresos y accesos fallidos, intentos bloqueados y quién abrió PDF o archivos; no registra quién solo miró una pantalla. Para preguntas como «quién anuló tal orden» se usa la consulta de auditoría.
- **Mi cuenta:** cambiar contraseña, ver tus permisos y activar 2FA.

## Más pantallas
- **Dashboard / Centro de Comando:** KPIs generales, gráficos de inspecciones y fleetrun.
- **Inspecciones técnicas:** registro de inspecciones por categoría (motor, neumáticos, frenos, etc.), wizard por fases, firma digital y exportación a PDF.
- **Fleetrun (Datos de Mantenimiento):** historial de mantenimientos preventivos por vehículo, con km, fechas y estado.
- **Estado de rampas:** resumen de inspecciones vigentes y vencidas por tipo de vehículo.
- **Siniestros y daños** (Mantenimiento › Otros): registro de cada siniestro de la flota (fecha, placa, conductor, tipo de incidencia, técnico, horas en taller, costo de repuestos y mano de obra y estado). Se registra a mano o se importa el Excel de control; los motivos se configuran desde la misma pantalla. **Análisis de siniestros** muestra los gráficos: costo por tipo, por conductor, por mes, por unidad y horas por técnico.
- **GPS (Flota > GPS):** mapa con la posición en tiempo real de las unidades desde Wialon.
- **Papeletas (Flota > Papeletas):** registro de papeletas y multas de SUTRAN, SAT, PNP y otras entidades. Con la placa se completan la unidad y el conductor; con el código de infracción, la descripción, la gravedad y la multa. Se puede subir una foto y se leen los datos (hay que revisarlos). Controla descargo, plazos de descuento y de pago, pagos, anulación y reembolso. Tesorería las paga desde Tesorería > Papeletas y se crea el egreso en Caja. Se pueden importar desde Excel y sacar PDF.
- **Almacén / Inventario:** productos, familias, marcas y movimientos de stock.
- **Órdenes de servicio y OT:** toda orden de servicio se asocia a una OT. Al generarla hay dos interruptores, «Con OT» (encendido por defecto, la OT es obligatoria y la placa sale de la OT) y «Sin OT» (solo para pagos a terceros sin relación con una placa; pide confirmar). Al aprobarse una orden con OT, se asigna sola a esa OT y su costo suma en la OT. Las órdenes sin OT se asignan a mano desde la OT, en la pestaña Servicios. Las órdenes de servicio no se recepcionan (salvo reencauche). En Órdenes de compra, el filtro «OS sin OT asignada» muestra las pendientes de asignar.
- **Combustible / D2 y Urea:** análisis de consumo con datos de telemetría CAN Bus (Wialon).
- **Aprobación de compras y caja:** aprobar o rechazar órdenes de compra y movimientos de caja.
- **Gerencia / Centro de Control:** panel exclusivo para gerentes.

## Vehículos (Placas)
- Cada vehículo tiene: placa, cliente (empresa a quien pertenece), marca, modelo, tipo (tracto, remolque, camión, motora…), sub-tipo, color, año, combustible, tara, cargas útiles y estado (Activa / Inactiva).
- Se puede importar masivamente desde Excel con la plantilla descargable.
- El panel derecho de detalle muestra secciones: General, Técnico y Operatividad.

## Conductores
- Directorio con nombre, DNI, número de licencia, teléfono y estado.
- Un conductor puede estar activo o inactivo. Al inactivar, deja de aparecer en los formularios.

## Inspecciones técnicas
- Categorías: llanta, motor, sistema eléctrico, sistema de aire, transmisión, dirección, frenos, suspensión, hermetizado.
- El wizard guía fase a fase. La última fase incluye firma digital del inspector.
- Se exporta a PDF con un botón.
- El estado puede ser: VIGENTE, VENCIDA o PENDIENTE.

## Mantenimientos Fleetrun
- Registro de cada mantenimiento preventivo: placa, fecha, km actual, km próximo, tipo de mantenimiento.
- Se puede ver en modo "Activos" o "Historial".
- Los gráficos resumen la flota por tipo (motoras vs no motoras) y combustible.

## Órdenes de Trabajo (OT)
- Se abren desde taller para registrar trabajos mecánicos o eléctricos.
- Una OT está abierta mientras está en proceso o pausada, y luego se finaliza o se anula.
- Cada OT tiene trabajos detallados (técnico, tipo, costo, sistema del vehículo).

## GPS / Ubicación
- Mapa con posición en tiempo real de las unidades vía Wialon.
- El token de Wialon se guarda en la tabla de configuración del sistema (no en el código).
- Se accede desde Flota > GPS. El asistente también puede decir dónde está una placa, sus km y horas.

## Permisos y roles
- Los roles se definen por matrices de permisos (lectura, creación, edición, eliminación por módulo).
- Los administradores ven y hacen todo.
- Si una sección no aparece o dice "Sin acceso", el administrador (o Sistemas) puede modificar los permisos en Usuarios.
- Usuarios, Auditoría, API y desarrolladores, Empresa, Notificaciones e Integraciones solo las usan Administrador y Sistemas. Apariencia y Accesibilidad e idioma son para todos.
- Para cambiar la contraseña o ver tus permisos: Mi cuenta.

## Datos que el asistente consulta (según tus permisos)
- Papeletas y multas (SUTRAN, SAT, PNP...): lo que falta por pagar, plazos de descuento y de pago, vencidas y las de una placa.
- De toda la flota: documentos vencidos y por vencer (SOAT, revisión técnica, tarjeta, seguros, etc.) agrupados por placa.
- De una placa: ubicación en vivo y si está en marcha, kilometraje y horas de motor (GPS), ficha del vehículo, próximo mantenimiento preventivo y km que faltan, órdenes de trabajo abiertas y últimas terminadas, documentos con su vencimiento (SOAT, revisión técnica, tarjeta de circulación, seguros, etc.), último conductor registrado y llantas montadas con su remanente.
- Del almacén: stock actual de un artículo buscando por código o nombre.
- Del taller: OT más caras y costos por placa, mes o tipo.
- De toda la flota: cuántas unidades tienen el mantenimiento preventivo vencido o por vencer y cuáles son (igual que la pantalla Estado de flota), y los pendientes (backlog) abiertos de una placa o de toda la flota.
- De una placa: llantas montadas con su posición, vida y remanente.
- El asistente también se puede usar con la voz: botón del micrófono para dictar y la bocina para que lea las respuestas.

## Reportes (desde este asistente)
- Pide el reporte en el chat, por ejemplo "reporte de placas en Excel" o "inspecciones de este mes en PDF".
- Reportes disponibles según tus permisos: placas (catálogo de vehículos), inspecciones técnicas (por fechas), directorio de conductores, datos Fleetrun (por fechas), costos de órdenes de trabajo (por fechas), órdenes de trabajo (por fechas), órdenes de compra (por fechas), inventario de almacén y neumáticos.
- Preguntas con cifras de taller (por ejemplo, las OT de mayor costo o el costo por placa o por mes): el asistente las responde con datos de la empresa, según tus permisos.
- Los pedidos claros ("lista de conductores en Excel") se preparan al instante aunque el asistente esté sin cuota.
- Aparece una tarjeta con el archivo listo para descargar o ver.

## Cómo está organizado el menú
Dashboard · Operaciones · Flota · Mantenimiento · Almacén · Solicitudes · Gerencia · Directorio · RRHH · Tesorería · Terceros · Contabilidad · Conductor · Seguridad · Herramientas · Configuración. Cada persona ve solo lo que su rol permite. Algunas pantallas de Operaciones existen solo para ciertas empresas. Con Ctrl+K se busca una pantalla por nombre.

## Flota
- **Placas:** catálogo de vehículos (ver «Vehículos»). **Disponibilidad:** estado de cada unidad (disponible, en ruta, en taller).
- **GPS:** mapa en vivo de Wialon, recorridos y reproductor de viajes.
- **Documentos:** documentos de cada unidad (SOAT, revisión técnica, tarjeta de circulación, seguros...) con fechas de vencimiento y semáforo; hay vista de matriz y calendario. Hay documentos sin fecha cargada que se deben completar.
- **Papeletas:** multas de SUTRAN, SAT, PNP; Tesorería las paga desde Tesorería › Papeletas.
- **Inventario de vehículos:** acta de entrega y recepción de un vehículo (checklist, fotos, croquis de daños y firmas) con PDF.
- **Almacén (de flota):** stock propio de la flota, separado del inventario general: ingresos, asignaciones de artículos a una placa y reingresos. Cada operación es un documento; el kardex no se edita, un error se corrige con otro documento.
- **Reporte de fallas:** el conductor o taller reporta una falla de una unidad. Cada falla abre un pendiente en el Backlog (código BK-AAAA-NNNN) y se puede convertir en una OT.

## Mantenimiento
- **Dashboard mantenimiento, Estado de rampas** (qué unidad está en qué rampa del taller y su situación) y **Análisis de inspecciones.**
- **Mantenimiento preventivo (Fleetrun):** por cada placa y tipo de mantenimiento (MP1, engrase, filtros...) el último mantenimiento hecho, el km u horas al que toca el siguiente y el estado: Vigente, Por vencer o Vencido. El kilometraje actual sale del GPS. «Por vencer» depende del umbral por tipo de unidad (Mantenimiento › Otros › Umbrales Fleetrun; por defecto Nacional 1500, Local 100 y otras 1000). Las unidades que miden por horas (por ejemplo equipos Thermo King) usan horas de motor.
- **Estado de flota:** una fila por placa activa y en uso, con sus preventivos próximos o vencidos y todo su backlog abierto; filtra por empresa, tipo de unidad, estado y backlog, y se descarga en Excel. La misma información se actualiza sola en una hoja de Google de solo lectura.
- **Backlog pendientes** (en Reportes OT): trabajos detectados que aún no se hacen. Quedan abiertos mientras no estén Realizados, Completados o Anulados; al cerrar la OT que los atiende se marcan como Realizado.
- **Reportes OT, Historial de trabajos e Incidencias en ruta** (fallas reportadas en el camino).
- **Otros (hub):** Planificación de mantenimientos, Métricas y KPIs, Productividad del personal, Reporte financiero de taller, Frecuencias MP, Kits MP, Tipos MP, Umbrales Fleetrun, Configuración de métrica (km u horas), Siniestros y daños con su análisis, Personal de taller y Situaciones.

## Neumáticos (Mantenimiento › Neumáticos)
- Pantallas: **Neumáticos** (listado de todas las llantas), **Tablero de movimientos** (instalar, retirar, rotar y mover llantas entre unidades y almacenes), **Últimas inspecciones** (desgaste de cada llanta en la última inspección de cada unidad) y **Análisis de neumáticos** (rendimiento y semáforo de desgaste).
- **Vida de la llanta:** R0 es nueva; R1, R2 y R3 son llantas reencauchadas una, dos o tres veces. Se saca para reencauche cuando llega a 4 mm de remanente (retén).
- **Código de fuego:** identifica cada llanta. Es la letra de la empresa, el año con 2 dígitos y un número de 5 dígitos (por ejemplo R2600001). Se asigna en el listado, seleccionando llantas y pulsando «Generar código de fuego»; los números siguen en orden y nunca se repiten. Las llantas que llegan sin código aparecen como «Sin código de fuego»; las cargadas desde una inspección nacen con un código provisional (PROV-placa-posición) y también se les puede asignar su código de fuego.
- **Almacenes de llantas:** 100 Nuevas, 1142 Reencauche, 1144 Reparadas, 1146 Retén y 1148 Scrap.
- **Situación de una llanta:** disponible (en almacén), en actividad (montada en una unidad), enviar a reforma (en retén), en reformadora, esperando descarte y desactivación. Una llanta desechada puede pasar al descarte aunque no tenga código de fuego.
- **Reencauche:** se genera una orden de reencauche con las llantas del retén, se despacha a la reformadora y al volver se recepciona cada llanta como aprobada o rechazada.
- **Inspección neumática:** se registra por unidad con el remanente en mm de cada posición; el número es NEU-AAAA-####. Las posiciones de repuesto aparecen como R o R1.
- Las llantas entran al sistema por la recepción de una orden de compra de llantas (almacén Nuevas) o por una inspección.

## Almacén
- **Inventario:** artículos con código, familia, marca, unidad, stock y precio. **Kardex:** historial de movimientos de cada artículo.
- **Órdenes de compra:** se crean con proveedor, ítems y sustento; al crearse se envía a quien aprueba un WhatsApp con un enlace móvil que dura 24 horas. También se aprueban en Gerencia › Aprobación de O/C. Una vez aprobada pasa a Tesorería para pagar y, al registrarse el pago, se avisa a Almacén.
- **Recepción de compras:** al recibir la mercadería ingresa al stock. Si la compra es de llantas, cada unidad recibida crea una llanta en Neumáticos.
- **Órdenes de salida:** pedido de artículos del almacén. Quedan Pendientes hasta que se despachan (ahí se descuenta el stock) o se anulan.
- **Notas de crédito de proveedores:** descuentos o devoluciones de una compra.
- **Otros (hub):** configuración de almacén (tipo de cambio, marcas de las unidades y cuentas de la empresa).

## Solicitudes y Gerencia
- **Solicitudes:** cualquier usuario puede pedir agregar un proveedor, cliente o cuenta bancaria. Cada quien ve solo las suyas. Quien tiene el permiso de Gerencia › Aprobación de solicitudes las aprueba o rechaza, y al aprobarse el sistema las aplica solo. Todo queda en el historial.
- **Gerencia:** Aprobación de O/C, Aprobación de caja y Aprobación de solicitudes. Quien tiene el permiso «Aprobar» aprueba o rechaza.

## Tesorería
- **Caja:** movimientos de la caja central (ingresos y egresos) con sus motivos y saldo. **Movimientos:** todos los movimientos; un movimiento «pagado» es el que ya se registró o procesó.
- **Pago de requerimientos:** Tesorería paga las órdenes de compra aprobadas (monto y cuenta del proveedor). Una orden puede pagarse completa o en partes: en cuotas, por entregas o con un adelanto.
- **Notas de crédito de proveedores y Papeletas** (pago de multas, que crea el egreso en caja).
- **Caja chica:** flujo en este orden: asignación del fondo (la crea Tesorería y la aprueban Tesorería y Gerencia), gastos con o sin orden de compra, sustento con voucher dentro de 3 días hábiles, aprobación de los gastos y reposición del fondo. Cada responsable tiene una caja chica por moneda.
- **Liquidación de gastos:** rendición de los gastos de viaje del conductor. El conductor la hace desde su portal; hay motivos de gasto configurables.
- **Cuentas por cobrar y pagar, Bancos** (cuentas de la empresa, incluida la de detracciones), **Cuentas de proveedores y del personal** (cuentas bancarias), **Centros de costos** y **Flujo de caja.**
- **Detracciones:** lo retenido en las órdenes de compra: pendiente de depositar, depositado y cruce con el SIRE de compras.

## Operaciones
- **Programación:** viajes programados y en curso, por día. En una orden de viaje hay un solo inicio: «Iniciar viaje»; al iniciar, sus servicios pasan a «En ejecución» y cada servicio se marca como entregado por separado.
- **Órdenes de servicio:** pedido del cliente (origen, destino, carga). **Órdenes de viaje:** agrupan los servicios que hace una unidad. **Ubigeos:** catálogo de lugares. **Reporte de viajes** y **Rentabilidad** (solo quien tiene ese permiso).
- **Guías de remisión (GRE):** se registran las guías del remitente que entregan los clientes y se vinculan a un servicio (una guía por servicio; su peso pasa al servicio y al viaje). También se emiten guías de transportista a SUNAT, de forma individual o masiva.
- **Facturación:** factura, boleta y nota de crédito electrónicas por APISUNAT, desde los servicios entregados o libres. Tiene ambiente de prueba y de producción, y plantillas del PDF, configurados en Sistema › Integraciones.
- **Operaciones Marsisa:** órdenes de viaje y rutas, hojas de ruta (itinerario de paradas por cliente y tipo de unidad, en PDF para el conductor), documentos de flota por API, vales de combustible, matriz de combustible (consumo estándar en galones por sentido, ruta, motor, configuración y peso), análisis de combustible y de urea con telemetría CAN, y conducción por RPM.
- **Análisis de combustible:** cada fila es un viaje y una placa; un equipo Thermo King tiene su propia fila con el mismo número de viaje y sus galones no se suman al tracto. Un viaje CONFORME solo lo puede cambiar un administrador.

## RRHH, Seguridad, Conductor y Directorio
- **Personal:** legajo digital de cada colaborador con sus documentos y semáforos de vencimiento. **Asistencia y turnos** y **Nómina y pagos.**
- **Seguridad:** Checklist «Unidades» y Status «Unidades en Base» (qué unidades están en la base).
- **Conductor (Mi viaje y rendición):** el conductor ve su viaje y rinde sus gastos.
- **Directorio:** contactos del personal.

## Terceros, Contabilidad y Herramientas
- **Terceros:** clientes, proveedores y estaciones de servicio. Los nuevos se piden por Solicitudes.
- **Contabilidad › SIRE:** compras y ventas de SUNAT. Las credenciales se guardan en Sistema › Integraciones.
- **Herramientas PDF:** unir, dividir, comprimir y más; el archivo se procesa en tu equipo, sin enviarlo a nadie.

## Configuración (solo Administrador o Sistemas)
- **Usuarios y roles:** cuentas, roles y permisos por módulo (ver, crear, editar, eliminar). El rol «Sistemas» administra roles y usuarios sin ser administrador.
- **Auditoría, API y desarrolladores** (llaves de acceso: se ven ocultas y se muestran con el botón de ojo; cada llave tiene sus permisos), **Uso de la IA** (qué le preguntan al asistente, quién lo usa y cuánto cuesta), **Empresa** (datos fiscales), **Notificaciones** (WhatsApp de la empresa, que se vincula escaneando un QR con su propio número, correo y las reglas de qué avisar y a quién) e **Integraciones** (Wialon, SUNAT, APISUNAT y otros servicios).
- **Notificaciones:** los avisos salen por WhatsApp, correo y aviso en el teléfono (app). No se usan SMS. Cada empresa envía por su propio WhatsApp.
- **Apariencia y Accesibilidad e idioma:** para todos.

## Instalar la app en el celular
- Android: menú "Más" → "Instalar app en este teléfono".
- iPhone: abrir en Safari → botón Compartir → "Añadir a pantalla de inicio".

## Sesión y seguridad
- Al iniciar sesión con "Recuérdame", el dispositivo recuerda la sesión durante 30 días.
- Hay autenticación de dos factores (2FA) disponible desde Mi cuenta.
- El sistema cierra la sesión automáticamente tras 10 minutos de inactividad (configurable).
- Para cerrar sesión: barra lateral → Cerrar sesión.
`;

module.exports = { KNOWLEDGE };

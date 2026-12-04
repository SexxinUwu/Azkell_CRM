# Videos del inicio de sesión

Fondo del login (`/app/login`): el tracto con su semirremolque AZKELL FLEET en la carretera del desierto, un video por momento del día según la hora de Lima. Código: [`src/modules/auth/VideoLogin.tsx`](../../../src/modules/auth/VideoLogin.tsx).

| Archivo | Momento | Estado |
| --- | --- | --- |
| `camion-dia.mp4` / `.jpg` y `camion-dia-vertical.*` | Día (6:40 a 17:30) | Listo (toma lateral, horizontal y vertical). Por ahora también al amanecer y al atardecer |
| `camion-noche.mp4` / `.jpg` | Noche (18:50 a 5:00) | Provisional: es la toma anterior (3/4). Falta la lateral, horizontal y vertical |
| `camion-amanecer.mp4` / `.jpg` | Amanecer (5:00 a 6:40) | Falta |
| `camion-atardecer.mp4` / `.jpg` | Atardecer (17:30 a 18:50) | Falta |

Al agregar uno, cambiar `ARCHIVO` en `VideoLogin.tsx`. Cada momento puede tener su toma vertical para el teléfono (`camion-dia-vertical.mp4` y `.jpg`, 9:16): agregar el nombre base a `CON_VERTICAL`.

**Encuadre:** la tarjeta va al centro, así que el camión debe ir de perfil, chico y en el cuarto de abajo del cuadro, con cielo y cerros arriba. En el teléfono la toma vertical entra a lo ancho pegada abajo. El `.jpg` es el primer cuadro del video (se ve mientras el video baja y con "Reducir movimiento").

Para revisar un momento sin esperar la hora: `/app/login?fase=amanecer` (o `dia`, `atardecer`, `noche`; `?fase=auto` vuelve a la hora real).

## Cómo se hicieron

Con Gemini (Veo), en dos pasos y siempre a partir de la **misma imagen**, para que el camión quede igual en todos los momentos:

1. **Imagen base:** tracto blanco sin logos de fábrica con semirremolque blanco que dice AZKELL FLEET (franjas en diagonal azul oscuro, azul y verde), en una carretera de la costa peruana con los Andes al fondo, cámara baja de 3/4 delantero, 16:9.
2. **Cada momento:** a la imagen base se le pide cambiar solo la luz (amanecer rosado con neblina, día con cielo azul intenso, atardecer dorado, noche con luna y luces del camión encendidas).
3. **Video:** cada imagen se anima con: *"Animate this image as a seamless loop. The camera tracks smoothly alongside the truck at the same speed, so the truck stays in the same place in the frame while the road, the roadside posts and the desert move past. The wheels spin, the truck bounces slightly on its suspension, and heat haze rises from the asphalt. The background mountains move very slowly. No cuts, no camera shake, no people, no other vehicles. The text on the trailer must stay sharp and unchanged. The end of the video matches the start for a perfect loop."*

Revisar que "AZKELL FLEET" no se deforme. El fondo del video no empalma solo al repetirse: el login funde la vuelta (1 s).

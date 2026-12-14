# Editor Tía Tere

Editor de video sencillo para el celular (pensado para iPhone, en Safari). Sin IA y sin subir nada a internet: todo se procesa en el teléfono.

## Qué hace (etapa 1)

- **Quitar silencios** automáticamente, midiendo el volumen del audio, con controles para elegir qué tan agresivo cortar.
- **Cortes:** dividir, borrar y mover pedazos del video, con Deshacer.
- **Título** arriba en Montserrat Black, blanco con borde negro, tocando palabras para ponerlas en amarillo o granate. El estilo queda guardado.
- **Exportar** en vertical (1080×1920 o 720×1280) y compartir directo a Instagram/TikTok o guardar en Fotos.

Próximo (etapa 2): subtítulos automáticos con la palabra resaltada (letra arena sobre recuadro granate).

## Cómo instalarla en el iPhone

1. Abrí la dirección de la app en **Safari**.
2. Tocá el botón Compartir → **Agregar a pantalla de inicio**.

## Cómo está hecha

Página web estática, sin dependencias ni compilación:

- `js/silence.js`: análisis de volumen (Web Audio) y cálculo de silencios.
- `js/title.js`: dibujo del título en canvas (el mismo para vista previa y exportación).
- `js/exporter.js`: reproduce los pedazos en orden, los dibuja en un canvas con el título y graba con MediaRecorder.
- `js/app.js`: interfaz, vista previa y línea de tiempo.

Para probarla en la computadora: `python3 -m http.server` en esta carpeta y abrir `http://localhost:8000`.

Letra Montserrat © The Montserrat Project Authors, licencia SIL Open Font License 1.1.

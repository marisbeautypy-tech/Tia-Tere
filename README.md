# Editor Tía Tere

Editor de video sencillo para el celular (pensado para iPhone, en Safari). Sin IA y sin subir nada a internet: todo se procesa en el teléfono.

## Qué hace

- **Transcripción** dentro del celular (Whisper, sin internet después de la primera descarga y sin créditos).
- **Quitar silencios** usando las palabras: corta las pausas entre palabras más largas que lo que elijas.
- **Borrar tocando el texto:** elegís palabras o frases en la transcripción y se borran del video.
- **Corregir** el texto de los subtítulos.
- **Subtítulos** abajo en Montserrat ExtraBold blanca con borde negro; la palabra que se está diciendo va en arena sobre un recuadro granate.
- **Cortes:** dividir, borrar y mover pedazos del video, con Deshacer.
- **Título** arriba en Montserrat Black, tocando palabras para ponerlas en amarillo o granate.
- **Exportar** cuadro por cuadro (WebCodecs): voz e imagen siempre sincronizadas y cortes exactos. Compartir directo a Instagram/TikTok o guardar en Fotos.

## Cómo instalarla en el iPhone

1. Abrí la dirección de la app en **Safari**.
2. Tocá el botón Compartir → **Agregar a pantalla de inicio**.

## Cómo está hecha

Página web estática, sin compilación:

- `js/media.js`: lee el índice del MP4/MOV (mp4box.js) y decodifica el audio.
- `js/transcribe.js` + `js/asr-worker.js`: reconocimiento de voz con transformers.js 4.3.2 (se carga de cdn.jsdelivr.net; los modelos `onnx-community/whisper-*_timestamped` se descargan de Hugging Face la primera vez).
- `js/silence.js`: silencios y borrados a partir de las palabras.
- `js/subtitles.js` y `js/title.js`: dibujo de subtítulos y título (el mismo código para vista previa y exportación).
- `js/exporter.js`: exportación con WebCodecs + mp4-muxer; respaldo con MediaRecorder.
- `js/app.js`: interfaz.
- `vendor/`: librerías incluidas (mp4box.js BSD-3-Clause, mp4-muxer MIT).

Para probarla en la computadora: `python3 -m http.server` en esta carpeta y abrir `http://localhost:8000`.

Letra Montserrat © The Montserrat Project Authors, licencia SIL Open Font License 1.1.

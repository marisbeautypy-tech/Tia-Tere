// Reconocimiento de voz dentro del celular (Whisper), en un "worker" para no trabar la pantalla.
// La librería se carga de jsDelivr (versión fija). El motor (onnxruntime-web) lo trae
// ella misma del mismo sitio, y los modelos de voz vienen de Hugging Face.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.proxy = false;

let asr = null;
let loadedModel = null;

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'load') {
      if (asr && loadedModel === data.model) { self.postMessage({ type: 'loaded' }); return; }
      if (asr && asr.dispose) await asr.dispose();
      asr = null;
      const files = {};
      asr = await pipeline('automatic-speech-recognition', data.model, {
        dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
        device: 'wasm',
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) {
            files[p.file] = { loaded: p.loaded, total: p.total };
            let loaded = 0, total = 0;
            for (const f of Object.values(files)) { loaded += f.loaded; total += f.total; }
            self.postMessage({ type: 'download', loaded, total });
          }
        },
      });
      loadedModel = data.model;
      self.postMessage({ type: 'loaded' });
    } else if (data.type === 'transcribe') {
      const out = await asr(data.audio, { language: 'spanish', task: 'transcribe', return_timestamps: 'word' });
      self.postMessage({ type: 'result', id: data.id, chunks: out.chunks || [] });
    }
  } catch (e) {
    self.postMessage({ type: 'error', id: data.id, message: (e && e.message) || String(e) });
  }
};

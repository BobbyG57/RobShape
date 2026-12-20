import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // The kernel worker is an ES module (it imports Replicad and the OpenCascade wasm).
  worker: { format: 'es' },
});

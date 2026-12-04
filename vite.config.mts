import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import idiomaOcr from './scripts/vite-idioma-ocr.mjs';

// App nueva (React). Vive en src/ y se publica en /app/ junto a la versión actual,
// servida por el mismo server.js desde dist/app.
export default defineConfig({
  root: 'src',
  // El .env vive en la raíz del proyecto (no en src). Solo se exponen al navegador las variables que empiezan con VITE_
  envDir: '..',
  base: '/app/',
  // public/ (videos y fotos del inicio de sesión en public/media/login/) se publica en /app/: en desarrollo lo sirve Vite
  // y al compilar se copia a dist/app/media/, que sirve server.js
  publicDir: '../public',
  plugins: [react(), idiomaOcr()],
  build: {
    outDir: '../dist/app',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    host: true, // permite probar en el teléfono conectado a la misma red Wi-Fi
    proxy: {
      // API y recursos de la versión actual (npm start en el puerto 3000).
      // DEV_TENANT=marsisa npx vite  → prueba contra la base de esa empresa (solo desarrollo).
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        ...(process.env.DEV_TENANT ? { headers: { 'x-tenant-slug': process.env.DEV_TENANT } } : {}),
      },
      // Miniaturas de las fotos del inventario (las sirve el servidor, fuera de /api)
      '/fotos-inv': {
        target: 'http://localhost:3000',
        changeOrigin: true,
        ...(process.env.DEV_TENANT ? { headers: { 'x-tenant-slug': process.env.DEV_TENANT } } : {}),
      },
    },
  },
});

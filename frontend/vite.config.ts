import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev server proxies /api and /ws to the local FastAPI backend.
// In production the build output (dist/) is served by FastAPI StaticFiles,
// so the app uses relative URLs and these proxies are dev-only.
const BACKEND = "http://127.0.0.1:8765";

export default defineConfig({
  plugins: [react()],
  // Keep the browser Host so the backend can compare it with Origin, including the dev port.
  server: {
    proxy: {
      "/api": {
        target: BACKEND,
        changeOrigin: false,
      },
      "/ws": {
        target: BACKEND,
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
  },
});

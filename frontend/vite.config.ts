import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

// `npm run dev` talks to the Rust backend instead of needing a second copy of
// the API. Set STACK_STACK_API to point at another host (for example the
// deployed box) when iterating on the interface from a dev machine.
const api = process.env.STACK_STACK_API ?? "http://127.0.0.1:8553";

export default defineConfig({
  plugins: [tailwindcss()],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    // Fingerprinted bundle dir; assets.rs serves this path as immutable.
    assetsDir: "assets",
    sourcemap: false,
  },
  server: {
    port: 5173,
    // ws: true forwards the telemetry socket too.
    proxy: {
      "/api": {
        target: api,
        changeOrigin: true,
        ws: true,
      },
    },
  },
});

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

// `npm run dev` talks to the Rust backend instead of needing a second copy of
// the API. Set STACK_STACK_API to point at another host (for example the
// deployed box) when iterating on the interface from a dev machine.
const api = process.env.STACK_STACK_API ?? "http://127.0.0.1:8553";

function precompressDist() {
  return {
    name: "stack-stack-precompress",
    closeBundle() {
      const dist = path.resolve("dist");
      if (!fs.existsSync(dist)) return;
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (
            /\.(js|css|html|svg|json)$/i.test(entry.name) &&
            !entry.name.endsWith(".br") &&
            !entry.name.endsWith(".gz")
          ) {
            const raw = fs.readFileSync(full);
            if (raw.length < 512) continue;
            const br = zlib.brotliCompressSync(raw, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
            });
            const gz = zlib.gzipSync(raw, { level: 9 });
            if (br.length < raw.length) fs.writeFileSync(`${full}.br`, br);
            if (gz.length < raw.length) fs.writeFileSync(`${full}.gz`, gz);
          }
        }
      };
      walk(dist);
    },
  };
}

export default defineConfig({
  plugins: [tailwindcss(), precompressDist()],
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

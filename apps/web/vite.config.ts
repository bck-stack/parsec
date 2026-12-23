import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    global: "globalThis",
    "process.env": "{}",
  },
  build: {
    rollupOptions: {
      output: {
        // React ships as its own long-lived vendor chunk; ML-DSA signing is split off by the
        // dynamic imports in the app (`@parsec/sdk/browser` loaders), so every chunk stays
        // below Vite's 500 kB warning limit.
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](\.pnpm[\\/][^\\/]+[\\/]node_modules[\\/])?(react|react-dom|scheduler)[\\/]/.test(id)) {
            return "react-vendor";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: Number(process.env.PARSEC_WEB_PORT || 5173),
    proxy: Object.fromEntries(
      ["/api", "/llms.txt", "/skill.md", "/.well-known", "/mcp"].map((prefix) => [
        prefix,
        { target: `http://127.0.0.1:${process.env.PARSEC_API_PORT || 8787}`, changeOrigin: true },
      ])
    ),
  },
});

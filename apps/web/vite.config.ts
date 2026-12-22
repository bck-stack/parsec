import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: {
    global: "globalThis",
    "process.env": "{}",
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

import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Component tests run in jsdom (no browser). Kept separate from vite.config.ts so the production
// build defines (`process.env`, `global`) and the Tailwind plugin never apply to tests.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
  },
});

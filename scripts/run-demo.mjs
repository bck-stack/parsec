import { spawn } from "node:child_process";

const api = spawn("pnpm", ["--filter", "@parsec/api", "dev"], {
  stdio: "inherit",
  shell: true,
});
const web = spawn("pnpm", ["--filter", "@parsec/web", "dev"], {
  stdio: "inherit",
  shell: true,
});

function shutdown() {
  api.kill();
  web.kill();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

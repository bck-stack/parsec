import { DEMO_AUTO_RESTORE_MS, createApp } from "./app.js";
import { loadApiConfig } from "./config.js";
import { LiveStellarRelay } from "./relay.js";

const config = loadApiConfig();
const relay = new LiveStellarRelay(config);
// Warm the GET /api/state cache in the background so the first page load is served from memory.
// A lockdown signed with the public demo guardian seed is restored automatically after 120 s.
const app = createApp({ config, relay, warmStateCache: true, autoRestoreLockdownMs: DEMO_AUTO_RESTORE_MS });

app.listen(config.port, () => {
  console.log(`Parsec API listening on port ${config.port}`);
  console.log(
    config.webDistDir
      ? "Serving Mission Control UI from apps/web/dist (single-process mode)"
      : "Web UI not built; run `pnpm build` to serve it from this process"
  );
});

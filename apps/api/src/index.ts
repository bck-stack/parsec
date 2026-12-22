import { createApp } from "./app.js";
import { loadApiConfig } from "./config.js";
import { LiveStellarRelay } from "./relay.js";

const config = loadApiConfig();
const relay = new LiveStellarRelay(config);
const app = createApp({ config, relay });

app.listen(config.port, () => {
  console.log(`Parsec API listening on port ${config.port}`);
  console.log(
    config.webDistDir
      ? "Serving Mission Control UI from apps/web/dist (single-process mode)"
      : "Web UI not built; run `pnpm build` to serve it from this process"
  );
});

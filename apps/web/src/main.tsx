import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/archivo/wdth.css";
import "./index.css";
import App from "./App.js";
import { FoundKeyPage } from "./components/FoundKey.js";
import { StopPage } from "./components/StopCard.js";
import { installErrorReporting } from "./monitoring.js";
import { openedCard } from "./stopCard.js";

installErrorReporting();

const card = openedCard();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {card ? <StopPage {...card} /> : new URLSearchParams(window.location.search).get("view") === "found" ? <FoundKeyPage /> : <App />}
  </StrictMode>
);

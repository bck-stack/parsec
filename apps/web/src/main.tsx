import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;

import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/archivo/wdth.css";
import "./index.css";
import App from "./App.js";
import { PageGuard } from "./components/PageGuard.js";
import { installErrorReporting } from "./monitoring.js";
import { openedCard } from "./stopCard.js";
import { initTelegramMiniApp } from "./telegramWebApp.js";

const StopPage = lazy(async () => ({ default: (await import("./components/StopCard.js")).StopPage }));
const FoundKeyPage = lazy(async () => ({ default: (await import("./components/FoundKey.js")).FoundKeyPage }));

installErrorReporting();
initTelegramMiniApp();

const card = openedCard();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PageGuard>
    <Suspense fallback={<main className="mx-auto max-w-md px-5 py-8 text-sm text-slate-400">Loading...</main>}>
      {card ? <StopPage {...card} /> : new URLSearchParams(window.location.search).get("view") === "found" ? <FoundKeyPage /> : <App />}
    </Suspense>
    </PageGuard>
  </StrictMode>
);

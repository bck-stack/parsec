import { useEffect } from "react";
import { readCard } from "./stopCard.js";

/** How often an open card looks whether somebody has used it. */
const WATCH_MS = 5_000;

/** Calls `onStopped` when the card on screen is used, on another phone for example. */
export function useCardWatch(owner: string, onStopped: () => void) {
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden) return;
      readCard(owner)
        .then(({ card }) => card?.stoppedAt && onStopped())
        .catch(() => undefined); // The next look comes in a few seconds.
    }, WATCH_MS);
    return () => clearInterval(timer);
  }, [owner]);
}

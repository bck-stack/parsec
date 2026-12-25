import { useState } from "react";
import { bytesToHex, ed25519PublicKeyFromSeed, generateEphemeralEd25519Seed, signVoucherBatch } from "@parsec/sdk/browser";
import type { ParsecState, SettleResult } from "./types.js";

export const STREAM_TOKENS = 40;

/** `POST /api/mpp/session`: the registered ephemeral session and what its vouchers must match. */
interface MppSessionInfo {
  networkPassphrase: string;
  channelContract: string;
  channelId: string;
  startSeq: number;
  startStroops: string;
  rateStroopsPerToken: string;
  maxTokens: number;
  sessionId: string;
  serverCountersign: boolean;
}

/**
 * Ephemeral Ed25519 voucher key for this browser session: generated from the platform CSPRNG on
 * first use and kept only in memory. No voucher seed is shipped in this bundle; the API only ever
 * sees the public key (`POST /api/mpp/session`).
 */
let browserSessionSeed: Uint8Array | null = null;
function sessionVoucherSeed(): Uint8Array {
  browserSessionSeed ??= generateEphemeralEd25519Seed();
  return browserSessionSeed;
}

/** A text paid for token by token: one voucher each, signed in this browser, and one settlement. */
export function useMeteredStream(state: ParsecState | null, refreshState: () => Promise<void>) {
  const [prompt, setPrompt] = useState("What does Parsec protect an AI agent's wallet against?");
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState("");
  const [streamSource, setStreamSource] = useState<{ source: string; model: string | null } | null>(null);
  const [streamSeq, setStreamSeq] = useState(0);
  const [streamStartSeq, setStreamStartSeq] = useState<number | null>(null);
  const [cursorSource, setCursorSource] = useState<string | null>(null);
  const [cumulativeStroops, setCumulativeStroops] = useState("0");
  const [usdCost, setUsdCost] = useState<string | null>(null);
  const [meteringPrice, setMeteringPrice] = useState<number | null>(null);
  const [voucherSigHex, setVoucherSigHex] = useState("");
  const [settling, setSettling] = useState(false);
  const [settleResult, setSettleResult] = useState<SettleResult | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  /** Who signed the vouchers of the last stream: this browser (client) or the legacy server path. */
  const [voucherSigner, setVoucherSigner] = useState<"client" | "server" | null>(null);
  /** `POST /api/mpp/session` id of this browser's ephemeral voucher key (sent again on settle). */
  const [mppSessionId, setMppSessionId] = useState<string | null>(null);

  const applyStreamSession = (payload: { startSeq: number; cursorSource: string; xlmPriceUsd: number | null }) => {
    setStreamStartSeq(payload.startSeq);
    setCursorSource(payload.cursorSource);
    setMeteringPrice(payload.xlmPriceUsd);
  };

  const applyStreamTick = (payload: {
    token: string;
    seq: number;
    cumulativeStroops: string;
    usdCost: string | null;
    xlmPriceUsd: number | null;
    voucherSigHex: string;
  }) => {
    setStreamText((prev) => prev + payload.token);
    setStreamSeq(payload.seq);
    setCumulativeStroops(payload.cumulativeStroops);
    setUsdCost(payload.usdCost);
    setMeteringPrice(payload.xlmPriceUsd);
    setVoucherSigHex(payload.voucherSigHex);
  };

  /** Legacy server-signed stream, used only when no session key can be registered. */
  const startServerSignedStream = () => {
    const url = `/api/mpp/stream?prompt=${encodeURIComponent(prompt)}&maxTokens=${STREAM_TOKENS}`;
    const es = new EventSource(url);
    es.addEventListener("session", (ev) => applyStreamSession(JSON.parse((ev as MessageEvent).data)));
    es.onmessage = (ev) => applyStreamTick(JSON.parse(ev.data));
    es.addEventListener("done", (ev) => {
      setStreamSource(JSON.parse((ev as MessageEvent).data));
      es.close();
      setStreaming(false);
    });
    es.onerror = () => {
      es.close();
      setStreaming(false);
      setStreamError("SSE stream interrupted before completion.");
    };
  };

  /**
   * Client-signed stream: this browser signs one Ed25519 voucher per token with its own
   * ephemeral session key, and the server verifies each signature against the registered public
   * key before it releases the matching token. Settlement is countersigned by the channel key.
   */
  const startClientSignedStream = async (session: MppSessionInfo) => {
    const vouchers = signVoucherBatch({
      networkPassphrase: session.networkPassphrase,
      contractId: session.channelContract,
      channelId: session.channelId,
      rateStroopsPerToken: session.rateStroopsPerToken,
      startSeq: session.startSeq,
      startStroops: session.startStroops,
      count: Math.min(STREAM_TOKENS, session.maxTokens),
      ed25519Seed32: sessionVoucherSeed(),
    });
    const res = await fetch("/api/mpp/stream", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({
        prompt,
        channelId: session.channelId,
        startSeq: session.startSeq,
        startStroops: session.startStroops,
        sessionId: session.sessionId,
        vouchers,
      }),
    });
    if (!res.ok || !res.body) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error || `Stream request failed (HTTP ${res.status})`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let split = buffer.indexOf("\n\n");
      while (split !== -1) {
        const block = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        split = buffer.indexOf("\n\n");
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length === 0) continue;
        const payload = JSON.parse(data.join("\n"));
        if (event === "session") applyStreamSession(payload);
        else if (event === "done") setStreamSource(payload);
        else if (event === "rejected") {
          setStreamError(`Server rejected voucher seq ${payload.seq} (${payload.reason}); no token released.`);
        } else if (event === "message") applyStreamTick(payload);
      }
    }
  };

  const startStream = async () => {
    setStreamError(null);
    setSettleResult(null);
    setStreamText("");
    setStreamSource(null);
    setUsdCost(null);
    setStreaming(true);
    try {
      const sessionRes = await fetch("/api/mpp/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionPkHex: bytesToHex(ed25519PublicKeyFromSeed(sessionVoucherSeed())) }),
      });
      const session = sessionRes.status === 201 ? ((await sessionRes.json()) as MppSessionInfo) : null;
      if (session?.sessionId) {
        setMppSessionId(session.sessionId);
        setVoucherSigner("client");
        await startClientSignedStream(session);
        setStreaming(false);
        return;
      }
      setVoucherSigner("server");
      startServerSignedStream();
    } catch (err) {
      setStreaming(false);
      setStreamError(err instanceof Error ? err.message : "Stream failed");
    }
  };

  const settleOnChain = async () => {
    if (!voucherSigHex || streamSeq === 0) return;
    setSettling(true);
    setStreamError(null);
    try {
      const res = await fetch("/api/mpp/settle", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          channelId: state?.activeChannelId || "1",
          cumulativeStroops,
          seq: streamSeq,
          signatureHex: voucherSigHex,
          ...(voucherSigner === "client" && mppSessionId ? { sessionId: mppSessionId } : {}),
        }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || "Settlement failed");
      }
      setMppSessionId(null);
      setSettleResult(body as SettleResult);
      setVoucherSigHex("");
      await refreshState();
    } catch (err) {
      setStreamError(err instanceof Error ? err.message : "Settlement failed");
    } finally {
      setSettling(false);
    }
  };

  return {
    prompt, setPrompt, streaming, streamText, streamSource, streamSeq, streamStartSeq, cursorSource, cumulativeStroops, usdCost, meteringPrice,
    voucherSigHex, voucherSigner, settling, settleResult, streamError, startStream, settleOnChain,
  };
}

export type MeteredStream = ReturnType<typeof useMeteredStream>;

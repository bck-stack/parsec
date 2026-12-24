import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import request from "supertest";
import { PARSEC_MCP_TOOLS } from "@parsec/sdk";
import { createApp } from "../src/app.js";
import type { ApiConfig, DeploymentInfo } from "../src/config.js";
import {
  AUDIT_CSV_COLUMNS,
  buildProofAuditRecords,
  csvEscape,
  eventAuditRecords,
  toCsv,
  type AuditRecord,
} from "../src/discovery.js";
import type { ParsecRelay } from "../src/relay.js";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const DEPLOYMENT = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/testnet.json"), "utf8")) as DeploymentInfo;
const P30_TX = "e8dcdd401e0157c33d03d835f339a8e67f38a8ba24b257a4c4812e1a0a7c8a91";

const CONFIG: ApiConfig = {
  port: 0,
  rpcUrl: DEPLOYMENT.rpcUrl,
  networkPassphrase: DEPLOYMENT.networkPassphrase,
  feePayerSecret: "",
  mppEd25519SeedHex: "11".repeat(32),
  recoveryHtmlPath: "/nonexistent/parsec-recovery.html",
  deployment: DEPLOYMENT,
  docsDir: ROOT,
};

function verification(overrides: Record<string, unknown> = {}) {
  return {
    txHash: P30_TX,
    ledger: 6382312,
    txStatus: "SUCCESS",
    txVerifiedVia: "soroban-rpc" as const,
    vaultId: DEPLOYMENT.contracts.treasuryVaults[0]!,
    guardianParamSet: 65,
    guardianPkHashHex: "d3".repeat(32),
    guardianCommitmentMatches: true,
    enforcingCpuInstructions: 3971434,
    liveEnforcingCpuInstructions: 3971434,
    liveEnforcingSimulation: "SUCCESS" as const,
    liveEnforcingError: null,
    recordingModeBugConfirmed: true,
    recordingModeError: "HostError: Error(Context, InternalError) (host.0.storage.try_borrow_mut failed)",
    liveRpcVerified: true,
    submitted: false as const,
    xlmSpent: "0" as const,
    latestLedger: 6385188,
    elapsedMs: 900,
    ...overrides,
  };
}

function relay(overrides: Partial<ParsecRelay> = {}): ParsecRelay {
  return {
    getState: vi.fn(async () => ({ protocolVersion: 30 })),
    getChannelCursor: vi.fn(async () => null),
    getXlmPriceUsd: vi.fn(async () => null),
    settleVoucher: vi.fn(),
    depositMuxed: vi.fn(),
    runRedteam: vi.fn(),
    simulateSpend: vi.fn(async ({ amountXlm }) => ({
      allowed: true,
      amountXlm,
      stroops: String(amountXlm * 1e7),
      recipient: DEPLOYMENT.sponsorPublicKey!,
      usdE7: "2231230",
      estimatedUsd: 0.223123,
      capUsd: 1,
      errorCode: "NONE",
      errorName: "NONE",
      diagnostic: "ok",
      cpuInstructions: 512000,
    })),
    qdayLockdown: vi.fn(),
    getRecentContractEvents: vi.fn(async () => ({
      startLedger: 6376188,
      latestLedger: 6385188,
      events: [
        {
          id: "0027415661013786624-0000000000",
          contractId: DEPLOYMENT.contracts.treasuryVaults[0]!,
          contractName: "Vault Alpha",
          ledger: 6383206,
          ledgerClosedAt: "2026-12-22T11:41:27Z",
          txHash: "37a0451d8b597d5463f4678b2da142ca246a9e38a4826f9180e8f47fd91e5560",
          topics: ["deposit_split_event", "4021", DEPLOYMENT.contracts.xlmSacId],
          value: '{"amount":"30000","cold":"21000","hot":"3000","reserve":"6000"}',
        },
      ],
    })),
    verifyP30Auth: vi.fn(async () => verification()),
    ...overrides,
  } as ParsecRelay;
}

/** Minimal RFC 4180 parser used to check the CSV export round-trips. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r" && text[i + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i++;
    } else field += ch;
  }
  return rows;
}

describe("agent discovery documents", () => {
  it("serves /llms.txt as text/plain with every live contract ID", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).get("/llms.txt");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain; charset=utf-8");
    for (const id of [DEPLOYMENT.contracts.priceGuardId, DEPLOYMENT.contracts.fleetManagerId, ...DEPLOYMENT.contracts.treasuryVaults]) {
      expect(res.text).toContain(id);
    }
    expect(res.text).not.toMatch(/[\u2013\u2014]/);
  });

  it("serves /skill.md as text/markdown", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).get("/skill.md");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/markdown; charset=utf-8");
    expect(res.text).toContain("# Parsec Agent Playbook");
    expect(res.text).toContain("/api/demo/verify-p30-auth");
  });

  it("returns JSON 404 for the docs when no docs directory is configured", async () => {
    const app = createApp({ config: { ...CONFIG, docsDir: undefined }, relay: relay() });
    const llms = await request(app).get("/llms.txt");
    const skill = await request(app).get("/skill.md");
    expect(llms.status).toBe(404);
    expect(skill.status).toBe(404);
    expect(llms.body.error).toBe("llms.txt not found");
  });

  it("documents every root-level llms.txt endpoint and MCP tool", () => {
    const text = fs.readFileSync(path.join(ROOT, "llms.txt"), "utf8");
    for (const tool of PARSEC_MCP_TOOLS) expect(text).toContain(tool.name);
    for (const route of ["/api/health", "/api/state", "/api/mpp/inference", "/api/demo/simulate-spend", "/api/demo/verify-p30-auth", "/api/audit-log"]) {
      expect(text).toContain(route);
    }
    for (const proof of Object.values(DEPLOYMENT.proofs ?? {})) expect(text).toContain(proof.txHash);
  });

  it("serves /.well-known/parsec.json with protocol 30, live contracts and absolute URLs", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() }))
      .get("/.well-known/parsec.json")
      .set("Host", "parsec.example:8799");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("application/json");
    expect(res.body.protocolVersion).toBe(30);
    expect(res.body.network).toBe("testnet");
    expect(res.body.contracts.priceGuard).toBe(DEPLOYMENT.contracts.priceGuardId);
    expect(res.body.contracts.vaults.map((v: { name: string }) => v.name)).toEqual(["Vault Alpha", "Vault Beta", "Vault Gamma"]);
    expect(res.body.mpp.rateStroopsPerToken).toBe("10000");
    expect(res.body.mpp.challenge.url).toBe("http://parsec.example:8799/api/mpp/inference");
    expect(res.body.docs.auditCsv).toBe("http://parsec.example:8799/api/audit-log.csv");
    expect(res.body.mcp.tools.map((t: { name: string }) => t.name)).toEqual(PARSEC_MCP_TOOLS.map((t) => t.name));
    expect(Object.keys(res.body.proofs)).toHaveLength(15);
  });
});

describe("audit log", () => {
  it("maps all 15 deployment proofs to their Soroban functions and contracts, newest first", () => {
    const records = buildProofAuditRecords(DEPLOYMENT);
    expect(records).toHaveLength(15);
    const auth = records.find((r) => r.kind === "customAccountCheckAuth")!;
    expect(auth.function).toBe("__check_auth");
    expect(auth.txHash).toBe(P30_TX);
    expect(auth.cpuInstructions).toBe(DEPLOYMENT.proofs!.customAccountCheckAuth!.cpuInstructions);
    const direct = records.find((r) => r.kind === "delegatedSacTransfer")!;
    expect(direct.function).toBe("transfer");
    expect(direct.contract).toBe(DEPLOYMENT.contracts.xlmSacId);
    expect(records.find((r) => r.kind === "settleVoucher")!.contract).toBe(DEPLOYMENT.contracts.channelId);
    expect(records.find((r) => r.kind === "activateFleetLockdown")!.contract).toBe(DEPLOYMENT.contracts.fleetManagerId);
    expect(records.find((r) => r.kind === "pqWithdraw")!.detail).toContain(`payload_hash=${(DEPLOYMENT.proofs!.pqWithdraw as { payloadHashHex?: string }).payloadHashHex}`);
    const stamps = records.map((r) => r.timestamp);
    expect([...stamps].sort().reverse()).toEqual(stamps);
  });

  it("combines proofs, session events and RPC events in GET /api/audit-log", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    await request(app).post("/api/demo/simulate-spend").send({ amountXlm: 2 }).expect(200);
    const res = await request(app).get("/api/audit-log");
    expect(res.status).toBe(200);
    expect(res.body.protocolVersion).toBe(30);
    expect(res.body.counts).toEqual({ proofs: 15, session: 1, rpcEvents: 1 });
    expect(res.body.session[0].kind).toBe("spend_simulation");
    expect(res.body.session[0].detail).toBe("usd_e7=2231230");
    expect(res.body.rpcEvents.status).toBe("ok");
    expect(res.body.rpcEvents.records[0].label).toBe("Vault Alpha: deposit_split_event");
    expect(res.body.records).toHaveLength(17);
    expect(r.getRecentContractEvents).toHaveBeenCalledWith({
      contractIds: [DEPLOYMENT.contracts.treasuryVaults[0], DEPLOYMENT.contracts.fleetManagerId],
      limit: 100,
    });
  });

  it("falls back cleanly when Soroban RPC getEvents fails", async () => {
    const app = createApp({
      config: CONFIG,
      relay: relay({ getRecentContractEvents: vi.fn(async () => Promise.reject(new Error("startLedger must be within the ledger range"))) }),
    });
    const res = await request(app).get("/api/audit-log");
    expect(res.status).toBe(200);
    expect(res.body.rpcEvents.status).toBe("unavailable");
    expect(res.body.rpcEvents.reason).toContain("startLedger must be within the ledger range");
    expect(res.body.rpcEvents.reason).toContain("7 days");
    expect(res.body.counts.proofs).toBe(15);
  });

  it("times out a slow getEvents query instead of hanging", async () => {
    const app = createApp({
      config: CONFIG,
      relay: relay({ getRecentContractEvents: vi.fn(() => new Promise(() => undefined)) as ParsecRelay["getRecentContractEvents"] }),
      auditEventsTimeoutMs: 20,
    });
    const res = await request(app).get("/api/audit-log");
    expect(res.body.rpcEvents.status).toBe("unavailable");
    expect(res.body.rpcEvents.reason).toContain("timed out after 20 ms");
  });

  it("caches a successful getEvents result between requests", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    await request(app).get("/api/audit-log");
    await request(app).get("/api/audit-log.csv");
    expect(r.getRecentContractEvents).toHaveBeenCalledTimes(1);
  });

  it("exports GET /api/audit-log.csv with headers, a download name and 15 proof rows", async () => {
    const res = await request(createApp({ config: CONFIG, relay: relay() })).get("/api/audit-log.csv");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/csv; charset=utf-8");
    expect(res.headers["content-disposition"]).toBe('attachment; filename="parsec-audit-log.csv"');
    const rows = parseCsv(res.text);
    expect(rows[0]).toEqual([...AUDIT_CSV_COLUMNS]);
    expect(rows.every((r) => r.length === AUDIT_CSV_COLUMNS.length)).toBe(true);
    expect(rows.filter((r) => r[0] === "deployment-proof")).toHaveLength(15);
    const event = rows.find((r) => r[0] === "rpc-event")!;
    expect(event[9]).toBe('topics=4021|CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC; value={"amount":"30000","cold":"21000","hot":"3000","reserve":"6000"}');
  });

  it("escapes commas, quotes, newlines and spreadsheet formulas in CSV fields", () => {
    expect(csvEscape(null)).toBe("");
    expect(csvEscape(undefined)).toBe("");
    expect(csvEscape(42)).toBe("42");
    expect(csvEscape("plain")).toBe("plain");
    expect(csvEscape("a,b")).toBe('"a,b"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(csvEscape("line1\nline2")).toBe('"line1\nline2"');
    expect(csvEscape("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(csvEscape("+1")).toBe("'+1");
    expect(csvEscape("-1")).toBe("'-1");
    expect(csvEscape("@cmd")).toBe("'@cmd");
    expect(csvEscape("=1,2")).toBe(`"'=1,2"`);
  });

  it("round-trips hostile labels through toCsv", () => {
    const record: AuditRecord = {
      source: "session",
      timestamp: "2026-12-22T12:00:00.000Z",
      kind: "test",
      label: 'label, with "quotes"\nand newline',
      function: "agent_spend",
      contract: "C1",
      txHash: "",
      ledger: null,
      cpuInstructions: 0,
      detail: "=HYPERLINK(\"x\")",
      explorerUrl: "",
    };
    const csv = toCsv([record]);
    expect(csv.endsWith("\r\n")).toBe(true);
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[1]![3]).toBe('label, with "quotes"\nand newline');
    expect(rows[1]![7]).toBe("");
    expect(rows[1]![8]).toBe("0");
    expect(rows[1]![9]).toBe("'=HYPERLINK(\"x\")");
  });

  it("converts RPC events into audit records with explorer links", () => {
    const [rec] = eventAuditRecords([
      {
        id: "1",
        contractId: "C1",
        contractName: "Fleet Manager",
        ledger: 10,
        ledgerClosedAt: "2026-12-22T00:00:00Z",
        txHash: "ab".repeat(32),
        topics: ["lockdown_activated"],
        value: "true",
      },
    ]);
    expect(rec!.source).toBe("rpc-event");
    expect(rec!.label).toBe("Fleet Manager: lockdown_activated");
    expect(rec!.ledger).toBe(10);
    expect(rec!.explorerUrl).toBe(`https://stellar.expert/explorer/testnet/tx/${"ab".repeat(32)}`);
  });
});

describe("POST /api/demo/verify-p30-auth", () => {
  it("returns the live verification and records it in the session audit trail", async () => {
    const r = relay();
    const app = createApp({ config: CONFIG, relay: r });
    const res = await request(app).post("/api/demo/verify-p30-auth").send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      txHash: P30_TX,
      enforcingCpuInstructions: 3971434,
      recordingModeBugConfirmed: true,
      liveRpcVerified: true,
      submitted: false,
      xlmSpent: "0",
    });
    expect(typeof res.body.elapsedMs).toBe("number");
    const log = await request(app).get("/api/audit-log");
    expect(log.body.session[0].kind).toBe("p30_auth_verification");
    expect(log.body.session[0].label).toContain("VERIFIED");
    expect(log.body.session[0].txHash).toBe(P30_TX);
    expect(log.body.session[0].detail).toContain("guardian_match=true");
  });

  it("reports NOT VERIFIED when a live check fails", async () => {
    const r = relay({
      verifyP30Auth: vi.fn(async () =>
        verification({ liveRpcVerified: false, guardianCommitmentMatches: false, liveEnforcingSimulation: "FAILED" })
      ),
    });
    const app = createApp({ config: CONFIG, relay: r });
    const res = await request(app).post("/api/demo/verify-p30-auth").send({});
    expect(res.status).toBe(200);
    expect(res.body.liveRpcVerified).toBe(false);
    const log = await request(app).get("/api/audit-log");
    expect(log.body.session[0].label).toContain("NOT VERIFIED");
  });

  it("returns HTTP 502 with the error when the RPC verification throws", async () => {
    const app = createApp({
      config: CONFIG,
      relay: relay({ verifyP30Auth: vi.fn(async () => Promise.reject(new Error("RPC unreachable"))) }),
    });
    const res = await request(app).post("/api/demo/verify-p30-auth").send({});
    expect(res.status).toBe(502);
    expect(res.body.error).toBe("RPC unreachable");
  });

  it("is rate limited like the other demo routes", async () => {
    const app = createApp({ config: CONFIG, relay: relay(), rateLimitMax: 1 });
    await request(app).post("/api/demo/verify-p30-auth").send({}).expect(200);
    const second = await request(app).post("/api/demo/verify-p30-auth").send({});
    expect(second.status).toBe(429);
  });
});

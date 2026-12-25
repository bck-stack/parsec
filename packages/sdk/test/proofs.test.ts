import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PROOFS, numberedProofs } from "../src/proofs.js";

const recorded = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../deployments/testnet.json"), "utf8")).proofs as Record<string, { label: string }>;

describe("proof list", () => {
  it("has every recorded proof, under the number its label and the documents use", () => {
    expect(Object.keys(recorded).sort()).toEqual(PROOFS.map(([key]) => key).sort());
    for (const { number, key, label } of numberedProofs(recorded)) {
      const written = /^Proof #(\d+): /.exec(recorded[key]!.label)?.[1];
      if (written) expect([key, number]).toEqual([key, Number(written)]);
      expect(label).not.toMatch(/^Proof #/);
    }
  });

  it("keeps the numbers when a proof is missing and shows an unknown one last", () => {
    const { depositMuxed: _gone, ...rest } = recorded;
    const list = numberedProofs({ ...rest, somethingNew: { label: "new" } });
    expect(list[0]).toMatchObject({ number: 2, key: "setAgentPolicy" });
    expect(list.at(-1)).toMatchObject({ number: PROOFS.length + 1, key: "somethingNew", label: "new" });
  });
});

// Builds the contracts the way they were built for the ledger (SEP-58): out of one archive of the
// source, inside one image of the official Stellar CLI, whatever machine this runs on.
//
//   node scripts/build-contracts.mjs            the source recorded in deployments/testnet.json
//   node scripts/build-contracts.mjs HEAD       another commit, before a deployment
//
// Needs git and Docker. Writes the contracts, the archive and source.json to target/ledger. Every
// contract carries the image, the flags and the SHA-256 of the archive inside it, so anybody can do
// the same from what `stellar contract info meta --id <contract>` prints.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const IMAGE = "docker.io/stellar/stellar-cli:30.1.0-rust1.100.1-slim-trixie-amd64-0@sha256:e52b73bd1ddd4509663ce0ce9f962801361076af62e6a474dab2f271f49c6ca5";
const TOOLCHAIN = "1.100.1-x86_64-unknown-linux-gnu";
const PATHS = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "contracts", "examples"];
const FLAGS = ["--locked"];
const NAME = "parsec-contracts";

const root = resolve(import.meta.dirname, "..");
const recorded = JSON.parse(readFileSync(join(root, "deployments/testnet.json"), "utf8")).source;
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { cwd: root, maxBuffer: 1 << 28, ...options });

const wanted = process.argv[2] ?? recorded?.commit;
if (!wanted) throw new Error("No commit given and none recorded");
const commit = run("git", ["rev-parse", wanted]).toString().trim();
// The date inside the archive is the one of the commit, so the same commit gives the same bytes.
const archive = run("git", ["-c", "core.autocrlf=false", "archive", "--format=tar", `--prefix=${NAME}/`, commit, ...PATHS]);
const sha256 = createHash("sha256").update(archive).digest("hex");
if (wanted === recorded?.commit && sha256 !== recorded.sha256) throw new Error(`The archive of ${commit} is ${sha256}, not ${recorded.sha256}`);
const uri = `https://github.com/bck-stack/parsec/releases/download/contracts-${sha256.slice(0, 12)}/${NAME}.tar`;

const work = mkdtempSync(join(tmpdir(), "parsec-"));
writeFileSync(join(work, "source.tar"), archive);
run("tar", ["-xf", "source.tar"], { cwd: work });
const meta = [`bldimg=${IMAGE}`, ...FLAGS.map((f) => `bldopt=${f}`), `source_uri=${uri}`, `source_sha256=${sha256}`];
const user = process.getuid ? ["--user", `${process.getuid()}:${process.getgid()}`] : [];
run(
  "docker",
  ["run", "--rm", ...user, "-v", `${join(work, NAME)}:/source`, "-e", `RUSTUP_TOOLCHAIN=${TOOLCHAIN}`, IMAGE, "contract", "build", ...FLAGS, ...meta.flatMap((m) => ["--meta", m])],
  { stdio: "inherit" },
);

const out = join(root, "target/ledger");
mkdirSync(out, { recursive: true });
const built = join(work, NAME, "target/wasm32v1-none/release");
for (const file of readdirSync(built).filter((f) => f.endsWith(".wasm"))) {
  cpSync(join(built, file), join(out, file));
  console.log(createHash("sha256").update(readFileSync(join(out, file))).digest("hex"), file);
}
writeFileSync(join(out, `${NAME}.tar`), archive);
writeFileSync(join(out, "source.json"), `${JSON.stringify({ commit, sha256, uri, image: IMAGE, flags: FLAGS }, null, 2)}\n`);
console.log(`source ${sha256} of commit ${commit}`);

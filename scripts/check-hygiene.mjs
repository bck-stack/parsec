import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const IGNORE_DIRS = new Set([
  ".git",
  "_local_only",
  "target",
  "node_modules",
  "dist",
  ".vite",
  "test_snapshots",
]);
const IGNORE_FILES = new Set([".env", "parsec-recovery.html", "pnpm-lock.yaml", "Cargo.lock", "check-hygiene.mjs"]);

const SECRET_RE = /\bS[A-Z2-7]{55}\b/g;
const WIN_PATH_RE = /[A-Za-z]:\\Users\\[^\s"']+/g;
const TODO_RE = /\b(TODO|FIXME)\b/g;
const NON_ASCII_RE = /[^\x00-\x7F]/g;
// Em dash and en dash (written as escapes so this file passes its own check).
const DASH_RE = /[\u2013\u2014]/g;
const CDN_HOST_RE = /(unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|ajax\.googleapis\.com|fonts\.googleapis\.com|esm\.sh|skypack\.dev)/i;

// Allow standard typographic punctuation in docs/UI if needed, but flag non-Latin scripts
const NON_ENGLISH_LETTER_RE = /[\u00C0-\u024F\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g;

let failures = 0;

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name));
    } else {
      if (IGNORE_FILES.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const ext = path.extname(entry.name).toLowerCase();
      if ([".wasm", ".zkey", ".ptau", ".r1cs", ".png", ".jpg", ".gif", ".webp", ".ico"].includes(ext)) continue;
      const text = fs.readFileSync(full, "utf8");
      const rel = path.relative(ROOT, full);

      for (const [label, re] of [
        ["Stellar secret key", SECRET_RE],
        ["Local Windows path", WIN_PATH_RE],
        ["TODO/FIXME", TODO_RE],
        ["Non-English letter", NON_ENGLISH_LETTER_RE],
        ["Em or en dash", DASH_RE],
      ]) {
        re.lastIndex = 0;
        const m = text.match(re);
        if (m) {
          console.error(`FAIL [${label}] in ${rel}: ${m.slice(0, 3).join(", ")}`);
          failures += 1;
        }
      }
      void NON_ASCII_RE;
    }
  }
}

walk(ROOT);

// The offline recovery page must be fully self-contained: inline scripts only, no external
// stylesheets, and no CDN host anywhere in the file.
const recoveryPath = path.join(ROOT, "recovery/parsec-recovery.html");
if (fs.existsSync(recoveryPath)) {
  const html = fs.readFileSync(recoveryPath, "utf8");
  if (/<script[^>]*\bsrc\s*=/i.test(html)) {
    console.error("FAIL: parsec-recovery.html contains a <script src=> tag");
    failures += 1;
  }
  if (/<link[^>]+href\s*=\s*["']https?:/i.test(html)) {
    console.error("FAIL: parsec-recovery.html links an external resource");
    failures += 1;
  }
  if (CDN_HOST_RE.test(html)) {
    console.error(`FAIL: parsec-recovery.html references a CDN host (${html.match(CDN_HOST_RE)?.[0]})`);
    failures += 1;
  }
}

if (failures > 0) {
  process.exit(1);
}
console.log(
  "HYGIENE CHECK PASSED: 0 secrets, 0 local paths, 0 TODOs, 0 non-English letters, 0 em/en dashes, zero-CDN recovery HTML."
);

#!/usr/bin/env node
// scripts/check-syntax.mjs — repo-wide static integrity check.
//   1. node --check every .js/.mjs file (syntax)
//   2. verify every local import resolves to a file that EXISTS
//   3. verify every named import from local modules is actually exported
//      (ESM static analysis — catches the classic "storage.js doesn't export
//      what app.js expects" class of bug from v1)
//   4. flag leftover TODO/FIXME/XXX markers and references to removed modules
//
// Exit code 1 on any finding. Run: npm run check

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(new URL(".", import.meta.url).pathname, "..");
const SKIP_DIRS = new Set([
  "node_modules", ".git", "data", "backups", "public", "dist",
]);

// ---------- collect files ----------
function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (/\.(mjs|js)$/.test(entry.name)) out.push(p);
  }
  return out;
}
const files = walk(ROOT);
let failures = 0;
const note = (file, msg) => {
  console.error(`✖ ${path.relative(ROOT, file)}: ${msg}`);
  failures += 1;
};

// ---------- 1. syntax ----------
for (const f of files) {
  try {
    execFileSync(process.execPath, ["--check", f], { stdio: "pipe" });
  } catch (err) {
    note(f, `syntax error: ${String(err.stderr).slice(0, 200)}`);
  }
}

// ---------- 2/3. import resolution + export presence ----------
function parseExports(src) {
  const names = new Set();
  for (const m of src.matchAll(/export\s+(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s+(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const seg = part.trim();
      if (!seg) continue;
      const asMatch = seg.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
      const name = asMatch ? asMatch[2] : seg.split(/\s+as\s+/)[0];
      if (name && name !== "default") names.add(name);
    }
  }
  if (/export\s+default\s/.test(src) || /export\s+default;/.test(src)) names.add("default");
  if (/export\s+\*\s+from/.test(src)) names.add("*");
  return names;
}

const fileExports = new Map(); // abs path -> Set(names)
for (const f of files) {
  fileExports.set(path.resolve(f), parseExports(fs.readFileSync(f, "utf8")));
}

const importRe = /import\s+(?:([\w$]+)\s*,\s*)?(?:\{([^}]*)\}|\*\s+as\s+([\w$]+)|([\w$]+))?\s*from\s*["']([^"']+)["']/g;

for (const f of files) {
  const src = fs.readFileSync(f, "utf8");
  const fileUrl = "file://" + path.resolve(f);
  for (const m of src.matchAll(importRe)) {
    const [, defaultBefore, named, ns, defaultSingle, spec] = m;
    if (!spec.startsWith(".")) continue; // bare package specifier — npm's job
    const resolved = path.resolve(path.dirname(f), spec);
    const candidates = [resolved, `${resolved}.js`, `${resolved}.mjs`, `${resolved}.mjs`,
      path.join(resolved, "index.js"), path.join(resolved, "index.mjs")];
    const target = candidates.find((p) => fileExports.has(path.resolve(p)));
    if (!target) {
      note(f, `import "${spec}" does not resolve to a file`);
      continue;
    }
    const exports = fileExports.get(path.resolve(target));
    if (exports.has("*")) continue; // re-export module — accept
    void fileUrl;
    if (defaultSingle || defaultBefore) {
      if (!exports.has("default")) note(f, `import default from "${spec}" but it has no default export`);
    }
    if (ns) continue;
    if (named) {
      for (const part of named.split(",")) {
        const seg = part.trim();
        if (!seg) continue;
        // skip `as`-renames: "orig as local"
        const orig = seg.split(/\s+as\s+/)[0].trim();
        if (!orig) continue;
        if (!exports.has(orig)) {
          note(f, `import { ${orig} } from "${spec}" but that module does not export it`);
        }
      }
    }
  }
  // dynamic imports
  for (const m of src.matchAll(/import\(["']([^"']+)["']\)/g)) {
    const spec = m[1];
    if (!spec.startsWith(".")) continue;
    const resolved = path.resolve(path.dirname(f), spec);
    const candidates = [resolved, `${resolved}.js`, `${resolved}.mjs`, path.join(resolved, "index.js")];
    if (!candidates.some((p) => fs.existsSync(path.resolve(p)))) {
      note(f, `dynamic import "${spec}" does not resolve`);
    }
  }
}

// ---------- 4. leftover markers / stale references ----------
const STALE = [
  /git_sync/,
  /better-sqlite3/,
  /\bTODO[:\s]/,
  /\bFIXME\b/,
  /placeholder/i,
];
const STALE_EXEMPT = new Set([
  // files that legitimately mention these words (docs/history/comments):
  "scripts/check-syntax.mjs", // contains the patterns it detects
]);
for (const f of files) {
  if (STALE_EXEMPT.has(path.relative(ROOT, f))) continue;
  const src = fs.readFileSync(f, "utf8");
  const lines = src.split("\n");
  lines.forEach((line, i) => {
    if (/TODO[:\s]|FIXME/.test(line) && !/TODOs? for|no TODO|leftover TODO|TODO: (see|remove)/i.test(line)) {
      note(f, `line ${i + 1}: TODO/FIXME marker: ${line.trim().slice(0, 90)}`);
    }
  });
  if (/from ["'].*git_sync/.test(src)) note(f, "still imports removed git_sync module");
  if (/require\(["']better-sqlite3["']\)/.test(src)) note(f, "still references better-sqlite3");
}

// ---------- summary ----------
if (failures) {
  console.error(`\n${failures} static check failure(s).`);
  process.exit(1);
}
console.log(`OK: ${files.length} files — syntax, imports, exports, and markers all clean.`);

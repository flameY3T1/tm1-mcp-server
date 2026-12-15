#!/usr/bin/env node
// Publish a production-only npm-shrinkwrap.json.
//
// The repo's npm-shrinkwrap.json is also the dev lockfile, so it lists eslint,
// vitest, typescript and their native binaries. npm installs every entry of a
// dependency's shrinkwrap, dev or not and for every OS and CPU, so publishing it
// as is made each user install ~814 MB (8.0.0, measured) instead of the runtime
// dependencies alone.
//
//   node scripts/pack-shrinkwrap.mjs strip     (prepack: back up, drop dev entries)
//   node scripts/pack-shrinkwrap.mjs restore   (postpack: put the full file back)
//
// strip restores a leftover backup first, so a pack that died between prepack
// and postpack cannot strip an already-stripped file or lose the dev entries.
// Ported from the ffschrattenecker fork (e0d12696).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SHRINKWRAP = join(ROOT, "npm-shrinkwrap.json");
const BACKUP = join(ROOT, ".npm-shrinkwrap.full.json");

function restore() {
  if (existsSync(BACKUP)) renameSync(BACKUP, SHRINKWRAP);
}

function strip() {
  restore();
  const raw = readFileSync(SHRINKWRAP, "utf8");
  const lock = JSON.parse(raw);
  const packages = {};
  let dropped = 0;
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (entry.dev) {
      dropped++;
      continue;
    }
    packages[path] = entry;
  }
  // The root entry's devDependencies would point at entries that are gone.
  const { devDependencies: _, ...rootEntry } = packages[""];
  packages[""] = rootEntry;
  writeFileSync(BACKUP, raw);
  writeFileSync(
    SHRINKWRAP,
    `${JSON.stringify({ ...lock, packages }, null, 2)}\n`,
  );
  process.stdout.write(
    `npm-shrinkwrap.json: dropped ${dropped} dev entries, ${Object.keys(packages).length - 1} left\n`,
  );
}

const mode = process.argv[2];
if (mode === "strip") strip();
else if (mode === "restore") restore();
else {
  process.stderr.write("usage: pack-shrinkwrap.mjs strip|restore\n");
  process.exit(2);
}

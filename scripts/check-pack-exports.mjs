#!/usr/bin/env node
// Fails (exit 1) when a file referenced by package.json main/module/types/exports is missing
// from the packed tarball. Usage: node scripts/check-pack-exports.mjs <npm-pack-dry-run.json>
// where the argument is the output of `npm pack --dry-run --json --ignore-scripts`.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const normalise = (p) => p.replace(/^package\//, '').replace(/^\.\//, '');

// A target is a file path unless it is a URL-like string (scheme:...).
const isPath = (value) => value.length > 0 && !/^[a-z][a-z0-9+.-]*:/i.test(value);

function walk(value, out) {
  if (typeof value === 'string') {
    if (isPath(value)) out.add(normalise(value));
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) walk(v, out);
  }
}

export function collectReferencedFiles(pkg) {
  const out = new Set();
  for (const key of ['main', 'module', 'types']) walk(pkg[key], out);
  walk(pkg.exports, out);
  return [...out];
}

// A wildcard target ("dist/features/*.js") is satisfied by any packed file the star can expand to.
function wildcardMatcher(pattern) {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.+');
  return new RegExp(`^${source}$`);
}

export function findMissingFiles(pkg, packedFiles) {
  const packed = packedFiles.map(normalise);
  const exact = new Set(packed);
  return collectReferencedFiles(pkg).filter((target) => {
    if (!target.includes('*')) return !exact.has(target);
    const matcher = wildcardMatcher(target);
    return !packed.some((f) => matcher.test(f));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const packJson = process.argv[2];
  if (!packJson) {
    console.error('usage: check-pack-exports.mjs <npm-pack-dry-run.json>');
    process.exit(2);
  }
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const report = JSON.parse(readFileSync(packJson, 'utf8'));
  const files = (report[0]?.files ?? []).map((f) => f.path);
  const missing = findMissingFiles(pkg, files);
  if (files.length === 0 || missing.length > 0) {
    console.error(
      `::error::Packed tarball is missing referenced files: ${missing.join(', ') || '(no files packed)'}`,
    );
    process.exit(1);
  }
  console.log(`All ${collectReferencedFiles(pkg).length} referenced files are in the tarball.`);
}

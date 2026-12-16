// Pure helpers that compare the `uses:` pins in .github/workflows/*.yml with the table in ACTIONS-LOCK.md.
// Used by test/unit/actions-lock.test.ts; every difference is returned as a message (empty array = in sync).

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, visit } from 'yaml';

const FULL_SHA = /^[0-9a-f]{40}$/;

/** Reads every *.yml and *.yaml workflow in `dir` as {name (no extension), text}. */
export function readWorkflows(dir) {
  return readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort()
    .map((f) => ({ name: f.replace(/\.ya?ml$/, ''), text: readFileSync(join(dir, f), 'utf8') }));
}

/** Version comment = first token of the comment on the source line, after the `uses` value (and any closing `}`/`]`). */
function commentAfter(text, end) {
  const nl = text.indexOf('\n', end);
  const rest = text.slice(end, nl < 0 ? text.length : nl);
  const m = /^[\s,}\]]*#\s*(\S+)/.exec(rest);
  return m ? m[1] : undefined;
}

/** The `uses` pairs of a mapping node, or of a single flow-sequence pair (`[uses: x]`). */
function usesPairs(node) {
  if (isPair(node)) return isScalar(node.key) && node.key.value === 'uses' ? [node] : [];
  if (!isMap(node)) return [];
  return node.items.filter((p) => isScalar(p.key) && p.key.value === 'uses');
}

function pinFrom(workflow, text, pair) {
  const node = pair.value;
  if (!isScalar(node) || typeof node.value !== 'string') {
    return { workflow, unrecognised: 'uses value is not a string' };
  }
  const value = node.value;
  if (value === '' || /[\s{}[\]]/.test(value)) return { workflow, unrecognised: value.trim() };
  if (value.startsWith('./') || value.startsWith('docker://')) return undefined;
  const at = value.lastIndexOf('@');
  const action = at < 0 ? value : value.slice(0, at);
  const ref = at < 0 ? '' : value.slice(at + 1);
  const full = FULL_SHA.test(ref);
  return {
    action,
    sha: full ? ref : undefined,
    unpinnedRef: full ? undefined : ref,
    version: commentAfter(text, node.range[1]),
    workflow,
  };
}

/** True when the document has an anchor, an alias or a merge key (they can hide a `uses`; fail closed). */
function hasAnchorAliasOrMerge(doc) {
  let found = false;
  visit(doc, {
    Alias() {
      found = true;
      return visit.BREAK;
    },
    Node(_key, node) {
      if (isAlias(node) || node.anchor) {
        found = true;
        return visit.BREAK;
      }
      return undefined;
    },
    Pair(_key, pair) {
      if (isScalar(pair.key) && pair.key.value === '<<') {
        found = true;
        return visit.BREAK;
      }
      return undefined;
    },
  });
  return found;
}

/** @param {{name: string, text: string}[]} workflows */
export function parseWorkflowPins(workflows) {
  const pins = [];
  for (const { name, text } of workflows) {
    const doc = parseDocument(text);
    if (doc.errors.length > 0) {
      pins.push({ workflow: name, unrecognised: `invalid YAML: ${doc.errors[0].message}` });
      continue;
    }
    if (hasAnchorAliasOrMerge(doc)) {
      pins.push({
        workflow: name,
        unrecognised: 'YAML anchors/aliases are not allowed in workflows',
      });
      continue;
    }
    const jobs = doc.get('jobs', true);
    if (!isMap(jobs)) continue;
    for (const job of jobs.items) {
      if (!isMap(job.value)) continue;
      const found = [...usesPairs(job.value)];
      const steps = job.value.get('steps', true);
      if (isSeq(steps)) for (const step of steps.items) found.push(...usesPairs(step));
      for (const pair of found) {
        const pin = pinFrom(name, text, pair);
        if (pin) pins.push(pin);
      }
    }
  }
  return pins;
}

/** @param {string} markdown */
export function parseLockTable(markdown) {
  const rows = [];
  for (const line of markdown.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line
      .trim()
      .replace(/^\||\|$/g, '')
      .split('|')
      .map((c) => c.trim());
    if (cells.length < 4 || !FULL_SHA.test(cells[1])) continue;
    const workflows = cells[3]
      .replace(/\([^)]*\)/g, '')
      .split(',')
      .map((w) => w.trim())
      .filter(Boolean);
    rows.push({ action: cells[0], sha: cells[1], version: cells[2], workflows });
  }
  return rows;
}

export function compareActionsLock(pins, rows) {
  const problems = [];
  const byAction = new Map(rows.map((r) => [r.action, r]));
  const used = new Set();
  for (const pin of pins) {
    if (pin.unrecognised !== undefined) {
      problems.push(`${pin.workflow}: unrecognised uses: ${pin.unrecognised}`);
      continue;
    }
    if (!pin.sha) {
      problems.push(
        `${pin.workflow}: ${pin.action}@${pin.unpinnedRef} is not pinned to a full SHA`,
      );
      continue;
    }
    used.add(pin.action);
    const row = byAction.get(pin.action);
    if (!row) {
      problems.push(`${pin.action} (${pin.workflow}) is not in ACTIONS-LOCK.md`);
      continue;
    }
    if (row.sha !== pin.sha) {
      problems.push(
        `${pin.action}: ${pin.workflow} pins ${pin.sha} but ACTIONS-LOCK.md has ${row.sha}`,
      );
    }
    if (!pin.version) {
      problems.push(`${pin.action}: ${pin.workflow} has no version comment after the SHA`);
    } else if (row.version !== pin.version) {
      problems.push(
        `${pin.action}: ${pin.workflow} comments ${pin.version} but ACTIONS-LOCK.md has ${row.version}`,
      );
    }
    if (!row.workflows.includes(pin.workflow)) {
      problems.push(`${pin.action}: ACTIONS-LOCK.md "Used in" does not list ${pin.workflow}`);
    }
  }
  for (const row of rows) {
    if (!used.has(row.action))
      problems.push(`${row.action} is in ACTIONS-LOCK.md but no workflow uses it`);
  }
  return problems;
}

/** Checks `root`'s workflows against its ACTIONS-LOCK.md; returns every problem (empty array = in sync). */
export function checkRepo(root) {
  const pins = parseWorkflowPins(readWorkflows(join(root, '.github', 'workflows')));
  const rows = parseLockTable(readFileSync(join(root, 'ACTIONS-LOCK.md'), 'utf8'));
  return compareActionsLock(pins, rows);
}

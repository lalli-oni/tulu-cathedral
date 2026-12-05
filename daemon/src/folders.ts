import { readdirSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";

/**
 * Explains a missing working folder: which part of the path is missing, and what's there
 * instead. A bare "folder not found" doesn't say whether it's a typo, a rename or a missing build.
 */
export function missingFolderMessage(path: string): string {
  let missing = path;
  let parent = dirname(path);
  while (parent !== missing && !isDir(parent)) {
    missing = parent;
    parent = dirname(parent);
  }
  if (parent === missing) return `folder not found: ${path}`;

  const name = basename(missing);
  const entries = list(parent);
  const near = entries.filter((e) => similar(e, name));
  let hint = `${parent} has no "${name}"`;
  if (near.length) hint += `. Did you mean ${near.map((e) => `"${e}"`).join(" or ")}?`;
  else if (entries.length) hint += ` (it has: ${entries.slice(0, 8).join(", ")}${entries.length > 8 ? ", …" : ""})`;
  return `folder not found: ${path}. ${hint}`;
}

function isDir(p: string) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function list(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
}

/** Close enough to be a typo or a rename: a couple of edits apart, or one contains the other. */
function similar(a: string, b: string) {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return true;
  if (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x))) return true;
  return distance(x, y) <= Math.max(1, Math.floor(Math.max(x.length, y.length) / 5));
}

function distance(a: string, b: string) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

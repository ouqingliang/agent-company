import fs from "node:fs";
import path from "node:path";

// Both catalogs enumerate company-owned regular files. A linked directory is not a catalog root.
export function companyFiles(dir, pattern) {
  if (!dir || !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  return fs.globSync(pattern, { cwd: dir, withFileTypes: true, exclude: entry => entry.isSymbolicLink() })
    .filter(entry => entry.isFile())
    .map(entry => path.resolve(entry.parentPath, entry.name));
}

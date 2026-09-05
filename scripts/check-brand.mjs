import fs from "node:fs";
import path from "node:path";

const root = process.cwd();
const ignoredDirectories = new Set([".git", "node_modules", "coverage", "dist"]);
const ignoredFiles = new Set(["package-lock.json"]);
const forbidden = [
  ["deep", "seek"].join(""),
  ["har", "ness"].join(""),
];
const findings = [];

function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && ignoredDirectories.has(entry.name)) continue;
    const fullPath = path.join(directory, entry.name);
    const relative = path.relative(root, fullPath).replaceAll(path.sep, "/");

    for (const token of forbidden) {
      if (relative.toLowerCase().includes(token)) findings.push(`${relative}: path contains forbidden brand token`);
    }

    if (entry.isDirectory()) {
      walk(fullPath);
      continue;
    }
    if (!entry.isFile() || ignoredFiles.has(entry.name)) continue;

    let content;
    try {
      content = fs.readFileSync(fullPath, "utf8");
    } catch {
      continue;
    }
    const lower = content.toLowerCase();
    for (const token of forbidden) {
      if (lower.includes(token)) findings.push(`${relative}: content contains forbidden brand token`);
    }
  }
}

walk(root);
if (findings.length) {
  console.error(findings.join("\n"));
  process.exit(1);
}
console.log("Brand gate passed: repository contains only Sinera runtime branding.");

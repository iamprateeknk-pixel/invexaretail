import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

const [project, output] = process.argv.slice(2);
const { GITHUB_SHA: commit } = process.env;
if (!['web', 'admin-panel'].includes(project) || !output || !/^[a-f0-9]{40}$/.test(commit ?? '')) {
  throw new Error('Provide a web project, output path and full source commit.');
}
const directory = resolve(project, 'dist');
const files = [];
for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
  if (entry.isDirectory()) continue;
  if (!entry.isFile()) throw new Error(`Unsupported build entry: ${entry.name}`);
  const path = join(entry.parentPath, entry.name);
  const content = await readFile(path);
  files.push({
    path: relative(directory, path).split(sep).join('/'),
    bytes: content.length,
    sha256: createHash('sha256').update(content).digest('hex'),
  });
}
files.sort((a, b) => a.path.localeCompare(b.path, 'en'));
if (!files.some((entry) => entry.path === 'index.html' && entry.bytes > 0)) {
  throw new Error('The web build is missing its HTML entry point.');
}
await writeFile(output, JSON.stringify({ schemaVersion: 1, project, commit, files }, null, 2) + '\n');

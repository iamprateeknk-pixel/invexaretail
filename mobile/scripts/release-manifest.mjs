import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function describeReleaseArtifact(path) {
  const name = basename(path);
  const file = await lstat(path);
  if (!file.isFile() || !file.size) throw new Error(`Release artifact is empty or is not a regular file: ${name}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return { name, bytes: file.size, sha256: hash.digest('hex') };
}

export async function buildReleaseManifest(platform, signingMode, paths, env = process.env) {
  const { BUILD_NAME, BUILD_NUMBER, GITHUB_SHA, FLUTTER_VERSION } = env;
  const buildTarget = env.INVEXA_BUILD_TARGET ?? 'production';
  if (!['production', 'staging'].includes(buildTarget)) {
    throw new Error('Choose production or staging for the release build target.');
  }
  if (!['android', 'ios', 'windows'].includes(platform) || !['release', 'unsigned'].includes(signingMode)) {
    throw new Error('Choose a release platform and signing mode.');
  }
  if (!/^\d+\.\d+\.\d+$/.test(BUILD_NAME ?? '') || !/^\d+$/.test(BUILD_NUMBER ?? '')
    || !/^[0-9a-f]{40}$/.test(GITHUB_SHA ?? '') || !FLUTTER_VERSION) {
    throw new Error('The build version, commit, and Flutter version are required.');
  }
  if (!paths.length) throw new Error('List the release artifacts to include.');
  const names = new Set();
  const artifacts = [];
  for (const path of paths) {
    const name = basename(path);
    if (names.has(name)) throw new Error(`Duplicate artifact name: ${name}`);
    names.add(name);
    if (name === 'flutter-dependencies.json') {
      const { root, packages } = JSON.parse(await readFile(path, 'utf8'));
      if (!root || !Array.isArray(packages)
          || !packages.some((entry) => entry?.kind === 'root' && entry.name === root)
          || !packages.some((entry) => entry?.kind === 'direct')) {
        throw new Error('The Flutter dependency graph must identify the app and its direct dependencies.');
      }
    }
    artifacts.push(await describeReleaseArtifact(path));
  }
  return { schemaVersion: 1, platform, version: `${BUILD_NAME}+${BUILD_NUMBER}`, commit: GITHUB_SHA,
    flutterVersion: FLUTTER_VERSION, signingMode, buildTarget, artifacts };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [platform, signingMode, output, ...paths] = process.argv.slice(2);
  const manifest = await buildReleaseManifest(platform, signingMode, paths);
  await writeFile(output, JSON.stringify(manifest, null, 2) + '\n');
}

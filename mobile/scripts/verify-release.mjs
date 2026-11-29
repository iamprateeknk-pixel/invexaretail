import { readFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeReleaseArtifact } from './release-manifest.mjs';

export async function verifyReleaseManifest(manifest, { commit, platform, signingMode, buildTarget = 'production' }, archiveFiles) {
  if (!/^[a-f0-9]{40}$/.test(commit ?? '') || manifest?.commit !== commit) {
    throw new Error('The manifest must match the full Git commit from the chosen workflow run.');
  }
  if (!['android', 'ios', 'windows'].includes(platform) || manifest.platform !== platform) {
    throw new Error('The manifest platform does not match.');
  }
  if (!['release', 'unsigned'].includes(signingMode) || manifest.signingMode !== signingMode) {
    throw new Error('The manifest signing mode does not match.');
  }
  if (!['production', 'staging'].includes(buildTarget) || (manifest.buildTarget ?? 'production') !== buildTarget) {
    throw new Error('The manifest build target does not match.');
  }
  if (manifest.schemaVersion !== 1 || !/^\d+\.\d+\.\d+\+\d+$/.test(manifest.version ?? '')
      || !Array.isArray(manifest.artifacts) || !manifest.artifacts.length) {
    throw new Error('Invalid release manifest format.');
  }

  const expected = new Map();
  for (const artifact of manifest.artifacts) {
    if (typeof artifact?.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(artifact.name)
        || !Number.isSafeInteger(artifact.bytes) || artifact.bytes <= 0 || !/^[a-f0-9]{64}$/.test(artifact.sha256 ?? '')) {
      throw new Error('Invalid release artifact entry.');
    }
    const key = artifact.name.toLowerCase();
    if (expected.has(key)) throw new Error(`Duplicate manifest artifact: ${artifact.name}`);
    expected.set(key, artifact);
  }
  if (!archiveFiles.length) throw new Error('Pass the extracted archive files to verify.');
  const seen = new Set();
  for (const path of archiveFiles) {
    const name = basename(path);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate archive file: ${name}`);
    seen.add(key);
    const recorded = expected.get(key);
    if (recorded?.name !== name) throw new Error(`Unexpected archive file: ${name}`);
    const actual = await describeReleaseArtifact(path);
    if (actual.bytes !== recorded.bytes || actual.sha256 !== recorded.sha256) {
      throw new Error(`Size or SHA-256 mismatch for ${name}.`);
    }
  }
  if (seen.size !== expected.size) throw new Error('Some manifest artifacts were not provided.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [path, commit, platform, signingMode, ...archiveFiles] = process.argv.slice(2);
  const buildTarget = archiveFiles[0] === '--staging' ? 'staging' : 'production';
  if (buildTarget === 'staging') archiveFiles.shift();
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  await verifyReleaseManifest(manifest, { commit, platform, signingMode, buildTarget }, archiveFiles);
  console.log(`Verified ${archiveFiles.length} ${platform} artifacts for ${manifest.version} at ${commit}.`);
}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildReleaseManifest } from './release-manifest.mjs';

test('records the release identity and exact artifact hashes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'invexa-manifest-'));
  const binary = join(directory, 'InvexaRetail.ipa');
  const content = 'test artifact';
  await writeFile(binary, content);
  t.after(async () => { await unlink(binary); await rmdir(directory); });
  const env = { BUILD_NAME: '2.0.0', BUILD_NUMBER: '42', GITHUB_SHA: 'a'.repeat(40), FLUTTER_VERSION: '3.47.2' };
  const manifest = await buildReleaseManifest('ios', 'unsigned', [binary], env);
  assert.equal(manifest.commit, env.GITHUB_SHA);
  assert.equal(manifest.version, '2.0.0+42');
  assert.equal(manifest.signingMode, 'unsigned');
  assert.deepEqual(manifest.artifacts, [{
    name: 'InvexaRetail.ipa', bytes: 13, sha256: createHash('sha256').update(content).digest('hex'),
  }]);
  await assert.rejects(buildReleaseManifest('ios', 'unsigned', [], env), /artifacts/);
  await assert.rejects(buildReleaseManifest('ios', 'unsigned', [binary, binary], env), /Duplicate/);
  await writeFile(binary, '');
  await assert.rejects(buildReleaseManifest('ios', 'unsigned', [binary], env), /empty/);
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildReleaseManifest } from './release-manifest.mjs';
import { verifyReleaseManifest } from './verify-release.mjs';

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

test('verifies the selected release and every downloaded artifact', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'invexa-package-'));
  const binary = join(directory, 'app-release.apk');
  await writeFile(binary, 'apk fixture');
  t.after(async () => { await unlink(binary); await rmdir(directory); });
  const commit = 'a'.repeat(40);
  const env = { BUILD_NAME: '2.0.0', BUILD_NUMBER: '42', GITHUB_SHA: commit, FLUTTER_VERSION: '3.47.2' };
  const manifest = await buildReleaseManifest('android', 'release', [binary], env);
  const expected = { commit, platform: 'android', signingMode: 'release' };
  await verifyReleaseManifest(manifest, expected, [binary]);
  const stagingManifest = await buildReleaseManifest('android', 'release', [binary], {
    ...env, INVEXA_BUILD_TARGET: 'staging',
  });
  assert.equal(manifest.buildTarget, 'production');
  assert.equal(stagingManifest.buildTarget, 'staging');
  await verifyReleaseManifest(stagingManifest, { ...expected, buildTarget: 'staging' }, [binary]);
  await assert.rejects(verifyReleaseManifest(stagingManifest, expected, [binary]), /build target/);
  await assert.rejects(verifyReleaseManifest(manifest, { ...expected, commit: 'b'.repeat(40) }, [binary]), /commit/);
  await assert.rejects(verifyReleaseManifest(manifest, { ...expected, signingMode: 'unsigned' }, [binary]), /signing mode/);
  await assert.rejects(verifyReleaseManifest(manifest, expected, []), /archive files/);
  await assert.rejects(verifyReleaseManifest(manifest, expected, [binary, binary]), /Duplicate/);
  await assert.rejects(verifyReleaseManifest({ ...manifest, artifacts: [{ ...manifest.artifacts[0], name: '../app-release.apk' }] }, expected, [binary]), /Invalid/);
  await writeFile(binary, 'apk altered');
  await assert.rejects(verifyReleaseManifest(manifest, expected, [binary]), /SHA-256/);
});

test('records the Flutter dependency graph and verifies it alongside the package', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'invexa-dependencies-'));
  const graph = join(directory, 'flutter-dependencies.json');
  const binary = join(directory, 'app-release.apk');
  await writeFile(graph, '{}');
  await writeFile(binary, 'apk fixture');
  t.after(async () => { await unlink(graph); await unlink(binary); await rmdir(directory); });
  const commit = 'a'.repeat(40);
  const env = { BUILD_NAME: '2.0.0', BUILD_NUMBER: '42', GITHUB_SHA: commit, FLUTTER_VERSION: '3.47.2' };
  await assert.rejects(buildReleaseManifest('android', 'release', [binary, graph], env), /dependency graph/);
  await writeFile(graph, JSON.stringify({
    root: 'invexaretail_mobile',
    packages: [{ name: 'invexaretail_mobile', kind: 'root' }, { name: 'flutter', kind: 'direct' }],
  }));
  const manifest = await buildReleaseManifest('android', 'release', [binary, graph], env);
  const expected = { commit, platform: 'android', signingMode: 'release' };
  await verifyReleaseManifest(manifest, expected, [binary, graph]);
  await assert.rejects(verifyReleaseManifest(manifest, expected, [binary]), /not provided/);
});

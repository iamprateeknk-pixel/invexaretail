import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function verifyApkIdentity(badging, env = process.env) {
  const { BUILD_NAME, BUILD_NUMBER } = env;
  if (!/^\d+\.\d+\.\d+$/.test(BUILD_NAME ?? '') || !/^[1-9]\d*$/.test(BUILD_NUMBER ?? '')) {
    throw new Error('The expected Android BUILD_NAME and BUILD_NUMBER are required.');
  }
  const line = badging.split(/\r?\n/).find((value) => value.startsWith('package: '));
  if (!line) throw new Error('APK package information is missing.');
  const fields = new Map([...line.matchAll(/\s(\w+)='([^']*)'/g)].map(([, key, value]) => [key, value]));
  if (fields.get('name') !== 'com.invexaretail.invexaretail_mobile') throw new Error('APK application ID did not match.');
  if (fields.get('versionName') !== BUILD_NAME) throw new Error('APK versionName did not match.');
  if (fields.get('versionCode') !== BUILD_NUMBER) throw new Error('APK versionCode did not match.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyApkIdentity(readFileSync(0, 'utf8'));
  console.log('APK application ID and version match the release.');
}

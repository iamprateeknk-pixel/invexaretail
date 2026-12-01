import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function verifyIosBundle(plist, env = process.env) {
  const { BUILD_NAME, BUILD_NUMBER } = env;
  if (!/^\d+\.\d+\.\d+$/.test(BUILD_NAME ?? '') || !/^\d+$/.test(BUILD_NUMBER ?? '')) {
    throw new Error('The expected iOS BUILD_NAME and BUILD_NUMBER are required.');
  }
  const expected = {
    CFBundleIdentifier: 'com.invexaretail.invexaretailMobile',
    CFBundleShortVersionString: BUILD_NAME,
    CFBundleVersion: BUILD_NUMBER,
    CFBundlePackageType: 'APPL',
    CFBundleExecutable: 'Runner',
  };
  for (const [key, value] of Object.entries(expected)) {
    if (plist?.[key] !== value) throw new Error(`Exported iOS app has unexpected ${key}.`);
  }
  const platforms = plist.CFBundleSupportedPlatforms;
  if (!Array.isArray(platforms) || platforms.length !== 1 || platforms[0] !== 'iPhoneOS') {
    throw new Error('Exported iOS app CFBundleSupportedPlatforms must target iPhoneOS.');
  }
  for (const [key, value] of Object.entries({
    BGTaskSchedulerPermittedIdentifiers: 'com.invexaretail.offline-queue',
    UIBackgroundModes: 'processing',
  })) {
    if (!Array.isArray(plist[key]) || !plist[key].includes(value)) {
      throw new Error(`Exported iOS app ${key} must include ${value}.`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyIosBundle(JSON.parse(readFileSync(0, 'utf8')));
  console.log('Exported iOS app matches the expected device bundle, version and background sync settings.');
}

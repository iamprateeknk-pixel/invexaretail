import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyIosBundle } from './ios-bundle.mjs';

test('accepts the matching iOS device bundle and rejects a different build or platform', () => {
  const env = { BUILD_NAME: '2.0.0', BUILD_NUMBER: '42' };
  const plist = {
    CFBundleIdentifier: 'com.invexaretail.invexaretailMobile',
    CFBundleShortVersionString: '2.0.0',
    CFBundleVersion: '42',
    CFBundlePackageType: 'APPL',
    CFBundleExecutable: 'Runner',
    CFBundleSupportedPlatforms: ['iPhoneOS'],
    BGTaskSchedulerPermittedIdentifiers: ['com.invexaretail.offline-queue'],
    UIBackgroundModes: ['processing'],
  };
  assert.doesNotThrow(() => verifyIosBundle(plist, env));
  for (const [key, wrong] of Object.entries({
    CFBundleIdentifier: 'com.example.anotherapp', CFBundleVersion: '43',
    CFBundleShortVersionString: '1.0.0', CFBundleSupportedPlatforms: ['iPhoneSimulator'],
    CFBundleExecutable: '../Runner', CFBundlePackageType: 'BNDL',
    BGTaskSchedulerPermittedIdentifiers: ['com.example.another-task'], UIBackgroundModes: ['fetch'],
  })) assert.throws(() => verifyIosBundle({ ...plist, [key]: wrong }, env), new RegExp(key));
  assert.throws(() => verifyIosBundle(plist, {}), /BUILD_NAME/);
});

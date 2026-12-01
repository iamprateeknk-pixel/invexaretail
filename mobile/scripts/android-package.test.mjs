import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyApkIdentity } from './android-package.mjs';

test('verifies the application ID, version name, and version code from APK badging', () => {
  const env = { BUILD_NAME: '1.3.3', BUILD_NUMBER: '7' };
  const line = "package: name='com.invexaretail.invexaretail_mobile' versionCode='7' versionName='1.3.3'";
  verifyApkIdentity(line + "\r\nsdkVersion:'23'", env);
  assert.throws(() => verifyApkIdentity(line.replace('versionCode=\'7\'', "versionCode='8'"), env), /versionCode/);
  assert.throws(() => verifyApkIdentity(line.replace("versionName='1.3.3'", "versionName='0.1.0'"), env), /versionName/);
  assert.throws(() => verifyApkIdentity(line.replace('com.invexaretail', 'com.stale'), env), /application ID/);
  assert.throws(() => verifyApkIdentity("application-label:'Invexa Retail'", env), /package/);
});

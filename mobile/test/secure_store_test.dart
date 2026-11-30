import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:invexaretail_mobile/models/models.dart';
import 'package:invexaretail_mobile/services/local_store.dart';
import 'package:invexaretail_mobile/services/secure_store.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('iOS scheduled replay gets access credentials only and loses them on sign-out', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    addTearDown(() => debugDefaultTargetPlatformOverride = null);
    FlutterSecureStorage.setMockInitialValues({});
    final current = SecureLocalStore(MemoryStore(), PlatformSessionVault(scope: 'ios-test'));
    final worker = SecureLocalStore(MemoryStore(), PlatformSessionVault(scope: 'ios-test', background: true));
    const user = AuthUser(id: 'u1', email: 'user@example.com', name: 'User', role: 'ADMIN', companyId: 'c1');
    await current.saveSession(const PersistedSession(token: 'access', refreshToken: 'refresh', user: user));

    expect((await worker.loadSession())?.token, 'access');
    expect((await worker.loadSession())?.refreshToken, isNull);
    expect((await current.loadSession())?.refreshToken, 'refresh');
    await current.clearSession();
    expect(await worker.loadSession(), isNull);
    expect(await current.loadSession(), isNull);
  });

  test('the platform vault separates API targets and retains the production key', () async {
    FlutterSecureStorage.setMockInitialValues({secureSessionKey: 'production-session'});
    final production = PlatformSessionVault();
    final staging = PlatformSessionVault(scope: 'staging-target');
    expect(await staging.read(), isNull);
    await staging.write('staging-session');
    expect(await staging.read(), 'staging-session');
    await staging.clear();
    expect(await staging.read(), isNull);
    expect(await production.read(), 'production-session');
  });

  test('session tokens live only in the secure vault', () async {
    final delegate = MemoryStore();
    final vault = MemorySessionVault();
    final store = SecureLocalStore(delegate, vault);
    const session = PersistedSession(token: 'access-secret', refreshToken: 'refresh-secret', user: AuthUser(id: 'u1', email: 'user@example.com', name: 'User', role: 'ADMIN'));
    await store.saveSession(session);
    expect(delegate.session, isNull);
    expect(vault.value, contains('refresh-secret'));
    expect((await store.loadSession())?.refreshToken, 'refresh-secret');
    await store.clearSession();
    expect(await store.loadSession(), isNull);
  });

  test('legacy plaintext session is migrated then erased', () async {
    final delegate = MemoryStore();
    const legacy = PersistedSession(token: 'legacy-access', refreshToken: 'legacy-refresh', user: AuthUser(id: 'u2', email: 'legacy@example.com', name: 'Legacy', role: 'STORE_USER'));
    await delegate.saveSession(legacy);
    final vault = MemorySessionVault();
    final store = SecureLocalStore(delegate, vault);
    expect((await store.loadSession())?.token, 'legacy-access');
    expect(delegate.session, isNull);
    expect(vault.value, contains('legacy-refresh'));
  });
}

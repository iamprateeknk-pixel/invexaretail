import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import '../config/platform_caps.dart';
import '../models/models.dart';
import 'local_store.dart';

const secureSessionKey = 'invexa.secure.session.v1';

abstract class SessionVault {
  Future<void> write(String value);
  Future<String?> read();
  Future<void> clear();
}

class PlatformSessionVault implements SessionVault {
  // flutter_secure_storage 11.x removed AndroidOptions.encryptedSharedPreferences:
  // EncryptedSharedPreferences is now the only Android backend, so the flag
  // that used to opt into it no longer exists as a parameter.
  PlatformSessionVault({FlutterSecureStorage? storage, String? scope, bool background = false})
      : _key = scope == null ? secureSessionKey : '$secureSessionKey.$scope',
        _background = background,
        _storage = storage ?? const FlutterSecureStorage(
          aOptions: AndroidOptions(),
        );
  final FlutterSecureStorage _storage;
  final String _key;
  final bool _background;
  String get _backgroundKey => '$_key.background-access';
  static const _afterUnlock = IOSOptions(accessibility: KeychainAccessibility.first_unlock_this_device);

  Future<void> _saveBackgroundAccess(String value) async {
    if (!PlatformCaps.usesAppleQueueScheduler) return;
    try {
      final session = asMap(jsonDecode(value));
      final token = asString(session['token']);
      if (token.isEmpty) return;
      await _storage.write(
        key: _backgroundKey,
        value: jsonEncode({'token': token, 'user': session['user']}),
        iOptions: _afterUnlock,
      );
    } catch (error) {
      debugPrint('Could not prepare background access: ${error.runtimeType}');
    }
  }

  @override
  Future<void> write(String value) async {
    await _storage.write(key: _key, value: value);
    await _saveBackgroundAccess(value);
  }

  @override
  Future<String?> read() async {
    if (_background) return _storage.read(key: _backgroundKey, iOptions: _afterUnlock);
    final value = await _storage.read(key: _key);
    if (value != null) await _saveBackgroundAccess(value);
    return value;
  }

  @override
  Future<void> clear() async {
    if (PlatformCaps.usesAppleQueueScheduler) {
      await _storage.delete(key: _backgroundKey, iOptions: _afterUnlock);
    }
    await _storage.delete(key: _key);
  }
}

class MemorySessionVault implements SessionVault {
  String? value;
  @override
  Future<void> write(String next) async => value = next;
  @override
  Future<String?> read() async => value;
  @override
  Future<void> clear() async => value = null;
}

class SecureLocalStore implements LocalStore {
  SecureLocalStore(this.delegate, this.vault);
  final LocalStore delegate;
  final SessionVault vault;

  @override
  Future<QueueReplayLease?> acquireQueueReplayLease() => delegate.acquireQueueReplayLease();

  @override
  Future<void> saveSession(PersistedSession session) async {
    await vault.write(jsonEncode({'token': session.token, 'refreshToken': session.refreshToken, 'user': session.user.toJson()}));
    await delegate.clearSession();
  }

  @override
  Future<PersistedSession?> loadSession() async {
    final secure = await vault.read();
    if (secure != null && secure.isNotEmpty) return _decode(secure);
    final legacy = await delegate.loadSession();
    if (legacy == null) return null;
    await saveSession(legacy);
    return legacy;
  }

  PersistedSession? _decode(String raw) {
    try {
      final value = asMap(jsonDecode(raw));
      final token = asString(value['token']);
      if (token.isEmpty) return null;
      final refresh = value['refreshToken']?.toString();
      return PersistedSession(token: token, refreshToken: refresh == null || refresh.isEmpty ? null : refresh, user: AuthUser.fromJson(asMap(value['user'])));
    } catch (_) {
      return null;
    }
  }

  @override
  Future<void> clearSession() async { await vault.clear(); await delegate.clearSession(); }
  @override
  Future<List<QueuedCount>> loadQueuedCounts(String companyId, String userId) => delegate.loadQueuedCounts(companyId, userId);
  @override
  Future<void> saveQueuedCounts(List<QueuedCount> items, String companyId, String userId) => delegate.saveQueuedCounts(items, companyId, userId);
  @override
  Future<List<QueuedAction>> loadQueuedActions(String companyId, String userId) => delegate.loadQueuedActions(companyId, userId);
  @override
  Future<void> saveQueuedActions(List<QueuedAction> items, String companyId, String userId) => delegate.saveQueuedActions(items, companyId, userId);
  @override
  Future<void> appendQueuedOperation(QueuedOperation item, String companyId, String userId) => delegate.appendQueuedOperation(item, companyId, userId);
  @override
  Future<void> updateQueuedOperation(QueuedOperation item, String companyId, String userId) => delegate.updateQueuedOperation(item, companyId, userId);
  @override
  Future<void> removeQueuedOperation(String localId, {required bool isCount, required String companyId, required String userId}) =>
      delegate.removeQueuedOperation(localId, isCount: isCount, companyId: companyId, userId: userId);
  @override
  Future<void> adoptLegacyQueues(String companyId, String userId) => delegate.adoptLegacyQueues(companyId, userId);
  @override
  Future<String> deviceId() => delegate.deviceId();
  @override
  Future<void> putReadModel(String scope, String path, String body) => delegate.putReadModel(scope, path, body);
  @override
  Future<CachedRead?> getReadModel(String scope, String path) => delegate.getReadModel(scope, path);
  @override
  Future<void> clearReadModel(String scope) => delegate.clearReadModel(scope);
  @override
  Future<String?> loadMobilePolicy(String scope) => delegate.loadMobilePolicy(scope);
  @override
  Future<void> saveMobilePolicy(String scope, String? policy) => delegate.saveMobilePolicy(scope, policy);
}

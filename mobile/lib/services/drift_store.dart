import 'dart:convert';
import 'dart:io';

import '../models/models.dart';
import 'local_store.dart';
import 'native_database.dart';

/// Local store backed by the real SQLite [NativeDatabase] (see `drift_schema.sql`). Tests use [DriftStore.inMemory]; the app opens a file.
///
/// Queued work is identity-bound (plan P0-SYNC-001): the `userId` (and, for
/// actions, `companyId`) written into each payload decides who may see it.
/// Loads return only the caller's own rows; saves replace only the caller's own
/// rows and leave everyone else's (and any identity-less legacy rows) untouched.
class DriftStore implements LocalStore {
  DriftStore.native(this._db);

  DriftStore.inMemory() : _db = NativeDatabase.memory();

  factory DriftStore({File? file}) {
    return DriftStore.native(file == null ? NativeDatabase.memory() : NativeDatabase.file(file));
  }

  static Future<DriftStore> open({String? scope}) async {
    return DriftStore.native(await NativeDatabase.openApp(scope: scope));
  }

  final NativeDatabase _db;

  bool get isMemory => _db.isMemory;

  void close() => _db.close();

  @override
  Future<QueueReplayLease?> acquireQueueReplayLease() async {
    final owner = newDeviceId();
    if (!_db.acquireQueueReplayLease(owner)) return null;
    return QueueReplayLease(
      renew: () async => _db.renewQueueReplayLease(owner),
      release: () async => _db.releaseQueueReplayLease(owner),
    );
  }

  // Refresh credentials and access tokens are never written to SQLite: they
  // belong to Keychain/Keystore-backed secure storage (see SecureLocalStore).
  @override
  Future<void> saveSession(PersistedSession session) async {}

  @override
  Future<PersistedSession?> loadSession() async => null;

  @override
  Future<void> clearSession() async {}

  Map<String, dynamic>? _decode(String raw) {
    try {
      return asMap(jsonDecode(raw));
    } catch (_) {
      return null;
    }
  }

  bool _mine(Map<String, dynamic> json, String userId) => asString(json['userId']) == userId;

  bool _mineAction(Map<String, dynamic> json, String companyId, String userId) =>
      asString(json['userId']) == userId && asString(json['companyId']) == companyId;

  @override
  Future<List<QueuedCount>> loadQueuedCounts(String companyId, String userId) async {
    return _db
        .loadCounts(companyId)
        .map(_decode)
        .whereType<Map<String, dynamic>>()
        .where((json) => _mine(json, userId))
        .map(QueuedCount.fromJson)
        .where((item) => item.localId.isNotEmpty)
        .toList();
  }

  @override
  Future<void> saveQueuedCounts(List<QueuedCount> items, String companyId, String userId) async {
    _db.replaceCounts(companyId, items.map((item) => jsonEncode(item.toJson())).toList(), actorId: userId);
  }

  @override
  Future<List<QueuedAction>> loadQueuedActions(String companyId, String userId) async {
    return _db
        .loadActions()
        .map(_decode)
        .whereType<Map<String, dynamic>>()
        .where((json) => _mineAction(json, companyId, userId))
        .map(QueuedAction.fromJson)
        .where((item) => item.localId.isNotEmpty)
        .toList();
  }

  @override
  Future<void> saveQueuedActions(List<QueuedAction> items, String companyId, String userId) async {
    _db.replaceActions(items.map((item) => jsonEncode(item.toJson())).toList(), companyId: companyId, actorId: userId);
  }

  @override
  Future<void> appendQueuedOperation(QueuedOperation item, String companyId, String userId) async {
    if (item.userId != userId || (item is QueuedAction && item.companyId != companyId)) {
      throw StateError('Queue payload does not match its owner');
    }
    final isCount = item is QueuedCount;
    final type = isCount ? 'COUNT' : 'ACTION';
    final inserted = _db.enqueueCommand(SyncCommandRow(
      commandId: NativeDatabase.queueCommandId(type, companyId, userId, item.localId),
      companyId: companyId,
      actorId: userId,
      type: type,
      entityType: isCount ? 'count' : 'action',
      entityId: item.localId,
      baseVersion: 0,
      occurredAt: item.createdAt,
      payload: item.toJson(),
    ));
    if (!inserted) throw StateError('This offline operation is already saved');
  }

  @override
  Future<void> updateQueuedOperation(QueuedOperation item, String companyId, String userId) async {
    if (item.userId != userId || (item is QueuedAction && item.companyId != companyId)) {
      throw StateError('Queue payload does not match its owner');
    }
    _db.updateQueuedOperation(item is QueuedCount ? 'COUNT' : 'ACTION', companyId, userId, item.localId, jsonEncode(item.toJson()));
  }

  @override
  Future<void> removeQueuedOperation(String localId, {required bool isCount, required String companyId, required String userId}) async {
    _db.removeQueuedOperation(isCount ? 'COUNT' : 'ACTION', companyId, userId, localId);
  }

  @override
  Future<void> adoptLegacyQueues(String companyId, String userId) async {
    final deviceId = await this.deviceId();
    _db.adoptLegacyQueues(
      companyId,
      userId,
      stampCount: (raw) => jsonEncode(stampCount(QueuedCount.fromJson(asMap(jsonDecode(raw))), userId, deviceId: deviceId).toJson()),
      stampAction: (raw) => jsonEncode(stampAction(QueuedAction.fromJson(asMap(jsonDecode(raw))), companyId, userId, deviceId: deviceId).toJson()),
    );
  }

  @override
  Future<String> deviceId() async => _db.deviceId(newDeviceId);

  @override
  Future<void> putReadModel(String scope, String path, String body) async => _db.putReadModel(scope, path, body);

  @override
  Future<CachedRead?> getReadModel(String scope, String path) async {
    final row = _db.getReadModel(scope, path);
    return row == null ? null : CachedRead(row.body, row.fetchedAt);
  }

  @override
  Future<void> clearReadModel(String scope) async => _db.clearReadModel(scope);

  @override
  Future<String?> loadMobilePolicy(String scope) async => _db.loadMobilePolicy(scope);

  @override
  Future<void> saveMobilePolicy(String scope, String? policy) async => _db.saveMobilePolicy(scope, policy);
}

import 'dart:convert';
import 'dart:io';
import 'dart:math';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';
import 'package:sqlite3/sqlite3.dart' as sqlite;

/// Real SQLite store (Week 16). Replaces the earlier JSON file that only
/// imitated SQLite. Company-scoped queues, versioned migrations tracked in
/// `PRAGMA user_version`, and every multi-row write inside a transaction.
///
/// Server secrets never live here: sessions and refresh credentials belong to
/// Keychain/Keystore-backed secure storage. Stock ledger rows are never stored.
const currentSchemaVersion = 5;

/// Ordered migrations; index + 1 is the schema version each one produces.
const _migrations = <String>[
  // v1: legacy count/action queues, now real tables.
  '''
  CREATE TABLE IF NOT EXISTS queued_counts (
    local_id TEXT NOT NULL,
    company_id TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (company_id, local_id)
  );
  CREATE TABLE IF NOT EXISTS queued_actions (
    local_id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    seq INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS queued_counts_company_idx ON queued_counts (company_id, seq);
  ''',
  // v2: durable offline command queue matching the server contract
  // (api/src/lib/offline-command-contract.ts).
  '''
  CREATE TABLE IF NOT EXISTS sync_commands (
    command_id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    type TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    base_version INTEGER NOT NULL,
    occurred_at TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    server_version INTEGER,
    created_seq INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sync_commands_company_status_idx ON sync_commands (company_id, status, created_seq);
  CREATE TABLE IF NOT EXISTS entity_versions (
    company_id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    PRIMARY KEY (company_id, entity_type, entity_id)
  );
  ''',
  // v3: per-installation metadata (device id for identity-bound queued work).
  '''
  CREATE TABLE IF NOT EXISTS device_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  ''',
  // v4: one outbox. Queued counts/actions move into sync_commands (type COUNT / ACTION) so the
  // durable command queue is the only offline mutation store; the two legacy tables are dropped.
  '''
  INSERT OR IGNORE INTO sync_commands (command_id, company_id, actor_id, type, entity_type, entity_id, base_version, occurred_at, payload_json, created_seq)
    SELECT 'COUNT:' || company_id || ':' || local_id, company_id, '', 'COUNT', 'count', local_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), payload_json, seq
    FROM queued_counts;
  INSERT OR IGNORE INTO sync_commands (command_id, company_id, actor_id, type, entity_type, entity_id, base_version, occurred_at, payload_json, created_seq)
    SELECT 'ACTION:' || local_id, '', '', 'ACTION', 'action', local_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), payload_json, seq
    FROM queued_actions;
  DROP TABLE queued_counts;
  DROP TABLE queued_actions;
  ''',
  // v5: the offline read model. The last successful answer of each read-only screen feed, scoped to
  // company + user, so a cold start with no network still shows the last known stock, items and
  // tasks (clearly marked as a snapshot). Never holds credentials; removed on sign-out.
  '''
  CREATE TABLE IF NOT EXISTS read_model (
    scope TEXT NOT NULL,
    path TEXT NOT NULL,
    body TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (scope, path)
  );
  ''',
];

/// Kept for tests/documentation: the full current schema as one script.
final String driftNativeSchema = _migrations.join('\n');

class SyncCommandRow {
  const SyncCommandRow({
    required this.commandId,
    required this.companyId,
    required this.actorId,
    required this.type,
    required this.entityType,
    required this.entityId,
    required this.baseVersion,
    required this.occurredAt,
    required this.payload,
    this.status = 'PENDING',
    this.attempts = 0,
    this.lastError,
    this.serverVersion,
  });

  final String commandId;
  final String companyId;
  final String actorId;
  final String type;
  final String entityType;
  final String entityId;
  final int baseVersion;
  final String occurredAt;
  final Map<String, Object?> payload;
  // PENDING | SYNCED | CONFLICT | REJECTED
  final String status;
  final int attempts;
  final String? lastError;
  final int? serverVersion;
}

class NativeDatabase {
  NativeDatabase._(this._db, {this.file}) : isMemory = file == null;

  factory NativeDatabase.memory() {
    final db = NativeDatabase._(sqlite.sqlite3.openInMemory());
    db._migrate();
    return db;
  }

  /// Opens a SQLite file, upgrading the former JSON store only after its queue
  /// has been imported successfully into a separate database.
  factory NativeDatabase.file(File file) {
    file.parent.createSync(recursive: true);
    final source = File('${file.path}.legacy-upgrade');
    // Recover an interruption between moving the original and installing SQLite.
    if (source.existsSync() && !file.existsSync()) source.renameSync(file.path);
    final legacy = _readLegacyJson(file);
    if (legacy != null) _upgradeLegacy(file, source, legacy);
    final db = NativeDatabase._(sqlite.sqlite3.open(file.path), file: file);
    try {
      db._db.execute('PRAGMA journal_mode = WAL');
      db._migrate();
      if (source.existsSync()) source.deleteSync();
    } catch (_) {
      db.close(); // never leak the file handle when a migration/open is refused
      rethrow;
    }
    return db;
  }

  /// Opens the app's encrypted store, converting existing SQLite in place and
  /// importing JSON directly into an encrypted replacement.
  factory NativeDatabase.encryptedFile(File file, String key) {
    if (!RegExp(r'^[0-9a-f]{64}$').hasMatch(key) || key.length != 64) {
      throw const FormatException('Invalid offline store key');
    }
    file.parent.createSync(recursive: true);
    final source = File('${file.path}.legacy-upgrade');
    if (source.existsSync() && !file.existsSync()) source.renameSync(file.path);
    final head = _header(file);
    final legacy = _legacyCandidate(file, head);
    if (legacy != null) _upgradeLegacy(file, source, legacy, key: key);
    if (head == _sqliteHeader) _encryptExisting(file, key);

    final db = NativeDatabase._(sqlite.sqlite3.open(file.path), file: file);
    try {
      db._selectCipher();
      db._applyKey('hexkey', key);
      db._db.execute('PRAGMA temp_store = MEMORY');
      db._db.execute('PRAGMA busy_timeout = 250');
      db._migrate();
      if (source.existsSync()) source.deleteSync();
      return db;
    } catch (_) {
      db.close();
      rethrow;
    }
  }

  static void _encryptExisting(File file, String key) {
    final db = NativeDatabase._(sqlite.sqlite3.open(file.path), file: file);
    try {
      db._selectCipher();
      db._checkSchemaVersion();
      db._db.execute('PRAGMA temp_store = MEMORY');
      final mode = db._db.select('PRAGMA journal_mode = DELETE').single.values.single;
      if (mode != 'delete') throw StateError('Could not checkpoint the offline store for encryption');
      db._applyKey('hexrekey', key);
    } finally {
      db.close();
    }
    if (_header(file) == _sqliteHeader) throw StateError('Offline store encryption was not applied');
  }

  void _selectCipher() {
    _db.execute("PRAGMA cipher = 'chacha20'");
    final cipher = _db.select('PRAGMA cipher');
    if (cipher.isEmpty || cipher.single.values.single != 'chacha20') {
      throw StateError('Offline store encryption is unavailable');
    }
  }

  void _applyKey(String pragma, String key) {
    try {
      _db.execute("PRAGMA $pragma = '$key'");
    } on sqlite.SqliteException {
      // SQLite errors can include the SQL statement, which contains the key.
      throw StateError('Could not configure the offline store key');
    }
  }

  static void _upgradeLegacy(File file, File source, Map<String, dynamic> legacy, {String? key}) {
    final scratch = file.parent.createTempSync('.offline-upgrade-');
    final candidate = File(p.join(scratch.path, 'queue.sqlite'));
    try {
      final db = NativeDatabase._(sqlite.sqlite3.open(candidate.path), file: candidate);
      try {
        if (key != null) {
          db._selectCipher();
          db._applyKey('hexkey', key);
          db._db.execute('PRAGMA temp_store = MEMORY');
        }
        db._migrate();
        db._importLegacy(legacy);
      } finally {
        db.close();
      }
      if (source.existsSync()) throw StateError('An offline store upgrade is already pending');
      file.renameSync(source.path);
      candidate.renameSync(file.path);
    } finally {
      // This directory is generated beside the original solely for the new database.
      scratch.deleteSync(recursive: true);
    }
  }

  static Future<NativeDatabase> openApp({String? scope}) async {
    final dir = await getApplicationSupportDirectory();
    final filename = scope == null ? 'invexa_drift.sqlite' : 'invexa_drift_$scope.sqlite';
    final file = File(p.join(dir.path, filename));
    await dir.create(recursive: true);
    // Serialize key creation and migration across simultaneous app launches.
    final lock = await File('${file.path}.open-lock').open(mode: FileMode.append);
    try {
      await lock.lock(FileLock.exclusive);
      final key = await _loadAppKey(file, scope);
      return NativeDatabase.encryptedFile(file, key);
    } finally {
      await lock.close();
    }
  }

  static Future<String> _loadAppKey(File file, String? scope) async {
    final source = File('${file.path}.legacy-upgrade');
    final previous = !file.existsSync() && source.existsSync() ? source : file;
    const storage = FlutterSecureStorage(
      iOptions: IOSOptions(accessibility: KeychainAccessibility.first_unlock_this_device),
    );
    final keyName = 'invexa.offline.database.v1${scope == null ? '' : '.$scope'}';
    var key = await storage.read(key: keyName);
    if (key == null) {
      final head = _header(previous);
      if (head.isNotEmpty && head != _sqliteHeader && _legacyCandidate(previous, head) == null) {
        throw StateError('The offline store key is unavailable');
      }
      final random = Random.secure();
      key = List.generate(32, (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0')).join();
      await storage.write(key: keyName, value: key);
      if (await storage.read(key: keyName) != key) throw StateError('Could not save the offline store key');
    }
    return key;
  }

  final sqlite.Database _db;
  final File? file;
  final bool isMemory;

  int get schemaVersion => _db.select('PRAGMA user_version').first.values.first as int;

  List<String> get tableNames => _db
      .select("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .map((row) => row['name'] as String)
      .toList();

  int _checkSchemaVersion() {
    final version = schemaVersion;
    if (version > _migrations.length) {
      throw StateError('DATABASE_NEWER_THAN_APP: schema $version > ${_migrations.length}');
    }
    return version;
  }

  void _migrate() {
    var version = _checkSchemaVersion();
    while (version < _migrations.length) {
      _transaction(() {
        _db.execute(_migrations[version]);
        _db.execute('PRAGMA user_version = ${version + 1}');
      });
      version += 1;
    }
  }

  void _transaction(void Function() body) {
    _db.execute('BEGIN IMMEDIATE');
    try {
      body();
      _db.execute('COMMIT');
    } catch (_) {
      _db.execute('ROLLBACK');
      rethrow;
    }
  }

  static const _sqliteHeader = 'SQLite format 3\u0000';

  static String _header(File file) {
    if (!file.existsSync()) return '';
    final head = file.openSync();
    try {
      return utf8.decode(head.readSync(16), allowMalformed: true);
    } finally {
      head.closeSync();
    }
  }

  static Map<String, dynamic>? _legacyCandidate(File file, String head) {
    if (!head.trimLeft().startsWith('{')) return null;
    try {
      return _readLegacyJson(file);
    } on FormatException {
      return null;
    } on FileSystemException {
      return null;
    }
  }

  static Map<String, dynamic>? _readLegacyJson(File file) {
    final head = _header(file);
    if (head.isEmpty || head == _sqliteHeader) return null;
    final decoded = jsonDecode(file.readAsStringSync());
    if (decoded is! Map<String, dynamic> || decoded['tables'] is! Map) {
      throw const FormatException('Unrecognized offline store format');
    }
    return decoded;
  }

  void _importLegacy(Map<String, dynamic> legacy) {
    final tables = legacy['tables'] as Map;
    final countsByCompany = <String, List<String>>{};
    for (final row in _legacyQueueRows(tables['queued_counts'])) {
      final company = row['company_id'];
      if (company is! String || company.isEmpty) throw const FormatException('Invalid legacy count owner');
      (countsByCompany[company] ??= []).add(row['payload_json'] as String);
    }
    countsByCompany.forEach(replaceCounts);
    replaceActions([for (final row in _legacyQueueRows(tables['queued_actions'])) row['payload_json'] as String]);
  }

  static Iterable<Map> _legacyQueueRows(Object? rows) sync* {
    if (rows == null) return;
    if (rows is! List) throw const FormatException('Invalid legacy queue');
    for (final row in rows) {
      if (row is! Map) throw const FormatException('Invalid legacy queue row');
      final payload = row['payload_json'];
      if (payload is! String || jsonDecode(payload) is! Map) {
        throw const FormatException('Invalid legacy queue payload');
      }
      yield row;
    }
  }

  void close() => _db.close();

  /// The stable id of this installation; created with [create] on first use.
  String deviceId(String Function() create) {
    final rows = _db.select("SELECT value FROM device_meta WHERE key = 'device_id'");
    if (rows.isNotEmpty) return rows.first['value'] as String;
    final id = create();
    _db.execute("INSERT OR REPLACE INTO device_meta (key, value) VALUES ('device_id', ?)", [id]);
    return id;
  }

  // ---- offline read model ---------------------------------------------------------------------

  static const _maxReadModelRows = 200;
  static const _maxReadModelBodyBytes = 2 * 1024 * 1024;

  void putReadModel(String scope, String path, String body, {DateTime? now}) {
    if (utf8.encode(body).length > _maxReadModelBodyBytes) return; // an unusually large feed is not cached
    _transaction(() {
      _db.execute(
        'INSERT OR REPLACE INTO read_model (scope, path, body, fetched_at) VALUES (?, ?, ?, ?)',
        [scope, path, body, (now ?? DateTime.now()).toUtc().toIso8601String()],
      );
      // Bounded: keep the most recently fetched rows only.
      _db.execute(
        'DELETE FROM read_model WHERE rowid IN (SELECT rowid FROM read_model ORDER BY fetched_at DESC LIMIT -1 OFFSET ?)',
        [_maxReadModelRows],
      );
    });
  }

  ({String body, DateTime fetchedAt})? getReadModel(String scope, String path) {
    final rows = _db.select('SELECT body, fetched_at FROM read_model WHERE scope = ? AND path = ?', [scope, path]);
    if (rows.isEmpty) return null;
    return (body: rows.first['body'] as String, fetchedAt: DateTime.parse(rows.first['fetched_at'] as String));
  }

  void clearReadModel(String scope) => _db.execute('DELETE FROM read_model WHERE scope = ?', [scope]);

  String? loadMobilePolicy(String scope) {
    final rows = _db.select('SELECT value FROM device_meta WHERE key = ?', ['mobile_policy:$scope']);
    return rows.isEmpty ? null : rows.first['value'] as String;
  }

  void saveMobilePolicy(String scope, String? policy) {
    final key = 'mobile_policy:$scope';
    if (policy == null) {
      _db.execute('DELETE FROM device_meta WHERE key = ?', [key]);
    } else {
      _db.execute('INSERT OR REPLACE INTO device_meta (key, value) VALUES (?, ?)', [key, policy]);
    }
  }

  // One replay per on-device database, across independent Flutter engines.
  // Expiry permits recovery when the OS kills the engine before release.
  bool acquireQueueReplayLease(String owner) {
    _db.execute('''
      INSERT INTO device_meta (key, value) VALUES ('queue_replay_lease', json_object('owner', ?, 'until', unixepoch() + 120))
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
      WHERE json_extract(value, '\$.until') <= unixepoch()
    ''', [owner]);
    return _db.updatedRows == 1;
  }

  bool renewQueueReplayLease(String owner) {
    _db.execute('''
      UPDATE device_meta SET value = json_set(value, '\$.until', unixepoch() + 120)
      WHERE key = 'queue_replay_lease' AND json_extract(value, '\$.owner') = ? AND json_extract(value, '\$.until') > unixepoch()
    ''', [owner]);
    return _db.updatedRows == 1;
  }

  void releaseQueueReplayLease(String owner) => _db.execute(
    "DELETE FROM device_meta WHERE key = 'queue_replay_lease' AND json_extract(value, '\$.owner') = ?", [owner],
  );

  // ---- count / action queues (stored as sync_commands of type COUNT / ACTION) ----------------

  int _nextSeq() => _db.select('SELECT COALESCE(MAX(created_seq), 0) + 1 AS next FROM sync_commands').first['next'] as int;

  // Compatibility rows from older schemas can have owner fields only in the payload.
  static const _payloadActor = "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '\$.userId') END";
  static const _payloadCompany = "CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '\$.companyId') END";

  static String queueCommandId(String type, String companyId, String actorId, String localId) =>
      'QUEUE:${jsonEncode([type, companyId, actorId, localId])}';

  void removeQueuedOperation(String type, String companyId, String actorId, String localId) {
    final owner = type == 'COUNT' ? 'company_id' : _payloadCompany;
    _db.execute(
      'DELETE FROM sync_commands WHERE type = ? AND ($owner) = ? AND ($_payloadActor) = ? AND entity_id = ?',
      [type, companyId, actorId, localId],
    );
  }

  void updateQueuedOperation(String type, String companyId, String actorId, String localId, String payload) {
    final owner = type == 'COUNT' ? 'company_id' : _payloadCompany;
    _db.execute(
      'UPDATE sync_commands SET payload_json = ? WHERE type = ? AND ($owner) = ? AND ($_payloadActor) = ? AND entity_id = ?',
      [payload, type, companyId, actorId, localId],
    );
  }

  void _replaceQueue(String type, String entityType, String? companyId, List<String> payloads, {String? actorId}) {
    _transaction(() {
      if (actorId != null) {
        final owner = type == 'COUNT' ? 'company_id' : _payloadCompany;
        _db.execute('DELETE FROM sync_commands WHERE type = ? AND ($owner) = ? AND ($_payloadActor) = ?', [type, companyId, actorId]);
      } else if (companyId == null) {
        _db.execute('DELETE FROM sync_commands WHERE type = ?', [type]);
      } else {
        _db.execute('DELETE FROM sync_commands WHERE type = ? AND company_id = ?', [type, companyId]);
      }
      var seq = _nextSeq();
      for (var index = 0; index < payloads.length; index += 1) {
        final decoded = jsonDecode(payloads[index]);
        final localId = decoded is Map ? decoded['localId']?.toString() ?? '$entityType-$index' : '$entityType-$index';
        final owner = type == 'COUNT' ? companyId! : (decoded is Map ? decoded['companyId']?.toString() ?? '' : '');
        final actor = decoded is Map ? decoded['userId']?.toString() ?? '' : '';
        if (actorId != null && (actor != actorId || owner != companyId)) {
          throw StateError('Queue payload does not match its owner');
        }
        final commandId = queueCommandId(type, owner, actor, localId);
        _db.execute(
          'INSERT INTO sync_commands (command_id, company_id, actor_id, type, entity_type, entity_id, base_version, occurred_at, payload_json, created_seq) '
          'VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)',
          [commandId, owner, actor, type, entityType, localId, DateTime.now().toUtc().toIso8601String(), payloads[index], seq],
        );
        seq += 1;
      }
    });
  }

  List<String> loadCounts(String companyId) => _db
      .select("SELECT payload_json FROM sync_commands WHERE type = 'COUNT' AND company_id = ? ORDER BY created_seq", [companyId])
      .map((row) => row['payload_json'] as String)
      .toList();

  void replaceCounts(String companyId, List<String> payloads, {String? actorId}) =>
      _replaceQueue('COUNT', 'count', companyId, payloads, actorId: actorId);

  List<String> loadActions() => _db
      .select("SELECT payload_json FROM sync_commands WHERE type = 'ACTION' ORDER BY created_seq")
      .map((row) => row['payload_json'] as String)
      .toList();

  void replaceActions(List<String> payloads, {String? companyId, String? actorId}) =>
      _replaceQueue('ACTION', 'action', companyId, payloads, actorId: actorId);

  void adoptLegacyQueues(
    String companyId,
    String actorId, {
    required String Function(String) stampCount,
    required String Function(String) stampAction,
  }) {
    _transaction(() {
      final rows = _db.select(
        "SELECT command_id, type, payload_json FROM sync_commands WHERE "
        "(type = 'ACTION' OR (type = 'COUNT' AND company_id = ?)) "
        "AND json_valid(payload_json) AND COALESCE(($_payloadActor), '') = ''",
        [companyId],
      );
      for (final row in rows) {
        final stamp = row['type'] == 'COUNT' ? stampCount : stampAction;
        _db.execute(
          'UPDATE sync_commands SET company_id = ?, actor_id = ?, payload_json = ? WHERE command_id = ?',
          [companyId, actorId, stamp(row['payload_json'] as String), row['command_id']],
        );
      }
    });
  }

  // ---- durable offline command queue --------------------------------------

  /// Idempotent on `commandId`: enqueueing the same command twice keeps the
  /// first row and reports `false`, so a double tap or replay cannot queue twice.
  bool enqueueCommand(SyncCommandRow command) {
    var inserted = false;
    _transaction(() {
      final seq = (_db.select('SELECT COALESCE(MAX(created_seq), 0) + 1 AS next FROM sync_commands').first['next'] as int);
      _db.execute(
        'INSERT OR IGNORE INTO sync_commands (command_id, company_id, actor_id, type, entity_type, entity_id, base_version, occurred_at, payload_json, created_seq) '
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          command.commandId, command.companyId, command.actorId, command.type, command.entityType,
          command.entityId, command.baseVersion, command.occurredAt, jsonEncode(command.payload), seq,
        ],
      );
      inserted = _db.updatedRows == 1;
    });
    return inserted;
  }

  List<SyncCommandRow> commandsFor(String companyId, {String? status}) {
    final rows = status == null
        ? _db.select('SELECT * FROM sync_commands WHERE company_id = ? ORDER BY created_seq', [companyId])
        : _db.select('SELECT * FROM sync_commands WHERE company_id = ? AND status = ? ORDER BY created_seq', [companyId, status]);
    return rows.map(_commandFromRow).toList();
  }

  SyncCommandRow? command(String commandId) {
    final rows = _db.select('SELECT * FROM sync_commands WHERE command_id = ?', [commandId]);
    return rows.isEmpty ? null : _commandFromRow(rows.first);
  }

  /// Records one delivery attempt and its outcome. SYNCED/CONFLICT/REJECTED are
  /// terminal for automatic retry; PENDING keeps the command in the queue.
  void recordAttempt(String commandId, {required String status, String? error, int? serverVersion}) {
    _transaction(() {
      _db.execute(
        'UPDATE sync_commands SET attempts = attempts + 1, status = ?, last_error = ?, server_version = COALESCE(?, server_version) WHERE command_id = ?',
        [status, error, serverVersion, commandId],
      );
      if (status == 'SYNCED' && serverVersion != null) {
        final row = command(commandId);
        if (row != null) {
          _db.execute(
            'INSERT OR REPLACE INTO entity_versions (company_id, entity_type, entity_id, version) VALUES (?, ?, ?, ?)',
            [row.companyId, row.entityType, row.entityId, serverVersion],
          );
        }
      }
    });
  }

  /// Puts a conflicted command back in the queue after the user chose to retry
  /// it against the newer server version (baseVersion is rebased).
  void resolveConflictRetry(String commandId, int newBaseVersion) {
    _db.execute(
      "UPDATE sync_commands SET status = 'PENDING', base_version = ?, last_error = NULL WHERE command_id = ? AND status = 'CONFLICT'",
      [newBaseVersion, commandId],
    );
  }

  int entityVersion(String companyId, String entityType, String entityId) {
    final rows = _db.select(
      'SELECT version FROM entity_versions WHERE company_id = ? AND entity_type = ? AND entity_id = ?',
      [companyId, entityType, entityId],
    );
    return rows.isEmpty ? 0 : rows.first['version'] as int;
  }

  SyncCommandRow _commandFromRow(sqlite.Row row) => SyncCommandRow(
        commandId: row['command_id'] as String,
        companyId: row['company_id'] as String,
        actorId: row['actor_id'] as String,
        type: row['type'] as String,
        entityType: row['entity_type'] as String,
        entityId: row['entity_id'] as String,
        baseVersion: row['base_version'] as int,
        occurredAt: row['occurred_at'] as String,
        payload: Map<String, Object?>.from(jsonDecode(row['payload_json'] as String) as Map),
        status: row['status'] as String,
        attempts: row['attempts'] as int,
        lastError: row['last_error'] as String?,
        serverVersion: row['server_version'] as int?,
      );
}

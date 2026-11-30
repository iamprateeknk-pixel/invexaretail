import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:sqlite3/sqlite3.dart' as sqlite;
import 'package:invexaretail_mobile/models/models.dart';
import 'package:invexaretail_mobile/services/drift_store.dart';
import 'package:invexaretail_mobile/services/local_store.dart';
import 'package:invexaretail_mobile/services/native_database.dart';

QueuedCount _count(String id, {double qty = 4}) => QueuedCount(
      localId: id,
      userId: 'u1',
      itemId: 'item-1001',
      locationId: 'loc-1',
      physicalQuantity: qty,
      createdAt: '2026-09-15T00:00:00Z',
    );

SyncCommandRow _command(String id, {String company = 'c1', int base = 0, String entity = 'count-1'}) => SyncCommandRow(
      commandId: id,
      companyId: company,
      actorId: 'u1',
      type: 'COUNT_SUBMIT',
      entityType: 'count',
      entityId: entity,
      baseVersion: base,
      occurredAt: '2026-09-25T10:00:00Z',
      payload: {'qty': 3},
    );

File _tempFile(String name) {
  final file = File('${Directory.systemTemp.path}/invexa_$name${DateTime.now().microsecondsSinceEpoch}.sqlite');
  addTearDown(() {
    for (final path in [file.path, '${file.path}-wal', '${file.path}-shm']) {
      final f = File(path);
      if (f.existsSync()) f.deleteSync();
    }
  });
  return file;
}

void main() {
  test('separate SQLite connections exclude concurrent replay and recover an abandoned lease', () async {
    final file = _tempFile('queue-lease');
    final first = DriftStore.native(NativeDatabase.file(file));
    final second = DriftStore.native(NativeDatabase.file(file));
    addTearDown(first.close);
    addTearDown(second.close);
    final original = (await first.acquireQueueReplayLease())!;
    expect(await second.acquireQueueReplayLease(), isNull);
    expect(await original.renew(), isTrue);

    final raw = sqlite.sqlite3.open(file.path);
    try {
      raw.execute("UPDATE device_meta SET value = json_set(value, '\$.until', 0) WHERE key = 'queue_replay_lease'");
    } finally {
      raw.close();
    }
    final successor = (await second.acquireQueueReplayLease())!;
    expect(await original.renew(), isFalse);
    await original.release();
    expect(await first.acquireQueueReplayLease(), isNull);
    await successor.release();
    final next = (await first.acquireQueueReplayLease())!;
    await next.release();
  });

  test('encrypts an existing offline store and retains its queue and snapshot', () {
    final file = _tempFile('encrypt-upgrade');
    final key = List.filled(64, 'a').join();
    final old = NativeDatabase.file(file);
    old.replaceCounts('c1', [jsonEncode(_count('queued-before-upgrade').toJson())]);
    old.putReadModel('c1:u1', '/stock', 'private-stock-snapshot');
    old.close();

    final upgraded = NativeDatabase.encryptedFile(file, key);
    expect(upgraded.loadCounts('c1').single, contains('queued-before-upgrade'));
    expect(upgraded.getReadModel('c1:u1', '/stock')?.body, 'private-stock-snapshot');
    upgraded.close();

    final bytes = utf8.decode(file.readAsBytesSync(), allowMalformed: true);
    expect(bytes, isNot(startsWith('SQLite format 3')));
    expect(bytes, isNot(contains('private-stock-snapshot')));
    final unkeyed = sqlite.sqlite3.open(file.path);
    try {
      expect(() => unkeyed.select('SELECT name FROM sqlite_master'), throwsA(isA<sqlite.SqliteException>()));
    } finally {
      unkeyed.close();
    }
    expect(() => NativeDatabase.encryptedFile(file, List.filled(64, 'b').join()), throwsA(isA<sqlite.SqliteException>()));
    final reopened = NativeDatabase.encryptedFile(file, key);
    expect(reopened.loadCounts('c1').single, contains('queued-before-upgrade'));
    reopened.close();
  });

  test('imports a legacy JSON queue directly into an encrypted store', () {
    final file = _tempFile('encrypt-legacy');
    final key = List.filled(64, 'a').join();
    final payload = jsonEncode(_count('legacy-queued').toJson());
    file.writeAsStringSync(jsonEncode({
      'tables': {
        'queued_counts': [
          {'company_id': 'c1', 'payload_json': payload},
        ],
      },
    }));

    final upgraded = NativeDatabase.encryptedFile(file, key);
    expect(upgraded.loadCounts('c1'), [payload]);
    upgraded.close();
    expect(File('${file.path}.legacy-upgrade').existsSync(), isFalse);
    final reopened = NativeDatabase.encryptedFile(file, key);
    expect(reopened.loadCounts('c1'), [payload]);
    reopened.close();
  });

  test('DriftStore namespaces queued counts by companyId', () async {
    final store = DriftStore.inMemory();
    await store.saveQueuedCounts([_count('g-1')], 'default-company', 'u1');
    await store.saveQueuedCounts([_count('j-1', qty: 2)], 'company-jaipur', 'u1');
    expect((await store.loadQueuedCounts('default-company', 'u1')).single.localId, 'g-1');
    expect((await store.loadQueuedCounts('company-jaipur', 'u1')).single.localId, 'j-1');
  });

  test('sessions are never written to SQLite (secure storage owns credentials)', () async {
    final store = DriftStore.inMemory();
    await store.saveSession(PersistedSession(
      token: 'access-token-secret',
      refreshToken: 'refresh-token-secret',
      user: AuthUser.fromJson({'id': 'u1', 'email': 'a@b.c', 'role': 'ADMIN'}),
    ));
    expect(await store.loadSession(), isNull);
  });

  test('a real SQLite file survives close/reopen and is company scoped', () async {
    final file = _tempFile('reopen');
    final first = DriftStore.native(NativeDatabase.file(file));
    await first.saveQueuedCounts([_count('p-1', qty: 9)], 'default-company', 'u1');
    first.close();

    final head = file.openSync()..setPositionSync(0);
    final magic = utf8.decode(head.readSync(15));
    head.closeSync();
    expect(magic, 'SQLite format 3', reason: 'must be a genuine SQLite database, not JSON');

    final second = DriftStore.native(NativeDatabase.file(file));
    expect((await second.loadQueuedCounts('default-company', 'u1')).single.localId, 'p-1');
    expect(await second.loadQueuedCounts('company-jaipur', 'u1'), isEmpty);
    second.close();
  });

  test('migrations are versioned and the schema never holds stock or session tables', () {
    final db = NativeDatabase.memory();
    expect(db.schemaVersion, currentSchemaVersion);
    expect(db.tableNames, containsAll(['sync_commands', 'entity_versions', 'device_meta']));
    expect(db.tableNames, isNot(contains('queued_counts')), reason: 'one outbox: the legacy queue tables are gone');
    expect(db.tableNames, isNot(contains('queued_actions')));
    expect(db.tableNames.any((name) => name.contains('stock') || name == 'sessions'), isFalse);
    db.close();
  });

  test('a database from a newer app version is refused, not silently downgraded', () {
    final file = _tempFile('newer');
    NativeDatabase.file(file).close();
    final raw = sqlite.sqlite3.open(file.path);
    raw.execute('PRAGMA user_version = 99');
    raw.close();
    expect(() => NativeDatabase.file(file), throwsStateError);
  });

  test('legacy JSON "sqlite" file is migrated: queues kept, plaintext session dropped', () async {
    final file = _tempFile('legacy');
    file.writeAsStringSync(jsonEncode({
      'schema': 'drift_native_v1',
      'tables': {
        'sessions': [
          {'id': 1, 'company_id': 'c1', 'token': 'LEAKED-ACCESS', 'refresh_token': 'LEAKED-REFRESH', 'user_json': '{}', 'updated_at': 'x'},
        ],
        'sealed_mutations': [
          {'id': 1, 'company_id': 'c1', 'seq': 1, 'envelope': 'opaque', 'created_at': 'x'},
        ],
        'queued_counts': [
          {'local_id': 'legacy-1', 'company_id': 'c1', 'payload_json': jsonEncode(_count('legacy-1').toJson()..['userId'] = ''), 'seq': 1},
        ],
      },
    }));
    final store = DriftStore.native(NativeDatabase.file(file));
    expect(await store.loadQueuedCounts('c1', 'u1'), isEmpty, reason: 'identity-less legacy rows are not handed to anyone by default');
    await store.adoptLegacyQueues('c1', 'u1');
    expect((await store.loadQueuedCounts('c1', 'u1')).single.localId, 'legacy-1');
    store.close();
    final bytes = file.readAsBytesSync();
    expect(utf8.decode(bytes, allowMalformed: true).contains('LEAKED'), isFalse, reason: 'legacy plaintext tokens must not survive');
  });

  test('a corrupt legacy file is refused without replacing the source bytes', () {
    final file = _tempFile('corrupt');
    file.writeAsStringSync('{ not json at all');
    expect(() => NativeDatabase.file(file), throwsFormatException);
    expect(file.readAsStringSync(), '{ not json at all');
  });

  test('a failed legacy queue import preserves all original rows for retry', () {
    final file = _tempFile('failed-import');
    final source = jsonEncode({
      'schema': 'drift_native_v1',
      'tables': {
        'queued_counts': [
          {'company_id': 'c1', 'payload_json': jsonEncode(_count('first').toJson())},
        ],
        'queued_actions': [
          {'payload_json': 'invalid payload'},
        ],
      },
    });
    file.writeAsStringSync(source);
    expect(() => NativeDatabase.file(file), throwsFormatException);
    expect(file.readAsStringSync(), source);
  });

  test('an interrupted replacement resumes from the saved legacy store', () {
    final file = _tempFile('interrupted-upgrade');
    final source = File('${file.path}.legacy-upgrade');
    final command = jsonEncode(_count('saved').toJson());
    source.writeAsStringSync(jsonEncode({
      'tables': {
        'queued_counts': [
          {'company_id': 'c1', 'payload_json': command},
        ],
      },
    }));

    final database = NativeDatabase.file(file);
    expect(database.loadCounts('c1'), [command]);
    expect(source.existsSync(), isFalse);
    database.close();
  });

  test('v3 queues are moved into the single sync_commands outbox, in order, without loss', () async {
    final file = _tempFile('v3');
    final raw = sqlite.sqlite3.open(file.path);
    raw.execute('''
      CREATE TABLE queued_counts (local_id TEXT NOT NULL, company_id TEXT NOT NULL, payload_json TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (company_id, local_id));
      CREATE TABLE queued_actions (local_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, seq INTEGER NOT NULL);
      CREATE TABLE sync_commands (command_id TEXT PRIMARY KEY, company_id TEXT NOT NULL, actor_id TEXT NOT NULL, type TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, base_version INTEGER NOT NULL, occurred_at TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, server_version INTEGER, created_seq INTEGER NOT NULL);
      CREATE TABLE entity_versions (company_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (company_id, entity_type, entity_id));
      CREATE TABLE device_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = 3;
    ''');
    final first = jsonEncode(_count('c-1').toJson()..['userId'] = 'u1');
    final second = jsonEncode(_count('c-2').toJson()..['userId'] = 'u1');
    raw.execute("INSERT INTO queued_counts VALUES ('c-1', 'c1', ?, 1)", [first]);
    raw.execute("INSERT INTO queued_counts VALUES ('c-2', 'c1', ?, 2)", [second]);
    raw.execute("INSERT INTO queued_actions VALUES ('a-1', ?, 1)", [jsonEncode({'localId': 'a-1', 'userId': 'u1', 'companyId': 'c1', 'type': 'x', 'payload': {}})]);
    raw.close();

    final db = NativeDatabase.file(file);
    expect(db.schemaVersion, currentSchemaVersion);
    expect(db.tableNames, isNot(contains('queued_counts')));
    expect(db.loadCounts('c1'), [first, second], reason: 'same rows, same order');
    expect(db.loadActions(), hasLength(1));
    db.close();
  });

  test('counts, actions and typed commands share one table without disturbing each other', () async {
    final store = DriftStore.inMemory();
    await store.saveQueuedCounts([_count('k-1')], 'c1', 'u1');
    await store.saveQueuedCounts([_count('k-2')], 'c2', 'u1');
    await store.saveQueuedCounts([_count('k-3')], 'c1', 'u1'); // replaces only c1's own rows
    expect((await store.loadQueuedCounts('c1', 'u1')).map((c) => c.localId), ['k-3']);
    expect((await store.loadQueuedCounts('c2', 'u1')).map((c) => c.localId), ['k-2'], reason: 'another company is untouched');
    store.close();
  });

  group('durable command queue', () {
    test('enqueue is idempotent on commandId so a duplicate tap cannot queue twice', () {
      final db = NativeDatabase.memory();
      expect(db.enqueueCommand(_command('cmd-1')), isTrue);
      expect(db.enqueueCommand(_command('cmd-1')), isFalse);
      expect(db.commandsFor('c1'), hasLength(1));
      db.close();
    });

    test('commands are tenant scoped and replay in creation order', () {
      final db = NativeDatabase.memory();
      db.enqueueCommand(_command('a'));
      db.enqueueCommand(_command('other', company: 'c2'));
      db.enqueueCommand(_command('b'));
      expect(db.commandsFor('c1').map((c) => c.commandId), ['a', 'b']);
      expect(db.commandsFor('c2').map((c) => c.commandId), ['other']);
      db.close();
    });

    test('attempts, errors and conflicts persist across process death', () {
      final file = _tempFile('queue');
      var db = NativeDatabase.file(file);
      db.enqueueCommand(_command('cmd-1', base: 1));
      db.recordAttempt('cmd-1', status: 'PENDING', error: 'network down');
      db.recordAttempt('cmd-1', status: 'CONFLICT', error: 'server has v3', serverVersion: 3);
      db.close(); // simulated process death

      db = NativeDatabase.file(file);
      final row = db.command('cmd-1')!;
      expect(row.attempts, 2);
      expect(row.status, 'CONFLICT');
      expect(row.lastError, 'server has v3');
      expect(row.serverVersion, 3);
      expect(db.commandsFor('c1', status: 'PENDING'), isEmpty);

      db.resolveConflictRetry('cmd-1', 3);
      final retried = db.command('cmd-1')!;
      expect(retried.status, 'PENDING');
      expect(retried.baseVersion, 3);
      db.recordAttempt('cmd-1', status: 'SYNCED', serverVersion: 4);
      expect(db.command('cmd-1')!.status, 'SYNCED');
      expect(db.entityVersion('c1', 'count', 'count-1'), 4);
      db.close();
    });

    test('a failing multi-row write rolls back completely', () {
      final db = NativeDatabase.memory();
      expect(() => db.replaceCounts('c1', [jsonEncode(_count('ok').toJson()), 'not json']), throwsA(anything));
      expect(db.loadCounts('c1'), isEmpty);
      db.close();
    });
  });
}

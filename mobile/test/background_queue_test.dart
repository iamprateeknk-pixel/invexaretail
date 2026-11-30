import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:invexaretail_mobile/models/models.dart';
import 'package:invexaretail_mobile/services/api_client.dart';
import 'package:invexaretail_mobile/services/background_queue.dart';
import 'package:invexaretail_mobile/services/local_store.dart';

const _user = AuthUser(
  id: 'alice',
  companyId: 'c1',
  name: 'Alice',
  email: 'alice@example.test',
  role: 'STORE_USER',
);

QueuedCount _count(String id, {String? permit = 'server-permit'}) =>
    QueuedCount(
      localId: id,
      requestId: 'request-$id',
      userId: 'alice',
      itemId: 'item-1',
      locationId: 'loc-1',
      physicalQuantity: 2,
      createdAt: '2026-10-07T00:00:00Z',
      offlineCountPermit: permit,
      stockRevision: List.filled(64, 'a').join(),
    );

Future<MemoryStore> _queue(List<QueuedCount> items) async {
  final store = MemoryStore();
  await store.saveSession(
    const PersistedSession(token: 'jwt', refreshToken: 'refresh', user: _user),
  );
  await store.saveQueuedCounts(items, 'c1', 'alice');
  return store;
}

void main() {
  test('the worker leaves the queue untouched while another replay owns it', () async {
    final store = await _queue([_count('one')]);
    final lease = (await store.acquireQueueReplayLease())!;
    addTearDown(lease.release);
    final api = InvexaApi(baseUrl: 'http://api.test', httpClient: MockClient((_) async {
      fail('A second replay must not contact the API');
    }));
    addTearDown(api.httpClient.close);
    expect(await replayBackgroundQueue(api, store), isFalse);
    expect((await store.loadQueuedCounts('c1', 'alice')).single.localId, 'one');
  });

  test(
    'background replay uses the original command ID and stops if the session is cleared',
    () async {
      final store = await _queue([_count('one'), _count('two')]);
      final sent = <String?>[];
      final api = InvexaApi(
        baseUrl: 'http://api.test',
        httpClient: MockClient((request) async {
          expect(request.url.path, '/api/v1/sync/commands');
          sent.add(request.headers['x-mutation-id']);
          expect(jsonDecode(request.body)['commandId'], 'request-one');
          await store.clearSession();
          return http.Response('{}', 200);
        }),
      );
      addTearDown(api.httpClient.close);

      expect(await replayBackgroundQueue(api, store), isTrue);
      expect(sent, ['request-one']);
      expect(
        (await store.loadQueuedCounts('c1', 'alice')).single.localId,
        'two',
      );
    },
  );

  test(
    'an expired session waits for foreground sign-in without consuming the refresh token',
    () async {
      final store = await _queue([_count('one')]);
      final calls = <String>[];
      final api = InvexaApi(
        baseUrl: 'http://api.test',
        httpClient: MockClient((request) async {
          calls.add(request.url.path);
          return http.Response('{"error":"expired"}', 401);
        }),
      );
      addTearDown(api.httpClient.close);

      expect(await replayBackgroundQueue(api, store), isTrue);
      expect(calls, ['/api/v1/sync/commands']);
      expect((await store.loadSession())?.refreshToken, 'refresh');
      expect((await store.loadQueuedCounts('c1', 'alice')).single.attempts, 0);
    },
  );

  test(
    'work without a permitted command waits for the foreground and preserves queue order',
    () async {
      final store = await _queue([_count('old', permit: null), _count('new')]);
      final api = InvexaApi(
        baseUrl: 'http://api.test',
        httpClient: MockClient((_) async {
          fail('The worker must stop at the first unsupported command');
        }),
      );
      addTearDown(api.httpClient.close);

      expect(await replayBackgroundQueue(api, store), isTrue);
      expect(await store.loadQueuedCounts('c1', 'alice'), hasLength(2));
    },
  );

  test('a temporary failure saves backoff and holds later work', () async {
    final store = await _queue([_count('one'), _count('two')]);
    var requests = 0;
    final api = InvexaApi(
      baseUrl: 'http://api.test',
      httpClient: MockClient((_) async {
        requests++;
        return http.Response(
          '{"error":"temporary"}',
          503,
          headers: {'retry-after': '60'},
        );
      }),
    );
    addTearDown(api.httpClient.close);

    expect(await replayBackgroundQueue(api, store), isFalse);
    expect(await replayBackgroundQueue(api, store), isFalse);
    expect(requests, 1);
    final saved = await store.loadQueuedCounts('c1', 'alice');
    expect(saved.first.attempts, 1);
    expect(
      DateTime.parse(
        saved.first.nextAttemptAt!,
      ).difference(DateTime.now()).inSeconds,
      greaterThan(50),
    );
    expect(saved.last.attempts, 0);
  });
}

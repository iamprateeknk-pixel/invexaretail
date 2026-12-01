import 'package:flutter/foundation.dart';
import 'package:workmanager/workmanager.dart';

import '../config/env.dart';
import '../config/platform_caps.dart';
import '../models/models.dart';
import 'api_client.dart';
import 'drift_store.dart';
import 'local_store.dart';
import 'operational_offline_command.dart';
import 'secure_store.dart';
import 'sync_resolution.dart';

const _task = 'invexa.offline-queue';
const _appleTask = 'com.invexaretail.offline-queue';

Future<void> initializeBackgroundQueue() async {
  try {
    final scheduler = Workmanager();
    await scheduler.initialize(backgroundQueueDispatcher);
    if (PlatformCaps.usesAppleQueueScheduler) return;
    await scheduler.registerPeriodicTask(
      '$_task.periodic',
      _task,
      existingWorkPolicy: ExistingPeriodicWorkPolicy.keep,
      frequency: const Duration(minutes: 15),
      constraints: Constraints(networkType: NetworkType.connected),
    );
  } catch (error) {
    debugPrint('Could not schedule offline sync: ${error.runtimeType}');
  }
}

Future<void> scheduleBackgroundQueue({Duration delay = const Duration(seconds: 30)}) async {
  try {
    if (PlatformCaps.usesAppleQueueScheduler) {
      await Workmanager().registerProcessingTask(
        _appleTask,
        _appleTask,
        initialDelay: delay,
        constraints: Constraints(networkType: NetworkType.connected),
      );
      return;
    }
    await Workmanager().registerOneOffTask(
      '$_task.pending',
      _task,
      existingWorkPolicy: ExistingWorkPolicy.keep,
      initialDelay: delay,
      constraints: Constraints(networkType: NetworkType.connected),
    );
  } catch (error) {
    debugPrint('Could not schedule offline sync: ${error.runtimeType}');
  }
}

@pragma('vm:entry-point')
void backgroundQueueDispatcher() {
  Workmanager().executeTask((task, _) async {
    if (task != _task && task != _appleTask) return true;
    final api = InvexaApi(timeout: const Duration(seconds: 8));
    DriftStore? database;
    try {
      final scope = localStorageScope(environmentFromDefines(), api.baseUrl);
      final vault = PlatformSessionVault(scope: scope, background: task == _appleTask);
      if (await vault.read() == null) return true;
      database = await DriftStore.open(scope: scope);
      final finished = await replayBackgroundQueue(
        api,
        SecureLocalStore(database, vault),
      );
      if (!finished && task == _appleTask) {
        await scheduleBackgroundQueue(delay: const Duration(minutes: 15));
      }
      return finished;
    } catch (error) {
      debugPrint('Offline background sync deferred: ${error.runtimeType}');
      return false;
    } finally {
      database?.close();
      api.httpClient.close();
    }
  });
}

/// Replays a bounded batch without refreshing tokens or falling back to older
/// endpoints. The server checks the permit, revision and stable command ID.
Future<bool> replayBackgroundQueue(InvexaApi api, LocalStore store) async {
  final lease = await store.acquireQueueReplayLease();
  if (lease == null) return false;
  try {
    return await _replayBackgroundQueue(api, store, lease);
  } finally {
    await lease.release();
  }
}

Future<bool> _replayBackgroundQueue(InvexaApi api, LocalStore store, QueueReplayLease lease) async {
  final session = await store.loadSession();
  if (session == null || session.token.isEmpty) return true;
  final company = session.user.companyId;
  final actor = session.user.id;
  if (company == null || company.isEmpty || actor.isEmpty) return true;
  api.token = session.token;
  api.refreshToken = null;
  final pending =
      <QueuedOperation>[
        ...await store.loadQueuedCounts(company, actor),
        ...await store.loadQueuedActions(company, actor),
      ].where((item) => item.status == 'pending').indexed.toList();
  pending.sort((a, b) {
    final first =
        DateTime.tryParse(a.$2.createdAt)?.microsecondsSinceEpoch ?? 0;
    final second =
        DateTime.tryParse(b.$2.createdAt)?.microsecondsSinceEpoch ?? 0;
    final order = first.compareTo(second);
    return order == 0 ? a.$1.compareTo(b.$1) : order;
  });

  for (final (_, item) in pending.take(5)) {
    final command = OperationalOfflineCommand.fromQueue(item);
    if (command == null ||
        item.userId != actor ||
        (item is QueuedAction && item.companyId != company)) {
      return true;
    }
    final now = DateTime.now();
    if (!isDueForAttempt(item.nextAttemptAt, now)) return false;
    if (!await lease.renew()) return false;
    final current = await store.loadSession();
    if (current?.token != session.token ||
        current?.user.id != actor ||
        current?.user.companyId != company) {
      return true;
    }
    try {
      await api.replayOfflineCommand(command);
      await store.removeQueuedOperation(
        item.localId,
        isCount: item is QueuedCount,
        companyId: company,
        userId: actor,
      );
    } on ApiException catch (error) {
      if (error.statusCode == 401 || error.statusCode == 404) return true;
      item.attempts += 1;
      item.lastError = error.message;
      item.lastErrorCode = error.code;
      final outcome = classifySyncFailure(
        isOffline: error.isOffline,
        statusCode: error.statusCode,
        code: error.code,
        attempts: item.attempts,
      );
      if (outcome == SyncOutcome.retry) {
        item.nextAttemptAt =
            DateTime.now()
                .add(
                  retryDelay(
                    attempts: item.attempts,
                    retryAfterSeconds: error.retryAfterSeconds,
                  ),
                )
                .toIso8601String();
      } else {
        item.status = outcome == SyncOutcome.conflict ? 'conflict' : 'rejected';
      }
      await store.updateQueuedOperation(item, company, actor);
      if (outcome == SyncOutcome.retry) return false;
    }
  }
  return pending.length <= 5;
}

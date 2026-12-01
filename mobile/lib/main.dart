import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'app.dart';
import 'config/env.dart';
import 'config/platform_caps.dart';
import 'config/theme.dart';
import 'services/api_client.dart';
import 'services/background_queue.dart';
import 'services/drift_store.dart';
import 'services/secure_store.dart';
import 'state/session_controller.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  SystemChrome.setSystemUIOverlayStyle(const SystemUiOverlayStyle(
    statusBarColor: Colors.transparent,
    statusBarIconBrightness: Brightness.dark,
    systemNavigationBarColor: invexaSurface,
    systemNavigationBarIconBrightness: Brightness.dark,
  ));

  late final String apiBase;
  try {
    apiBase = apiBaseFromEnvironment();
    workspaceFromEnvironment();
    controlPanelFromEnvironment();
  } on StateError catch (error) {
    runApp(MaterialApp(
      home: Scaffold(
        appBar: AppBar(title: const Text('Invexa Retail')),
        body: Center(child: Padding(
          padding: const EdgeInsets.all(24),
          child: Text('This build cannot connect. ${error.message}', textAlign: TextAlign.center),
        )),
      ),
    ));
    return;
  }

  late final SecureLocalStore store;
  try {
    store = await _openStore(apiBase);
  } catch (error) {
    // Report the failure category without paths, keys, or database contents.
    final details = error is PlatformException ? error.details : null;
    final status = details is int ? ' ($details)' : '';
    debugPrint('Offline store startup failed: ${error.runtimeType}$status');
    runApp(MaterialApp(
      home: Scaffold(
        appBar: AppBar(title: const Text('Invexa Retail')),
        body: const Center(child: Padding(
          padding: EdgeInsets.all(24),
          child: Text(
            'The offline store could not be opened. Restart the app to retry. '
            'If this continues, contact support before clearing app data.',
            textAlign: TextAlign.center,
          ),
        )),
      ),
    ));
    return;
  }
  final scheduledSync = PlatformCaps.hasScheduledQueueSync ? initializeBackgroundQueue() : null;
  final controller = SessionController(
    api: InvexaApi(baseUrl: apiBase),
    store: store,
    scheduleQueue: scheduledSync == null ? null : () async {
      await scheduledSync;
      await scheduleBackgroundQueue();
    },
  );
  runApp(InvexaRetailApp(controller: controller));
  await controller.restore();
}

Future<SecureLocalStore> _openStore(String apiBase) async {
  final scope = localStorageScope(environmentFromDefines(), apiBase);
  return SecureLocalStore(await DriftStore.open(scope: scope), PlatformSessionVault(scope: scope));
}

// Windows app: the web workspace and the Control Panel open inside the app, with the web app's
// own role rules, and never with someone else's session on a shared PC.
import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:invexaretail_mobile/config/env.dart';
import 'package:invexaretail_mobile/config/role_home.dart';
import 'package:invexaretail_mobile/config/web_surfaces.dart';
import 'package:invexaretail_mobile/models/models.dart';
import 'package:invexaretail_mobile/screens/control_panel_tab.dart';
import 'package:invexaretail_mobile/screens/desktop_web_screen.dart';
import 'dart:convert';
import 'package:invexaretail_mobile/screens/home_shell.dart';
import 'package:invexaretail_mobile/services/api_client.dart';
import 'package:invexaretail_mobile/services/local_store.dart';
import 'package:invexaretail_mobile/state/session_controller.dart';

SessionController _controllerFor(String role) => SessionController(
      api: InvexaApi(baseUrl: 'http://api.test', httpClient: MockClient((_) async => http.Response('nope', 500))),
      store: MemoryStore(),
    )
      ..restoring = false
      ..user = AuthUser(id: 'u1', name: 'User', email: 'u@retail.local', role: role)
      ..api.token = 'jwt';

void main() {
  tearDown(() => debugDefaultTargetPlatformOverride = null);

  for (final entry in {
    'DIRECTOR': 'Open company overview',
    'PURCHASER': 'Open purchasing',
    'WAREHOUSE_MANAGER': 'Open warehouse operations',
  }.entries) {
    testWidgets('${entry.key} home opens the dedicated workspace without starting operational sync', (tester) async {
      final requests = <Uri>[];
      final controller = SessionController(
        api: InvexaApi(baseUrl: 'http://api.test', httpClient: MockClient((request) async {
          requests.add(request.url);
          return http.Response('{}', 200);
        })),
        store: MemoryStore(),
      )
        ..user = AuthUser(id: 'workspace-user', name: 'Workspace user', email: 'workspace@retail.local', role: entry.key)
        ..api.token = 'jwt';
      addTearDown(controller.dispose);
      await controller.refreshAll();
      controller.resumeLive();
      await controller.flushQueue();
      await tester.pumpWidget(MaterialApp(home: HomeShell(controller: controller)));
      await tester.pumpAndSettle();
      expect(find.widgetWithText(FilledButton, entry.value), findsOneWidget);
      expect(find.byTooltip('Sign out'), findsOneWidget);
      expect(find.byType(NavigationBar), findsNothing);
      expect(requests, isEmpty);
    });
  }

  testWidgets('Windows item lookup keeps the label available after a printer error', (tester) async {
    const channel = MethodChannel('net.nfet.printing');
    final messenger = tester.binding.defaultBinaryMessenger;
    var printRequests = 0;
    messenger.setMockMethodCallHandler(channel, (call) async {
      expect(call.method, 'printPdf');
      printRequests++;
      throw PlatformException(code: 'printer-unavailable');
    });
    addTearDown(() => messenger.setMockMethodCallHandler(channel, null));

    final controller = _controllerFor('AUDITOR')
      ..items = [const CatalogItem(id: 'i1', code: 'RICE-1', name: 'Rice')];
    await tester.pumpWidget(MaterialApp(home: HomeShell(controller: controller)));
    await tester.tap(find.byKey(const ValueKey('quick-scan')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const ValueKey('keyboard-scan-field')), 'RICE-1');
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await tester.pumpAndSettle();

    final printButton = find.byKey(const ValueKey('print-label'));
    await tester.tap(printButton);
    await tester.pumpAndSettle();
    expect(find.text('Could not print the label. Check your printer and try again.'), findsOneWidget);
    expect(tester.widget<FilledButton>(printButton).onPressed, isNotNull);
    await tester.tap(printButton);
    await tester.pumpAndSettle();
    expect(printRequests, 2);
  }, variant: const TargetPlatformVariant({TargetPlatform.windows}));

  test('only ADMIN sees the Control Panel - the same rule as the web app\'s adminOnly sections', () {
    expect(canOpenControlPanel('ADMIN'), isTrue);
    for (final role in ['ADMIN_USER', 'BRANCH_MANAGER', 'STORE_USER', 'WAREHOUSE_PICKER', 'AUDITOR', '']) {
      expect(canOpenControlPanel(role), isFalse, reason: role);
    }
  });

  test('only https pages on the listed hosts load inside the app', () {
    final workspaceHosts = workspaceWebOrigins(Uri.parse(workspaceOrigin), InvexaEnvironment.production);
    final controlPanelHosts = {...workspaceHosts, Uri.parse(controlPanelOrigin).origin};
    expect(isTrustedWebUri(Uri.parse('https://invexaretail.com/#/stock'), workspaceHosts), isTrue);
    expect(isTrustedWebUri(Uri.parse('https://INVEXARETAIL.com/'), workspaceHosts), isTrue);
    expect(isTrustedWebUri(Uri.parse('http://invexaretail.com/'), workspaceHosts), isFalse, reason: 'plain http');
    expect(isTrustedWebUri(Uri.parse('https://invexaretail.com.evil.test/'), workspaceHosts), isFalse);
    expect(isTrustedWebUri(Uri.parse('https://invexaretail.com:444/'), workspaceHosts), isFalse);
    expect(isTrustedWebUri(Uri.parse('https://admin.invexaretail.com/'), workspaceHosts), isFalse,
        reason: 'the workspace view does not open the Control Panel');
    expect(isTrustedWebUri(Uri.parse('https://admin.invexaretail.com/'), controlPanelHosts), isTrue);
    expect(isTrustedWebUri(Uri.parse('https://invexaretail.com/#/control?code=x'), controlPanelHosts), isTrue,
        reason: 'the Control Panel hands the locked company off to the web app');
    expect(isTrustedWebUri(null, workspaceHosts), isFalse);
  });

  test('the embedded workspace opens signed in as the app user, and not at all without a sign-in code', () async {
    final workspace = Uri.parse(workspaceOrigin);
    final signedIn = await signedInWorkspaceUri(workspace, () async => 'one-time-code_123456789');
    expect(signedIn.toString(), 'https://invexaretail.com/#/handoff?code=one-time-code_123456789');

    expect(await signedInWorkspaceUri(workspace, () async => throw ApiException('offline')), isNull,
        reason: 'falling back to the plain workspace would reuse whatever session the PC last held');
    expect(await signedInWorkspaceUri(workspace, () async => '  '), isNull);
  });

  test('staging uses its own workspace and Control Panel origins', () async {
    const environment = InvexaEnvironment.staging;
    final workspace = resolveWorkspaceOrigin(fromDefine: 'https://workspace.example.test', environment: environment);
    final control = resolveControlPanelOrigin(fromDefine: 'https://control.example.test', environment: environment);
    final allowed = {...workspaceWebOrigins(workspace, environment), control!.origin};
    final signedIn = await signedInWorkspaceUri(workspace, () async => 'one-time-code');
    expect(signedIn.toString(), 'https://workspace.example.test/#/handoff?code=one-time-code');
    expect(isTrustedWebUri(signedIn, allowed), isTrue);
    expect(isTrustedWebUri(Uri.parse(workspaceOrigin), allowed), isFalse);
    expect(isTrustedWebUri(Uri.parse(controlPanelOrigin), allowed), isFalse);
    expect(resolveControlPanelOrigin(environment: environment), isNull);
    expect(() => resolveControlPanelOrigin(fromDefine: controlPanelOrigin, environment: environment), throwsStateError);
  });

  test('the clean-start script clears both web storages and cannot throw into the page', () {
    expect(clearWebStorageScript, contains('localStorage.clear()'));
    expect(clearWebStorageScript, contains('sessionStorage.clear()'));
    expect(clearWebStorageScript, startsWith('try'));
  });

  test('Windows menu: ADMIN lands on the workspace and also gets the Control Panel', () {
    final admin = desktopHomeForRole('ADMIN');
    final ids = admin.destinations.map((d) => d.id).toList();
    expect(ids.first, 'workspace');
    expect(ids.last, 'control');
    expect(admin.defaultDestination, 'workspace');
    for (final native in mobileHomeForRole('ADMIN').destinations) {
      expect(ids, contains(native.id), reason: 'the native ${native.id} screen stays in the menu');
    }
  });

  test('Windows menu: other roles keep their own landing screen, gain the workspace, never the Control Panel', () {
    for (final role in ['ADMIN_USER', 'BRANCH_MANAGER', 'STORE_USER', 'WAREHOUSE_PICKER', 'AUDITOR']) {
      final desktop = desktopHomeForRole(role);
      final ids = desktop.destinations.map((d) => d.id).toList();
      expect(desktop.defaultDestination, mobileHomeForRole(role).defaultDestination, reason: role);
      expect(ids, contains('workspace'), reason: role);
      expect(ids, isNot(contains('control')), reason: role);
    }
  });

  test('Windows preserves the published native navigation along with the workspace', () {
    final desktop = desktopHomeForRole('BRANCH_MANAGER', navigation: const ['dashboard', 'counts']);
    expect(desktop.destinations.map((destination) => destination.id), ['home', 'count', 'workspace']);
    expect(desktop.defaultDestination, 'home');
  });

  test('cookies are cleared once per signed-in person, so opening a second tab keeps the first signed in', () {
    DesktopWebView.resetForTest();
    expect(DesktopWebView.claimCookieReset('co-a|alice'), isTrue, reason: 'first view for Alice clears the previous person');
    expect(DesktopWebView.claimCookieReset('co-a|alice'), isFalse, reason: 'her second tab must not sign the first out');
    expect(DesktopWebView.claimCookieReset('co-a|bob'), isTrue, reason: 'a different person clears again');
    expect(DesktopWebView.claimCookieReset('co-a|alice'), isTrue);
    DesktopWebView.resetForTest();
  });

  Future<void> pumpShell(WidgetTester tester, String role) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = const Size(1280, 800);
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(home: HomeShell(controller: _controllerFor(role))));
    await tester.pump();
  }

  Finder railLabel(String text) => find.descendant(of: find.byType(NavigationRail), matching: find.text(text));

  testWidgets('Windows: ADMIN gets Workspace and Control panel in the side menu, opened on the workspace', (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.windows;
    await pumpShell(tester, 'ADMIN');
    expect(railLabel('Workspace'), findsOneWidget);
    expect(railLabel('Control panel'), findsOneWidget);
    expect(find.byType(DesktopWebView), findsOneWidget, reason: 'the workspace tab is the landing screen');
    expect(find.byKey(const ValueKey('open-workspace')), findsNothing, reason: 'no separate toolbar door on Windows');
    debugDefaultTargetPlatformOverride = null;
  });

  testWidgets('Windows: other roles get the Workspace tab but no Control panel, and land on their own screen', (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.windows;
    for (final role in ['ADMIN_USER', 'BRANCH_MANAGER', 'STORE_USER', 'WAREHOUSE_PICKER', 'AUDITOR']) {
      await pumpShell(tester, role);
      expect(railLabel('Workspace'), findsOneWidget, reason: role);
      expect(railLabel('Control panel'), findsNothing, reason: role);
      expect(find.byType(DesktopWebView), findsNothing, reason: '$role does not open on the web view');
    }
    debugDefaultTargetPlatformOverride = null;
  });

  testWidgets('phones are unchanged: workspace button in the toolbar, no web tabs, no Control Panel', (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    await pumpShell(tester, 'ADMIN');
    expect(find.byKey(const ValueKey('open-workspace')), findsOneWidget);
    expect(find.text('Control panel'), findsNothing);
    expect(find.byType(DesktopWebView), findsNothing);
    debugDefaultTargetPlatformOverride = null;
  });

  test('the linked Control Panel opens with a one-time code in the fragment, or plainly when there is none', () async {
    final linked = await controlPanelUri(() async => 'code_123');
    expect(linked.toString(), 'https://admin.invexaretail.com/#link=code_123');
    expect((await controlPanelUri(() async => throw ApiException('not linked', statusCode: 404))).toString(), controlPanelOrigin,
        reason: 'not linked: the panel asks for its own sign-in');
    expect((await controlPanelUri(() async => '')).toString(), controlPanelOrigin);
  });

    // The web view shows an indeterminate progress bar while loading, so pumpAndSettle never settles.
  Future<void> settle(WidgetTester tester) async {
    for (var i = 0; i < 10; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
  }

testWidgets('Control panel tab: link once with the platform account, then it opens signed in; unlink puts the sign-in back', (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.windows;
    var linked = false;
    final sent = <String>[];
    final controller = SessionController(
      api: InvexaApi(
        baseUrl: 'http://api.test',
        httpClient: MockClient((request) async {
          sent.add('${request.method} ${request.url.path}');
          if (request.url.path != '/api/v1/auth/control-link') return http.Response('{}', 404);
          if (request.method == 'GET') return http.Response(jsonEncode({'linked': linked}), 200);
          if (request.method == 'DELETE') {
            linked = false;
            return http.Response(jsonEncode({'removed': true}), 200);
          }
          final body = jsonDecode(request.body) as Map<String, dynamic>;
          if (body['password'] != 'right') return http.Response(jsonEncode({'error': 'That platform email or password is not right.'}), 400);
          linked = true;
          return http.Response(jsonEncode({'linked': true}), 201);
        }),
      ),
      store: MemoryStore(),
    )
      ..restoring = false
      ..user = const AuthUser(id: 'u1', name: 'Admin', email: 'a@retail.local', role: 'ADMIN')
      ..api.token = 'jwt';
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: ControlPanelTab(controller: controller, sessionKey: 'co|u1'))));
    await settle(tester);
    expect(find.byKey(const ValueKey('control-link')), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('control-link')));
    await settle(tester);
    await tester.enterText(find.byKey(const ValueKey('control-link-email')), 'ops@invexa.local');
    await tester.enterText(find.byKey(const ValueKey('control-link-password')), 'wrong');
    await tester.tap(find.byKey(const ValueKey('control-link-submit')));
    await settle(tester);
    expect(find.text('That platform email or password is not right.'), findsOneWidget);
    expect(find.byKey(const ValueKey('control-unlink')), findsNothing);

    await tester.enterText(find.byKey(const ValueKey('control-link-password')), 'right');
    await tester.tap(find.byKey(const ValueKey('control-link-submit')));
    await settle(tester);
    expect(find.byKey(const ValueKey('control-unlink')), findsOneWidget, reason: 'linked: the tab now opens signed in');

    await tester.tap(find.byKey(const ValueKey('control-unlink')));
    await settle(tester);
    await tester.tap(find.descendant(of: find.byType(AlertDialog), matching: find.text('Unlink')));
    await settle(tester);
    expect(find.byKey(const ValueKey('control-link')), findsOneWidget);
    expect(sent, containsAll(['GET /api/v1/auth/control-link', 'POST /api/v1/auth/control-link', 'DELETE /api/v1/auth/control-link']));
    debugDefaultTargetPlatformOverride = null;
  });
}

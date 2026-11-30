import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:invexaretail_mobile/app.dart';
import 'package:invexaretail_mobile/models/models.dart';
import 'package:invexaretail_mobile/screens/dashboard_screen.dart';
import 'package:invexaretail_mobile/screens/expiry_detail_screen.dart';
import 'package:invexaretail_mobile/screens/home_shell.dart';
import 'package:invexaretail_mobile/screens/login_screen.dart';
import 'package:invexaretail_mobile/screens/stock_screen.dart';
import 'package:invexaretail_mobile/screens/transfers_screen.dart';
import 'package:invexaretail_mobile/services/api_client.dart';
import 'package:invexaretail_mobile/services/local_store.dart';
import 'package:invexaretail_mobile/state/session_controller.dart';

SessionController _controller({AuthUser? user}) {
  final controller = SessionController(
    api: InvexaApi(
      baseUrl: 'http://api.test',
      httpClient: MockClient((request) async => http.Response('nope', 500)),
    ),
    store: MemoryStore(),
  )..restoring = false;
  if (user != null) {
    controller
      ..user = user
      ..api.token = 'jwt';
  }
  return controller;
}

void main() {
  testWidgets('the app bar shows saved unsynced work and opens its queue', (tester) async {
    final controller = _controller(
      user: const AuthUser(id: 'u1', name: 'User', email: 'user@retail.local', role: 'STORE_USER'),
    )..queuedCounts = [
        QueuedCount(
          localId: 'local-count', userId: 'u1', itemId: 'item-1', locationId: 'loc-1',
          physicalQuantity: 3, createdAt: '2026-11-30T00:00:00Z',
        ),
      ];
    await tester.pumpWidget(MaterialApp(home: HomeShell(controller: controller)));

    final button = find.byKey(const ValueKey('open-sync-center'));
    expect(find.descendant(of: button, matching: find.text('1')), findsOneWidget);
    expect(tester.widget<IconButton>(button).tooltip, 'Sync center · 1 unsynced');
    await tester.tap(button);
    await tester.pumpAndSettle();
    expect(find.text('Waiting to sync (1)'), findsOneWidget);

    controller.queuedCounts.single.status = 'conflict';
    controller.setNotice('Sync updated');
    await tester.pump();
    expect(find.text('Needs your decision (1)'), findsOneWidget);
    final syncNow = find.byWidgetPredicate((widget) => widget is IconButton && widget.tooltip == 'Sync now');
    expect(tester.widget<IconButton>(syncNow).onPressed, isNull);
  });

  testWidgets('login screen requires email and password', (tester) async {
    final controller = _controller();
    await tester.pumpWidget(MaterialApp(home: LoginScreen(controller: controller)));
    await tester.tap(find.text('Sign in'));
    await tester.pump();
    await tester.pump();
    expect(find.text('Enter your work email and password.'), findsOneWidget);
  });

  testWidgets('one-time code sign-in requires an email before sending', (tester) async {
    final controller = _controller();
    await tester.pumpWidget(MaterialApp(home: LoginScreen(controller: controller)));
    await tester.tap(find.text('One-time code'));
    await tester.pump();
    await tester.tap(find.text('Send code'));
    await tester.pump();
    expect(find.text('Enter your work email to receive a code.'), findsOneWidget);
  });

  testWidgets('dashboard shows server KPI labels, not Total Items', (tester) async {
    final controller = _controller(
      user: const AuthUser(id: 'u1', name: 'Admin User', email: 'admin@retail.local', role: 'ADMIN'),
    )
      ..dashboard = const DashboardSummary(
        pendingCounts: 2,
        transferRequests: 1,
        expiredTillDate: 1,
        nearExpiryThisMonth: 1,
        nearExpiryNextMonth: 0,
        countCompletionPercent: 50,
        transferSlaPercent: 0,
        stockAccuracyPercent: 100,
      );

    await tester.pumpWidget(MaterialApp(home: Scaffold(body: DashboardScreen(controller: controller))));
    expect(find.text('Pending counts'), findsOneWidget);
    expect(find.text('Transfer requests'), findsOneWidget);
    expect(find.text('Expired lots'), findsOneWidget);
    expect(find.text('Total Items'), findsNothing);
    expect(find.text('Hello, Admin User'), findsOneWidget);
  });

  testWidgets('tapping Expired lots opens the drill-down detail screen (audit: powerful clickable dashboard)', (tester) async {
    final controller = _controller(
      user: const AuthUser(id: 'u1', name: 'Admin User', email: 'admin@retail.local', role: 'ADMIN'),
    )
      ..dashboard = const DashboardSummary(
        pendingCounts: 0, transferRequests: 0, expiredTillDate: 1, nearExpiryThisMonth: 0,
        nearExpiryNextMonth: 0, countCompletionPercent: 100, transferSlaPercent: 100, stockAccuracyPercent: 100,
      );

    await tester.pumpWidget(MaterialApp(home: Scaffold(body: DashboardScreen(controller: controller))));
    await tester.ensureVisible(find.text('Expired lots'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Expired lots'));
    await tester.pumpAndSettle();
    expect(find.byType(ExpiryDetailScreen), findsOneWidget);
    expect(find.text('Expired lots'), findsWidgets, reason: 'the pushed screen titles itself the same way');
  });

  testWidgets('tapping Transfer requests opens the Transfers screen', (tester) async {
    final controller = _controller(
      user: const AuthUser(id: 'u1', name: 'Admin User', email: 'admin@retail.local', role: 'ADMIN'),
    )
      ..dashboard = const DashboardSummary(
        pendingCounts: 0, transferRequests: 3, expiredTillDate: 0, nearExpiryThisMonth: 0,
        nearExpiryNextMonth: 0, countCompletionPercent: 100, transferSlaPercent: 100, stockAccuracyPercent: 100,
      );

    await tester.pumpWidget(MaterialApp(home: Scaffold(body: DashboardScreen(controller: controller))));
    await tester.ensureVisible(find.text('Transfer requests'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Transfer requests'));
    await tester.pumpAndSettle();
    expect(find.byType(TransfersScreen), findsOneWidget);
  });

  testWidgets('pickers and store users see the same dashboard card format, with role-appropriate live activity', (tester) async {
    final pickerController = _controller(
      user: const AuthUser(id: 'p1', name: 'Picker', email: 'picker@retail.local', role: 'WAREHOUSE_PICKER'),
    )
      ..dashboard = const DashboardSummary(
        pendingCounts: 0, transferRequests: 0, expiredTillDate: 0, nearExpiryThisMonth: 0,
        nearExpiryNextMonth: 0, countCompletionPercent: 100, transferSlaPercent: 100, stockAccuracyPercent: 100,
      );
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: DashboardScreen(controller: pickerController))));
    expect(find.text('Pick tasks open'), findsOneWidget);
    // A picker is a blind-count worker too (audit: pickers are assigned warehouse stock counts) -
    // they see this tile alongside their pick/putaway ones, not instead of them.
    expect(find.text('Count batches open'), findsOneWidget);
    // Same card vocabulary either way - every role's dashboard renders the identical KPI grid.
    expect(find.text('Branch health'), findsOneWidget);
    expect(find.text('Pending counts'), findsOneWidget);

    final storeController = _controller(
      user: const AuthUser(id: 's1', name: 'Store', email: 'store@retail.local', role: 'STORE_USER'),
    )
      ..dashboard = const DashboardSummary(
        pendingCounts: 0, transferRequests: 0, expiredTillDate: 0, nearExpiryThisMonth: 0,
        nearExpiryNextMonth: 0, countCompletionPercent: 100, transferSlaPercent: 100, stockAccuracyPercent: 100,
      );
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: DashboardScreen(controller: storeController))));
    expect(find.text('Count batches open'), findsOneWidget);
    expect(find.text('Pick tasks open'), findsNothing);
    expect(find.text('Branch health'), findsOneWidget);
    expect(find.text('Pending counts'), findsOneWidget);
  });

  testWidgets('stock list joins item names and hides book qty for store users', (tester) async {
    final controller = _controller(
      user: const AuthUser(id: 'u2', name: 'Store User', email: 'store@retail.local', role: 'STORE_USER'),
    )
      ..items = [
        const CatalogItem(id: 'item-1001', code: 'SKU-1001', name: 'Rice 5kg', lots: [LotRecord(id: 'lot-1001', lotNo: 'LOT-01')]),
      ]
      ..locations = const [LocationRecord(id: 'loc-1', name: 'Main Store', type: 'store')]
      ..selectedLocationId = 'loc-1'
      ..stock = const [
        StockRow(itemId: 'item-1001', lotId: 'lot-1001', locationId: 'loc-1', physicalQuantity: 28),
      ];

    await tester.pumpWidget(MaterialApp(home: Scaffold(body: StockScreen(controller: controller))));
    expect(find.text('Rice 5kg'), findsOneWidget);
    expect(find.textContaining('1 lot'), findsOneWidget);
    expect(find.textContaining('Book'), findsNothing);

    await tester.tap(find.text('Rice 5kg'));
    await tester.pumpAndSettle();
    expect(find.textContaining('LOT-01'), findsOneWidget);
    expect(find.textContaining('Book'), findsNothing);
  });

  testWidgets('signed-out app starts on the login screen', (tester) async {
    final controller = _controller();
    await tester.pumpWidget(InvexaRetailApp(controller: controller));
    expect(find.text('Invexa Retail'), findsWidgets);
    expect(find.text('Sign in'), findsOneWidget);
  });

  testWidgets('warehouse pickers see pick/putaway/scan plus their own warehouse stock counts, but not transfers', (tester) async {
    final controller = _controller(
      user: const AuthUser(id: 'u3', name: 'Picker', email: 'picker@retail.local', role: 'WAREHOUSE_PICKER'),
    );
    await tester.pumpWidget(MaterialApp(home: HomeShell(controller: controller)));
    expect(find.text('Pick'), findsWidgets);
    expect(find.text('Putaway'), findsWidgets);
    expect(find.text('Scan'), findsWidgets);
    expect(find.text('Count'), findsWidgets, reason: 'pickers are assigned warehouse stock counts too (audit: mobile app gap)');
    expect(find.text('Transfers'), findsNothing);
  });

  testWidgets('store users see count and receive, not warehouse picking', (tester) async {
    final controller = _controller(
      user: const AuthUser(id: 'u4', name: 'Store', email: 'store@retail.local', role: 'STORE_USER'),
    );
    await tester.pumpWidget(MaterialApp(home: HomeShell(controller: controller)));
    expect(find.text('Count'), findsWidgets);
    expect(find.text('Receive'), findsWidgets);
    expect(find.text('Pick'), findsNothing);
  });
}

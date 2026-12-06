import 'package:flutter/material.dart';
import 'package:pdf/widgets.dart' as pw;
import 'package:printing/printing.dart';

import 'package:url_launcher/url_launcher.dart';

import '../config/env.dart';
import '../config/platform_caps.dart';
import '../config/role_home.dart';
import '../config/theme.dart';
import '../config/web_surfaces.dart';
import '../services/live_events.dart';
import '../services/label_pdf.dart';
import '../services/quick_lookup.dart';
import '../services/scan_action.dart';
import '../services/transfer_draft.dart';
import 'new_transfer_screen.dart';
import '../services/scan_feedback.dart';
import '../widgets/barcode_scan_sheet.dart';
import '../state/session_controller.dart';
import 'conflict_center_screen.dart';
import 'count_screen.dart';
import 'dashboard_screen.dart';
import 'pick_screen.dart';
import 'orders_screen.dart';
import 'putaway_screen.dart';
import 'receive_screen.dart';
import 'scan_screen.dart';
import 'stock_screen.dart';
import 'transfers_screen.dart';
import 'work_screen.dart';
import 'control_panel_tab.dart';
import 'desktop_web_screen.dart';
import 'workspace_screen.dart';

class HomeShell extends StatefulWidget {
  const HomeShell({super.key, required this.controller});

  final SessionController controller;

  @override
  State<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends State<HomeShell> {
  int _index = 0;
  String? _role;
  String? _navigationSignature;
  // Plan Area H WP2: tabs the person has opened stay alive (scroll position, half-typed forms, an
  // in-progress count) instead of being rebuilt from scratch on every switch. Unvisited tabs are not
  // built at all, so opening the app does not fire every screen's requests at once.
  final Set<int> _visited = {};

  @override
  Widget build(BuildContext context) {
    final controller = widget.controller;
    final role = controller.user?.role ?? '';
    if (controller.usesDedicatedWorkspace) {
      final (title, action) = switch (role) {
        'WAREHOUSE_MANAGER' => ('Warehouse operations', 'Open warehouse operations'),
        'PURCHASER' => ('Purchasing', 'Open purchasing'),
        _ => ('Company overview', 'Open company overview'),
      };
      return Scaffold(
        appBar: AppBar(
          title: Text(title),
          actions: [
            IconButton(
              tooltip: 'Sign out',
              onPressed: controller.logout,
              icon: const Icon(Icons.logout),
            ),
          ],
        ),
        body: Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: FilledButton.icon(
              onPressed: () => _openWorkspace(controller),
              icon: const Icon(Icons.open_in_browser_outlined),
              label: Text(action),
            ),
          ),
        ),
      );
    }
    final unsynced = controller.queuedCounts.length + controller.queuedActions.length;
    final needsReview = controller.attentionCount;
    final colors = Theme.of(context).colorScheme;
    final navigation = controller.mobileNavigation;
    final home = PlatformCaps.hasDesktopWebView
        ? desktopHomeForRole(role, navigation: navigation)
        : mobileHomeForRole(role, navigation: navigation);
    final navigationSignature = home.destinations.map((destination) => destination.id).join('|');
    if (_role != role || _navigationSignature != navigationSignature) {
      _role = role;
      _navigationSignature = navigationSignature;
      final defaultIndex = home.destinations.indexWhere((row) => row.id == home.defaultDestination);
      _index = defaultIndex < 0 ? 0 : defaultIndex;
      _visited.clear();
    }
    final safeIndex = _index.clamp(0, home.destinations.length - 1);
    _visited.add(safeIndex);
    final pages = [
      for (var i = 0; i < home.destinations.length; i += 1) _visited.contains(i) ? _pageFor(home.destinations[i].id, controller) : const SizedBox.shrink(),
    ];

    return Scaffold(
      appBar: AppBar(
        title: Text(home.destinations[safeIndex].id == 'home' ? home.title : home.destinations[safeIndex].label),
        actions: [
          _LiveStatusIcon(status: controller.liveStatus),
          if (unsynced > 0)
            IconButton(
              key: const ValueKey('open-sync-center'),
              tooltip: 'Sync center · $unsynced unsynced${needsReview > 0 ? ' · $needsReview for review' : ''}',
              onPressed: () => Navigator.of(context).push(
                MaterialPageRoute<void>(builder: (_) => ConflictCenterScreen(controller: controller)),
              ),
              icon: Badge.count(
                count: unsynced,
                backgroundColor: needsReview > 0 ? colors.error : colors.primary,
                textColor: needsReview > 0 ? colors.onError : colors.onPrimary,
                child: Icon(needsReview > 0 ? Icons.sync_problem_outlined : Icons.sync),
              ),
            ),
          // On Windows the workspace and Control Panel are side-menu tabs instead.
          if (!PlatformCaps.hasDesktopWebView)
            IconButton(
              key: const ValueKey('open-workspace'),
              tooltip: 'Full workspace',
              onPressed: () => _openWorkspace(controller),
              icon: const Icon(Icons.open_in_browser_outlined),
            ),
          IconButton(
            tooltip: 'Sign out',
            onPressed: controller.logout,
            icon: const Icon(Icons.logout),
          ),
        ],
      ),
      body: LayoutBuilder(builder: (context, constraints) {
        final content = Column(
        children: [
          if (controller.snapshotFetchedAt != null || controller.offlineReadsUnavailable)
            Semantics(
              liveRegion: true,
              child: Container(
                key: const ValueKey('offline-snapshot-banner'),
                width: double.infinity,
                color: Colors.amber.shade100,
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
                child: Text(
                  controller.snapshotFetchedAt == null
                      ? 'Offline. Connect to load data unavailable under your mobile settings.'
                      : 'Offline. Showing data saved ${snapshotAge(controller.snapshotFetchedAt!)}.'
                        '${controller.offlineReadsUnavailable ? ' Some data needs a connection.' : ''}',
                  style: const TextStyle(fontSize: 12),
                ),
              ),
            ),
          Expanded(child: IndexedStack(index: safeIndex, children: pages)),
        ],
      );
        // Windows always gets the side menu (it carries more destinations than a bottom bar holds).
        if (constraints.maxWidth < wideLayoutBreakpoint && !PlatformCaps.hasDesktopWebView) return content;
        final extended = constraints.maxWidth >= 1200;
        // Wide window (Windows, iPad, tablet landscape): destinations move to a side rail so
        // every screen keeps its full height and the main action is one click away.
        return Row(children: [
          NavigationRail(
            selectedIndex: safeIndex,
            onDestinationSelected: (value) => setState(() => _index = value),
            extended: extended,
            labelType: extended ? NavigationRailLabelType.none : NavigationRailLabelType.all,
            destinations: [
              for (final dest in home.destinations)
                NavigationRailDestination(
                  icon: Icon(dest.icon),
                  selectedIcon: Icon(dest.icon, color: invexaEmerald),
                  label: Text(dest.label),
                ),
            ],
          ),
          const VerticalDivider(width: 1),
          Expanded(child: content),
        ]);
      }),
      floatingActionButton: FloatingActionButton.extended(
        key: const ValueKey('quick-scan'),
        tooltip: 'Scan an item, barcode or lot',
        onPressed: () => _quickScan(controller, home),
        icon: const Icon(Icons.qr_code_scanner),
        label: const Text('Scan'),
      ),
      bottomNavigationBar: MediaQuery.sizeOf(context).width >= wideLayoutBreakpoint || PlatformCaps.hasDesktopWebView
          ? null
          : NavigationBar(
        selectedIndex: safeIndex,
        onDestinationSelected: (value) => setState(() => _index = value),
        destinations: [
          for (final dest in home.destinations)
            NavigationDestination(
              icon: Icon(dest.icon),
              selectedIcon: Icon(dest.icon, color: invexaEmerald),
              label: dest.label,
            ),
        ],
      ),
    );
  }

  /// The full web workspace: embedded (and signed in via a one-time code) where a web view
  /// exists; otherwise the default browser, without the code, so it never lands in browser history.
  Future<void> _openWorkspace(SessionController controller) async {
    if (PlatformCaps.hasDesktopWebView) {
      await Navigator.of(context).push(
        MaterialPageRoute<void>(builder: (_) => Scaffold(
          appBar: AppBar(title: const Text('Workspace')),
          body: _pageFor('workspace', controller),
        )),
      );
      return;
    }
    if (PlatformCaps.hasEmbeddedWebView) {
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => WorkspaceScreen(fetchHandoffCode: controller.api.webHandoffCode),
        ),
      );
      return;
    }
    final workspace = workspaceFromEnvironment();
    final opened = await launchUrl(workspace, mode: LaunchMode.externalApplication);
    if (!opened && mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text('Could not open the browser. Visit ${workspace.host} to use the full workspace.')),
      );
    }
  }

  Future<void> _quickScan(SessionController controller, MobileRoleHome home) async {
    final code = await showBarcodeScanner(context, title: 'Scan item or lot');
    if (code == null || !mounted) return;
    final locationId = controller.selectedLocationId ?? '';
    final result = quickLookup(controller.items, controller.stock, locationId, code);
    if (result == null) {
      await ScanFeedback.rejected();
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text('No item or lot matches "$code".')));
      return;
    }
    final countIndex = home.destinations.indexWhere((dest) => dest.id == 'count');
    final workIndex = home.destinations.indexWhere((dest) => dest.id == 'work');
    final tabIndex = countIndex >= 0 ? countIndex : workIndex;
    final canCount = tabIndex >= 0 &&
        resolveCountTarget(assignments: controller.assignments, allowAdHoc: controller.allowAdHocCount, itemId: result.item.id) != null;
    await showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      builder: (sheetContext) => _QuickLookupSheet(
        result: result,
        onTransfer: roleCanCreateTransfer(controller.user?.role ?? '')
            ? () {
                Navigator.of(sheetContext).pop();
                Navigator.of(context).push(
                  MaterialPageRoute<bool>(
                    builder: (_) => NewTransferScreen(controller: controller, item: result.item, initialLotId: result.lot?.id),
                  ),
                );
              }
            : null,
        onCount: canCount
            ? () {
                Navigator.of(sheetContext).pop();
                controller.pendingCountItemId = result.item.id;
                controller.pendingCountLotNo = result.lot?.lotNo;
                setState(() => _index = tabIndex);
              }
            : null,
      ),
    );
  }

  Widget _pageFor(String id, SessionController controller) {
    final sessionKey = '${controller.companyId}|${controller.user?.id ?? ''}';
    switch (id) {
      case 'workspace':
        final workspace = workspaceFromEnvironment();
        return DesktopWebView(
          key: ValueKey('workspace-$sessionKey'),
          sessionKey: sessionKey,
          trustedOrigins: workspaceWebOrigins(workspace, environmentFromDefines()),
          resolveTarget: () => signedInWorkspaceUri(workspace, controller.api.webHandoffCode),
          unavailableMessage: 'Could not sign you in to the workspace. Check the connection and retry.',
        );
      case 'control':
        return ControlPanelTab(key: ValueKey('control-$sessionKey'), controller: controller, sessionKey: sessionKey);
      case 'work':
        return WorkScreen(
          controller: controller,
          tabs: _workTabs(controller),
        );
      case 'stock':
        return StockScreen(controller: controller);
      case 'count':
        return CountScreen(controller: controller);
      case 'transfers':
        return TransfersScreen(controller: controller);
      case 'receive':
        return ReceiveScreen(controller: controller);
      case 'pick':
        return PickScreen(controller: controller);
      case 'putaway':
        return PutawayScreen(controller: controller);
      case 'scan':
        return ScanScreen(controller: controller);
      case 'orders':
        return OrdersScreen(controller: controller);
      default:
        return DashboardScreen(controller: controller);
    }
  }

  List<String> _workTabs(SessionController controller) {
    final role = controller.user?.role ?? '';
    final navigation = controller.mobileNavigation;
    if (navigation == null) {
      return role == 'WAREHOUSE_PICKER' ? const ['pick', 'putaway'] : const ['count', 'receive'];
    }
    if (role == 'WAREHOUSE_PICKER') {
      return [
        if (navigation.contains('picks')) 'pick',
        if (navigation.contains('putaway')) 'putaway',
      ];
    }
    if (role == 'STORE_USER') {
      return [
        if (navigation.contains('counts')) 'count',
        if (navigation.contains('receiving')) 'receive',
      ];
    }
    return const ['count', 'receive'];
  }
}

class _LiveStatusIcon extends StatelessWidget {
  const _LiveStatusIcon({required this.status});

  final LiveStatus status;

  @override
  Widget build(BuildContext context) {
    final (IconData icon, Color color, String label) = switch (status) {
      LiveStatus.live => (Icons.bolt, invexaEmerald, 'Live - changes appear automatically'),
      LiveStatus.connecting || LiveStatus.reconnecting => (Icons.sync, Colors.amber.shade800, 'Reconnecting to live updates'),
      LiveStatus.stale => (Icons.sync_problem, Colors.amber.shade800, 'Live updates went quiet - reconnecting'),
      LiveStatus.offline => (Icons.cloud_off, invexaMuted, 'Offline - showing the last synced data'),
      LiveStatus.unauthorized => (Icons.lock_outline, invexaRose, 'Session expired - sign in again'),
    };
    return Tooltip(
      message: label,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 8),
        child: Icon(icon, size: 20, color: color),
      ),
    );
  }
}

class _QuickLookupSheet extends StatefulWidget {
  const _QuickLookupSheet({required this.result, this.onCount, this.onTransfer});

  final QuickLookupResult result;
  final VoidCallback? onCount;
  final VoidCallback? onTransfer;

  @override
  State<_QuickLookupSheet> createState() => _QuickLookupSheetState();
}

class _QuickLookupSheetState extends State<_QuickLookupSheet> {
  int _copies = 1;
  bool _printing = false;
  bool _printFailed = false;

  Future<void> _print() async {
    if (_printing) return;
    setState(() {
      _printing = true;
      _printFailed = false;
    });
    final result = widget.result;
    final copies = _copies;
    // The built-in PDF font cannot draw Hindi and other scripts, so for such names fetch
    // Noto Sans (Latin + Devanagari) once; offline, fall back to the default font.
    pw.ThemeData? theme;
    if (needsUnicodeFont('${result.item.name}${result.item.code}${result.lot?.lotNo ?? ''}')) {
      try {
        theme = pw.ThemeData.withFont(
          base: await PdfGoogleFonts.notoSansRegular(),
          bold: await PdfGoogleFonts.notoSansBold(),
          fontFallback: [await PdfGoogleFonts.notoSansDevanagariRegular()],
        );
      } catch (_) {
        theme = null;
      }
    }
    if (!mounted) return;
    try {
      await Printing.layoutPdf(
        name: 'Label ${result.item.code}',
        format: labelPageFormat,
        onLayout: (_) => buildLabelPdf(result, copies: copies, theme: theme),
      );
    } catch (_) {
      if (mounted) setState(() => _printFailed = true);
    } finally {
      if (mounted) setState(() => _printing = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final result = widget.result;
    final item = result.item;
    final unit = item.unit ?? 'units';
    return SafeArea(
      child: Padding(
        padding: const EdgeInsets.fromLTRB(20, 4, 20, 20),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(item.name, style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 4),
            Text(result.lot == null ? item.code : '${item.code} · Lot ${result.lot!.lotNo}', style: const TextStyle(color: invexaMuted)),
            const SizedBox(height: 16),
            Text('${result.onHand % 1 == 0 ? result.onHand.toInt() : result.onHand} $unit', style: Theme.of(context).textTheme.headlineMedium),
            const Text('on hand at this location', style: TextStyle(color: invexaMuted)),
            if (result.lot?.expiryDate != null) ...[
              const SizedBox(height: 12),
              Text('Expires ${result.lot!.expiryDate}'),
            ],
            const SizedBox(height: 16),
            Row(
              children: [
                IconButton(
                  tooltip: 'Fewer labels',
                  onPressed: !_printing && _copies > 1 ? () => setState(() => _copies--) : null,
                  icon: const Icon(Icons.remove_circle_outline),
                ),
                Text('$_copies', style: Theme.of(context).textTheme.titleMedium),
                IconButton(
                  tooltip: 'More labels',
                  onPressed: !_printing && _copies < 99 ? () => setState(() => _copies++) : null,
                  icon: const Icon(Icons.add_circle_outline),
                ),
                const Spacer(),
                if (widget.onTransfer != null) ...[
                  OutlinedButton.icon(
                    key: const ValueKey('transfer-this-item'),
                    onPressed: widget.onTransfer,
                    icon: const Icon(Icons.local_shipping_outlined),
                    label: const Text('Transfer'),
                  ),
                  const SizedBox(width: 8),
                ],
                if (widget.onCount != null) ...[
                  OutlinedButton.icon(
                    key: const ValueKey('count-this-item'),
                    onPressed: widget.onCount,
                    icon: const Icon(Icons.fact_check_outlined),
                    label: const Text('Count'),
                  ),
                  const SizedBox(width: 8),
                ],
                FilledButton.icon(
                  key: const ValueKey('print-label'),
                  onPressed: _printing ? null : _print,
                  icon: const Icon(Icons.print_outlined),
                  label: Text(_printing ? 'Opening…' : 'Print label'),
                ),
              ],
            ),
            if (_printFailed)
              Semantics(
                liveRegion: true,
                child: const Text('Could not print the label. Check your printer and try again.'),
              ),
          ],
        ),
      ),
    );
  }
}

/// "5 min ago", "2 h ago", "3 d ago" - how old the snapshot on screen is.
String snapshotAge(DateTime fetchedAt, {DateTime? now}) {
  final age = (now ?? DateTime.now().toUtc()).difference(fetchedAt.toUtc());
  if (age.inMinutes < 1) return 'just now';
  if (age.inMinutes < 60) return '${age.inMinutes} min ago';
  if (age.inHours < 48) return '${age.inHours} h ago';
  return '${age.inDays} d ago';
}

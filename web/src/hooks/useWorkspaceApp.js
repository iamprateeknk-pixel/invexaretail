import { useEffect, useMemo, useRef } from 'react';
import { canAccessSection, getRoleHome } from '../lib/permissions';
import { hasDedicatedWorkspace, normalizeCounts, usesSharedWorkspaceData } from '../lib/workspace';
import { workspaceSessionIdentity } from '../lib/session';
import { useWorkspaceAuth } from './useWorkspaceAuth';
import { useBlindCountWork } from './useBlindCountWork';
import { useWorkspaceCounts } from './useWorkspaceCounts';
import { useWorkspaceTransfers } from './useWorkspaceTransfers';
import { useWorkspaceAdmin } from './useWorkspaceAdmin';
import { useWorkspaceCatalog } from './useWorkspaceCatalog';
import { useWorkspaceImports } from './useWorkspaceImports';
import { useWorkspaceExpiry } from './useWorkspaceExpiry';
import { useWorkspaceStock } from './useWorkspaceStock';
import { useWorkspaceProcurement } from './useWorkspaceProcurement';
import { useWorkspaceOperations } from './useWorkspaceOperations';
import { useWorkspaceReports } from './useWorkspaceReports';
import { useWorkspacePutaway } from './useWorkspacePutaway';
import { useWorkspacePickWaves } from './useWorkspacePickWaves';
import { useWorkspaceQc } from './useWorkspaceQc';
import { useWorkspaceConnectors } from './useWorkspaceConnectors';
import { useWorkspaceSaas } from './useWorkspaceSaas';
import { useWorkspaceOrders } from './useWorkspaceOrders';
import { useWorkspaceTolerance } from './useWorkspaceTolerance';
import { useWorkspaceApprovals } from './useWorkspaceApprovals';
import { useWorkspaceEvidence } from './useWorkspaceEvidence';
import { countsBlind, isCountManager } from '../lib/count-review';
import { useWorkspaceIntegrations } from './useWorkspaceIntegrations';
import { useWorkspaceCore } from './useWorkspaceCore';
import { useWorkspaceHydration } from './useWorkspaceHydration';
import { useWorkspaceDerived } from './useWorkspaceDerived';
import { sectionHash } from './useSectionRoute';

export function useWorkspaceApp() {
  const core = useWorkspaceCore();
  const {
    addNotification,
    loadAppData,
    loadAppDataRef,
    resetWorkspaceRef,
    setLoading,
    showToast,
  } = core;

  const automaticHome = useRef(null);
  const landingIdentity = useRef(null);
  const auth = useWorkspaceAuth({
    loadAppData,
    onLogout: () => {
      if (automaticHome.current === window.location.hash) core.setActiveSection(null);
      automaticHome.current = null;
      landingIdentity.current = null;
      resetWorkspaceRef.current();
    },
    setLoading,
    addNotification,
  });
  const { session, authToken: sessionToken, role } = auth;
  const dedicatedWorkspace = hasDedicatedWorkspace(role);
  const authToken = dedicatedWorkspace ? '' : sessionToken;

  const countDomain = useWorkspaceCounts({
    authToken,
    userId: session?.user?.id,
    role,
    locationId: core.locationId,
    items: core.items,
    locations: core.locations,
    activeSection: core.activeSection,
    setSubmitLoading: core.setSubmitLoading,
    setModalOpen: core.setModalOpen,
    setModuleWarning: core.setModuleWarning,
    showToast,
    addNotification,
    loadAppData,
  });

  const transferDomain = useWorkspaceTransfers({
    authToken,
    role,
    locationId: core.locationId,
    items: core.items,
    locations: core.locations,
    setSubmitLoading: core.setSubmitLoading,
    setModalOpen: core.setModalOpen,
    showToast,
    addNotification,
    loadAppData,
  });

  const admin = useWorkspaceAdmin({
    authToken,
    locations: core.locations,
    setLocations: core.setLocations,
    setWorkspaceProfile: core.setWorkspaceProfile,
    showToast,
  });

  const {
    counts,
    setCounts,
    assignments,
    setAssignments,
    storeUsers,
    setStoreUsers,
    setCycleCountStoreUserId,
    setCountForm,
    countStatusFilter,
  } = countDomain;
  const {
    transfers,
    setTransfers,
    setPickerTasks,
    setTransferForm,
  } = transferDomain;

  const catalog = useWorkspaceCatalog({
    authToken,
    role,
    activeSection: core.activeSection,
    locationId: core.locationId,
    locations: core.locations,
    globalSearch: core.globalSearch,
    setGlobalSearch: core.setGlobalSearch,
    setLocationId: core.setLocationId,
    selectedItem: core.selectedItem,
    modalOpen: core.modalOpen,
    reorderRules: core.reorderRules,
    setReorderRules: core.setReorderRules,
    setLoading,
    setSubmitLoading: core.setSubmitLoading,
    setModuleWarning: core.setModuleWarning,
    showToast,
  });

  const importDomain = useWorkspaceImports({
    authToken,
    role,
    activeSection: core.activeSection,
    locationId: core.locationId,
    items: core.items,
    setItems: core.setItems,
    setStockRows: core.setStockRows,
    loadAppData,
    setSubmitLoading: core.setSubmitLoading,
    setModalOpen: core.setModalOpen,
    setModuleWarning: core.setModuleWarning,
    showToast,
    addNotification,
  });

  const stock = useWorkspaceStock({
    authToken,
    role,
    locationId: core.locationId,
    locations: core.locations,
    items: core.items,
    stockRows: core.stockRows,
    setCountForm,
    setSelectedItem: core.setSelectedItem,
    setModalOpen: core.setModalOpen,
    setSubmitLoading: core.setSubmitLoading,
    showToast,
    loadAppData,
  });

  const procurement = useWorkspaceProcurement({
    authToken: role === 'PURCHASER' ? sessionToken : authToken,
    role,
    activeSection: core.activeSection,
    setSubmitLoading: core.setSubmitLoading,
    setModalOpen: core.setModalOpen,
    showToast,
  });
  const { setPurchaseOrderForm } = procurement;

  const expiry = useWorkspaceExpiry({
    authToken,
    identity: workspaceSessionIdentity(session),
    locationId: core.locationId,
    items: core.items,
    locations: core.locations,
    setTransfers,
    setPurchaseOrderForm,
    navigateTo: core.navigateTo,
    setSubmitLoading: core.setSubmitLoading,
    showToast,
  });

  const operations = useWorkspaceOperations({
    authToken,
    activeSection: core.activeSection,
    locationId: core.locationId,
    items: core.items,
    workspaceProfile: core.workspaceProfile,
    setSubmitLoading: core.setSubmitLoading,
    setModuleWarning: core.setModuleWarning,
    showToast,
  });
  const { assetCheckouts, jobs, exceptionSummary } = operations;

  const reports = useWorkspaceReports({
    authToken,
    role,
    activeSection: core.activeSection,
    locationId: core.locationId,
    locations: core.locations,
    setSubmitLoading: core.setSubmitLoading,
    setModuleWarning: core.setModuleWarning,
    showToast,
    addNotification,
  });
  const { reportType } = reports;

  const putaway = useWorkspacePutaway({
    authToken,
    activeSection: core.activeSection,
    locationId: core.locationId,
    setSubmitLoading: core.setSubmitLoading,
    setModuleWarning: core.setModuleWarning,
    showToast,
  });

  const pickWaves = useWorkspacePickWaves({
    authToken,
    activeSection: core.activeSection,
    locationId: core.locationId,
    setSubmitLoading: core.setSubmitLoading,
    showToast,
  });

  const qc = useWorkspaceQc({
    authToken,
    activeSection: core.activeSection,
    setSubmitLoading: core.setSubmitLoading,
    setModuleWarning: core.setModuleWarning,
    showToast,
  });

  const connectors = useWorkspaceConnectors({
    authToken,
    activeSection: core.activeSection,
    setSubmitLoading: core.setSubmitLoading,
    setModuleWarning: core.setModuleWarning,
    showToast,
  });

  const saas = useWorkspaceSaas({
    authToken,
    role,
    activeSection: core.activeSection,
    setSubmitLoading: core.setSubmitLoading,
    setModuleWarning: core.setModuleWarning,
    showToast,
  });

  const orders = useWorkspaceOrders({
    authToken,
    activeSection: core.activeSection,
    locationId: core.locationId,
    setSubmitLoading: core.setSubmitLoading,
    showToast,
  });

  const tolerance = useWorkspaceTolerance({
    authToken,
    activeSection: core.activeSection,
    canManageCounts: isCountManager(role),
    setSubmitLoading: core.setSubmitLoading,
    showToast,
  });

  const approvals = useWorkspaceApprovals({
    authToken,
    activeSection: core.activeSection,
    canManageCounts: isCountManager(role),
    setSubmitLoading: core.setSubmitLoading,
    showToast,
  });

  const evidence = useWorkspaceEvidence({
    authToken,
    activeSection: core.activeSection,
    canManageCounts: isCountManager(role),
    setSubmitLoading: core.setSubmitLoading,
    showToast,
  });

  const integrations = useWorkspaceIntegrations({
    authToken,
    activeSection: core.activeSection,
    setSubmitLoading: core.setSubmitLoading,
    setModuleWarning: core.setModuleWarning,
    showToast,
  });

  const { markNotificationRead, liveStatus, campaignRevision, countWorkRevision, expiryRevision, liveRevision, landingProfile, sharedStatus, sharedError } = useWorkspaceHydration({
    activeSection: core.activeSection,
    authToken,
    profileToken: sessionToken,
    items: core.items,
    loadAppDataRef,
    locationId: core.locationId,
    locations: core.locations,
    resetWorkspaceRef,
    role,
    session,
    setApiError: core.setApiError,
    setAssignments,
    setAuditEvents: core.setAuditEvents,
    setCountForm,
    setCounts,
    setCycleCountStoreUserId,
    setDashboard: core.setDashboard,
    setItems: core.setItems,
    setLocationId: core.setLocationId,
    setLocations: core.setLocations,
    setModuleWarning: core.setModuleWarning,
    setNotifications: core.setNotifications,
    setPickerTasks,
    setReorderRules: core.setReorderRules,
    setReportSummary: core.setReportSummary,
    setRuntimeConfig: core.setRuntimeConfig,
    setStockRows: core.setStockRows,
    setStoreUsers,
    setTransferForm,
    setTransfers,
    setVarianceReport: core.setVarianceReport,
    setWorkspaceProfile: core.setWorkspaceProfile,
    showToast,
  });

  const identity = workspaceSessionIdentity(session);
  const usesBlindCountWork = core.activeSection === 'counts' && countsBlind(role);
  const countWork = useBlindCountWork({
    token: usesBlindCountWork ? authToken : '',
    identity,
    locationId: core.locations.some(({ id }) => id === core.locationId) ? core.locationId : '',
    revision: countWorkRevision,
  });
  const visibleAssignments = usesBlindCountWork ? countWork.data.assignments : assignments;
  const visibleCounts = useMemo(
    () => usesBlindCountWork ? normalizeCounts(countWork.data.counts, countWork.data.items, core.locations) : counts,
    [core.locations, countWork.data, counts, usesBlindCountWork],
  );

  const derived = useWorkspaceDerived({
    activeSection: core.activeSection,
    assignments: visibleAssignments,
    assetCheckouts,
    auditEvents: core.auditEvents,
    clock: core.clock,
    commandQuery: core.commandQuery,
    countStatusFilter,
    counts: visibleCounts,
    exceptionSummary,
    globalSearch: core.globalSearch,
    items: core.items,
    jobs,
    locationId: core.locationId,
    locations: core.locations,
    navigateTo: core.navigateTo,
    putawayTasks: putaway.putawayTasks,
    reorderRules: core.reorderRules,
    reportType,
    role,
    runtimeConfig: core.runtimeConfig,
    setCommandPaletteOpen: core.setCommandPaletteOpen,
    setCommandQuery: core.setCommandQuery,
    setModalOpen: core.setModalOpen,
    stock,
    stockRows: core.stockRows,
    storeUsers,
    transfers,
    varianceReport: core.varianceReport,
    workspaceProfile: core.workspaceProfile,
  });

  const { hiddenModules } = derived;
  const { setActiveSection } = core;
  const hasDeepLink = Boolean(window.location.hash.replace(/^#\/?/, ''));
  const home = landingProfile?.available || dedicatedWorkspace ? getRoleHome(role, { hiddenModules }) : 'dashboard';
  useEffect(() => {
    if (!identity || !role || !landingProfile || landingIdentity.current === identity) return;
    landingIdentity.current = identity;
    if (window.location.hash.replace(/^#\/?/, '') || home === 'dashboard') return;
    automaticHome.current = sectionHash(home);
    setActiveSection(home, { replace: true });
  }, [identity, role, landingProfile, home, setActiveSection]);

  const requestedSection = hasDeepLink ? core.activeSection : home;
  const pageNeedsShared = Boolean(authToken && usesSharedWorkspaceData(requestedSection, role)
    && canAccessSection(requestedSection, { role, hiddenModules }));
  // These commands can open directly from the command palette on a self-contained screen.
  const modalNeedsShared = Boolean(authToken && ['scanner', 'transfer', 'dailyImport'].includes(core.modalOpen));
  useEffect(() => {
    if (!landingProfile || sharedStatus !== 'idle' || (!pageNeedsShared && !modalNeedsShared)) return;
    loadAppDataRef.current(authToken, role).catch(() => {});
  }, [authToken, landingProfile, loadAppDataRef, modalNeedsShared, pageNeedsShared, role, sharedStatus]);
  const retrySharedData = () => loadAppDataRef.current(authToken, role).catch(() => {});

  return {
    ...auth,
    ...countDomain,
    assignments: visibleAssignments,
    blindCountWork: usesBlindCountWork ? countWork : null,
    submitBlindCount: () => countDomain.submitBlindCount(usesBlindCountWork ? countWork.retry : undefined),
    pickAssignment: (task) => countDomain.pickAssignment(task, usesBlindCountWork ? countWork.data.items : undefined),
    ...transferDomain,
    ...admin,
    ...catalog,
    ...importDomain,
    ...expiry,
    ...stock,
    ...procurement,
    ...operations,
    ...reports,
    ...putaway,
    ...pickWaves,
    ...orders,
    ...qc,
    ...connectors,
    ...saas,
    ...tolerance,
    ...approvals,
    ...evidence,
    ...integrations,
    ...derived,
    activeSection: core.activeSection,
    apiError: core.apiError,
    auditEvents: core.auditEvents,
    clock: core.clock,
    commandPaletteOpen: core.commandPaletteOpen,
    commandQuery: core.commandQuery,
    darkMode: core.darkMode,
    dashboard: core.dashboard,
    globalSearch: core.globalSearch,
    inventoryPage: core.inventoryPage,
    inventoryPageSize: core.inventoryPageSize,
    isMobile: core.isMobile,
    items: core.items,
    landingPending: Boolean(identity && !hasDeepLink && !landingProfile),
    loading: core.loading,
    sharedPagePending: pageNeedsShared && sharedStatus !== 'ready',
    sharedModalPending: modalNeedsShared && sharedStatus !== 'ready',
    sharedError,
    retrySharedData,
    locationId: core.locationId,
    locations: core.locations,
    markNotificationRead,
    liveStatus,
    campaignRevision,
    liveRevision,
    expiryRevision,
    mobileNavOpen: core.mobileNavOpen,
    modalOpen: core.modalOpen,
    moduleWarning: core.moduleWarning,
    navigateTo: core.navigateTo,
    notifications: core.notifications,
    reportSummary: core.reportSummary,
    runtimeConfig: core.runtimeConfig,
    selectedItem: core.selectedItem,
    setCommandPaletteOpen: core.setCommandPaletteOpen,
    setCommandQuery: core.setCommandQuery,
    setDarkMode: core.setDarkMode,
    setGlobalSearch: core.setGlobalSearch,
    setInventoryPage: core.setInventoryPage,
    setInventoryPageSize: core.setInventoryPageSize,
    setLocationId: core.setLocationId,
    setMobileNavOpen: core.setMobileNavOpen,
    setModalOpen: core.setModalOpen,
    setSelectedItem: core.setSelectedItem,
    setSidebarCompact: core.setSidebarCompact,
    showToast: core.showToast,
    sidebarCompact: core.sidebarCompact,
    stockRows: core.stockRows,
    submitLoading: core.submitLoading,
    varianceReport: core.varianceReport,
    workspaceProfile: core.workspaceProfile,
  };
}

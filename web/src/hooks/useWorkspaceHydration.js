import { API_BASE, apiRequest } from '../lib/api-client';
import { nextPollDelayMs } from '../lib/poll-policy';
import { fetchCatalogueVersion, loadCatalogueIfChanged } from '../lib/catalogue-version';
import { LIVE_STATUS, createLiveClient, invalidationsForTopics } from '../lib/live-events';
import { readPersistedSession, workspaceSessionIdentity } from '../lib/session';
import { canAccessSection, getRoleHome } from '../lib/permissions';
import { sectionFromHash } from './useSectionRoute';
import { mapPickerTasks } from '../lib/workspace-queues';
import {
  DEFAULT_WORKSPACE_PROFILE,
  hasDedicatedWorkspace,
  normalizeCounts,
  normalizeStockRows,
  normalizeTransfers,
  usesSharedWorkspaceData,
} from '../lib/workspace';
import { isCountManager, isCountWorker } from '../lib/count-review';
import { useEffect, useRef, useState } from 'react';

export function useWorkspaceHydration({
  activeSection,
  authToken,
  profileToken = authToken,
  items,
  loadAppDataRef,
  locationId,
  locations,
  resetWorkspaceRef,
  role,
  session,
  setApiError,
  setAssignments,
  setAuditEvents,
  setCountForm,
  setCounts,
  setCycleCountStoreUserId,
  setDashboard,
  setItems,
  setLocationId,
  setLocations,
  setModuleWarning,
  setNotifications,
  setPickerTasks,
  setReorderRules,
  setReportSummary,
  setRuntimeConfig,
  setStockRows,
  setStoreUsers,
  setTransferForm,
  setTransfers,
  setVarianceReport,
  setWorkspaceProfile,
  showToast,
}) {
  // Version of the catalogue we currently hold (see lib/catalogue-version.js); null = unknown.
  const itemsVersion = useRef(null);
  const [configurationRevision, setConfigurationRevision] = useState(0);
  const [landingProfile, setLandingProfile] = useState(null);
  const [sharedData, setSharedData] = useState(null);
  const activeLoad = useRef(null);
  const generation = useRef(0);
  const identity = workspaceSessionIdentity(session);
  const sharedStatus = sharedData?.identity === identity ? sharedData.status : 'idle';
  const sharedReady = sharedStatus === 'ready';

  useEffect(() => {
    if (!profileToken) return;
    const controller = new AbortController();
    const headers = { Authorization: `Bearer ${profileToken}` };
    const profileController = new AbortController();
    const profileTimeout = window.setTimeout(() => profileController.abort(), 8000);
    const finishProfile = (profile) => {
      if (controller.signal.aborted) return;
      if (profile) setWorkspaceProfile({
        ...DEFAULT_WORKSPACE_PROFILE,
        ...profile,
        pack: { ...DEFAULT_WORKSPACE_PROFILE.pack, ...profile.pack },
      });
      setLandingProfile({ token: profileToken, available: Boolean(profile) });
    };
    const profileOptions = { headers, signal: profileController.signal };
    apiRequest('/api/v1/workspace/bootstrap', profileOptions)
      .catch((error) => {
        // Keep the legacy profile available when rolling upgrades or runtime read failures prevent bootstrap.
        if (error.status === 404 || error.status >= 500) return null;
        throw error;
      })
      .then((bootstrap) => bootstrap?.profile ?? apiRequest('/api/v1/workspace/profile', profileOptions))
      .then(finishProfile, () => finishProfile(null))
      .finally(() => window.clearTimeout(profileTimeout));
    if (authToken) {
      apiRequest('/api/v1/runtime/config', { headers, signal: controller.signal })
        .then((response) => { if (!controller.signal.aborted) setRuntimeConfig(response?.runtime ?? null); })
        .catch(() => { if (!controller.signal.aborted) setRuntimeConfig(null); });
    }
    return () => {
      controller.abort();
      profileController.abort();
      window.clearTimeout(profileTimeout);
    };
  }, [authToken, profileToken, configurationRevision, setRuntimeConfig, setWorkspaceProfile]);

  function applyLocations(visibleLocations) {
    setLocations(visibleLocations);
    setLocationId((current) => visibleLocations.some(({ id }) => id === current)
      ? current
      : visibleLocations[0]?.id ?? 'loc-1');
  }

  async function hydrateWorkspace(token = authToken, currentRole = role, { startup = false } = {}) {
    if (!token || hasDedicatedWorkspace(currentRole)) return;
    const persisted = readPersistedSession();
    const owner = workspaceSessionIdentity(persisted);
    if (!owner || persisted.token !== token) return;
    const started = generation.current;
    const isCurrent = () => started === generation.current && owner === workspaceSessionIdentity(readPersistedSession());
    const headers = { Authorization: `Bearer ${token}` };
    if (startup) {
      const hash = window.location.hash;
      const startSection = hash.replace(/^#\/?/, '') ? sectionFromHash(hash) : getRoleHome(currentRole);
      if (!usesSharedWorkspaceData(startSection, currentRole) || !canAccessSection(startSection, { role: currentRole })) {
        const reply = await apiRequest('/api/v1/locations', { headers });
        if (isCurrent()) applyLocations(reply.locations ?? []);
        return;
      }
    }

    // A refresh after a mutation leaves the page in place and reads after that mutation, even if a prior read is in flight.
    const hadData = sharedReady && identity === owner;
    if (!hadData && activeLoad.current?.owner === owner) return activeLoad.current.promise;
    const load = { owner, promise: null };
    if (!hadData) setSharedData({ identity: owner, status: 'loading' });
    load.promise = readSharedWorkspace(headers, currentRole, isCurrent).then(() => {
      if (isCurrent()) setSharedData({ identity: owner, status: 'ready' });
    }).catch((error) => {
      if (isCurrent() && !hadData) setSharedData({ identity: owner, status: 'error', error: error.message });
      throw error;
    }).finally(() => {
      if (activeLoad.current === load) activeLoad.current = null;
    });
    activeLoad.current = load;
    return load.promise;
  }

  async function readSharedWorkspace(headers, currentRole, isCurrent) {
    const countManager = isCountManager(currentRole);
    // Only the catalogue waits for its version. Independent startup reads can use that same network round-trip.
    const catalogue = fetchCatalogueVersion(headers).then(async (version) => ({
      version,
      items: (await apiRequest('/api/v1/items', { headers })).items,
    }));
    const [
      locationsResponse, itemsResponse, countsResponse, transfersResponse, dashboardResponse,
      auditResponse, pickerResponse, assignmentsResponse, storeUsersResponse,
    ] = await Promise.all([
      apiRequest('/api/v1/locations', { headers }),
      catalogue,
      apiRequest('/api/v1/counts', { headers }),
      apiRequest('/api/v1/transfers/list', { headers }),
      apiRequest('/api/v1/dashboard', { headers }),
      ['ADMIN', 'AUDITOR'].includes(currentRole) ? apiRequest('/api/v1/audit', { headers }) : Promise.resolve({ events: [] }),
      ['ADMIN', 'WAREHOUSE_PICKER'].includes(currentRole) ? apiRequest('/api/v1/picker-tasks', { headers }) : Promise.resolve({ tasks: [] }),
      ['STORE_USER', 'WAREHOUSE_PICKER'].includes(currentRole)
        ? apiRequest('/api/v1/count-assignments/mine', { headers })
        : countManager
          ? apiRequest('/api/v1/count-assignments', { headers })
          : Promise.resolve({ assignments: [] }),
      countManager ? apiRequest('/api/v1/users', { headers }) : Promise.resolve({ users: [] }),
    ]);
    if (!isCurrent()) return;
    itemsVersion.current = itemsResponse.version;
    const visibleLocations = locationsResponse.locations ?? [];
    applyLocations(visibleLocations);
    setItems(itemsResponse.items);
    setCounts(normalizeCounts(countsResponse.counts, itemsResponse.items, visibleLocations));
    setTransfers(normalizeTransfers(transfersResponse.transfers, itemsResponse.items, visibleLocations));
    setDashboard(dashboardResponse.dashboard);
    setAuditEvents(auditResponse.events ?? []);
    setPickerTasks(mapPickerTasks(pickerResponse.tasks ?? [], itemsResponse.items));
    setAssignments(assignmentsResponse.assignments ?? []);
    const countWorkers = (storeUsersResponse.users ?? []).filter((user) => isCountWorker(user.role));
    setStoreUsers(countWorkers);
    const firstStoreUser = countWorkers[0];
    if (firstStoreUser) setCycleCountStoreUserId(firstStoreUser.id);
    const firstItem = itemsResponse.items[0];
    const firstLot = firstItem?.lots?.[0];
    if (firstItem && firstLot) {
      setTransferForm((current) => itemsResponse.items.some((item) => item.id === current.itemId
        && item.lots?.some((lot) => lot.id === current.lotId))
        ? current
        : { ...current, itemId: firstItem.id, lotId: firstLot.id });
    }
  }
  loadAppDataRef.current = hydrateWorkspace;
  resetWorkspaceRef.current = () => {
    generation.current += 1;
    activeLoad.current = null;
    itemsVersion.current = null;
    setSharedData(null);
    setCountForm({ itemId: '', lotNo: '', physicalQuantity: '' });
    setLocations([]);
    setItems([]);
    setStockRows([]);
    setAssignments([]);
    setStoreUsers([]);
    setReorderRules([]);
    setCounts([]);
    setTransfers([]);
    setDashboard(null);
    setReportSummary(null);
    setVarianceReport(null);
    setAuditEvents([]);
    setPickerTasks([]);
    setApiError('');
    setWorkspaceProfile(DEFAULT_WORKSPACE_PROFILE);
    setRuntimeConfig(null);
    setLandingProfile(null);
  };

  useEffect(() => {
    if (!authToken || !locationId || !sharedReady) return;

    const headers = { Authorization: `Bearer ${authToken}` };
    let cancelled = false;
    apiRequest(`/api/v1/stock/${locationId}`, { headers })
      .then((stockResponse) => { if (!cancelled) { setStockRows(normalizeStockRows(stockResponse.items ?? [], items)); setApiError(''); } })
      .catch((error) => { if (!cancelled) setApiError(error instanceof Error ? error.message : 'Unable to load stock data.'); });
    const optionalRequests = ['ADMIN', 'ADMIN_USER', 'BRANCH_MANAGER', 'AUDITOR'].includes(role)
      ? [apiRequest(`/api/v1/reports/${locationId}`, { headers }), apiRequest(`/api/v1/reports/variance/${locationId}`, { headers }), apiRequest(`/api/v1/reorder-rules?locationId=${encodeURIComponent(locationId)}`, { headers })]
      : [Promise.resolve({ report: null }), Promise.resolve({ report: null }), Promise.resolve({ rules: [] })];
    Promise.allSettled(optionalRequests).then((results) => {
      if (cancelled) return;
      if (results[0].status === 'fulfilled') setReportSummary(results[0].value.report ?? null);
      if (results[1].status === 'fulfilled') setVarianceReport(results[1].value.report ?? null);
      if (results[2].status === 'fulfilled') setReorderRules(results[2].value.rules ?? []);
      const failed = results.find((result) => result.status === 'rejected');
      setModuleWarning(failed?.status === 'rejected' ? (failed.reason instanceof Error ? failed.reason.message : 'Some optional data is unavailable.') : '');
    });
    return () => { cancelled = true; };
  }, [authToken, items, locationId, role, sharedReady, setApiError, setModuleWarning, setReorderRules, setReportSummary, setStockRows, setVarianceReport]);

  useEffect(() => {
    if (!authToken || activeSection !== 'alerts') return;
    const headers = { Authorization: `Bearer ${authToken}` };
    apiRequest('/api/v1/notification-inbox', { headers }).then((response) => setNotifications((current) => {
      const transient = current.filter((notice) => String(notice.id).startsWith('local-'));
      return [...(response.notifications ?? []).map((notice) => ({ ...notice, description: notice.body, timestamp: new Date(notice.createdAt), persisted: true })), ...transient];
    })).catch((error) => setModuleWarning(error instanceof Error ? error.message : 'Unable to load operations module.'));
  }, [activeSection, authToken, setModuleWarning, setNotifications]);

  // Blueprint v4 §11: the authenticated live stream is the primary sync
  // mechanism. Each event names what changed; only those slices are
  // refetched (never the full hydrate, which also resets form defaults).
  const [liveStatus, setLiveStatus] = useState(LIVE_STATUS.connecting);
  // Bumped on campaign.changed so the campaign panel (which owns its own data) refetches.
  const [campaignRevision, setCampaignRevision] = useState(0);
  const [countWorkRevision, setCountWorkRevision] = useState(0);
  const [expiryRevision, setExpiryRevision] = useState(0);
  // Bumped on every batch of live events so panels that own their data (import control center) refetch.
  const [liveRevision, setLiveRevision] = useState(0);
  const latest = useRef({});
  latest.current = { authToken, identity, items, locations, locationId, role, sharedReady };
  const pendingSlices = useRef(new Set());
  const flushTimer = useRef(null);

  async function refreshSlices(slices) {
    const { authToken: token, identity: owner, locationId: currentLocation, role: currentRole } = latest.current;
    if (!token || !owner || owner !== workspaceSessionIdentity(readPersistedSession())) return;
    if (slices.has('full') || slices.has('configuration')) setConfigurationRevision((current) => current + 1);
    if (slices.has('campaigns')) setCampaignRevision((value) => value + 1);
    if (['full', 'assignments', 'counts', 'stock', 'items'].some((slice) => slices.has(slice))) {
      setCountWorkRevision((value) => value + 1);
    }
    if (slices.has('full') || slices.has('stock') || slices.has('items')) {
      setExpiryRevision((value) => value + 1);
    }
    if (!latest.current.sharedReady) return;
    if (slices.has('full')) {
      await loadAppDataRef.current?.(token, currentRole);
      return;
    }
    const headers = { Authorization: `Bearer ${token}` };
    const started = generation.current;
    const isCurrent = () => started === generation.current && owner === workspaceSessionIdentity(readPersistedSession());
    const apply = (update) => (response) => { if (isCurrent()) update(response); };
    let currentItems = latest.current.items;
    const currentLocations = latest.current.locations;
    if (slices.has('items')) {
      // Most refreshes find the catalogue unchanged; skip the (large) fetch then.
      const loaded = await loadCatalogueIfChanged({
        lastVersion: itemsVersion.current,
        fetchVersion: () => fetchCatalogueVersion(headers),
        fetchItems: async () => (await apiRequest('/api/v1/items', { headers })).items,
      });
      if (!isCurrent()) return;
      if (loaded.items) {
        currentItems = loaded.items ?? currentItems;
        setItems(currentItems);
      }
      itemsVersion.current = loaded.version;
    }
    const jobs = [];
    if (slices.has('counts')) {
      jobs.push(apiRequest('/api/v1/counts', { headers }).then(apply((r) => setCounts(normalizeCounts(r.counts, currentItems, currentLocations)))));
    }
    if (slices.has('assignments') && (['STORE_USER', 'WAREHOUSE_PICKER'].includes(currentRole) || isCountManager(currentRole))) {
      const path = ['STORE_USER', 'WAREHOUSE_PICKER'].includes(currentRole) ? '/api/v1/count-assignments/mine' : '/api/v1/count-assignments';
      jobs.push(apiRequest(path, { headers }).then(apply((r) => setAssignments(r.assignments ?? []))));
    }
    if (slices.has('stock') && currentLocation) {
      jobs.push(apiRequest(`/api/v1/stock/${currentLocation}`, { headers }).then(apply((r) => {
        if (latest.current.locationId === currentLocation) setStockRows(normalizeStockRows(r.items ?? [], currentItems));
      })));
    }
    if (slices.has('transfers')) {
      jobs.push(apiRequest('/api/v1/transfers/list', { headers }).then(apply((r) => setTransfers(normalizeTransfers(r.transfers, currentItems, currentLocations)))));
    }
    if (slices.has('dashboard')) {
      jobs.push(apiRequest('/api/v1/dashboard', { headers }).then(apply((r) => setDashboard(r.dashboard))));
    }
    if (slices.has('pickerTasks') && ['ADMIN', 'WAREHOUSE_PICKER'].includes(currentRole)) {
      jobs.push(apiRequest('/api/v1/picker-tasks', { headers }).then(apply((r) => setPickerTasks(mapPickerTasks(r.tasks ?? [], currentItems)))));
    }
    await Promise.allSettled(jobs);
  }

  useEffect(() => {
    if (!session || !authToken) return undefined;
    const client = createLiveClient({
      url: `${API_BASE}/api/v1/events`,
      getToken: () => latest.current.authToken,
      onStatus: setLiveStatus,
      onEvents: (topics) => {
        invalidationsForTopics(topics).forEach((slice) => pendingSlices.current.add(slice));
        // Coalesce bursts (a bulk import emits several topics at once).
        clearTimeout(flushTimer.current);
        flushTimer.current = setTimeout(() => {
          const slices = pendingSlices.current;
          pendingSlices.current = new Set();
          setLiveRevision((value) => value + 1);
          refreshSlices(slices).catch(() => {});
        }, 250);
      },
    });
    const goOnline = () => client.reconnectNow();
    const goOffline = () => client.markOffline();
    const onVisible = () => { if (document.visibilityState === 'visible') client.reconnectNow(); };
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    document.addEventListener('visibilitychange', onVisible);
    client.start();
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
      document.removeEventListener('visibilitychange', onVisible);
      clearTimeout(flushTimer.current);
      client.stop();
    };
    // refreshSlices reads everything through refs, so it never goes stale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authToken, session]);

  useEffect(() => {
    // Plan P1-PERF-001 (event-first): while the live stream is healthy, events drive targeted
    // refetches and this pass only reconciles slowly (every ~3 minutes) for writes made
    // directly in the database. While the stream is degraded it polls as a fallback, with
    // exponential backoff and jitter. A hidden tab does not poll; it catches up on return.
    if (!session || !authToken) return undefined;
    let timer = null;
    let cancelled = false;
    let failures = 0;
    const schedule = () => {
      const delay = nextPollDelayMs({ status: liveStatus, consecutiveFailures: failures });
      if (delay === null || cancelled) return;
      timer = setTimeout(async () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') { schedule(); return; }
        try {
          await refreshSlices(new Set(['items', 'counts', 'assignments', 'stock', 'transfers', 'dashboard']));
          failures = 0;
        } catch {
          failures += 1;
        }
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // refreshSlices reads the latest token, role, location and entities from refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authToken, liveStatus, session]);
  async function markNotificationRead(notice) {
    if (!notice.persisted || notice.readAt) return;
    try {
      const response = await apiRequest(`/api/v1/notification-inbox/${notice.id}/read`, { method: 'PATCH', headers: { Authorization: `Bearer ${authToken}` } });
      setNotifications((current) => current.map((entry) => entry.id === notice.id ? { ...entry, readAt: response.notification.readAt } : entry));
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to update notification.', 'error');
    }
  }

  return { markNotificationRead, liveStatus, campaignRevision, countWorkRevision, expiryRevision, liveRevision, sharedStatus,
    sharedError: sharedStatus === 'error' ? sharedData.error : '',
    landingProfile: landingProfile?.token === profileToken ? landingProfile : null };
}

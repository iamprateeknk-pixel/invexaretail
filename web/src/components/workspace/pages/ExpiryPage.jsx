import { useEffect, useState } from 'react';
import { apiRequest } from '../../../lib/api-client';
import { ErrorState, LoadingState } from '@/components/ui/feedback-states';
import ExpiryBoard from '../../expiry/ExpiryBoard';
import { StudioExpiryTasks } from '../../expiry/StudioExpiryTasks';
import { useItemFieldValues, usesItemFields } from '../../../hooks/useItemFieldValues';
import { lotTableColumns } from '../../../lib/lots-table';
import { useWorkspace } from '../WorkspaceContext';

export function ExpiryPage() {
  const {
    locations, currentLocationName, role, submitLoading, writeOffExpiryLot, setLotExpiryDate,
    setExpiryLotStatus, startExpiryTransfer, runtimeConfig, authToken, locationId, expiryRevision, loading,
  } = useWorkspace();
  const columns = lotTableColumns(runtimeConfig?.page, { role });
  const itemFieldValues = useItemFieldValues({ authToken, enabled: usesItemFields(columns) });
  const hasLocation = locations.some(({ id }) => id === locationId);
  const scope = JSON.stringify([authToken, locationId]);
  const [snapshot, setSnapshot] = useState(null);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    if (!authToken || !hasLocation) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ locationId, view: 'workspace' });
    apiRequest(`/api/v1/expiry-board?${query}`, {
      headers: { Authorization: `Bearer ${authToken}` },
      signal: controller.signal,
    }).then(({ board }) => {
      if (!Array.isArray(board?.lots) || !board.summary || !Array.isArray(board.categories)) {
        throw new Error('The server did not return a lot expiry queue.');
      }
      if (!controller.signal.aborted) setSnapshot({ scope, revision, expiryRevision, board, error: '' });
    }).catch((error) => {
      if (!controller.signal.aborted) setSnapshot((previous) => ({
        scope, revision, expiryRevision, board: previous?.scope === scope ? previous.board : null, error: error.message,
      }));
    });
    return () => controller.abort();
  }, [authToken, hasLocation, locationId, scope, revision, expiryRevision]);

  const current = hasLocation && snapshot?.scope === scope ? snapshot : null;
  const expiryBoard = current?.board;
  const refreshing = current?.revision !== revision || current?.expiryRevision !== expiryRevision;

  async function refreshAfter(action, ...args) {
    const saved = await action(...args);
    if (saved) refresh();
    return saved;
  }

  return (
    <>
      {hasLocation && <StudioExpiryTasks key={locationId} role={role} authToken={authToken} locationId={locationId} />}
      {current?.error && <ErrorState title="Could not load lot expiry" description={current.error} onRetry={refresh} />}
      {!expiryBoard && !current?.error && (hasLocation || loading) && <LoadingState label="Loading lot expiry…" />}
      {!hasLocation && !loading && <p role="status">Choose a location to view lot expiry.</p>}
      {expiryBoard && <ExpiryBoard key={locationId}
        lots={expiryBoard.lots}
        summary={expiryBoard.summary}
        categories={expiryBoard.categories}
        locationName={currentLocationName}
        role={role}
        loading={submitLoading || refreshing || Boolean(current.error)}
        columns={columns}
        itemFieldValues={itemFieldValues}
        onWriteOff={(...args) => refreshAfter(writeOffExpiryLot, ...args)}
        onSetExpiry={(...args) => refreshAfter(setLotExpiryDate, ...args)}
        onSetLotStatus={(...args) => refreshAfter(setExpiryLotStatus, ...args)}
        onStartTransfer={startExpiryTransfer}
      />}
    </>
  );
}

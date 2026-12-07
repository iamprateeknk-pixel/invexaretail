import { useCallback, useEffect, useState } from 'react';
import { apiRequest } from '../lib/api-client';

const EMPTY_WORK = { items: [], counts: [], assignments: [] };

export function useBlindCountWork({ token, identity, locationId, revision }) {
  const key = token && identity && locationId ? JSON.stringify([token, identity, locationId]) : null;
  const [snapshot, setSnapshot] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const retry = useCallback(() => setRefresh((value) => value + 1), []);

  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    apiRequest(`/api/v1/count-workspace/${encodeURIComponent(locationId)}`, {
      headers: { Authorization: `Bearer ${token}` }, signal: controller.signal,
    }).then((data) => {
      if (!Array.isArray(data?.assignments) || !Array.isArray(data?.items) || !Array.isArray(data?.counts)) {
        throw new Error('The server did not return stock-count work.');
      }
      if (!controller.signal.aborted) setSnapshot({ key, data, error: '' });
    }).catch((error) => {
      if (!controller.signal.aborted) setSnapshot((previous) => ({
        key, data: previous?.key === key ? previous.data : null,
        error: error instanceof Error ? error.message : 'Unable to load your stock-count work.',
      }));
    });
    return () => controller.abort();
  }, [key, locationId, token, revision, refresh]);

  const current = key && snapshot?.key === key ? snapshot : null;
  return {
    data: current?.data ?? EMPTY_WORK,
    loading: Boolean(key && !current),
    error: current?.error ?? '',
    retry,
  };
}

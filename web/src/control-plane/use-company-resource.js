import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { controlRequest } from './control-api';

export function useCompanyResource(token, path) {
  const [state, setState] = useState(null);
  const activeToken = useRef(null);
  const latestRequest = useRef(null);

  useLayoutEffect(() => {
    activeToken.current = token;
    return () => {
      activeToken.current = null;
      latestRequest.current?.abort();
      latestRequest.current = null;
    };
  }, [token]);

  const refresh = useCallback(async () => {
    if (!token || token !== activeToken.current) return;
    latestRequest.current?.abort();
    const request = new AbortController();
    latestRequest.current = request;
    setState((current) => ({
      token,
      data: current?.token === token ? current.data : null,
      error: null,
      loading: true,
    }));
    try {
      const data = await controlRequest(path, { token, signal: request.signal });
      if (latestRequest.current === request) setState({ token, data, error: null, loading: false });
    } catch (error) {
      if (latestRequest.current !== request) return;
      setState((current) => ({
        token,
        data: [401, 403].includes(error.status) ? null : current?.data,
        error,
        loading: false,
      }));
    } finally {
      if (latestRequest.current === request) latestRequest.current = null;
    }
  }, [path, token]);

  function update(updater) {
    if (!token || token !== activeToken.current) return false;
    latestRequest.current?.abort();
    latestRequest.current = null;
    setState((current) => ({
      token,
      data: updater(current?.token === token ? current.data : null),
      error: null,
      loading: false,
    }));
    return true;
  }

  const current = state?.token === token ? state : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? null,
    loading: current?.loading ?? true,
    isCurrent: () => Boolean(token && token === activeToken.current),
    refresh,
    update,
  };
}

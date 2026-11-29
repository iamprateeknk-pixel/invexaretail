import { OfflineWriteError, shouldRefuseOfflineWrite } from './offline-policy.js';
import {
  isAuthSessionPath,
  readPersistedSession,
  writePersistedSession,
} from './session.js';

export const API_BASE = import.meta.env?.VITE_API_BASE ?? '';

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

let refreshInFlight = null;

export async function refreshSessionAccessToken() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const session = readPersistedSession();
    if (!session?.token) return null;
    const response = await fetch(`${API_BASE}/api/v1/auth/refresh-token`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (response.status === 429 || response.status >= 500) {
      throw new ApiError('Session refresh is temporarily unavailable. Please retry.', response.status);
    }
    if (!response.ok) return null;
    const payload = await response.json().catch(() => ({}));
    if (!payload?.token || readPersistedSession()?.token !== session.token) return null;
    // The refresh cookie is shared across tabs, even when the initiating tab has older session state.
    if (!session.user?.id || payload.user?.id !== session.user.id || payload.user.companyId !== session.user.companyId) return null;
    writePersistedSession({
      ...session,
      token: payload.token,
      user: payload.user,
    });
    return payload.token;
  })().finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

export async function apiRequest(path, options = {}, attempt = 0) {
  const method = String(options.method || 'GET').toUpperCase();
  if (shouldRefuseOfflineWrite({ method, onLine: globalThis.navigator?.onLine })) throw new OfflineWriteError();
  // Exactly-once contract (server: lib/mutation-idempotency.ts, plan
  // P0-SYNC-003): a mutating request carries one X-Mutation-Id, minted once
  // here at the moment the caller acts - the same pattern the mobile client
  // uses. Folding it into options.headers means this client's own retry of
  // the SAME action (the 401 refresh retry below rebuilds headers from
  // options.headers) reuses the same id, while a fresh apiRequest call is a
  // new action and mints a fresh id. A caller-supplied id always wins; safe
  // methods never carry one.
  const callerHeaders = options.headers ?? {};
  const callerHasMutationId = Object.keys(callerHeaders).some((key) => key.toLowerCase() === 'x-mutation-id');
  const mutationId = method !== 'GET' && method !== 'HEAD' && !callerHasMutationId ? globalThis.crypto?.randomUUID?.() : undefined;
  const requestHeaders = {
    'Content-Type': 'application/json',
    ...(mutationId ? { 'X-Mutation-Id': mutationId } : {}),
    ...callerHeaders,
  };
  options = { ...options, headers: requestHeaders };
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      ...options,
      credentials: options.credentials ?? 'include',
      ...(method === 'GET' ? { cache: 'no-store' } : {}),
      headers: requestHeaders,
    });

    if (!response.ok) {
      if (response.status === 401 && attempt === 0 && !isAuthSessionPath(path)) {
        const [authorizationKey, authorization] = Object.entries(requestHeaders)
          .find(([key]) => key.toLowerCase() === 'authorization') ?? [];
        const sessionToken = readPersistedSession()?.token;
        // A late 401 must never resubmit a previous operator's request with the current session.
        const nextToken = sessionToken && authorization === `Bearer ${sessionToken}`
          ? await refreshSessionAccessToken()
          : null;
        if (nextToken && readPersistedSession()?.token === nextToken) {
          return apiRequest(path, {
            ...options,
            headers: {
              ...(options.headers ?? {}),
              [authorizationKey]: `Bearer ${nextToken}`,
            },
          }, 1);
        }
      }
      const errorBody = await response.json().catch(() => ({}));
      throw new ApiError(errorBody.message ?? errorBody.error ?? `Request failed with ${response.status}`, response.status, errorBody.code);
    }

    return response.json();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // The web app does not queue writes offline (lib/offline-policy.js): fail clearly, save nothing.
    if (shouldRefuseOfflineWrite({ method, onLine: globalThis.navigator?.onLine })) throw new OfflineWriteError();
    if (error instanceof TypeError) {
      throw new Error('Cannot reach the Invexa API. Check the service health and CORS configuration, then retry.');
    }
    throw error;
  }
}

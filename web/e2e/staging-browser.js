const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function guardStagingBrowser(context, webUrl, apiUrl) {
  const web = new URL(webUrl).origin;
  const api = new URL(apiUrl).origin;
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const navigation = request.isNavigationRequest();
    const readOnly = ['GET', 'HEAD', 'OPTIONS'].includes(request.method());
    const apiRequest = url.pathname === '/api/v1' || url.pathname.startsWith('/api/v1/');
    if ((navigation && url.origin !== web) ||
        ((apiRequest || !readOnly) && url.origin !== api)) {
      return route.abort();
    }
    // Playwright buffers route.fetch responses. The live client rejects redirects
    // itself so the event stream can stay open.
    const liveStream = request.method() === 'GET' && url.pathname === '/api/v1/events';
    if (navigation || !readOnly || (apiRequest && !liveStream)) {
      const response = await route.fetch({ maxRedirects: 0 });
      if (REDIRECT_STATUSES.has(response.status())) return route.abort();
      return route.fulfill({ response });
    }
    return route.continue();
  });
}

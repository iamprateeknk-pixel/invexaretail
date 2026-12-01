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
    if (navigation || !readOnly) {
      const response = await route.fetch({ maxRedirects: 0 });
      if (response.status() >= 300 && response.status() < 400) return route.abort();
      return route.fulfill({ response });
    }
    return route.continue();
  });
}

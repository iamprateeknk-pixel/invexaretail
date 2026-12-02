export async function verifyStagingTarget(apiUrl, expectedRelease, fetchMetadata = fetch) {
  if (!/^[a-f0-9]{12}$/.test(expectedRelease ?? '')) {
    throw new Error('Set E2E_EXPECTED_RELEASE to the first 12 lowercase characters of the staging commit SHA.');
  }
  const target = new URL(apiUrl);
  if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password ||
      target.pathname !== '/' || target.search || target.hash) {
    throw new Error('E2E_API_URL must be an HTTP or HTTPS origin.');
  }
  const response = await fetchMetadata(new URL('/meta', target), {
    redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error('Could not read staging API metadata.');
  const metadata = await response.json();
  if (metadata?.ok !== true || metadata.service !== 'retail-inventory-api' || metadata.environment !== 'staging') {
    throw new Error('The API did not identify itself as an Invexa staging deployment.');
  }
  if (metadata.release !== expectedRelease) throw new Error('The staging API release does not match E2E_EXPECTED_RELEASE.');
}

export async function verifyStagingOrigins(webUrl, apiUrl, expectedRelease, fetchMetadata = fetch) {
  for (const origin of new Set([apiUrl, webUrl])) {
    await verifyStagingTarget(origin, expectedRelease, fetchMetadata);
  }
}

export async function verifyStagingReadiness(apiUrl, expectedRelease, fetchStatus = fetch) {
  const checks = [
    ['/ready', (body) => body.persistence === 'database' && body.repository?.ready === true],
    ['/ready/worker', (body) => body.state === 'ready'],
  ];
  for (const [path, isReady] of checks) {
    const response = await fetchStatus(new URL(path, apiUrl), {
      redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    });
    const body = response.ok ? await response.json() : null;
    if (body?.ok !== true || body.release !== expectedRelease || !isReady(body)) {
      throw new Error(`${path} did not confirm readiness for the staging release.`);
    }
  }
}

export default async function stagingPreflight() {
  const { E2E_WEB_URL, E2E_API_URL, E2E_EMAIL, E2E_PASSWORD, E2E_EXPECTED_RELEASE } = process.env;
  if (!E2E_WEB_URL || !E2E_API_URL || !E2E_EMAIL || !E2E_PASSWORD) return;
  await verifyStagingOrigins(E2E_WEB_URL, E2E_API_URL, E2E_EXPECTED_RELEASE);
}

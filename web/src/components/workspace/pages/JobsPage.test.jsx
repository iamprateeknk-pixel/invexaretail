import assert from 'node:assert/strict';
import test from 'node:test';
import 'global-jsdom/register';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { JobsPage } from './JobsPage.jsx';
import { WorkspaceProvider } from '../WorkspaceContext.jsx';

test.afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '#/jobs');
});

test('distinguishes an empty search from an empty location and lets the user clear it', () => {
  window.history.replaceState(null, '', '#/jobs?q=missing');
  render(
    <WorkspaceProvider value={{ role: 'AUDITOR', items: [], jobs: [{ id: 'j1', name: 'Stock audit', number: 'J1', status: 'DRAFT' }] }}>
      <JobsPage />
    </WorkspaceProvider>,
  );

  assert.ok(screen.getByRole('heading', { name: 'No jobs match your search' }));
  const clear = screen.getByRole('button', { name: 'Clear job search' });
  clear.focus();
  assert.equal(document.activeElement, clear);
  fireEvent.click(clear);
  assert.ok(screen.getByText('Stock audit'));
  assert.equal(window.location.hash, '#/jobs');
});

test('shows a retry when jobs fail to load', () => {
  let retries = 0;
  render(
    <WorkspaceProvider value={{ role: 'AUDITOR', items: [], jobs: [], jobsStatus: 'error', retryJobs: () => { retries += 1; } }}>
      <JobsPage />
    </WorkspaceProvider>,
  );

  assert.ok(screen.getByRole('heading', { name: 'Could not load jobs' }));
  assert.equal(screen.queryByText('No jobs created for this location'), null);
  fireEvent.click(screen.getByRole('button', { name: 'Retry loading jobs' }));
  assert.equal(retries, 1);
});

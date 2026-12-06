import assert from 'node:assert/strict';
import test from 'node:test';
import 'global-jsdom/register';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CountsPage } from './CountsPage.jsx';
import { WorkspaceProvider } from '../WorkspaceContext.jsx';

test('requesters wait for another reviewer while independent reviewers can act', () => {
  const decisions = [];
  const workspace = {
    activeSection: 'approvals', canManageCounts: true, role: 'ADMIN', countTaskRows: [],
    approvalRequests: [{ id: 'request-1', entityType: 'Transfer', entityId: 'transfer-1', valueAtStake: 2000, requestedBy: { id: 'requester', name: 'Requester' } }],
    approvalRules: [], approvalRuleForm: { label: '' }, evidenceRules: [], evidenceRuleForm: { label: '' },
    decideApprovalRequest: (...args) => decisions.push(args),
  };
  const page = (userId) => (
    <WorkspaceProvider value={{ ...workspace, session: { user: { id: userId } } }}>
      <CountsPage />
    </WorkspaceProvider>
  );
  try {
    const view = render(page('requester'));
    assert.ok(screen.getByText('Waiting for another reviewer'));
    assert.equal(screen.queryByRole('button', { name: 'Approve' }), null);
    assert.equal(screen.queryByRole('button', { name: 'Reject' }), null);

    view.rerender(page('reviewer'));
    assert.equal(screen.queryByText('Waiting for another reviewer'), null);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    assert.deepEqual(decisions, [['request-1', 'APPROVED']]);
  } finally {
    cleanup();
  }
});

test('selected counts can be approved with one note and failures stay selected', async (t) => {
  t.mock.property(globalThis, 'CustomEvent', window.CustomEvent);
  const calls = [];
  const workspace = {
    activeSection: 'approvals', countStatusFilter: 'all', canManageCounts: true, role: 'BRANCH_MANAGER',
    session: { user: { id: 'reviewer' } },
    countTaskRows: [
      { id: 'a', item: 'Rice', lot: 'R1', status: 'Pending review', submittedBy: 'counter', variance: 2 },
      { id: 'b', item: 'Oil', lot: 'O1', status: 'Pending review', submittedBy: 'counter', variance: -5 },
      { id: 'c', item: 'Sugar', status: 'Pending review', submittedBy: 'reviewer' },
    ],
    approvalRequests: [], approvalRules: [], approvalRuleForm: { label: '' }, evidenceRules: [], evidenceRuleForm: { label: '' },
    async approveSelectedCounts(ids, note) {
      calls.push({ ids, note });
      return { approved: ['a'], failed: [{ id: 'b', message: 'Recount required.' }] };
    },
  };
  try {
    render(<WorkspaceProvider value={workspace}><CountsPage /></WorkspaceProvider>);
    const selectAll = screen.getByRole('checkbox', { name: 'Select all eligible visible tasks' });
    selectAll.focus();
    assert.equal(document.activeElement, selectAll);
    fireEvent.click(selectAll);
    assert.equal(screen.queryByRole('checkbox', { name: 'Select Sugar' }), null);
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected (2)' }));
    assert.equal(screen.getByRole('button', { name: 'Confirm approvals' }).disabled, true);
    fireEvent.change(screen.getByLabelText('Review note'), { target: { value: 'Verified against branch recount sheets.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm approvals' }));
    await waitFor(() => assert.ok(screen.getByText('1 approved. 1 could not be approved.')));
    assert.deepEqual(calls, [{ ids: ['a', 'b'], note: 'Verified against branch recount sheets.' }]);
    assert.ok(screen.getByText(/Oil.*Recount required/));
    assert.equal(screen.getByRole('checkbox', { name: 'Select Oil, lot O1' }).getAttribute('aria-checked'), 'true');
    assert.equal(screen.getByRole('checkbox', { name: 'Select Rice, lot R1' }).getAttribute('aria-checked'), 'false');
  } finally {
    cleanup();
  }
});

import assert from 'node:assert/strict';
import test from 'node:test';
import 'global-jsdom/register';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { useWorkspaceApprovals } from '../../../hooks/useWorkspaceApprovals.js';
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

test('a pending count selected from Stock counts offers approval alongside deletion', () => {
  const workspace = {
    activeSection: 'counts', countStatusFilter: 'all', canManageCounts: true, role: 'ADMIN', storeUsers: [], cycleCountClasses: [], toleranceRuleForm: { label: '' }, toleranceRules: [],
    session: { user: { id: 'reviewer' } },
    countTaskRows: [
      { id: 'count-1', assignmentId: 'task-1', item: 'Rice', status: 'Pending review', submittedBy: 'counter' },
      { id: 'task-2', assignmentId: 'task-2', item: 'Oil', status: 'Assigned' },
    ],
  };
  try {
    render(<WorkspaceProvider value={workspace}><CountsPage /></WorkspaceProvider>);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all eligible visible tasks' }));
    assert.ok(screen.getByRole('button', { name: 'Approve selected (1)' }));
    assert.ok(screen.getByRole('button', { name: 'Delete selected' }));
  } finally {
    cleanup();
  }
});

test('bulk value approval confirms eligible requests, reports each failure, and retries only failures', async (t) => {
  t.mock.property(globalThis, 'CustomEvent', window.CustomEvent);
  const requests = [
    ['value-a', 'transfer-1', 'requester', 'BRANCH_MANAGER'],
    ['value-b', 'transfer-2', 'requester', 'BRANCH_MANAGER'],
    ['value-self', 'transfer-3', 'reviewer', 'BRANCH_MANAGER'],
    ['value-admin', 'transfer-4', 'requester', 'ADMIN'],
  ].map(([id, entityId, requester, requiredApproverRole]) => ({
    id, entityId, entityType: 'Transfer', requestedBy: { id: requester, name: requester },
    rule: { label: 'Transfer rule', requiredApproverRole }, valueAtStake: 2000,
  }));
  const decisions = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url, 'https://fixture.example').pathname;
    if (options.method !== 'POST') {
      return Response.json({ requests, rules: [] });
    }
    const id = path.split('/').at(-2);
    decisions.push({ id, ...JSON.parse(options.body) });
    if (id === 'value-b' && decisions.length === 2) {
      return Response.json({ message: 'The review could not be saved.' }, { status: 409 });
    }
    return Response.json({ request: { id, status: 'APPROVED' } });
  });
  function Fixture() {
    const [submitLoading, setSubmitLoading] = useState(false);
    const approvals = useWorkspaceApprovals({
      authToken: 'fixture', activeSection: 'approvals', canManageCounts: true, setSubmitLoading, showToast() {},
    });
    return (
      <WorkspaceProvider value={{
        ...approvals, activeSection: 'approvals', countStatusFilter: 'all', canManageCounts: true, role: 'BRANCH_MANAGER',
        session: { user: { id: 'reviewer' } }, countTaskRows: [], submitLoading,
        evidenceRules: [], evidenceRuleForm: { label: '' },
      }}>
        <CountsPage />
      </WorkspaceProvider>
    );
  }
  try {
    render(<Fixture />);
    const selectAll = await screen.findByRole('checkbox', { name: 'Select all eligible value approval requests' });
    selectAll.focus();
    assert.equal(document.activeElement, selectAll);
    fireEvent.click(selectAll);
    assert.equal(screen.queryByRole('checkbox', { name: 'Select Transfer transfer-3' }), null);
    assert.equal(screen.queryByRole('checkbox', { name: 'Select Transfer transfer-4' }), null);
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected requests (2)' }));
    assert.ok(screen.getByRole('dialog', { name: 'Approve 2 value requests?' }));
    assert.deepEqual(decisions, []);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm approvals' }));
    await screen.findByText('1 request approved. 1 could not be approved.');
    assert.ok(screen.getByText(/transfer-2.*The review could not be saved/));
    assert.equal(screen.queryByRole('checkbox', { name: 'Select Transfer transfer-1' }), null);
    assert.equal(screen.getByRole('checkbox', { name: 'Select Transfer transfer-2' }).getAttribute('aria-checked'), 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Approve selected requests (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm approvals' }));
    await screen.findByText('1 request approved. 0 could not be approved.');
    assert.deepEqual(decisions, ['value-a', 'value-b', 'value-b'].map((id) => ({ id, decision: 'APPROVED' })));
  } finally {
    await act(async () => {
      cleanup();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
});

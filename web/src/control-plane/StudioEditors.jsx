import { useEffect, useRef, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { ErrorState, LoadingState, OfflineState, PermissionDeniedState } from '@/components/ui/feedback-states';
import { FormulaError, validateFormula } from '@/lib/formula.js';
import { reportNumericFields, STUDIO_REPORT_CADENCES, STUDIO_REPORT_EXPRESSION_LIMIT, studioReportDefinition, studioReportSchedule } from '@/lib/studio-report-config.js';
import { controlRequest } from './control-api';
import {
  AUTOMATION_ACTIONS, AUTOMATION_EVENTS, AUTOMATION_SCHEDULES, ENTITY_OPTIONS, FIELD_TYPE_OPTIONS, MOBILE_SCREENS, OFFLINE_HOURS_OPTIONS,
  REPORT_DATASETS, ROLE_OPTIONS, RULE_ACTIONS, RULE_FIELDS, RULE_OPERATORS, WORKFLOW_TARGETS,
  actionToOutcome, conditionToRows, describeRuleResult, datasetOf, describeAutomation, describeRule, describeWorkflow, labelOf, modelToWorkflow,
  outcomeToAction, reportColumnLabel, rowsToCondition, slugKey, workflowToModel,
} from './studio-catalog';
import { Advanced, ChipPicker, Choice, NotLiveNote, StudioListEditor, useStudioMode } from './studio-mode';

function Text({ label, value, onChange, placeholder, type = 'text', step, mono = false }) {
  return (
    <label className="grid gap-1 text-xs">
      <span className="font-medium text-muted-foreground">{label}</span>
      <Input aria-label={label} type={type} step={step} className={mono ? 'font-mono' : ''} value={value ?? ''} placeholder={placeholder} onChange={(event) => onChange(event.target.value)} />
    </label>
  );
}

const del = (token, path) => controlRequest(path, { token, method: 'DELETE' });
const post = (token, path, body) => controlRequest(path, { token, method: 'POST', body });

// ---- custom fields ------------------------------------------------------------

export function FieldsEditor({ controlToken, draft, onSaved }) {
  const entries = draft?.fields ?? [];
  return (
    <StudioListEditor
      title="Extra fields"
      description="Publish text, number, date and yes/no fields to Item Stock Detail for the roles you select."
      notLive="List fields and fields for other screens can be configured here and have no operational form yet."
      entries={entries}
      idOf={(field) => `${field.entityType}:${field.fieldKey}`}
      newEntry={(current) => ({ entityType: 'item', fieldKey: slugKey('New field', current.map((field) => field.fieldKey)), label: 'New field', dataType: 'text', required: false, visibleRoles: ['ADMIN', 'BRANCH_MANAGER'], editableRoles: ['ADMIN'] })}
      summarize={(field) => `${labelOf(ENTITY_OPTIONS, field.entityType)} · ${field.label} (${labelOf(FIELD_TYPE_OPTIONS, field.dataType)}${field.required ? ', required' : ''})`}
      addLabel="Add field"
      emptyText="No extra fields yet."
      save={(field, existed) => post(controlToken, '/studio/v1/fields', {
        entityType: field.entityType, key: field.fieldKey, name: field.label, type: field.dataType, required: field.required,
        visibleRoles: field.visibleRoles, editableRoles: field.editableRoles, replace: existed,
      })}
      remove={(id) => del(controlToken, `/studio/v1/fields/${encodeURIComponent(id)}`)}
      onSaved={onSaved}
      renderEntry={(field, set, { isNew, others }) => (
        <>
          <div className="grid gap-3 md:grid-cols-3">
            <Text label="Field name" value={field.label} onChange={(label) => set(isNew ? { label, fieldKey: slugKey(label, others.filter((other) => other.entityType === field.entityType).map((other) => other.fieldKey)) } : { label })} />
            {isNew
              ? <Choice label="Used on" value={field.entityType} options={ENTITY_OPTIONS} onChange={(entityType) => set({ entityType })} />
              : <p className="grid gap-1 text-xs"><span className="font-medium text-muted-foreground">Used on</span><span className="py-2 text-sm">{labelOf(ENTITY_OPTIONS, field.entityType)}</span></p>}
            <Choice label="Kind of value" value={field.dataType} options={FIELD_TYPE_OPTIONS} onChange={(dataType) => set({ dataType })} />
          </div>
          <label className="flex items-center gap-2 text-xs">
            <Checkbox checked={field.required} onCheckedChange={(value) => set({ required: Boolean(value) })} aria-label={`${field.label} is required`} />
            Must be filled in
          </label>
          <Advanced>
            <Text label="Technical key" mono value={field.fieldKey} onChange={(fieldKey) => isNew && set({ fieldKey })} />
            <ChipPicker label="Who can see it" options={ROLE_OPTIONS} value={field.visibleRoles ?? []} onChange={(visibleRoles) => set({ visibleRoles })} />
            <ChipPicker label="Who can change it" options={ROLE_OPTIONS} value={field.editableRoles ?? []} onChange={(editableRoles) => set({ editableRoles })} />
          </Advanced>
        </>
      )}
    />
  );
}

// ---- rules --------------------------------------------------------------------

function RuleConditions({ rule, set }) {
  const { advanced } = useStudioMode();
  const rows = conditionToRows(rule.condition);
  const setRows = (next) => set({ condition: rowsToCondition(next) });
  return (
    <div className="grid gap-2">
      <p className="text-xs font-medium text-muted-foreground">When</p>
      {rows.map((row, index) => {
        const known = RULE_FIELDS.find((field) => field.value === row.field);
        const fieldOptions = known ? RULE_FIELDS : [...RULE_FIELDS, { value: row.field, label: row.field }];
        const operators = (known?.type ?? 'text') === 'number' ? RULE_OPERATORS : RULE_OPERATORS.filter((op) => op.value === 'eq');
        const change = (patch) => setRows(rows.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));
        return (
          <div key={index} className="grid gap-2 rounded-md bg-muted/40 p-2 md:grid-cols-[1fr_auto_1fr_auto] md:items-end">
            {advanced
              ? <Text label="Context field" mono value={row.field} onChange={(field) => change({ field })} />
              : <Choice label="This" value={row.field} options={fieldOptions} onChange={(field) => change({ field, op: RULE_FIELDS.find((entry) => entry.value === field)?.type === 'number' ? row.op : 'eq' })} />}
            <Choice label="Check" value={row.op} options={operators} onChange={(op) => change({ op })} />
            <Text label="Value" value={row.value} onChange={(value) => change({ value })} />
            <Button type="button" size="icon" variant="ghost" aria-label="Remove condition" disabled={rows.length === 1} onClick={() => setRows(rows.filter((_, i) => i !== index))}><Trash2 className="size-4" /></Button>
          </div>
        );
      })}
      <div>
        <Button type="button" size="sm" variant="outline" onClick={() => setRows([...rows, { field: 'daysToExpiry', op: 'Lt', value: '30' }])}><Plus className="size-4" />And also</Button>
      </div>
    </div>
  );
}

function RuleTester({ controlToken }) {
  const [values, setValues] = useState({ daysToExpiry: '10', adjustmentValue: '', varianceQty: '', transferValue: '', branchCity: '' });
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const pending = useRef(null);

  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, []);

  function changeValue(field, value) {
    pending.current?.abort();
    pending.current = null;
    setValues((current) => ({ ...current, [field]: value }));
    setResult(null);
    setError('');
    setChecking(false);
  }

  async function check(event) {
    event.preventDefault();
    if (pending.current) return;
    setError('');
    setResult(null);
    const context = {};
    for (const field of RULE_FIELDS) {
      const raw = values[field.value];
      if (raw === '' || raw === undefined) continue;
      context[field.value] = field.type === 'number' ? Number(raw) : raw;
    }
    const request = new AbortController();
    pending.current = request;
    setChecking(true);
    try {
      const response = await controlRequest('/studio/v1/rules/evaluate', {
        token: controlToken, method: 'POST', body: context, signal: request.signal,
      });
      if (pending.current === request) setResult(response.outcomes ?? []);
    } catch (caught) {
      if (pending.current === request) setError(caught instanceof Error ? caught.message : 'Check failed');
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setChecking(false);
      }
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle id="published-rule-simulation" role="heading" aria-level={2} className="text-base">Try published rules</CardTitle>
        <p className="text-sm text-muted-foreground">Enter a scenario to see how the published rules respond. Leave fields blank when they do not apply.</p>
      </CardHeader>
      <CardContent className="grid gap-3">
        <form onSubmit={check} aria-labelledby="published-rule-simulation" className="grid gap-3">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {RULE_FIELDS.map((field) => (
              <Text key={field.value} label={field.label} type={field.type === 'number' ? 'number' : 'text'}
                step={field.type === 'number' ? 'any' : undefined} value={values[field.value]}
                onChange={(value) => changeValue(field.value, value)} />
            ))}
          </div>
          <Button variant="outline" className="w-fit" disabled={checking}>Check</Button>
          <div role="status" className="text-sm">
            {checking && 'Checking published rules…'}
            {result?.length > 0 && <ul className="list-disc space-y-1 pl-5">{result.map((outcome, index) => <li key={index}>{describeRuleResult(outcome)}</li>)}</ul>}
            {result?.length === 0 && 'No published rule matches this situation.'}
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        </form>
      </CardContent>
    </Card>
  );
}

export function RulesEditor({ controlToken, draft, draftResource, onSaved }) {
  const entries = draft?.rules ?? [];
  const { error, loading, refresh } = draftResource ?? {};
  const unavailable = error || (draftResource && !loading && !draft);
  return (
    <div className="grid gap-4">
      {!draft && error?.status === 403 && <PermissionDeniedState />}
      {!draft && loading && <LoadingState label="Loading draft rules…" />}
      {!draft && unavailable && error?.status !== 403 && (
        globalThis.navigator?.onLine === false
          ? <OfflineState onRetry={refresh} />
          : <ErrorState title="Draft rules unavailable" description={error?.message} onRetry={refresh} retryLabel="Retry rules draft" />
      )}
      {draft && error && <Alert variant="destructive"><AlertDescription>
        <p>Draft rules may be out of date. {error.message}</p>
        <Button variant="outline" onClick={refresh}>Retry rules draft</Button>
      </AlertDescription></Alert>}
      {(draft || !draftResource) && <StudioListEditor
        title="Rules"
        description="All conditions must match. Published rules can create expiry tasks or enforce limits on transfer confirmations and manual stock adjustments."
        entries={entries}
        idOf={(rule) => rule.key}
        newEntry={(current) => ({ key: slugKey('new rule', current.map((rule) => rule.key)), name: 'New rule', condition: { daysToExpiryLt: 30 }, outcome: { action: 'CREATE_TASK:EXPIRY_ACTION' } })}
        summarize={(rule) => `${rule.name}: ${describeRule(rule)}`}
        addLabel="Add rule"
        emptyText="No rules yet."
        canSave={!unavailable && !loading}
        save={(rule) => post(controlToken, '/studio/v1/rules', rule)}
        remove={(key) => del(controlToken, `/studio/v1/rules/${encodeURIComponent(key)}`)}
        onSaved={onSaved}
        renderEntry={(rule, set, { isNew, others }) => (
          <>
            <Text label="Rule name" value={rule.name} onChange={(name) => set(isNew ? { name, key: slugKey(name, others.map((other) => other.key)) } : { name })} />
            <RuleConditions rule={rule} set={set} />
            <Choice label="Then" value={outcomeToAction(rule.outcome)} options={RULE_ACTIONS.some((entry) => entry.value === outcomeToAction(rule.outcome)) ? RULE_ACTIONS : [...RULE_ACTIONS, { value: outcomeToAction(rule.outcome), label: outcomeToAction(rule.outcome) }]} onChange={(action) => set({ outcome: actionToOutcome(action) })} />
            <Choice label="Apply rule to" value={rule.liveFor ?? 'simulation'} options={[
              { value: 'simulation', label: 'Simulation only' },
              { value: 'STOCK_ADJUSTMENT', label: 'Manual stock adjustment after publication' },
              { value: 'TRANSFER_CONFIRM', label: 'Transfer confirmation after publication' },
              { value: 'EXPIRY_SWEEP', label: 'Expiry task sweep after publication' },
            ]} onChange={(liveFor) => set({ liveFor: liveFor === 'simulation' ? undefined : liveFor })} />
            {rule.liveFor === 'EXPIRY_SWEEP' ? (
              <p className="text-xs text-muted-foreground">Use Days to expiry for each condition and choose Create an expiry task. Matching stocked lots appear in the Expiry workspace after the next sweep.</p>
            ) : rule.liveFor && (
              <p className="text-xs text-muted-foreground">
                Use {rule.liveFor === 'STOCK_ADJUSTMENT' ? 'stock adjustment value' : 'transfer value'} for each condition. Choose Stop the action or ask a branch manager or administrator to approve.
              </p>
            )}
            <Advanced>
              <Text label="Technical key" mono value={rule.key} onChange={(key) => isNew && set({ key })} />
              <pre className="overflow-x-auto rounded bg-muted p-2 font-mono text-[11px]">{JSON.stringify({ condition: rule.condition, outcome: rule.outcome }, null, 2)}</pre>
            </Advanced>
          </>
        )}
      />}
      <RuleTester controlToken={controlToken} />
    </div>
  );
}

// ---- reports ------------------------------------------------------------------

function ReportFilters({ dataset, filters, onChange }) {
  const entries = Object.entries(filters ?? {});
  const available = dataset.columns.filter(({ value }) => !Object.hasOwn(filters ?? {}, value));
  const remove = (key) => Object.fromEntries(entries.filter(([field]) => field !== key));
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Exact match filters</legend>
      {entries.map(([key, value]) => {
        const column = dataset.columns.find((entry) => entry.value === key);
        const label = column?.label ?? key;
        return (
          <div key={key} className="grid items-end gap-2 sm:grid-cols-[1fr_1fr_auto]">
            <Choice label={`Filter field for ${label}`} value={key} options={[column ?? { value: key, label }, ...available]}
              onChange={(next) => onChange({ ...remove(key), [next]: '' })} />
            <Text label={`Match ${label}`} value={value} type={column?.type ?? 'text'}
              onChange={(next) => onChange({ ...filters, [key]: next })} />
            <Button type="button" variant="outline" size="sm" onClick={() => onChange(remove(key))}>Remove {label} filter</Button>
          </div>
        );
      })}
      {available.length > 0 && <Button type="button" variant="outline" size="sm"
        onClick={() => onChange({ ...filters, [available[0].value]: '' })}>Add filter</Button>}
    </fieldset>
  );
}

function ReportExpressions({ dataset, expressions = [], grouped, onChange }) {
  const fields = reportNumericFields(dataset);
  const update = (index, patch) => onChange(expressions.map((entry, current) => current === index ? { ...entry, ...patch } : entry));
  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Calculated columns</legend>
      {grouped && <p className="text-xs text-muted-foreground">Calculated columns appear when the report shows individual records.</p>}
      {expressions.length > 0 && <p className="break-words text-xs text-muted-foreground">
        Numeric fields: {fields.join(', ')}. Example: {fields[0]} * 2
      </p>}
      {expressions.map(({ label, formula }, index) => {
        let error;
        if (formula.trim()) {
          try { validateFormula(formula, fields); } catch (failure) {
            if (!(failure instanceof FormulaError)) throw failure;
            error = failure.message;
          }
        }
        return (
          <div key={index} className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] sm:items-end">
            <Text label={`Calculated column name ${index + 1}`} value={label} onChange={(value) => update(index, { label: value })} />
            <Text label={`Formula ${index + 1}`} mono value={formula} onChange={(value) => update(index, { formula: value })} />
            <Button type="button" variant="ghost" size="icon" aria-label={`Remove calculated column ${index + 1}`}
              onClick={() => onChange(expressions.filter((_, current) => current !== index))}><Trash2 aria-hidden="true" /></Button>
            {error && <p role="alert" className="break-words text-xs text-destructive sm:col-span-3">{error}</p>}
          </div>
        );
      })}
      {!grouped && <Button type="button" variant="outline" size="sm" disabled={expressions.length >= STUDIO_REPORT_EXPRESSION_LIMIT}
        onClick={() => onChange([...expressions, { label: '', formula: '' }])}>Add calculated column</Button>}
    </fieldset>
  );
}

function ReportSchedule({ controlToken, schedule, onChange }) {
  const [locations, setLocations] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const enabled = Boolean(schedule);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    controlRequest('/studio/v1/reports/locations', { token: controlToken, signal: controller.signal })
      .then(({ locations }) => {
        if (!controller.signal.aborted) {
          setLocations(locations);
          setError('');
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('Could not load the company locations.');
      });
    return () => controller.abort();
  }, [controlToken, enabled, attempt]);

  return (
    <fieldset className="space-y-2">
      <legend className="text-sm font-medium">Schedule</legend>
      <Choice label="Run report" value={schedule?.cadence ?? ''} options={[{ value: '', label: 'On demand only' }, ...STUDIO_REPORT_CADENCES]}
        onChange={(cadence) => onChange(cadence ? { cadence, locationId: schedule?.locationId ?? '' } : undefined)} />
      {enabled && <>
        <p className="text-xs text-muted-foreground">
          Uses the company timezone after publishing. Company administrators can open the result in Reports.
        </p>
        {error ? <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-xs text-destructive">{error}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => { setError(''); setAttempt((count) => count + 1); }}>Retry</Button>
        </div> : !locations ? <p role="status" className="text-xs text-muted-foreground">Loading company locations…</p>
          : <Choice label="Report location" value={schedule.locationId} options={[
            { value: '', label: 'Choose location' }, ...locations.map(({ id, name }) => ({ value: id, label: name })),
          ]} onChange={(locationId) => onChange({ ...schedule, locationId })} />}
      </>}
    </fieldset>
  );
}

const reportRunState = {
  PENDING: 'Waiting to run', DONE: 'Ready', CANCELLED: 'Cancelled', DEAD_LETTER: 'Failed',
};

function ReportRunHistory({ controlToken, reports }) {
  const [runs, setRuns] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  async function refresh() {
    setLoading(true);
    setError('');
    try {
      const response = await controlRequest('/studio/v1/reports/runs', { token: controlToken });
      setRuns(response.runs ?? []);
    } catch {
      setError('Could not load report runs.');
    } finally {
      setLoading(false);
    }
  }
  return (
    <details className="rounded-lg border p-3" onToggle={(event) => {
      if (event.currentTarget.open && !runs && !loading) void refresh();
    }}>
      <summary className="cursor-pointer text-sm font-medium">Scheduled report history</summary>
      <div className="mt-3 space-y-2">
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {loading && <p role="status" className="text-sm text-muted-foreground">Loading scheduled runs…</p>}
        {!loading && runs?.length === 0 && <p className="text-sm text-muted-foreground">No scheduled reports have run yet.</p>}
        {runs?.length > 0 && <ul className="divide-y">
          {runs.map((run) => (
            <li key={run.id} className="grid gap-1 py-2 text-sm sm:grid-cols-[minmax(0,1fr)_auto]">
              <span className="break-words">{reports.find(({ key }) => key === run.reportKey)?.name ?? run.reportKey}</span>
              <span className="text-muted-foreground">{run.occurrence} · Version {run.configVersion} · {reportRunState[run.status] ?? run.status}
                {run.failureCode === 'NO_ACTIVE_ADMINS' && ' · No active company administrator'}
                {run.failureCode === 'REPORT_FAILED' && ' · Report could not run'}
              </span>
            </li>
          ))}
        </ul>}
        <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={loading}>Refresh runs</Button>
      </div>
    </details>
  );
}

export function ReportsEditor({ controlToken, draft, onSaved }) {
  const entries = draft?.reports ?? [];
  return (
    <div className="grid gap-4">
    <StudioListEditor
      title="Reports"
      description="Choose columns and exact match filters. Group results to count records by category, status or another supported field."
      entries={entries}
      idOf={(report) => report.key}
      newEntry={(current) => ({ key: slugKey('new report', current.map((report) => report.key)), name: 'New report', entity: 'inventory', columns: ['item_code', 'available'], filters: {} })}
      summarize={(report) => `${report.name}: ${labelOf(REPORT_DATASETS, report.entity)} - ${report.groupBy
        ? `count by ${reportColumnLabel(report.entity, report.groupBy)}`
        : (Array.isArray(report.columns) ? report.columns : []).map((column) => reportColumnLabel(report.entity, column)).join(', ') || 'no columns'}`}
      addLabel="Add report"
      emptyText="No reports yet."
      save={(report) => {
        const columns = datasetOf(report.entity)?.columns ?? [];
        const filters = Object.fromEntries(Object.entries(report.filters ?? {}).map(([key, value]) => {
          const numeric = columns.some((column) => column.value === key && column.type === 'number');
          if (!numeric || typeof value === 'number') return [key, value];
          const number = Number(value);
          if (typeof value !== 'string' || !value.trim() || !Number.isFinite(number)) {
            throw new Error(`Enter a number for ${reportColumnLabel(report.entity, key)}.`);
          }
          return [key, number];
        }));
        const payload = { ...report, filters };
        if (report.schedule && !studioReportSchedule(report.schedule)) throw new Error('Choose a company location for the schedule.');
        if (report.expressions?.length && !studioReportDefinition(payload)) {
          throw new Error('Give each calculated column a unique name and use a valid formula with numeric fields from this report.');
        }
        return post(controlToken, '/studio/v1/reports', payload);
      }}
      remove={(key) => del(controlToken, `/studio/v1/reports/${encodeURIComponent(key)}`)}
      onSaved={onSaved}
      renderEntry={(report, set, { isNew, others }) => {
        const dataset = datasetOf(report.entity);
        return (
          <>
            <div className="grid gap-3 md:grid-cols-2">
              <Text label="Report name" value={report.name} onChange={(name) => set(isNew ? { name, key: slugKey(name, others.map((other) => other.key)) } : { name })} />
              <Choice label="About" value={report.entity} options={dataset ? REPORT_DATASETS : [...REPORT_DATASETS, { value: report.entity, label: report.entity }]}
                onChange={(entity) => set({ entity, columns: (datasetOf(entity)?.columns ?? []).slice(0, 2).map((column) => column.value),
                  filters: {}, groupBy: undefined, view: undefined })} />
            </div>
            {dataset && <>
              <Choice label="Group results by" value={report.groupBy ?? ''} options={[
                { value: '', label: 'Do not group' }, ...dataset.columns.filter(({ groupable }) => groupable),
              ]} onChange={(groupBy) => set({ groupBy: groupBy || undefined, view: groupBy ? report.view : undefined })} />
              {report.groupBy ? <Choice label="Display" value={report.view ?? 'table'}
                options={[{ value: 'table', label: 'Table' }, { value: 'bar', label: 'Table with bars' }]}
                onChange={(view) => set({ view })} />
                : <ChipPicker label="Columns" options={dataset.columns} value={report.columns ?? []} onChange={(columns) => set({ columns })} />}
              <ReportFilters dataset={dataset} filters={report.filters} onChange={(filters) => set({ filters })} />
              <ReportExpressions dataset={dataset} expressions={report.expressions} grouped={Boolean(report.groupBy)}
                onChange={(expressions) => set({ expressions: expressions.length ? expressions : undefined })} />
              <ReportSchedule controlToken={controlToken} schedule={report.schedule}
                onChange={(schedule) => set({ schedule })} />
            </>}
            <Advanced>
              <Text label="Technical key" mono value={report.key} onChange={(key) => isNew && set({ key })} />
              <Text label="Column keys (comma separated)" mono value={Array.isArray(report.columns) ? report.columns.join(', ') : ''} onChange={(raw) => set({ columns: raw.split(',').map((part) => part.trim()).filter(Boolean) })} />
            </Advanced>
          </>
        );
      }}
    />
    <ReportRunHistory key={controlToken} controlToken={controlToken} reports={entries} />
    </div>
  );
}

// ---- automations --------------------------------------------------------------

const LIVE_AUTOMATION_EVENTS = new Set(AUTOMATION_EVENTS.map(({ value }) => value));

export function AutomationsEditor({ controlToken, draft, onSaved }) {
  const entries = draft?.automations ?? [];
  return (
    <div className="grid gap-4">
    <StudioListEditor
      title="Automations"
      description="Send reminders or create Exception Inbox tasks for company admins on a schedule or when an event occurs."
      entries={entries}
      idOf={(automation) => automation.key}
      newEntry={(current) => ({ key: slugKey('new automation', current.map((automation) => automation.key)), name: 'New automation', trigger: 'event', expression: 'inventory.low_stock', actionKey: 'SEND_NOTIFICATION' })}
      summarize={(automation) => `${automation.name}: ${describeAutomation(automation)}`}
      addLabel="Add automation"
      emptyText="No automations yet."
      save={(automation) => post(controlToken, '/studio/v1/automations', automation)}
      remove={(key) => del(controlToken, `/studio/v1/automations/${encodeURIComponent(key)}`)}
      onSaved={onSaved}
      renderEntry={(automation, set, { isNew, others }) => {
        const list = automation.trigger === 'schedule' ? AUTOMATION_SCHEDULES : AUTOMATION_EVENTS;
        const options = list.some((entry) => entry.value === automation.expression) ? list : [...list, { value: automation.expression, label: automation.expression }];
        const supportsLive = automation.trigger === 'schedule' || LIVE_AUTOMATION_EVENTS.has(automation.expression);
        return (
          <>
            <Text label="Automation name" value={automation.name} onChange={(name) => set(isNew ? { name, key: slugKey(name, others.map((other) => other.key)) } : { name })} />
            <div className="grid gap-3 md:grid-cols-3">
              <Choice label="Starts" value={automation.trigger} options={[{ value: 'event', label: 'When something happens' }, { value: 'schedule', label: 'On a schedule' }]}
                onChange={(trigger) => set({ trigger, expression: (trigger === 'schedule' ? AUTOMATION_SCHEDULES : AUTOMATION_EVENTS)[0].value, enforce: undefined })} />
              <Choice label={automation.trigger === 'schedule' ? 'When' : 'What happens'} value={automation.expression} options={options} onChange={(expression) => set({
                expression, enforce: automation.trigger === 'schedule' || LIVE_AUTOMATION_EVENTS.has(expression) ? automation.enforce : undefined,
              })} />
              <Choice label="Then" value={automation.actionKey} options={AUTOMATION_ACTIONS.some((entry) => entry.value === automation.actionKey) ? AUTOMATION_ACTIONS : [...AUTOMATION_ACTIONS, { value: automation.actionKey, label: automation.actionKey }]} onChange={(actionKey) => set({ actionKey, enforce: undefined })} />
            </div>
            {supportsLive && ['SEND_NOTIFICATION', 'CREATE_TASK'].includes(automation.actionKey) && (
              <label className="flex items-center gap-2 text-sm">
                <Checkbox checked={automation.enforce === true} onCheckedChange={(checked) => set({ enforce: checked === true })} />
                {automation.actionKey === 'CREATE_TASK' ? 'Create tasks after publishing'
                  : automation.trigger === 'schedule' ? 'Send after publishing, using the company timezone' : 'Send for new events after publishing'}
              </label>
            )}
            {automation.trigger === 'event' && automation.expression === 'item.near_expiry' && (
              <p className="text-sm text-muted-foreground">Admins receive one reminder per stocked lot, location, and expiry date within the next 30 days.</p>
            )}
            {automation.trigger === 'event' && automation.expression === 'inventory.low_stock' && (
              <p className="text-sm text-muted-foreground">Admins are notified when the worker sees on-hand stock at or below the location’s reorder minimum. Stock must recover before another alert is sent.</p>
            )}
            <Advanced>
              <Text label="Technical key" mono value={automation.key} onChange={(key) => isNew && set({ key })} />
              <Text label="Event or schedule expression" mono value={automation.expression} onChange={(expression) => set({ expression })} />
              <Text label="Action key" mono value={automation.actionKey} onChange={(actionKey) => set({ actionKey })} />
            </Advanced>
          </>
        );
      }}
    />
    <AutomationRunHistory key={controlToken} controlToken={controlToken} />
    </div>
  );
}

const AUTOMATION_RUN_STATUS = {
  PENDING: 'Pending', DELIVERED: 'Delivered', CANCELLED: 'Cancelled', DEAD_LETTER: 'Failed after retries',
};

function AutomationRunHistory({ controlToken }) {
  const [history, setHistory] = useState(null);
  const [refresh, setRefresh] = useState(0);
  const [retrying, setRetrying] = useState(null);
  const [retryResult, setRetryResult] = useState(null);
  useEffect(() => {
    let active = true;
    controlRequest('/studio/v1/automations/runs', { token: controlToken })
      .then(({ runs }) => { if (active) setHistory({ runs }); })
      .catch((error) => { if (active) setHistory({ error: error.message }); });
    return () => { active = false; };
  }, [controlToken, refresh]);

  async function retryRun(run) {
    setRetrying(run.id);
    setRetryResult(null);
    try {
      await post(controlToken, `/studio/v1/automations/runs/${encodeURIComponent(run.id)}/retry`, { finishedAt: run.finishedAt });
      setRetryResult({ message: 'Retry queued.' });
      setRefresh((version) => version + 1);
    } catch (error) {
      setRetryResult({ error: error.message });
    } finally {
      setRetrying(null);
    }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <CardTitle className="text-base">Recent automation runs</CardTitle>
        <Button type="button" size="sm" variant="outline" onClick={() => { setHistory(null); setRefresh((version) => version + 1); }}>Refresh</Button>
      </CardHeader>
      <CardContent>
        {!history && <p role="status" className="text-sm text-muted-foreground">Loading runs…</p>}
        {history?.error && <p role="alert" className="text-sm text-destructive">{history.error}</p>}
        {retryResult?.error && <p role="alert" className="text-sm text-destructive">{retryResult.error}</p>}
        {retryResult?.message && <p role="status" className="text-sm">{retryResult.message}</p>}
        {history?.runs?.length === 0 && <p className="text-sm text-muted-foreground">No automation runs yet.</p>}
        {history?.runs?.length > 0 && (
          <ul className="divide-y">
            {history.runs.map((run) => (
              <li key={run.id} className="flex flex-wrap justify-between gap-2 py-2 text-sm">
                <div>
                  <p className="font-medium">{run.name}</p>
                  <p className="text-muted-foreground">{LIVE_AUTOMATION_EVENTS.has(run.expression) ? labelOf(AUTOMATION_EVENTS, run.expression) : run.occurrence} · Configuration {run.configVersion}</p>
                  {LIVE_AUTOMATION_EVENTS.has(run.expression) && <p className="text-muted-foreground">{new Date(run.createdAt).toLocaleString()}</p>}
                </div>
                <div>
                  <p>{run.executionPaused ? 'Task creation paused' : run.status === 'PENDING' && run.attempts > 0 ? 'Waiting to retry'
                    : run.status === 'DELIVERED' && run.actionKey === 'CREATE_TASK' ? 'Task created' : AUTOMATION_RUN_STATUS[run.status]}</p>
                  {run.failureCode && <p className="text-muted-foreground">{run.failureCode === 'NO_ACTIVE_ADMINS' ? 'No active company admins'
                    : run.actionKey === 'CREATE_TASK' ? 'Task could not be created' : 'Notification could not be delivered'}</p>}
                  {run.status === 'DEAD_LETTER' && run.finishedAt && (
                    <Button type="button" variant="outline" size="sm" aria-label={`Retry ${run.name}`} disabled={retrying !== null} onClick={() => retryRun(run)}>
                      {retrying === run.id ? 'Queuing…' : 'Retry'}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

// ---- mobile app policy --------------------------------------------------------

export function MobilePolicyEditor({ controlToken, draft, onSaved }) {
  const entries = draft?.mobilePolicies ?? [];
  const freeRole = (current) => ROLE_OPTIONS.find((role) => !current.some((policy) => policy.role === role.value))?.value;
  return (
    <StudioListEditor
      title="Mobile app, per role"
      description="Choose each role’s screens and which downloaded data the app can show offline. The time limit applies to downloaded data."
      entries={entries}
      idOf={(policy) => policy.role}
      canAdd={entries.length < ROLE_OPTIONS.length}
      newEntry={(current) => ({ role: freeRole(current) ?? 'STORE_USER', offlineMaxHours: 12, syncScope: ['stock'], navigation: ['dashboard', 'stock'], encryptedLocalStore: true })}
      summarize={(policy) => `${labelOf(ROLE_OPTIONS, policy.role)}: ${policy.navigation.map((screen) => labelOf(MOBILE_SCREENS, screen)).join(', ')} · offline up to ${policy.offlineMaxHours} h`}
      addLabel="Add a role"
      emptyText="No role has mobile settings yet."
      save={(policy) => post(controlToken, '/studio/v1/mobile-policy', policy)}
      remove={(role) => del(controlToken, `/studio/v1/mobile-policy/${encodeURIComponent(role)}`)}
      onSaved={onSaved}
      renderEntry={(policy, set, { isNew }) => (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            {isNew
              ? <Choice label="Role" value={policy.role} options={ROLE_OPTIONS.filter((role) => role.value === policy.role || !entries.some((entry) => entry.role === role.value))} onChange={(role) => set({ role })} />
              : <p className="grid gap-1 text-xs"><span className="font-medium text-muted-foreground">Role</span><span className="py-2 text-sm font-medium">{labelOf(ROLE_OPTIONS, policy.role)}</span></p>}
            <Choice label="Show downloaded data for up to" value={String(policy.offlineMaxHours)}
              options={[...new Set([0, ...OFFLINE_HOURS_OPTIONS, Number(policy.offlineMaxHours)])].sort((a, b) => a - b).map((hours) => ({ value: String(hours), label: hours === 0 ? 'Online only' : `${hours} hours` }))}
              onChange={(hours) => set({ offlineMaxHours: Number(hours) })} />
          </div>
          <ChipPicker label="Screens in the app (in this order)" options={MOBILE_SCREENS} value={policy.navigation} onChange={(navigation) => set({ navigation })} />
          <ChipPicker label="Download for offline use" options={MOBILE_SCREENS} value={policy.syncScope} onChange={(syncScope) => set({ syncScope })} />
          <Advanced>
            <Text label="Navigation keys (comma separated)" mono value={policy.navigation.join(', ')} onChange={(raw) => set({ navigation: raw.split(',').map((part) => part.trim()).filter(Boolean) })} />
            <Text label="Sync scope keys (comma separated)" mono value={policy.syncScope.join(', ')} onChange={(raw) => set({ syncScope: raw.split(',').map((part) => part.trim()).filter(Boolean) })} />
            <Text label="Offline hours (any number)" type="number" value={String(policy.offlineMaxHours)} onChange={(hours) => set({ offlineMaxHours: Number(hours) })} />
          </Advanced>
        </>
      )}
    />
  );
}

// ---- approval workflows -------------------------------------------------------

function WorkflowSimulator({ controlToken, models }) {
  const [key, setKey] = useState(models[0]?.key ?? '');
  const [value, setValue] = useState('150000');
  const [result, setResult] = useState('');
  const [error, setError] = useState('');
  const chosen = models.find((model) => model.key === key) ?? models[0];
  async function run() {
    setError('');
    setResult('');
    try {
      const response = await post(controlToken, '/studio/v1/workflows/simulate', { key: chosen?.key, value: Number(value) });
      const auto = response.simulation.outcome === 'auto_approve';
      const reviewer = labelOf(ROLE_OPTIONS, response.simulation.reviewerRole ?? 'BRANCH_MANAGER').toLowerCase();
      setResult(auto
        ? chosen.target === 'count' ? 'The regular independent count review applies.' : 'This limit does not require review.'
        : `This limit requires review by a ${reviewer}.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Check failed');
    }
  }
  if (!models.length) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Try an amount</CardTitle>
        <p className="text-xs text-muted-foreground">See what the published approval would do with a given value. Save and publish first if you just changed it.</p>
      </CardHeader>
      <CardContent className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
        <Choice label="Approval" value={chosen?.key ?? ''} options={models.map((model) => ({ value: model.key, label: model.name }))} onChange={setKey} />
        <Text label={chosen?.target === 'count' ? 'Estimated variance value (₹)' : 'Value (₹)'} type="number" value={value} onChange={setValue} />
        <Button type="button" variant="outline" onClick={run}>Check</Button>
        {result && <p aria-live="polite" className="text-sm md:col-span-3">{result}</p>}
        {error && <p role="alert" className="text-sm text-destructive md:col-span-3">{error}</p>}
      </CardContent>
    </Card>
  );
}

function workflowKey(target, others) {
  const taken = new Set(others.map((model) => model.key));
  let key = `${target}.approval`;
  for (let n = 2; taken.has(key); n += 1) key = `${target}.approval_${n}`;
  return key;
}

export function WorkflowsEditor({ controlToken, draft, onSaved }) {
  const models = (draft?.workflows ?? []).map(workflowToModel);
  return (
    <div className="grid gap-4">
      <StudioListEditor
        title="Approval limits"
        description="Enable a limit for live commands and publish it. Commands above the limit require a reviewer. Existing approval rules can still require review."
        entries={models}
        idOf={(model) => model.key}
        newEntry={(current) => {
          const target = WORKFLOW_TARGETS.find((entry) => !current.some((model) => model.target === entry.value))?.value ?? 'transfer';
          return { key: workflowKey(target, current), name: `${labelOf(WORKFLOW_TARGETS, target)} approval`, version: 1, target, threshold: '100000', approverRole: 'BRANCH_MANAGER' };
        }}
        summarize={(model) => `${model.name}: ${describeWorkflow(model)}`}
        addLabel="Add approval limit"
        emptyText="No approval limits yet."
        save={(model) => post(controlToken, '/studio/v1/workflows', modelToWorkflow(model))}
        remove={(key) => del(controlToken, `/studio/v1/workflows/${encodeURIComponent(key)}`)}
        onSaved={onSaved}
        renderEntry={(model, set, { isNew, others }) => (
          <>
            <div className="grid gap-3 md:grid-cols-2">
              <Text label="Name" value={model.name} onChange={(name) => set({ name })} />
              {isNew
                ? <Choice label="For" value={model.target} options={WORKFLOW_TARGETS} onChange={(target) => set({ target, key: workflowKey(target, others), name: `${labelOf(WORKFLOW_TARGETS, target)} approval` })} />
                : <p className="grid gap-1 text-xs"><span className="font-medium text-muted-foreground">For</span><span className="py-2 text-sm">{labelOf(WORKFLOW_TARGETS, model.target)}</span></p>}
              <Text label={model.target === 'count' ? 'Variance value threshold (₹)' : 'Approval threshold (₹)'} type="number" value={model.threshold} onChange={(threshold) => set({ threshold })} />
              <Choice label="Above that, who approves" value={model.approverRole} options={ROLE_OPTIONS.filter((role) => ['ADMIN', 'ADMIN_USER', 'BRANCH_MANAGER'].includes(role.value))} onChange={(approverRole) => set({ approverRole })} />
            </div>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={model.enforce === true} onCheckedChange={(checked) => set({ enforce: checked === true })} />
              Enforce on live commands after publishing
            </label>
            {model.target === 'count' && (
              <p className="text-xs text-muted-foreground">
                All counts still need an independent reviewer. The limit uses the latest known purchase cost to value the difference. If the cost is missing, the highest published reviewer role applies to a nonzero difference.
              </p>
            )}
            <p className="text-xs text-muted-foreground">{describeWorkflow(model)}</p>
            <Advanced>
              <Text label="Technical key" mono value={model.key} onChange={(key) => isNew && set({ key })} />
              <Text label="Version" type="number" value={String(model.version)} onChange={(version) => set({ version: Number(version) })} />
            </Advanced>
          </>
        )}
      />
      <WorkflowSimulator controlToken={controlToken} models={models} />
    </div>
  );
}

export { NotLiveNote };

// ---- extra stock column -------------------------------------------------------

/** Adds a plain value column to the stock table (shown with its default until filled). */
export function StockExtraColumnCard({ controlToken, draft, onSaved }) {
  const taken = (draft?.page?.columns ?? []).map((column) => column.key);
  const [name, setName] = useState('');
  const [type, setType] = useState('number');
  const [defaultValue, setDefaultValue] = useState('0');
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const autoKey = slugKey(name || 'column', [...taken, 'item_code']);
  async function add() {
    if (!name.trim()) { setError('Give the column a name.'); return; }
    setSaving(true);
    setError('');
    try {
      await post(controlToken, '/studio/v1/draft/stock/columns', { name: name.trim(), key: key || autoKey, type, defaultValue: type === 'number' ? Number(defaultValue) || 0 : defaultValue });
      setName('');
      setKey('');
      await onSaved?.();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not add the column');
    } finally {
      setSaving(false);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Add an empty column to the stock table</CardTitle>
        <p className="text-xs text-muted-foreground">For example Minimum stock. It appears in the stock table with the default value; move, rename or hide it in Table columns above.</p>
      </CardHeader>
      <CardContent className="grid gap-3 md:grid-cols-[1fr_1fr_1fr_auto] md:items-end">
        <Text label="Column name" value={name} onChange={setName} placeholder="Minimum stock" />
        <Choice label="Kind of value" value={type} options={FIELD_TYPE_OPTIONS.filter((option) => ['number', 'text'].includes(option.value))} onChange={setType} />
        <Text label="Shown when empty" value={defaultValue} onChange={setDefaultValue} />
        <Button type="button" onClick={add} disabled={saving}>{saving ? 'Adding…' : 'Add column'}</Button>
        <Advanced>
          <Text label={`Technical key (blank = ${autoKey})`} mono value={key} onChange={setKey} />
        </Advanced>
        {error && <p role="alert" className="text-sm text-destructive md:col-span-4">{error}</p>}
      </CardContent>
    </Card>
  );
}

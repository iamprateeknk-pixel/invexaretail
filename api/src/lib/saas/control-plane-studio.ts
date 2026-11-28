import { randomUUID } from 'node:crypto';
import { FormulaError, validateFormula } from '../formula.js';
import { ACTION_REGISTRY, MODULE_REGISTRY, TABLE_RULES } from './control-plane-defaults.js';
import { clonePage, ControlPlaneError, normalizeColumnRoles, nowIso, pageTableColumns } from './control-plane-values.js';
import type { ScopeContext, CompanyRecord, FieldDefinition, ColumnDefinition, PageDefinition, ConfigurationVersion, WorkflowDefinition, RuleDefinition, ReportDefinition, AutomationDefinition, DraftEntryKind, MobilePolicy, TableKey, AuditEvent, ConfigStatus } from './control-plane.js';
import type { ControlPlaneStore } from './control-plane-store.js';
import { workflowApprovalPolicy } from './workflow-approval-policy.js';
import { ruleConditionMatches, validateLiveStudioRule } from './live-studio-rules.js';
import { validateLiveAutomation } from './studio-automation-config.js';
import { canViewStudioReports, studioReportDefinition } from './studio-report-config.js';

function validateLiveApproval(workflow: WorkflowDefinition): void {
  try {
    workflowApprovalPolicy(workflow);
  } catch (error) {
    throw new ControlPlaneError(error instanceof Error ? error.message : 'Invalid live approval workflow.', 'INVALID_WORKFLOW', 400);
  }
}

/** Cross-calls the studio area needs from the facade (they stay on ControlPlane). */
export interface ControlPlaneStudioHost {
  requireCompany(companyId: string): CompanyRecord;
  blankConfig(companyId: string, authorId: string, version: number, status: ConfigStatus): ConfigurationVersion;
  auditEvent(input: Omit<AuditEvent, 'id' | 'timestamp'>): AuditEvent;
  assertFeature(companyId: string, featureKey: string): void;
  assertBillingWritable(companyId: string): void;
  isFeatureEnabled(companyId: string, featureKey: string): boolean;
}

function validateRuleForPublish(rule: RuleDefinition): void {
  try {
    validateLiveStudioRule(rule);
  } catch (error) {
    throw new ControlPlaneError(error instanceof Error ? error.message : 'Invalid live rule.', 'INVALID_RULE', 400);
  }
}

function validateAutomationForPublish(automation: AutomationDefinition): void {
  try {
    validateLiveAutomation(automation);
  } catch (error) {
    throw new ControlPlaneError(error instanceof Error ? error.message : 'Invalid live automation.', 'INVALID_AUTOMATION', 400);
  }
}

function validateReport(report: ReportDefinition): void {
  if (!report || typeof report.key !== 'string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(report.key)
    || typeof report.name !== 'string' || !report.name.trim() || report.name.length > 160 || !studioReportDefinition(report)) {
    throw new ControlPlaneError('Choose a supported dataset, columns, typed filters, grouping, and valid calculated columns.', 'INVALID_REPORT', 400);
  }
}

export function validateStudioRelease(version: ConfigurationVersion): void {
  for (const workflow of version.workflows ?? []) validateLiveApproval(workflow);
  for (const rule of version.rules ?? []) validateRuleForPublish(rule);
  for (const automation of version.automations ?? []) validateAutomationForPublish(automation);
  for (const report of version.reports ?? []) validateReport(report);
}

export type StudioRollbackOptions = { targetVersionId?: string; reason?: string };

function ruleOutcomeAction(outcome: Record<string, unknown>): string {
  if (typeof outcome.action === 'string') return outcome.action;
  const [first] = Object.values(outcome);
  return String(first ?? '');
}

function resolveStockPage(source: PageDefinition, role: string, mobile = false): PageDefinition {
  const page = clonePage(source);
  const visible = (column: ColumnDefinition) => column.visible && (!column.visibleRoles || column.visibleRoles.includes(role))
    && (!mobile || column.mobileEnabled);
  page.columns = page.columns.filter(visible);
  for (const [key, columns] of Object.entries(page.tables ?? {})) page.tables![key] = columns.filter(visible);
  page.actions = page.actions.filter((action) => action.enabled && (!action.visibleRoles || action.visibleRoles.includes(role)));
  return page;
}

/** Draft configuration studio: columns, fields, formulas, layouts, publish/rollback (area S5 of the ControlPlane facade). */
export class ControlPlaneStudio {
  constructor(
    private readonly store: ControlPlaneStore,
    private readonly host: ControlPlaneStudioHost,
  ) {}

  ensureDraft(scope: ScopeContext): ConfigurationVersion {
    const companyId = this.requireLockedCompany(scope);
    const existing = this.store.drafts.get(companyId);
    if (existing) return existing;
    const published = this.store.published.get(companyId) ?? this.host.blankConfig(companyId, scope.actorId, 1, 'published');
    const draft: ConfigurationVersion = {
      ...JSON.parse(JSON.stringify(published)) as ConfigurationVersion,
      id: randomUUID(),
      version: published.version + 1,
      status: 'draft' as const,
      authorId: scope.actorId,
      parentVersion: published.version,
      publishedAt: null,
      createdAt: nowIso(),
    };
    delete draft.editorIds;
    delete draft.releaseReview;
    delete draft.releaseSchedule;
    this.store.drafts.set(companyId, draft);
    return draft;
  }

  private recordDraftEdit(draft: ConfigurationVersion, scope: ScopeContext): ConfigurationVersion {
    draft.editorIds = [...new Set([...(draft.editorIds ?? []), scope.actorId])].sort();
    return draft;
  }

  requireLockedCompany(scope: ScopeContext): string {
    if (scope.sessionType !== 'control' || !scope.companyId || !scope.companySessionId) {
      throw new ControlPlaneError('Hard-locked company control session required', 'SESSION_REQUIRED', 401);
    }
    const session = this.store.sessions.get(scope.companySessionId);
    if (!session || session.status !== 'active' || session.companyId !== scope.companyId) {
      throw new ControlPlaneError('Company control session is closed', 'SESSION_CLOSED', 401);
    }
    return scope.companyId;
  }

  addStockColumn(scope: ScopeContext, input: {
    name: string;
    key: string;
    type: string;
    required?: boolean;
    defaultValue?: unknown;
    placement?: string;
    visibleRoles?: string[];
    editableRoles?: string[];
  }): ConfigurationVersion {
    const companyId = this.requireLockedCompany(scope);
    this.host.assertBillingWritable(companyId);
    this.host.assertFeature(companyId, 'INVENTORY');
    if (!this.store.plans.get(this.host.requireCompany(companyId).planId)?.capabilities.custom_fields) {
      throw new ControlPlaneError('Custom fields are not entitled', 'FEATURE_NOT_ENTITLED', 403);
    }
    const draft = this.ensureDraft(scope);
    if (draft.page.columns.some((column) => column.key === input.key) || input.key === 'item_code') {
      throw new ControlPlaneError('Reserved or duplicate field key', 'RESERVED_FIELD', 400);
    }
    const field: FieldDefinition = {
      id: randomUUID(),
      companyId,
      entityType: 'stock',
      fieldKey: input.key,
      label: input.name,
      dataType: input.type,
      required: Boolean(input.required),
      defaultValue: input.defaultValue ?? 0,
      placement: input.placement ?? 'after:available',
      visibleRoles: input.visibleRoles ?? ['ADMIN', 'BRANCH_MANAGER'],
      editableRoles: input.editableRoles ?? ['ADMIN'],
      sortFilter: true,
      exportEnabled: true,
      mobileEnabled: true,
      status: 'active',
    };
    draft.fields.push(field);
    const column: ColumnDefinition = {
      key: input.key,
      label: input.name,
      type: input.type,
      source: 'custom',
      visible: true,
      exportEnabled: true,
      mobileEnabled: true,
      visibleRoles: field.visibleRoles,
    };
    const afterIndex = draft.page.columns.findIndex((entry) => entry.key === 'available');
    if (afterIndex >= 0) draft.page.columns.splice(afterIndex + 1, 0, column);
    else draft.page.columns.push(column);
    return this.recordDraftEdit(draft, scope);
  }

  // Generic Field Builder (blueprint §16 "Field builder"): works across any
  // entity type, not only the stock page. addStockColumn() above is kept
  // as-is for backward compatibility (it also mirrors into page.columns,
  // which only the stock page renders today) - this is the path for
  // fields on entities that don't have a page-rendering surface yet.

  addField(scope: ScopeContext, input: {
    entityType: string;
    key: string;
    name: string;
    type: string;
    required?: boolean;
    defaultValue?: unknown;
    visibleRoles?: string[];
    editableRoles?: string[];
    // true = edit the existing field with this entity + key instead of refusing the duplicate.
    replace?: boolean;
  }): ConfigurationVersion {
    const companyId = this.requireLockedCompany(scope);
    this.host.assertBillingWritable(companyId);
    if (!this.store.plans.get(this.host.requireCompany(companyId).planId)?.capabilities.custom_fields) {
      throw new ControlPlaneError('Custom fields are not entitled', 'FEATURE_NOT_ENTITLED', 403);
    }
    if (!/^[a-z][a-z0-9_]{0,59}$/.test(input.key)) throw new ControlPlaneError('Field key must be lowercase letters, numbers and _', 'INVALID_FIELD_KEY', 400);
    if (!input.name.trim()) throw new ControlPlaneError('Every field needs a name', 'INVALID_FIELD_NAME', 400);
    const draft = this.ensureDraft(scope);
    const existing = draft.fields.findIndex((entry) => entry.entityType === input.entityType && entry.fieldKey === input.key);
    if (existing >= 0 && !input.replace) {
      throw new ControlPlaneError('Duplicate field key for this entity', 'RESERVED_FIELD', 400);
    }
    const field: FieldDefinition = {
      id: randomUUID(),
      companyId,
      entityType: input.entityType,
      fieldKey: input.key,
      label: input.name,
      dataType: input.type,
      required: Boolean(input.required),
      defaultValue: input.defaultValue ?? null,
      visibleRoles: input.visibleRoles ?? ['ADMIN', 'BRANCH_MANAGER'],
      editableRoles: input.editableRoles ?? ['ADMIN'],
      sortFilter: true,
      exportEnabled: true,
      mobileEnabled: true,
      status: 'active',
    };
    if (existing >= 0) draft.fields[existing] = { ...field, id: draft.fields[existing].id };
    else draft.fields.push(field);
    return this.recordDraftEdit(draft, scope);
  }

  tableColumnsOf(draft: ConfigurationVersion, table: TableKey): ColumnDefinition[] {
    return pageTableColumns(draft.page, table);
  }

  setTableColumnsOf(draft: ConfigurationVersion, table: TableKey, columns: ColumnDefinition[]): void {
    if (table === 'stock') draft.page.columns = columns;
    else {
      draft.page.tables ??= {};
      draft.page.tables[table] = columns;
    }
  }

  /** The draft's columns for one table (created from the built-in defaults if never edited). */

  getDraftColumns(scope: ScopeContext, table: TableKey = 'stock'): ColumnDefinition[] {
    this.requireLockedCompany(scope);
    return this.tableColumnsOf(this.ensureDraft(scope), table);
  }

  /**
   * Reorders, renames and shows/hides a table's columns (core and custom) in the draft.
   * `layout` lists column keys in the wanted order; columns left out keep their relative order
   * after the listed ones. Essential columns (item name, row action) can be renamed and moved but never hidden.
   */

  setStockColumnLayout(scope: ScopeContext, layout: Array<{ key: string; label?: string; visible?: boolean; visibleRoles?: string[] | null }>, table: TableKey = 'stock'): ConfigurationVersion {
    const companyId = this.requireLockedCompany(scope);
    this.host.assertBillingWritable(companyId);
    const draft = this.ensureDraft(scope);
    const current = this.tableColumnsOf(draft, table);
    const byKey = new Map(current.map((column) => [column.key, column]));
    const seen = new Set<string>();
    const ordered: ColumnDefinition[] = [];
    for (const entry of layout) {
      const column = byKey.get(String(entry?.key ?? ''));
      if (!column) throw new ControlPlaneError(`Unknown column "${String(entry?.key ?? '')}"`, 'COLUMN_NOT_FOUND', 404);
      if (seen.has(column.key)) throw new ControlPlaneError(`Column "${column.label}" is listed twice`, 'DUPLICATE_COLUMN', 400);
      seen.add(column.key);
      if (entry.label !== undefined) {
        const label = String(entry.label).replace(/\p{Cc}/gu, ' ').trim().slice(0, 60);
        if (!label) throw new ControlPlaneError('Every column needs a name', 'INVALID_COLUMN_LABEL', 400);
        column.label = label;
      }
      if (entry.visible !== undefined) {
        if (TABLE_RULES[table].locked.includes(column.key) && entry.visible === false) {
          throw new ControlPlaneError(`The "${column.label}" column cannot be hidden`, 'COLUMN_REQUIRED', 400);
        }
        column.visible = Boolean(entry.visible);
      }
      if (entry.visibleRoles !== undefined) {
        const roles = normalizeColumnRoles(entry.visibleRoles);
        if (roles && TABLE_RULES[table].locked.includes(column.key)) {
          throw new ControlPlaneError(`The "${column.label}" column must stay visible to every role`, 'COLUMN_REQUIRED', 400);
        }
        if (roles) column.visibleRoles = roles;
        else delete column.visibleRoles;
      }
      ordered.push(column);
    }
    this.setTableColumnsOf(draft, table, [...ordered, ...current.filter((column) => !seen.has(column.key))]);
    return this.recordDraftEdit(draft, scope);
  }

  /**
   * Adds or updates a calculated column in the draft. New columns are keyed `calc_*`; some built-in
   * columns (stock: `available`) can also be given a formula (clear it to restore the standard one).
   */

  setStockFormulaColumn(scope: ScopeContext, input: { key?: string; label: string; formula: string; type?: string }, table: TableKey = 'stock'): ConfigurationVersion {
    const companyId = this.requireLockedCompany(scope);
    this.host.assertBillingWritable(companyId);
    const label = String(input.label ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 60);
    if (!label) throw new ControlPlaneError('Give the column a name', 'INVALID_COLUMN_LABEL', 400);
    const formula = String(input.formula ?? '').trim();
    try {
      validateFormula(formula, TABLE_RULES[table].formulaFields);
    } catch (error) {
      if (error instanceof FormulaError) throw new ControlPlaneError(error.message, 'INVALID_FORMULA', 400);
      throw error;
    }
    const draft = this.ensureDraft(scope);
    const columns = this.tableColumnsOf(draft, table);
    const type = input.type === 'currency' ? 'currency' : 'number';
    const requestedKey = String(input.key ?? '').trim();
    if (requestedKey && TABLE_RULES[table].overridable.includes(requestedKey)) {
      const target = columns.find((column) => column.key === requestedKey);
      if (!target) throw new ControlPlaneError('Unknown column', 'COLUMN_NOT_FOUND', 404);
      target.formula = formula;
      target.label = label;
      return this.recordDraftEdit(draft, scope);
    }
    if (requestedKey && !/^calc_[a-z0-9_]{1,30}$/.test(requestedKey)) {
      throw new ControlPlaneError('Only calculated columns can hold a formula', 'INVALID_COLUMN_KEY', 400);
    }
    const existing = requestedKey ? columns.find((column) => column.key === requestedKey) : undefined;
    if (requestedKey && !existing) throw new ControlPlaneError('Unknown calculated column', 'COLUMN_NOT_FOUND', 404);
    if (existing) {
      existing.label = label;
      existing.formula = formula;
      existing.type = type;
      return this.recordDraftEdit(draft, scope);
    }
    if (columns.filter((column) => column.source === 'formula').length >= 12) {
      throw new ControlPlaneError('A maximum of 12 calculated columns is allowed', 'TOO_MANY_FORMULAS', 400);
    }
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'column';
    let key = `calc_${slug}`;
    for (let n = 2; columns.some((column) => column.key === key); n += 1) key = `calc_${slug}_${n}`;
    columns.push({
      key, label, type, source: 'formula', formula, visible: true, exportEnabled: true, mobileEnabled: true,
    });
    return this.recordDraftEdit(draft, scope);
  }

  /** Adds a table column that shows one of the company's item custom fields (by name). */

  addItemFieldColumn(scope: ScopeContext, input: { fieldName: string; label?: string }, table: TableKey = 'stock'): ConfigurationVersion {
    const companyId = this.requireLockedCompany(scope);
    this.host.assertBillingWritable(companyId);
    const fieldName = String(input.fieldName ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 80);
    if (!fieldName) throw new ControlPlaneError('Choose an item field', 'INVALID_ITEM_FIELD', 400);
    const draft = this.ensureDraft(scope);
    const columns = this.tableColumnsOf(draft, table);
    if (columns.some((column) => column.itemField === fieldName)) {
      throw new ControlPlaneError('This item field is already a column', 'DUPLICATE_COLUMN', 400);
    }
    if (columns.filter((column) => column.source === 'itemField').length >= 12) {
      throw new ControlPlaneError('A maximum of 12 item field columns is allowed', 'TOO_MANY_ITEM_FIELDS', 400);
    }
    const label = String(input.label ?? '').replace(/\p{Cc}/gu, ' ').trim().slice(0, 60) || fieldName;
    const slug = fieldName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'field';
    let key = `field_${slug}`;
    for (let n = 2; columns.some((column) => column.key === key); n += 1) key = `field_${slug}_${n}`;
    columns.push({ key, label, type: 'text', source: 'itemField', itemField: fieldName, visible: true, exportEnabled: true, mobileEnabled: true });
    return this.recordDraftEdit(draft, scope);
  }

  /** Removes a calculated / item-field column, or restores the standard formula of a built-in one. */

  clearStockFormula(scope: ScopeContext, key: string, table: TableKey = 'stock'): ConfigurationVersion {
    this.requireLockedCompany(scope);
    const draft = this.ensureDraft(scope);
    const columns = this.tableColumnsOf(draft, table);
    const column = columns.find((entry) => entry.key === key);
    if (!column) throw new ControlPlaneError('Unknown column', 'COLUMN_NOT_FOUND', 404);
    if (column.source === 'formula' || column.source === 'itemField') this.setTableColumnsOf(draft, table, columns.filter((entry) => entry.key !== key));
    else if (column.formula) {
      delete column.formula;
      if (column.key === 'available') column.label = 'Available';
    } else throw new ControlPlaneError('This column has no formula', 'NO_FORMULA', 400);
    return this.recordDraftEdit(draft, scope);
  }

  setActionEnabled(scope: ScopeContext, actionKey: string, enabled: boolean): ConfigurationVersion {
    const draft = this.ensureDraft(scope);
    const action = draft.page.actions.find((entry) => entry.key === actionKey);
    if (!action) throw new ControlPlaneError('Unknown action', 'ACTION_NOT_FOUND', 404);
    action.enabled = enabled;
    return this.recordDraftEdit(draft, scope);
  }

  moveTab(scope: ScopeContext, tabKey: string, order: number): ConfigurationVersion {
    const draft = this.ensureDraft(scope);
    const tab = draft.page.tabs.find((entry) => entry.key === tabKey);
    if (!tab) throw new ControlPlaneError('Unknown tab', 'TAB_NOT_FOUND', 404);
    tab.order = order;
    draft.page.tabs.sort((left, right) => left.order - right.order);
    return this.recordDraftEdit(draft, scope);
  }

  preview(scope: ScopeContext, input: { role: string; device: 'desktop' | 'tablet' | 'mobile' }): {
    role: string;
    device: string;
    page: PageDefinition;
    version: number;
  } {
    const companyId = this.requireLockedCompany(scope);
    const draft = this.store.drafts.get(companyId);
    const published = this.store.published.get(companyId) ?? this.host.blankConfig(companyId, scope.actorId, 1, 'published');
    const page = resolveStockPage((draft ?? published).page, input.role, input.device === 'mobile');
    return { role: input.role, device: input.device, page, version: draft?.version ?? published.version + 1 };
  }

  diff(companyId: string): Array<{ op: '+' | '-' | '~'; path: string; from?: unknown; to?: unknown }> {
    const published = this.store.published.get(companyId);
    const draft = this.store.drafts.get(companyId);
    if (!published || !draft) return [];
    const changes: Array<{ op: '+' | '-' | '~'; path: string; from?: unknown; to?: unknown }> = [];
    const publishedKeys = new Set(published.page.columns.map((column) => column.key));
    for (const column of draft.page.columns) {
      if (!publishedKeys.has(column.key)) changes.push({ op: '+', path: `columns.${column.key}`, to: column.label });
    }
    for (const action of draft.page.actions) {
      const previous = published.page.actions.find((entry) => entry.key === action.key);
      if (previous && previous.enabled !== action.enabled) {
        changes.push({ op: action.enabled ? '+' : '-', path: `actions.${action.key}`, from: previous.enabled, to: action.enabled });
      }
    }
    for (const kind of ['workflows', 'rules', 'automations'] as const) {
      const previousEntries = new Map((published[kind] ?? []).map((entry) => [entry.key, entry] as const));
      for (const entry of draft[kind] ?? []) {
        const previous = previousEntries.get(entry.key);
        if (JSON.stringify(previous) !== JSON.stringify(entry)) {
          changes.push({ op: previous ? '~' : '+', path: `${kind}.${entry.key}`, from: previous, to: entry });
        }
        previousEntries.delete(entry.key);
      }
      for (const [key, entry] of previousEntries) changes.push({ op: '-', path: `${kind}.${key}`, from: entry });
    }
    return changes;
  }

  publish(scope: ScopeContext): ConfigurationVersion {
    const companyId = this.requireLockedCompany(scope);
    this.host.assertBillingWritable(companyId);
    return this.publishDraft(scope, this.ensureDraft(scope));
  }

  activateScheduled(scope: ScopeContext, activation: { id: string; now: Date }): ConfigurationVersion {
    const draft = scope.companyId ? this.store.drafts.get(scope.companyId) : undefined;
    const schedule = draft?.releaseSchedule;
    if (scope.actorType !== 'system' || !draft || !schedule || schedule.id !== activation.id
      || schedule.requestedBy !== scope.actorId || schedule.status !== 'scheduled' || new Date(schedule.activateAt) > activation.now) {
      throw new ControlPlaneError('The scheduled release changed or is not due.', 'STUDIO_SCHEDULE_CHANGED', 409);
    }
    this.host.assertBillingWritable(draft.companyId);
    schedule.status = 'activated';
    schedule.activatedAt = activation.now.toISOString();
    return this.publishDraft(scope, draft);
  }

  private publishDraft(scope: ScopeContext, draft: ConfigurationVersion): ConfigurationVersion {
    const { companyId } = draft;
    const currentVersion = this.store.published.get(companyId)?.version ?? 1;
    if (draft.parentVersion !== currentVersion || draft.version !== currentVersion + 1) {
      throw new ControlPlaneError('This draft was based on an older published version. Review and reapply its changes to the current version.', 'STUDIO_CONFIG_CONFLICT', 409);
    }
    validateStudioRelease(draft);
    const diff = this.diff(companyId);
    draft.status = 'published';
    draft.publishedAt = nowIso();
    this.store.published.set(companyId, JSON.parse(JSON.stringify(draft)) as ConfigurationVersion);
    const history = this.store.versions.get(companyId) ?? [];
    history.push(JSON.parse(JSON.stringify(draft)) as ConfigurationVersion);
    this.store.versions.set(companyId, history);
    this.store.drafts.delete(companyId);
    this.store.outbox.push({ id: randomUUID(), event: 'config.published', payload: { companyId, version: draft.version }, createdAt: nowIso() });
    this.host.auditEvent({
      actorUserId: scope.actorId,
      actorType: scope.actorType,
      tenantId: scope.tenantId,
      companyId,
      sessionId: scope.companySessionId,
      action: 'CONFIG_PUBLISHED',
      entityType: 'configuration',
      entityId: String(draft.version),
      before: { parent: draft.parentVersion },
      after: { version: draft.version, diff, ...(draft.releaseReview && { review: draft.releaseReview }),
        ...(draft.releaseSchedule && { schedule: draft.releaseSchedule }) },
    });
    return draft;
  }

  rollback(scope: ScopeContext, version: number, options: StudioRollbackOptions = {}): ConfigurationVersion {
    const companyId = this.requireLockedCompany(scope);
    if (options.targetVersionId && options.targetVersionId === this.store.published.get(companyId)?.id) {
      throw new ControlPlaneError('This version is already active.', 'INVALID_ROLLBACK', 400);
    }
    const history = this.store.versions.get(companyId) ?? [];
    const target = history.find((entry) => entry.version === version && entry.status === 'published'
      && (!options.targetVersionId || options.targetVersionId === entry.id));
    if (!target) throw new ControlPlaneError('Version not found', 'VERSION_NOT_FOUND', 404);
    validateStudioRelease(target);
    const restored = {
      ...JSON.parse(JSON.stringify(target)) as ConfigurationVersion,
      id: randomUUID(),
      version: (this.store.published.get(companyId)?.version ?? version) + 1,
      parentVersion: this.store.published.get(companyId)?.version ?? version,
      authorId: scope.actorId,
      publishedAt: nowIso(),
      createdAt: nowIso(),
      status: 'published' as const,
    };
    delete restored.editorIds;
    delete restored.releaseReview;
    delete restored.releaseSchedule;
    this.store.published.set(companyId, restored);
    const draft = this.store.drafts.get(companyId);
    if (draft) {
      draft.version = restored.version + 1;
      draft.parentVersion = restored.version;
    }
    history.push(restored);
    this.host.auditEvent({
      actorUserId: scope.actorId,
      actorType: 'platform',
      tenantId: scope.tenantId,
      companyId,
      sessionId: scope.companySessionId,
      action: 'CONFIG_ROLLBACK',
      entityType: 'configuration',
      entityId: String(restored.version),
      before: { restoredFrom: version, restoredFromId: target.id },
      after: { version: restored.version, versionId: restored.id },
      reason: options.reason,
    });
    return restored;
  }

  runtimeConfig(companyId: string, role = 'ADMIN', configuration?: ConfigurationVersion | null): {
    companyId: string;
    version: number;
    page: PageDefinition;
    modules: Record<string, boolean>;
    killSwitches: Record<string, boolean>;
    mobilePolicy?: MobilePolicy;
    reports: ReportDefinition[];
  } {
    const published = (configuration === undefined ? this.store.published.get(companyId) : configuration)
      ?? this.host.blankConfig(companyId, 'system', 1, 'published');
    const page = resolveStockPage(published.page, role);
    return {
      companyId,
      version: published.version,
      page,
      modules: Object.fromEntries(
        Object.keys(MODULE_REGISTRY).map((key) => [key, this.host.isFeatureEnabled(companyId, key)]),
      ),
      killSwitches: Object.fromEntries(this.store.safety.entries()),
      mobilePolicy: published.mobilePolicies?.find((policy) => policy.role === role),
      reports: canViewStudioReports(role)
        ? structuredClone(published.reports ?? [])
        : [],
    };
  }

  moduleRegistry() {
    return { modules: MODULE_REGISTRY, actions: ACTION_REGISTRY };
  }

  setCompanyModule(scope: ScopeContext, moduleKey: string, enabled: boolean): void {
    const companyId = this.requireLockedCompany(scope);
    if (enabled && this.store.safety.get(moduleKey) === false) {
      throw new ControlPlaneError('Platform safety policy forbids enabling this feature', 'SAFETY_FLOOR', 403);
    }
    const planAllows = this.store.plans.get(this.host.requireCompany(companyId).planId)?.modules[moduleKey] === true;
    if (enabled && !planAllows && this.store.entitlements.get(companyId)?.[moduleKey] !== true) {
      throw new ControlPlaneError('Feature is not entitled', 'FEATURE_NOT_ENTITLED', 403);
    }
    const entitlements = this.store.entitlements.get(companyId) ?? {};
    entitlements[moduleKey] = enabled;
    this.store.entitlements.set(companyId, entitlements);
    const draft = this.ensureDraft(scope);
    draft.modules[moduleKey] = enabled;
    this.recordDraftEdit(draft, scope);
  }

  upsertWorkflow(scope: ScopeContext, workflow: WorkflowDefinition): ConfigurationVersion {
    const draft = this.ensureDraft(scope);
    validateLiveApproval(workflow);
    const index = draft.workflows.findIndex((entry) => entry.key === workflow.key);
    if (index >= 0) draft.workflows[index] = workflow;
    else draft.workflows.push(workflow);
    return this.recordDraftEdit(draft, scope);
  }

  simulateWorkflow(companyId: string, workflowKey: string, context: { value: number }) {
    const published = this.store.published.get(companyId);
    const workflow = published?.workflows.find((entry) => entry.key === workflowKey);
    if (!workflow) throw new ControlPlaneError('Workflow not found', 'WORKFLOW_NOT_FOUND', 404);
    const thresholdNode = workflow.graph.nodes.find((node) => node.type === 'condition');
    const amount = Number(thresholdNode?.config.amount ?? 100000);
    const reviewer = workflow.graph.nodes.find((node) => node.type === 'approval')?.config.role;
    return {
      outcome: context.value <= amount ? 'auto_approve' : 'manager_approval',
      pinnedVersion: workflow.version,
      reviewerRole: typeof reviewer === 'string' ? reviewer : 'BRANCH_MANAGER',
    };
  }

  // Generic condition/outcome evaluator: no rule key is special-cased, so a
  // rule created through the Studio Rule Builder fires the same way as a
  // seeded one. Condition keys ending in Gt/Gte/Lt/Lte compare a context
  // field numerically (e.g. `adjustmentValueGt: 10000` reads
  // `context.adjustmentValue`); every other key is an equality check. All
  // conditions on a rule must match (AND). This is deterministic on
  // purpose, per the blueprint's "do not hide behind AI" rule (§13).

  evaluateRule(companyId: string, context: Record<string, unknown>): string[] {
    const published = this.store.published.get(companyId);
    const outcomes: string[] = [];
    for (const rule of published?.rules ?? []) {
      if (ruleConditionMatches(rule.condition, context)) {
        outcomes.push(ruleOutcomeAction(rule.outcome));
      }
    }
    return outcomes;
  }

  upsertRule(scope: ScopeContext, rule: RuleDefinition): ConfigurationVersion {
    const draft = this.ensureDraft(scope);
    validateRuleForPublish(rule);
    const index = draft.rules.findIndex((entry) => entry.key === rule.key);
    if (index >= 0) draft.rules[index] = rule;
    else draft.rules.push(rule);
    return this.recordDraftEdit(draft, scope);
  }

  upsertReport(scope: ScopeContext, report: ReportDefinition): ConfigurationVersion {
    const draft = this.ensureDraft(scope);
    validateReport(report);
    const index = draft.reports.findIndex((entry) => entry.key === report.key);
    if (index >= 0) draft.reports[index] = report;
    else draft.reports.push(report);
    return this.recordDraftEdit(draft, scope);
  }

  upsertAutomation(scope: ScopeContext, automation: AutomationDefinition): ConfigurationVersion {
    const draft = this.ensureDraft(scope);
    validateAutomationForPublish(automation);
    const index = draft.automations.findIndex((entry) => entry.key === automation.key);
    if (index >= 0) draft.automations[index] = automation;
    else draft.automations.push(automation);
    return this.recordDraftEdit(draft, scope);
  }

  upsertMobilePolicy(scope: ScopeContext, policy: MobilePolicy): ConfigurationVersion {
    const draft = this.ensureDraft(scope);
    const index = draft.mobilePolicies.findIndex((entry) => entry.role === policy.role);
    const normalized: MobilePolicy = { ...policy, encryptedLocalStore: true };
    if (index >= 0) draft.mobilePolicies[index] = normalized;
    else draft.mobilePolicies.push(normalized);
    return this.recordDraftEdit(draft, scope);
  }

  /**
   * Removes one entry from the draft: a field (key = "entityType:fieldKey"), workflow, rule,
   * report, automation, or a role's mobile policy (key = role). Takes effect on the next publish.
   */

  removeDraftEntry(scope: ScopeContext, kind: DraftEntryKind, key: string): ConfigurationVersion {
    const companyId = this.requireLockedCompany(scope);
    this.host.assertBillingWritable(companyId);
    const draft = this.ensureDraft(scope);
    const before = draft[kind].length;
    if (kind === 'fields') {
      const [entityType, fieldKey] = key.split(':');
      draft.fields = draft.fields.filter((entry) => !(entry.entityType === entityType && entry.fieldKey === fieldKey));
    } else if (kind === 'mobilePolicies') {
      draft.mobilePolicies = draft.mobilePolicies.filter((entry) => entry.role !== key);
    } else {
      (draft as unknown as Record<string, Array<{ key: string }>>)[kind] = (draft[kind] as Array<{ key: string }>).filter((entry) => entry.key !== key);
    }
    if (draft[kind].length === before) throw new ControlPlaneError('That entry was not found in the draft', 'DRAFT_ENTRY_NOT_FOUND', 404);
    return this.recordDraftEdit(draft, scope);
  }

}

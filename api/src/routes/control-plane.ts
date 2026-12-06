import { type NextFunction, type Request, type Response, Router } from 'express';
import { COLUMN_ROLES, ControlPlaneError, controlPlane, isTableKey, TABLE_KEYS, type DraftEntryKind, type ScopeContext, type TableKey } from '../lib/saas/control-plane.js';
import { commitStudioRelease, finishStudioSchedule, flushControlPlanePersist, requestStudioReview, scheduleControlPlanePersist, scheduleStudioRelease, studioCompanyReviewers, studioDraftRevision, studioReviewStatus, syncOperationalCompanies, type StudioReleaseCommand } from '../lib/saas/persistence.js';
import { refreshControlPlaneFromDb, StudioConfigConflict, writeSessionRows } from '../lib/saas/control-plane-repository.js';
import { provisionOperationalTenant } from '../lib/saas/provision-tenant.js';
import { applyStripeCheckoutEvent, billingProviderName, confirmLocalStripeCheckout, createBillingCheckout, stripeAdapter, verifyStripeSignature } from '../lib/saas/billing-provider.js';
import * as enterprise from '../lib/enterprise-repository.js';
import { persistEnterpriseUser } from '../lib/persistence.js';
import { validateEmail } from '../lib/otp-auth.js';
import { defaultImportProfile, ImportProfileError, importTemplateCsv, isImportKind, lockedFieldKeys, normalizeImportProfile, profileKey, type ImportKind } from '../lib/import-profile.js';
import { resolveDatabaseUrl } from '../lib/db.js';
import { createHandoff, redeemHandoff } from '../lib/saas/session-handoff.js';
import { isAllowedOrigin, normalizeOrigin } from '../lib/cors-origins.js';
import { listStudioAutomationRuns, retryStudioAutomationRun } from '../lib/saas/studio-automation-worker.js';
import { listLocationsForCompany } from '../lib/repositories/location-repository.js';
import { listScheduledStudioReportRuns } from '../lib/repositories/studio-report-repository.js';
import type { TenantContext } from '../lib/tenant-context.js';
import { getIndustryPack } from '../lib/industry-packs.js';
import { findCompanyProfile } from '../lib/repository.js';
import { compareStudioVersions, describeStudioVersion, readStudioRuntime, readStudioVersions } from '../lib/saas/studio-versions.js';
import { studioReportSchedule } from '../lib/saas/studio-report-config.js';

function sendError(res: Response, error: unknown): void {
  if (error instanceof StudioConfigConflict) {
    res.status(409).json({ error: error.message, code: error.code });
    return;
  }
  if (error instanceof ControlPlaneError) {
    res.status(error.status).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: 'Internal control-plane error', code: 'INTERNAL_ERROR' });
}

function bearer(req: Request): string {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    throw new ControlPlaneError('Authentication required', 'UNAUTHENTICATED', 401);
  }
  return header.slice(7);
}

async function requirePlatform(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const { scope, payload, session } = await controlPlane.requireControlSessionFresh(bearer(req));
    if (payload.sessionType !== 'platform' && payload.sessionType !== 'control') {
      throw new ControlPlaneError('Platform credentials required', 'FORBIDDEN', 403);
    }
    req.controlScope = scope;
    req.controlSessionType = payload.sessionType;
    req.controlSession = session;
    next();
  } catch (error) {
    sendError(_res, error);
  }
}

function requireScope(req: Request): ScopeContext {
  if (!req.controlScope) {
    throw new ControlPlaneError('Authentication required', 'UNAUTHENTICATED', 401);
  }
  return req.controlScope;
}

async function requireLockedCompany(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { scope, payload, session } = await controlPlane.requireControlSessionFresh(bearer(req));
    if (payload.sessionType !== 'control' || !scope.companyId) {
      throw new ControlPlaneError('Hard-locked company control session required', 'SESSION_REQUIRED', 401);
    }
    req.controlScope = scope;
    req.controlSessionType = payload.sessionType;
    req.controlSession = session;
    next();
  } catch (error) {
    sendError(res, error);
  }
}

function param(req: Request, key: string): string {
  const value = req.params[key];
  return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
}

function scopedCompany(req: Request): string {
  const scope = requireScope(req);
  const companyId = scope.companyId;
  if (!companyId) throw new ControlPlaneError('Hard-locked company control session required', 'SESSION_REQUIRED', 401);
  const requested = param(req, 'companyId') || undefined;
  if (requested) controlPlane.assertCompanyScope(scope, requested);
  return companyId;
}

export const controlRouter = Router();
export const studioRouter = Router();
export const syncRouter = Router();

function persistOnSuccess(req: Request, res: Response, next: NextFunction): void {
  res.on('finish', () => {
    if (!res.locals.studioPersisted && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && res.statusCode < 400) {
      scheduleControlPlanePersist();
    }
  });
  next();
}

controlRouter.use(persistOnSuccess);
studioRouter.use(persistOnSuccess);
syncRouter.use(persistOnSuccess);
syncRouter.use(requireLockedCompany);

controlRouter.post('/auth/login', async (req: Request, res: Response) => {
  try {
    await syncOperationalCompanies().catch(() => 0);
    const email = String(req.body?.email ?? '').trim().toLowerCase();
    const password = String(req.body?.password ?? '');
    res.json({ success: true, ...controlPlane.platformLogin(email, password) });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.get('/plans', requirePlatform, (_req: Request, res: Response) => {
  res.json({ success: true, plans: controlPlane.listPlans() });
});

controlRouter.get('/companies', requirePlatform, async (_req: Request, res: Response) => {
  await syncOperationalCompanies().catch(() => 0);
  res.json({
    success: true,
    companies: [...controlPlane.companies.values()].map((company) => controlPlane.publicCompany(company)),
  });
});

controlRouter.post('/companies', requirePlatform, async (req: Request, res: Response) => {
  try {
    const scope = requireScope(req);
    const adminEmail = String(req.body?.adminEmail ?? '').trim().toLowerCase();
    if (!validateEmail(adminEmail)) {
      throw new ControlPlaneError('Admin email is required', 'INVALID_EMAIL', 400);
    }
    if (enterprise.findUserByEmail(adminEmail)) {
      throw new ControlPlaneError('Email already in use', 'EMAIL_IN_USE', 409);
    }
    const { company, temporaryPassword } = controlPlane.createCompany(scope, {
      name: String(req.body?.name ?? ''),
      planId: String(req.body?.planId ?? 'starter'),
      adminEmail,
      adminName: String(req.body?.adminName ?? 'Company Admin'),
    });
    const admin = controlPlane.companyUsers.get(company.primaryAdminId);
    if (!admin) throw new ControlPlaneError('Company admin was not created', 'INTERNAL_ERROR', 500);
    const provisioned = await provisionOperationalTenant({
      companyId: company.id,
      companyName: company.name,
      admin: {
        id: admin.id,
        email: admin.email,
        name: admin.name,
        passwordHash: admin.passwordHash,
      },
    });
    res.status(201).json({
      success: true,
      company: controlPlane.publicCompany(company),
      admin: { id: admin.id, email: admin.email, name: admin.name, temporaryPassword },
      location: provisioned.location,
    });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/sessions/select-company', requirePlatform, async (req: Request, res: Response) => {
  try {
    const companyId = String(req.body?.companyId ?? '');
    const result = controlPlane.selectCompany(requireScope(req).actorId, companyId);
    await writeSessionRows([result.session]);
    res.json({
      success: true,
      session: result.session,
      token: result.token,
      company: controlPlane.publicCompany(controlPlane.requireCompany(companyId)),
    });
  } catch (error) {
    sendError(res, error);
  }
});

// One-time handoff of a locked-company session from the admin panel to the Control Plane UI
// (different origins). Only a short code travels in the URL; see lib/saas/session-handoff.ts.
function requireHandoffOrigin(req: Request, stageOrigin: 'PUBLIC_CONTROL_URL' | 'PUBLIC_WEB_URL'): void {
  const origin = req.headers.origin;
  if (!isAllowedOrigin(origin) || (origin && process.env.INVEXA_ENV === 'staging'
    && normalizeOrigin(origin) !== normalizeOrigin(process.env[stageOrigin] ?? ''))) {
    throw new ControlPlaneError('Cross-site request rejected', 'CSRF_ORIGIN_MISMATCH', 403);
  }
}

controlRouter.post('/sessions/handoff', requireLockedCompany, async (req: Request, res: Response) => {
  try {
    requireHandoffOrigin(req, 'PUBLIC_CONTROL_URL');
    const session = req.body?.session;
    // The caller can only hand off the session it is itself authenticated with.
    if (!session || typeof session !== 'object' || (session as { controlToken?: unknown }).controlToken !== bearer(req)) {
      throw new ControlPlaneError("Handoff must carry the caller's own control session", 'INVALID_HANDOFF', 400);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({ success: true, ...await createHandoff(session) });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/sessions/handoff/exchange', async (req: Request, res: Response) => {
  try {
    requireHandoffOrigin(req, 'PUBLIC_WEB_URL');
    const session = await redeemHandoff(String(req.body?.code ?? '')) as { controlToken?: unknown } | null;
    if (!session || typeof session.controlToken !== 'string') {
      throw new ControlPlaneError('Handoff code is invalid or expired', 'HANDOFF_INVALID', 401);
    }
    await controlPlane.requireControlSessionFresh(session.controlToken);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, session });
  } catch (error) {
    sendError(res, error);
  }
});

// The Control Panel trades a linked app user's one-time code (POST /api/v1/auth/control-link/handoff)
// for the platform session it stands for. Codes minted for the web app or a company handoff fail here.
controlRouter.post('/auth/app-link/exchange', async (req: Request, res: Response) => {
  try {
    const session = await redeemHandoff(String(req.body?.code ?? ''), Date.now(), 'panel');
    if (!session) {
      throw new ControlPlaneError('Sign-in code is invalid or expired', 'HANDOFF_INVALID', 401);
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, session });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/sessions/exit', requireLockedCompany, async (req: Request, res: Response) => {
  try {
    const scope = requireScope(req);
    const sessionId = scope.companySessionId!;
    await controlPlane.exitSession(sessionId, scope.actorId);
    res.json({ success: true });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.get('/session', requireLockedCompany, (req: Request, res: Response) => {
  res.json({
    success: true,
    session: req.controlSession,
    company: controlPlane.publicCompany(controlPlane.requireCompany(requireScope(req).companyId!)),
    scope: requireScope(req),
  });
});

controlRouter.post('/companies/:companyId/suspend', requirePlatform, (req: Request, res: Response) => {
  try {
    const company = controlPlane.setCompanyStatus(requireScope(req), param(req, 'companyId'), 'suspended', String(req.body?.reason ?? 'suspended'));
    res.json({ success: true, company });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/companies/:companyId/activate', requirePlatform, (req: Request, res: Response) => {
  try {
    const company = controlPlane.setCompanyStatus(requireScope(req), param(req, 'companyId'), 'active', String(req.body?.reason ?? 'activated'));
    res.json({ success: true, company });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.put('/companies/:companyId/plan', requirePlatform, (req: Request, res: Response) => {
  try {
    const result = controlPlane.assignPlan(
      requireScope(req),
      param(req, 'companyId'),
      String(req.body?.planId ?? ''),
      String(req.body?.reason ?? 'plan change'),
    );
    res.json({ success: true, ...result, company: controlPlane.publicCompany(result.company) });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/companies/:companyId/entitlement-overrides', requirePlatform, (req: Request, res: Response) => {
  try {
    controlPlane.overrideEntitlement(
      requireScope(req),
      param(req, 'companyId'),
      String(req.body?.featureKey ?? ''),
      Boolean(req.body?.enabled),
      String(req.body?.reason ?? 'override'),
    );
    res.json({ success: true, company: controlPlane.publicCompany(controlPlane.requireCompany(param(req, 'companyId'))) });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.get('/users', requireLockedCompany, (req: Request, res: Response) => {
  res.json({ success: true, users: controlPlane.listCompanyUsers(scopedCompany(req)) });
});

controlRouter.post('/users', requireLockedCompany, async (req: Request, res: Response) => {
  try {
    const user = controlPlane.createCompanyUser(requireScope(req), {
      email: String(req.body?.email ?? ''),
      name: String(req.body?.name ?? ''),
      role: String(req.body?.role ?? 'STORE_USER'),
    });
    const assignable: enterprise.Role[] = ['ADMIN', 'ADMIN_USER', 'BRANCH_MANAGER', 'STORE_USER', 'WAREHOUSE_PICKER', 'AUDITOR', 'DIRECTOR', 'PURCHASER', 'WAREHOUSE_MANAGER'];
    if (assignable.includes(user.role as enterprise.Role) && !enterprise.findUserByEmail(user.email)) {
      const record = controlPlane.companyUsers.get(user.id);
      enterprise.createEnhancedUser({
        id: user.id,
        companyId: user.companyId,
        email: user.email,
        name: user.name,
        role: user.role as enterprise.Role,
        branchIds: [],
        locationIds: [],
        passwordHash: record?.passwordHash,
        status: user.status === 'active' ? 'active' : 'inactive',
      });
      await persistEnterpriseUser({
        id: user.id,
        name: user.name,
        email: user.email,
        passwordHash: record?.passwordHash ?? '',
        role: user.role as enterprise.Role,
        locationIds: [],
        companyId: user.companyId,
      });
    }
    res.status(201).json({ success: true, user });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/users/:userId/reset-password', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const result = controlPlane.resetPassword(requireScope(req), param(req, 'userId'));
    res.json({ success: true, ...result });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.delete('/users/:userId', requireLockedCompany, (req: Request, res: Response) => {
  try {
    controlPlane.deleteCompanyUser(requireScope(req), param(req, 'userId'));
    res.json({ success: true });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.get('/audit', requirePlatform, (req: Request, res: Response) => {
  const companyId = requireScope(req).companyId;
  const events = controlPlane.audit.filter((event) => !companyId || event.companyId === companyId);
  res.json({ success: true, events: events.slice(-200) });
});

controlRouter.get('/health', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(controlPlane.health());
});

controlRouter.post('/safety/kill-switches', requirePlatform, (req: Request, res: Response) => {
  try {
    controlPlane.setKillSwitch(
      requireScope(req),
      String(req.body?.featureKey ?? ''),
      Boolean(req.body?.enabled),
      String(req.body?.reason ?? 'safety'),
    );
    res.json({ success: true, safety: Object.fromEntries(controlPlane.safety.entries()) });
  } catch (error) {
    sendError(res, error);
  }
});

function billingPayload(companyId: string) {
  return { provider: billingProviderName(), adapter: stripeAdapter(), ...controlPlane.billingSnapshot(companyId) };
}

controlRouter.get('/billing', requireLockedCompany, (req: Request, res: Response) => {
  res.json({ success: true, ...billingPayload(scopedCompany(req)) });
});

controlRouter.post('/billing/usage', requireLockedCompany, async (req: Request, res: Response) => {
  // ULTRA P2: the explicit usage-recording endpoint increments atomically
  // in the database, so concurrent recordings sum instead of racing.
  await controlPlane.incrementUsage(scopedCompany(req), String(req.body?.meter ?? 'api_requests'), Number(req.body?.increment ?? 1));
  res.json({ success: true, ...billingPayload(scopedCompany(req)) });
});

controlRouter.post('/billing/invoices', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const invoice = controlPlane.issueInvoice(requireScope(req), scopedCompany(req));
    res.status(201).json({ success: true, invoice, ...billingPayload(scopedCompany(req)) });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/billing/invoices/:invoiceId/pay', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const invoice = controlPlane.payInvoice(requireScope(req), param(req, 'invoiceId'));
    res.json({ success: true, invoice, ...billingPayload(scopedCompany(req)) });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/billing/invoices/:invoiceId/past-due', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const invoice = controlPlane.markInvoicePastDue(requireScope(req), param(req, 'invoiceId'));
    res.json({ success: true, invoice, ...billingPayload(scopedCompany(req)) });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/billing/checkout', requireLockedCompany, async (req: Request, res: Response) => {
  try {
    const result = await createBillingCheckout(requireScope(req), scopedCompany(req), {
      successUrl: typeof req.body?.successUrl === 'string' ? req.body.successUrl : undefined,
      cancelUrl: typeof req.body?.cancelUrl === 'string' ? req.body.cancelUrl : undefined,
    });
    res.status(201).json({ success: true, ...result });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/billing/stripe/confirm', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const sessionId = String(req.body?.sessionId ?? '');
    const result = confirmLocalStripeCheckout(requireScope(req), sessionId);
    res.json({ success: true, ...result, ...billingPayload(result.invoice.companyId) });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/billing/webhooks/stripe', (req: Request, res: Response) => {
  const secret = process.env.STRIPE_WEBHOOK_SECRET || process.env.STRIPE_SECRET_KEY;
  const payload = req.rawBody ?? JSON.stringify(req.body ?? {});
  const header = String(req.headers['stripe-signature'] ?? '');
  if (!secret || !verifyStripeSignature(secret, payload, header)) {
    res.status(400).json({ error: 'Invalid Stripe signature', code: 'STRIPE_SIGNATURE_INVALID' });
    return;
  }
  try {
    const result = applyStripeCheckoutEvent((req.body ?? {}) as Record<string, unknown>);
    res.json({ success: true, ...result, ...billingPayload(result.invoice.companyId) });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/integrations/api-keys', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const key = controlPlane.createApiKey(requireScope(req), String(req.body?.name ?? 'default'), Array.isArray(req.body?.scopes) ? req.body.scopes : ['read']);
    res.status(201).json({ success: true, ...key });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/integrations/api-keys/:keyId/revoke', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const apiKey = controlPlane.revokeApiKey(requireScope(req), param(req, 'keyId'));
    res.json({ success: true, apiKey });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/integrations/api-keys/:keyId/rotate', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const key = controlPlane.rotateApiKey(requireScope(req), param(req, 'keyId'));
    res.status(201).json({ success: true, ...key });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.get('/integrations', requireLockedCompany, (req: Request, res: Response) => {
  const companyId = scopedCompany(req);
  res.json({
    success: true,
    apiKeys: [...controlPlane.apiKeys.values()].filter((key) => key.companyId === companyId).map(({ hash: _hash, ...key }) => key),
    webhooks: [...controlPlane.publicWebhooks(companyId)],
    connectors: [...controlPlane.connectors.values()].filter((connector) => connector.companyId === companyId),
  });
});

controlRouter.post('/integrations/webhooks', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const webhook = controlPlane.createWebhook(
      requireScope(req),
      String(req.body?.url ?? ''),
      Array.isArray(req.body?.events) ? req.body.events : [],
      String(req.body?.name ?? 'Ops webhook'),
    );
    res.status(201).json({ success: true, webhook });
  } catch (error) {
    sendError(res, error);
  }
});

controlRouter.post('/integrations/connectors', requireLockedCompany, (req: Request, res: Response) => {
  try {
    const connector = controlPlane.upsertConnector(requireScope(req), String(req.body?.type ?? 'pos'));
    res.status(201).json({ success: true, connector });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.use(requireLockedCompany);
const releasingCompanies = new Set<string>();
studioRouter.use((req, res, next) => {
  if (releasingCompanies.has(scopedCompany(req))) {
    return sendError(res, new ControlPlaneError('This company is publishing a configuration. Try again shortly.', 'STUDIO_CONFIG_CONFLICT', 409));
  }
  next();
});

// Which table a column edit applies to: `stock` (default) or `lots`.
export function tableOf(value: unknown): TableKey {
  const wanted = String(value ?? 'stock');
  const table = TABLE_KEYS.find((key) => key.toLowerCase() === wanted.toLowerCase());
  if (!table || !isTableKey(table)) throw new ControlPlaneError('Unknown table', 'INVALID_TABLE', 400);
  return table;
}

studioRouter.get('/draft/columns', (req: Request, res: Response) => {
  try {
    const table = tableOf(req.query.table);
    res.json({ success: true, table, columns: controlPlane.getDraftColumns(requireScope(req), table) });
  } catch (error) {
    sendError(res, error);
  }
});

// Import columns: order, names, required flags, extra header aliases and (stock import) custom columns.
function importKindOf(value: unknown): ImportKind {
  const kind = String(value ?? 'OPENING_STOCK').toUpperCase();
  if (!isImportKind(kind)) throw new ControlPlaneError('Unknown import type', 'INVALID_IMPORT_TYPE', 400);
  return kind;
}

studioRouter.get('/import-profile', (req: Request, res: Response) => {
  try {
    const companyId = scopedCompany(req);
    const kind = importKindOf(req.query.type);
    const saved = controlPlane.getImportProfile(companyId, kind);
    res.json({
      success: true,
      profile: saved ?? defaultImportProfile(kind),
      isDefault: !saved,
      templateCsv: importTemplateCsv(saved, kind),
      lockedKeys: lockedFieldKeys(kind),
    });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.put('/import-profile', (req: Request, res: Response) => {
  try {
    const companyId = scopedCompany(req);
    const kind = importKindOf(req.body?.type);
    const profile = normalizeImportProfile(req.body, kind);
    controlPlane.importProfiles.set(profileKey(companyId, kind), profile);
    controlPlane.auditEvent({
      actorUserId: requireScope(req).actorId,
      actorType: 'platform',
      tenantId: controlPlane.tenantId,
      companyId,
      sessionId: requireScope(req).companySessionId,
      action: 'IMPORT_PROFILE_UPDATED',
      entityType: 'import_profile',
      entityId: profile.importType,
      before: null,
      after: { columns: profile.fields.filter((field) => field.enabled).map((field) => field.label) },
    });
    res.json({ success: true, profile, isDefault: false, templateCsv: importTemplateCsv(profile, kind), lockedKeys: lockedFieldKeys(kind) });
  } catch (error) {
    if (error instanceof ImportProfileError) {
      res.status(400).json({ success: false, error: error.message, code: 'INVALID_IMPORT_PROFILE' });
      return;
    }
    sendError(res, error);
  }
});

studioRouter.delete('/import-profile', (req: Request, res: Response) => {
  try {
    const companyId = scopedCompany(req);
    const kind = importKindOf(req.query.type);
    controlPlane.importProfiles.delete(profileKey(companyId, kind));
    res.json({ success: true, profile: defaultImportProfile(kind), isDefault: true, templateCsv: importTemplateCsv(undefined, kind), lockedKeys: lockedFieldKeys(kind) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.get('/draft', (req: Request, res: Response) => {
  res.json({ success: true, draft: controlPlane.ensureDraft(requireScope(req)), diff: controlPlane.diff(scopedCompany(req)) });
});

studioRouter.post('/draft/stock/columns', (req: Request, res: Response) => {
  try {
    const draft = controlPlane.addStockColumn(requireScope(req), {
      name: String(req.body?.name ?? ''),
      key: String(req.body?.key ?? ''),
      type: String(req.body?.type ?? 'number'),
      required: Boolean(req.body?.required),
      defaultValue: req.body?.defaultValue ?? 0,
      placement: req.body?.placement,
      visibleRoles: req.body?.visibleRoles,
      editableRoles: req.body?.editableRoles,
    });
    res.json({ success: true, draft });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.put('/draft/stock/column-layout', (req: Request, res: Response) => {
  try {
    const layout = Array.isArray(req.body?.columns) ? req.body.columns : null;
    if (!layout) throw new ControlPlaneError('Columns list is required', 'INVALID_COLUMN_LAYOUT', 400);
    const table = tableOf(req.body?.table);
    res.json({ success: true, table, draft: controlPlane.setStockColumnLayout(requireScope(req), layout, table), columns: controlPlane.getDraftColumns(requireScope(req), table) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.put('/draft/stock/formula-columns', (req: Request, res: Response) => {
  try {
    const table = tableOf(req.body?.table);
    res.json({
      success: true,
      table,
      draft: controlPlane.setStockFormulaColumn(requireScope(req), {
        key: req.body?.key,
        label: String(req.body?.label ?? ''),
        formula: String(req.body?.formula ?? ''),
        type: req.body?.type,
      }, table),
      columns: controlPlane.getDraftColumns(requireScope(req), table),
    });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.delete('/draft/stock/formula-columns/:key', (req: Request, res: Response) => {
  try {
    const table = tableOf(req.query.table);
    res.json({ success: true, table, draft: controlPlane.clearStockFormula(requireScope(req), param(req, 'key'), table), columns: controlPlane.getDraftColumns(requireScope(req), table) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/draft/stock/item-field-columns', (req: Request, res: Response) => {
  try {
    const table = tableOf(req.body?.table);
    res.json({ success: true, table, draft: controlPlane.addItemFieldColumn(requireScope(req), { fieldName: String(req.body?.fieldName ?? ''), label: req.body?.label }, table), columns: controlPlane.getDraftColumns(requireScope(req), table) });
  } catch (error) {
    sendError(res, error);
  }
});

// Names of the company's item custom fields (the ones imports and the catalog create).
studioRouter.get('/item-fields', async (req: Request, res: Response) => {
  try {
    const companyId = scopedCompany(req);
    if (!resolveDatabaseUrl()) {
      res.json({ success: true, fields: [] });
      return;
    }
    const { prisma } = await import('../lib/db.js');
    const fields = await prisma.customFieldDefinition.findMany({ where: { companyId }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }], select: { name: true, type: true } });
    res.json({ success: true, fields });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/fields', (req: Request, res: Response) => {
  try {
    const draft = controlPlane.addField(requireScope(req), {
      entityType: String(req.body?.entityType ?? 'stock'),
      key: String(req.body?.key ?? ''),
      name: String(req.body?.name ?? ''),
      type: String(req.body?.type ?? 'text'),
      required: Boolean(req.body?.required),
      defaultValue: req.body?.defaultValue,
      visibleRoles: req.body?.visibleRoles,
      editableRoles: req.body?.editableRoles,
      replace: Boolean(req.body?.replace),
    });
    res.json({ success: true, draft });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/draft/actions/:actionKey', (req: Request, res: Response) => {
  try {
    const draft = controlPlane.setActionEnabled(requireScope(req), param(req, 'actionKey'), Boolean(req.body?.enabled));
    res.json({ success: true, draft });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/draft/tabs/:tabKey', (req: Request, res: Response) => {
  try {
    const draft = controlPlane.moveTab(requireScope(req), param(req, 'tabKey'), Number(req.body?.order ?? 1));
    res.json({ success: true, draft });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/preview', async (req: Request, res: Response) => {
  try {
    const scope = requireScope(req);
    const companyId = scopedCompany(req);
    const currentDraft = controlPlane.drafts.get(companyId);
    if (currentDraft?.releaseReview || currentDraft?.releaseSchedule) await refreshControlPlaneFromDb(controlPlane);
    const role = COLUMN_ROLES.find((candidate) => candidate === (req.body?.role ?? 'ADMIN'));
    if (!role) throw new ControlPlaneError('Choose an operational role for the preview', 'INVALID_ROLE', 400);
    const requested = req.body?.locationId;
    if (requested !== undefined && (typeof requested !== 'string' || !requested.trim())) {
      throw new ControlPlaneError('Choose a valid preview location', 'INVALID_LOCATION', 400);
    }
    const device = req.body?.device ?? 'desktop';
    if (device !== 'desktop' && device !== 'tablet' && device !== 'mobile') {
      throw new ControlPlaneError('Choose a valid preview device', 'INVALID_DEVICE', 400);
    }
    const locations = await listLocationsForCompany({ companyId, tenantId: scope.tenantId, userId: scope.actorId, role });
    const location = requested === undefined ? locations[0] : locations.find((entry) => entry.id === requested);
    if (requested !== undefined && !location) throw new ControlPlaneError('Preview location was not found', 'LOCATION_NOT_FOUND', 404);
    const preview = controlPlane.preview(scope, { role, device });
    const company = findCompanyProfile(companyId);
    const pack = getIndustryPack(company?.industryKey ?? company?.industry);
    const draft = controlPlane.drafts.get(companyId);
    const releaseReview = studioReviewStatus(draft, scope.actorId);
    res.locals.studioPersisted = true; // Preview reads the draft without persisting changes.
    res.json({ success: true, preview: { ...preview, locations, location: location ?? null,
      draftRevision: studioDraftRevision(draft),
      releaseSchedule: draft?.releaseSchedule ?? null,
      releaseReview: { ...releaseReview, reviewers: releaseReview.required && draft
        ? studioCompanyReviewers(controlPlane, draft, scope.actorId) : [] },
      variantFields: pack.variantFields ?? [], stockEnabled: controlPlane.isFeatureEnabled(companyId, 'INVENTORY') && !pack.hide.includes('inventory'),
    } });
  } catch (error) {
    sendError(res, error);
  }
});

async function releaseStudioVersion(req: Request, res: Response, command: StudioReleaseCommand) {
  const companyId = scopedCompany(req);
  releasingCompanies.add(companyId);
  try {
    await flushControlPlanePersist();
    if (command.reviewId || (command.expectedActiveVersionId && command.expectedActiveVersionId !== controlPlane.published.get(companyId)?.id)) {
      await refreshControlPlaneFromDb(controlPlane);
    }
    const published = await commitStudioRelease(controlPlane, requireScope(req), command);
    res.locals.studioPersisted = true;
    res.json({ success: true, published, runtime: controlPlane.runtimeConfig(companyId) });
  } catch (error) {
    if (error instanceof StudioConfigConflict) await refreshControlPlaneFromDb(controlPlane).catch(() => false);
    sendError(res, error);
  } finally {
    releasingCompanies.delete(companyId);
  }
}

studioRouter.post('/publish', async (req: Request, res: Response) => {
  const { draftRevision, reviewId } = req.body ?? {};
  if (draftRevision !== undefined && (typeof draftRevision !== 'string' || !/^[a-f0-9]{64}$/.test(draftRevision))) {
    return sendError(res, new ControlPlaneError('Invalid draft revision', 'INVALID_DRAFT_REVISION', 400));
  }
  if (reviewId !== undefined && (typeof reviewId !== 'string' || !reviewId || reviewId.length > 191)) {
    return sendError(res, new ControlPlaneError('Invalid release review', 'INVALID_RELEASE_REVIEW', 400));
  }
  await releaseStudioVersion(req, res, { draftRevision, reviewId });
});

studioRouter.post('/release-review', async (req, res) => {
  const revision = req.body?.draftRevision;
  const reviewerId = req.body?.reviewerId;
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
    return sendError(res, new ControlPlaneError('Preview the draft before requesting approval.', 'INVALID_DRAFT_REVISION', 400));
  }
  if (reviewerId !== undefined && (typeof reviewerId !== 'string' || !reviewerId || reviewerId.length > 191)) {
    return sendError(res, new ControlPlaneError('Choose a valid company reviewer.', 'INVALID_RELEASE_REVIEWER', 400));
  }
  const companyId = scopedCompany(req);
  releasingCompanies.add(companyId);
  try {
    await flushControlPlanePersist();
    const review = await requestStudioReview(controlPlane, requireScope(req), revision, reviewerId);
    res.locals.studioPersisted = true;
    res.json({ success: true, review });
  } catch (error) {
    if (error instanceof StudioConfigConflict) await refreshControlPlaneFromDb(controlPlane).catch(() => false);
    sendError(res, error);
  } finally {
    releasingCompanies.delete(companyId);
  }
});

studioRouter.post('/release-schedule', async (req, res) => {
  const { draftRevision, reviewId, activateAt } = req.body ?? {};
  if (typeof draftRevision !== 'string' || !/^[a-f0-9]{64}$/.test(draftRevision)
    || typeof reviewId !== 'string' || !reviewId || reviewId.length > 191
    || typeof activateAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(activateAt)) {
    return sendError(res, new ControlPlaneError('Choose an activation time for the reviewed draft.', 'INVALID_RELEASE_SCHEDULE', 400));
  }
  const companyId = scopedCompany(req);
  releasingCompanies.add(companyId);
  try {
    await flushControlPlanePersist();
    await refreshControlPlaneFromDb(controlPlane);
    const schedule = await scheduleStudioRelease(controlPlane, requireScope(req), { draftRevision, reviewId, activateAt: new Date(activateAt) });
    res.locals.studioPersisted = true;
    res.status(201).json({ success: true, schedule });
  } catch (error) {
    sendError(res, error);
  } finally {
    releasingCompanies.delete(companyId);
  }
});

studioRouter.delete('/release-schedule/:scheduleId', async (req, res) => {
  const companyId = scopedCompany(req);
  releasingCompanies.add(companyId);
  try {
    await flushControlPlanePersist();
    await refreshControlPlaneFromDb(controlPlane);
    if (!await finishStudioSchedule(controlPlane, companyId, param(req, 'scheduleId'))) {
      throw new ControlPlaneError('Release schedule not found', 'RELEASE_SCHEDULE_NOT_FOUND', 404);
    }
    res.locals.studioPersisted = true;
    res.json({ success: true });
  } catch (error) {
    sendError(res, error);
  } finally {
    releasingCompanies.delete(companyId);
  }
});

studioRouter.post('/rollback', async (req: Request, res: Response) => {
  const { version: submittedVersion, targetVersionId, expectedActiveVersionId, reason } = req.body ?? {};
  const version = typeof submittedVersion === 'string' && /^\d+$/.test(submittedVersion) ? Number(submittedVersion) : submittedVersion;
  const reviewed = targetVersionId !== undefined || expectedActiveVersionId !== undefined || reason !== undefined;
  if (!Number.isSafeInteger(version) || version < 1 || (reviewed && (
    typeof targetVersionId !== 'string' || !targetVersionId || targetVersionId.length > 191
    || typeof expectedActiveVersionId !== 'string' || !expectedActiveVersionId || expectedActiveVersionId.length > 191
    || typeof reason !== 'string' || !reason.trim() || reason.length > 500
  ))) return sendError(res, new ControlPlaneError('Select a saved version, compare it with the active version and enter a reason.', 'INVALID_ROLLBACK', 400));
  await releaseStudioVersion(req, res, { rollbackVersion: version, targetVersionId, expectedActiveVersionId, reason: reason?.trim() });
});

studioRouter.get('/versions', async (req, res) => {
  try {
    const { active, versions } = await readStudioVersions(controlPlane, scopedCompany(req));
    res.json({ success: true, active: active ? describeStudioVersion(controlPlane, active, active.id) : null,
      versions: versions.map((version) => describeStudioVersion(controlPlane, version, active?.id)) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.get('/versions/:versionId/compare', async (req, res) => {
  try {
    const { active, versions } = await readStudioVersions(controlPlane, scopedCompany(req));
    const target = versions.find((version) => version.id === param(req, 'versionId'));
    if (!active || !target) throw new ControlPlaneError('Version not found', 'VERSION_NOT_FOUND', 404);
    res.json({ success: true, active: describeStudioVersion(controlPlane, active, active.id),
      target: describeStudioVersion(controlPlane, target, active.id), changes: compareStudioVersions(active, target) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.get('/runtime', async (req: Request, res: Response) => {
  try {
    const runtime = await readStudioRuntime(controlPlane, scopedCompany(req), String(req.query.role ?? 'ADMIN'));
    res.set('Cache-Control', 'no-store').json({ success: true, runtime });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.get('/modules', (_req: Request, res: Response) => {
  res.json({ success: true, ...controlPlane.moduleRegistry() });
});

studioRouter.post('/modules/:moduleKey', (req: Request, res: Response) => {
  try {
    controlPlane.setCompanyModule(requireScope(req), param(req, 'moduleKey'), Boolean(req.body?.enabled));
    res.json({ success: true, runtime: controlPlane.runtimeConfig(scopedCompany(req)) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.get('/workflows', (req: Request, res: Response) => {
  res.json({ success: true, workflows: controlPlane.ensureDraft(requireScope(req)).workflows });
});

studioRouter.post('/workflows', (req: Request, res: Response) => {
  try {
    const draft = controlPlane.upsertWorkflow(requireScope(req), req.body);
    res.json({ success: true, draft });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/workflows/simulate', (req: Request, res: Response) => {
  try {
    res.json({
      success: true,
      simulation: controlPlane.simulateWorkflow(scopedCompany(req), String(req.body?.key ?? 'transfer.approval'), { value: Number(req.body?.value ?? 0) }),
    });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/rules', (req: Request, res: Response) => {
  try {
    res.json({ success: true, draft: controlPlane.upsertRule(requireScope(req), req.body) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/rules/evaluate', (req: Request, res: Response) => {
  res.json({ success: true, outcomes: controlPlane.evaluateRule(scopedCompany(req), req.body ?? {}) });
});

function studioReportContext(req: Request): TenantContext {
  const scope = requireScope(req);
  return { companyId: scopedCompany(req), tenantId: scope.tenantId, userId: scope.actorId, role: 'ADMIN' };
}

studioRouter.get('/reports/locations', async (req: Request, res: Response) => {
  try {
    const locations = await listLocationsForCompany(studioReportContext(req));
    res.set('Cache-Control', 'no-store');
    res.json({ locations: locations.map(({ id, name }) => ({ id, name })) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.get('/reports/runs', async (req: Request, res: Response) => {
  try {
    res.set('Cache-Control', 'no-store');
    const runs = resolveDatabaseUrl() ? await listScheduledStudioReportRuns(studioReportContext(req)) : [];
    res.json({ runs });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/reports', async (req: Request, res: Response) => {
  try {
    const scope = requireScope(req);
    if (req.body?.schedule !== undefined) {
      const schedule = studioReportSchedule(req.body.schedule);
      if (!schedule || !(await listLocationsForCompany(studioReportContext(req))).some(({ id }) => id === schedule.locationId)) {
        throw new ControlPlaneError('Choose a valid schedule and a location in this company.', 'INVALID_REPORT', 400);
      }
    }
    res.json({ success: true, draft: controlPlane.upsertReport(scope, req.body) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/automations', (req: Request, res: Response) => {
  try {
    res.json({ success: true, draft: controlPlane.upsertAutomation(requireScope(req), req.body) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.get('/automations/runs', async (req: Request, res: Response) => {
  try {
    res.json({ success: true, runs: await listStudioAutomationRuns(scopedCompany(req)) });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.post('/automations/runs/:runId/retry', async (req: Request, res: Response) => {
  try {
    const value: unknown = req.body?.finishedAt;
    const finishedAt = new Date(typeof value === 'string' ? value : '');
    if (!Number.isFinite(finishedAt.getTime()) || value !== finishedAt.toISOString()) {
      throw new ControlPlaneError('Select a failed run from the current history.', 'INVALID_AUTOMATION_RETRY', 400);
    }
    const result = await retryStudioAutomationRun(requireScope(req), param(req, 'runId'), finishedAt);
    if (result === 'forbidden') throw new ControlPlaneError('A company control session is required.', 'FORBIDDEN', 403);
    if (result === 'unavailable') throw new ControlPlaneError('Automation history is unavailable.', 'AUTOMATION_UNAVAILABLE', 503);
    if (result === 'missing') throw new ControlPlaneError('Automation run not found.', 'AUTOMATION_RUN_NOT_FOUND', 404);
    if (result === 'changed') throw new ControlPlaneError('This run has changed. Refresh the history before retrying.', 'AUTOMATION_RUN_CHANGED', 409);
    if (result === 'disabled') throw new ControlPlaneError('Enable and publish this automation before retrying.', 'AUTOMATION_DISABLED', 409);
    res.locals.studioPersisted = true;
    res.status(202).json({ success: true });
  } catch (error) {
    sendError(res, error);
  }
});

studioRouter.get('/mobile-policy', (req: Request, res: Response) => {
  res.json({ success: true, policies: controlPlane.ensureDraft(requireScope(req)).mobilePolicies });
});

studioRouter.post('/mobile-policy', (req: Request, res: Response) => {
  try {
    const draft = controlPlane.upsertMobilePolicy(requireScope(req), {
      role: String(req.body?.role ?? ''),
      offlineMaxHours: Number(req.body?.offlineMaxHours ?? 0),
      syncScope: Array.isArray(req.body?.syncScope) ? req.body.syncScope.map(String) : [],
      navigation: Array.isArray(req.body?.navigation) ? req.body.navigation.map(String) : [],
      encryptedLocalStore: true,
    });
    res.json({ success: true, draft });
  } catch (error) {
    sendError(res, error);
  }
});

// Remove one draft entry; the change goes live on the next publish.
const REMOVABLE: Record<string, DraftEntryKind> = {
  fields: 'fields', workflows: 'workflows', rules: 'rules', reports: 'reports', automations: 'automations', 'mobile-policy': 'mobilePolicies',
};
studioRouter.delete('/:kind/:key', (req: Request, res: Response, next: NextFunction) => {
  const kind = REMOVABLE[param(req, 'kind')];
  if (!kind) return next();
  try {
    res.json({ success: true, draft: controlPlane.removeDraftEntry(requireScope(req), kind, param(req, 'key')) });
  } catch (error) {
    sendError(res, error);
  }
});

syncRouter.post('/mutations', async (req: Request, res: Response) => {
  try {
    const companyId = scopedCompany(req);
    const requestedCompanyId = String(req.body?.companyId ?? '');
    if (requestedCompanyId) {
      controlPlane.assertCompanyScope(requireScope(req), requestedCompanyId);
    }
    const actionType = String(req.body?.actionType ?? 'STOCK_ADJUST');
    if (actionType === 'STOCK_ADJUST' || actionType === 'POST_STOCK_ADJUSTMENT') {
      throw new ControlPlaneError(
        'Stock sync is unavailable until mutations are posted through the canonical inventory service.',
        'CANONICAL_INVENTORY_REQUIRED',
        503,
      );
    }
    const mutation = controlPlane.enqueueMutation({
      mutationId: String(req.body?.mutationId ?? ''),
      tenantId: controlPlane.tenantId,
      companyId,
      userId: requireScope(req).actorId,
      deviceId: String(req.body?.deviceId ?? ''),
      entityType: String(req.body?.entityType ?? 'inventory'),
      actionType,
      payload: req.body?.payload ?? {},
    });
    res.json({ success: true, mutation });
  } catch (error) {
    sendError(res, error);
  }
});

syncRouter.get('/mutations', (req: Request, res: Response) => {
  try {
    const companyId = scopedCompany(req);
    const requestedCompanyId = String(req.query.companyId ?? '');
    if (requestedCompanyId) controlPlane.assertCompanyScope(requireScope(req), requestedCompanyId);
    const mutations = [...controlPlane.mutations.values()].filter((mutation) => mutation.companyId === companyId);
    res.json({ success: true, mutations });
  } catch (error) {
    sendError(res, error);
  }
});

syncRouter.post('/devices/register', (req: Request, res: Response) => {
  try {
    const device = controlPlane.registerDevice({
      companyId: scopedCompany(req),
      userId: requireScope(req).actorId,
      appVersion: String(req.body?.appVersion ?? '2.0.0'),
    });
    res.status(201).json({ success: true, device });
  } catch (error) {
    sendError(res, error);
  }
});

syncRouter.post('/devices/:deviceId/revoke', (req: Request, res: Response) => {
  try {
    const companyId = scopedCompany(req);
    const deviceId = param(req, 'deviceId');
    const device = controlPlane.devices.get(deviceId);
    if (!device || device.companyId !== companyId) {
      throw new ControlPlaneError('Device not found', 'DEVICE_NOT_FOUND', 404);
    }
    const scope = requireScope(req);
    const isCompanyAdmin = scope.role === 'ADMIN' || scope.role === 'PLATFORM_SUPER_ADMIN';
    if (device.userId !== scope.actorId && !isCompanyAdmin) {
      throw new ControlPlaneError('Only the device owner or a company admin can revoke this device', 'FORBIDDEN', 403);
    }
    controlPlane.revokeDevice(deviceId);
    res.json({ success: true });
  } catch (error) {
    sendError(res, error);
  }
});

syncRouter.get('/status', (req: Request, res: Response) => {
  try {
    const companyId = scopedCompany(req);
    res.json({
      success: true,
      pending: [...controlPlane.mutations.values()].filter((mutation) => mutation.companyId === companyId && mutation.status !== 'synced'),
    });
  } catch (error) {
    sendError(res, error);
  }
});


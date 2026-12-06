import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { databaseEnabled } from '../lib/persistence.js';
import { isDomainError, sendError, statusForErrorCode } from '../lib/errors.js';
import { parseDispatchDetails } from '../lib/transfer-packing.js';
import { parseBody } from '../lib/validate.js';
import {
  dispatchWarehouseTransfer, readWarehouseInbound, readWarehouseVerification, readWarehouseWorkspace, recordWarehouseVerification,
} from '../lib/repositories/warehouse-workspace-repository.js';
import { extractToken, requireAuth } from './enterprise-auth.js';
import { firstParam, tenantContext } from './core-shared.js';

const router = Router();
const revision = z.string().regex(/^[0-9a-f]{64}$/);
const verifyBody = z.union([
  z.object({ revision, challan: z.string().trim().min(1).max(160), cartons: z.array(z.object({
    packageId: z.string().trim().min(1).max(191), quantities: z.array(z.number().positive()).min(1),
  })).min(1) }),
  z.object({ revision, holdReason: z.string().trim().min(3).max(2000) }),
]);

function requireWarehouseManager(req: Request, res: Response, next: NextFunction) {
  if (req.apiKey || req.user?.role !== 'WAREHOUSE_MANAGER') return sendError(res, 403, 'FORBIDDEN', 'Warehouse Manager access is required.');
  if (!databaseEnabled) return res.status(501).json({ error: 'Warehouse operations require a connected database.' });
  res.set('Cache-Control', 'no-store');
  next();
}

function fail(res: Response, error: unknown) {
  if (!isDomainError(error)) throw error;
  return sendError(res, statusForErrorCode(error.code), error.code, error.message);
}

const guard = [extractToken, requireAuth, requireWarehouseManager];
router.get('/warehouse-workspace', ...guard, async (req, res) => {
  return res.json(await readWarehouseWorkspace(tenantContext(req)));
});
router.get('/warehouse-workspace/transfers/:transferId/receipt', ...guard, async (req, res) => {
  try {
    return res.json(await readWarehouseInbound(tenantContext(req), firstParam(req.params.transferId)));
  } catch (error) {
    return fail(res, error);
  }
});
router.get('/warehouse-workspace/transfers/:transferId/verification', ...guard, async (req, res) => {
  try {
    return res.json(await readWarehouseVerification(tenantContext(req), firstParam(req.params.transferId)));
  } catch (error) {
    return fail(res, error);
  }
});
router.post('/warehouse-workspace/transfers/:transferId/verification', ...guard, async (req, res) => {
  const input = parseBody(req, res, verifyBody);
  if (!input) return;
  try {
    await recordWarehouseVerification(tenantContext(req), firstParam(req.params.transferId), input);
    return res.json({ success: true });
  } catch (error) {
    return fail(res, error);
  }
});
router.post('/warehouse-workspace/transfers/:transferId/dispatch', ...guard, async (req, res) => {
  let details;
  try {
    details = parseDispatchDetails(req.body ?? {});
  } catch (error) {
    return sendError(res, 400, 'VALIDATION_FAILED', error instanceof Error ? error.message : 'Invalid dispatch details.');
  }
  try {
    return res.json(await dispatchWarehouseTransfer(tenantContext(req), firstParam(req.params.transferId), details));
  } catch (error) {
    return fail(res, error);
  }
});

export default router;

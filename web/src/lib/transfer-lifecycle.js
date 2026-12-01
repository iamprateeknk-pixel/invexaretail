export const TRANSFER_MANAGER_ROLES = ['ADMIN', 'ADMIN_USER', 'BRANCH_MANAGER'];
export const TRANSFER_CREATOR_ROLES = ['ADMIN', 'ADMIN_USER', 'BRANCH_MANAGER', 'STORE_USER'];

export function canManageTransferDispatch(role) {
  return TRANSFER_MANAGER_ROLES.includes(role);
}

export function canCreateTransfer(role) {
  return TRANSFER_CREATOR_ROLES.includes(role);
}

export function isReceivableStatus(status) {
  return ['DISPATCHED', 'IN_TRANSIT', 'PARTIAL_RECEIVED', 'PARTIALLY_RECEIVED'].includes(String(status ?? ''));
}

export function receiptQuantityError(line) {
  const { receivedQty, damagedQty, shortageQty, excessQty = 0, remainingQty } = line;
  if ([receivedQty, damagedQty, shortageQty, excessQty].some((qty) => !Number.isFinite(qty) || qty < 0)) {
    return 'Enter a non-negative quantity in each field.';
  }
  const entered = receivedQty + damagedQty + shortageQty;
  if (entered > remainingQty + 1e-8) return 'Good stock, damaged stock and shortage exceed the remaining quantity.';
  if (entered + excessQty <= 0) return 'Enter a quantity to receive or record a discrepancy.';
  return '';
}

// Mirrors the API's PICKER_ASSIGNABLE_STATUSES: a picker can be (re)assigned until picking is finished.
export const PICKER_ASSIGNABLE_STATUSES = ['DRAFT', 'SUBMITTED', 'REQUESTED', 'PENDING_PICK', 'PICKING', 'PARTIAL'];

export function transferQueueActions(role, status) {
  const manager = canManageTransferDispatch(role);
  const operationalAdmin = ['ADMIN', 'ADMIN_USER'].includes(role);
  return {
    assignPicker: manager && PICKER_ASSIGNABLE_STATUSES.includes(status),
    confirm: operationalAdmin && ['READY_FOR_ADMIN', 'PARTIAL'].includes(status),
    dispatch: manager && status === 'CONFIRMED',
    inTransit: manager && status === 'DISPATCHED',
    receive: ['ADMIN', 'ADMIN_USER', 'BRANCH_MANAGER', 'STORE_USER'].includes(role) && isReceivableStatus(status),
    reject: manager && ['REQUESTED', 'PICKED'].includes(status),
  };
}

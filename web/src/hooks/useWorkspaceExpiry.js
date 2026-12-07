import { apiRequest } from '../lib/api-client';
import { normalizeTransfers } from '../lib/workspace';
import { useRef } from 'react';

export function useWorkspaceExpiry({
  authToken,
  identity,
  locationId,
  items,
  locations,
  setTransfers,
  setPurchaseOrderForm,
  navigateTo,
  setSubmitLoading,
  showToast,
}) {
  const writeOffAttempt = useRef(null);

  async function setLotExpiryDate(lot, expiryDate) {
    try {
      setSubmitLoading(true);
      await apiRequest(`/api/v1/lots/${lot.lotId}/expiry`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ expiryDate }),
      });
      showToast(`Expiry date saved for lot ${lot.lotNo}.`, 'success');
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to save expiry date.', 'error');
      return false;
    } finally {
      setSubmitLoading(false);
    }
  }

  async function writeOffExpiryLot(lot, quantity, reason) {
    if (!Number.isFinite(quantity) || quantity <= 0 || quantity > lot.quantity || reason.trim().length < 5) return false;
    const payload = { itemId: lot.itemId, lotId: lot.lotId, locationId: lot.locationId || locationId, quantity, reason: reason.trim() };
    const intent = JSON.stringify([identity, payload]);
    if (writeOffAttempt.current?.intent !== intent) writeOffAttempt.current = { intent, id: crypto.randomUUID() };
    const attempt = writeOffAttempt.current;
    try {
      setSubmitLoading(true);
      await apiRequest('/api/v1/expiry-write-off', {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}`, 'X-Mutation-Id': attempt.id },
        body: JSON.stringify(payload),
      });
      if (writeOffAttempt.current === attempt) writeOffAttempt.current = null;
      showToast(`Wrote off ${quantity} from lot ${lot.lotNo}.`, 'success');
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to write off expired stock.', 'error');
      return false;
    } finally {
      setSubmitLoading(false);
    }
  }

  async function setExpiryLotStatus(lot, status) {
    try {
      setSubmitLoading(true);
      await apiRequest(`/api/v1/lots/${lot.lotId}/status`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ status }),
      });
      showToast(status === 'AVAILABLE' ? `Lot ${lot.lotNo} is available again.` : `Lot ${lot.lotNo} marked ${status.toLowerCase()}.`, 'success');
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to update lot status.', 'error');
      return false;
    } finally {
      setSubmitLoading(false);
    }
  }

  async function executeReplenishment(entry) {
    if (entry.suggestedAction === 'PURCHASE') {
      const basni = locations.find((loc) => /basni/i.test(loc.name)) || locations.find((loc) => String(loc.type).toLowerCase() === 'warehouse');
      setPurchaseOrderForm((current) => ({
        ...current,
        locationId: basni?.id || current.locationId,
        itemId: entry.itemId,
        quantity: Math.max(1, Number(entry.suggestedOrderQty || 1)),
      }));
      navigateTo('purchase-orders');
      showToast('H.O. Basni purchase-order draft prepared; select supplier and unit cost.', 'success');
      return;
    }
    if (entry.suggestedAction !== 'TRANSFER') return;
    try {
      setSubmitLoading(true);
      const requestId = `replenishment:${locationId}:${entry.itemId}:${entry.targetQty}:${entry.available}`;
      const response = await apiRequest('/api/v1/replenishment-actions/transfer', {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({
          requestId,
          sourceLocationId: entry.sourceLocationId,
          destinationLocationId: locationId,
          itemId: entry.itemId,
          quantity: entry.suggestedTransferQty,
        }),
      });
      const refreshed = await apiRequest('/api/v1/transfers/list', { headers: { Authorization: `Bearer ${authToken}` } });
      setTransfers(normalizeTransfers(refreshed.transfers, items, locations));
      showToast(response.duplicate ? 'This replenishment transfer already exists.' : 'FEFO replenishment transfer request created.', 'success');
      navigateTo('transfers');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to create replenishment action.', 'error');
    } finally { setSubmitLoading(false); }
  }

  return {
    setLotExpiryDate,
    writeOffExpiryLot,
    setExpiryLotStatus,
    executeReplenishment,
  };
}

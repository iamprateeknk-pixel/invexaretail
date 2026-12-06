import { apiRequest } from '../lib/api-client';
import { useEffect, useRef, useState } from 'react';
import { emptyReceiptLine, receiptBody } from '../lib/procurement';

export function useWorkspaceProcurement({
  authToken,
  role,
  activeSection,
  setSubmitLoading,
  setModalOpen,
  showToast,
}) {
  const [suppliers, setSuppliers] = useState([]);
  const [purchaseOrders, setPurchaseOrders] = useState([]);
  const [registerResult, setRegisterResult] = useState(null);
  const [registerAttempt, setRegisterAttempt] = useState(0);
  const pageRequest = useRef(null);
  const purchaseRegister = registerResult?.token === authToken && registerResult.attempt === registerAttempt ? registerResult : null;
  const [receivingPurchaseOrder, setReceivingPurchaseOrder] = useState(null);
  const [purchaseOrderReceipts, setPurchaseOrderReceipts] = useState({});
  const [newSupplier, setNewSupplier] = useState({ name: '', email: '', phone: '', contactName: '', leadTimeDays: '', moq: '', paymentTerms: '', categories: '' });
  // One request id per receiving dialog: every retry of the same receipt carries it.
  const [receiptRequestId, setReceiptRequestId] = useState('');
  const [purchasePlan, setPurchasePlan] = useState(null);
  const [purchaseOrderForm, setPurchaseOrderForm] = useState({ supplierId: '', locationId: '', itemId: '', quantity: 1, unitCost: 0, expectedAt: '', notes: '' });

  async function refreshBranchRequests(decidedId) {
    const current = (result) => result?.token === authToken && result.attempt === registerAttempt;
    setRegisterResult((result) => current(result) && result.purchaser ? {
      ...result, purchaser: { ...result.purchaser, branchRequests: result.purchaser.branchRequests.filter(({ id }) => id !== decidedId) },
    } : result);
    try {
      const purchaser = await apiRequest('/api/v1/purchase-orders/workspace', { headers: { Authorization: `Bearer ${authToken}` } });
      setRegisterResult((result) => current(result) ? { ...result, purchaser } : result);
    } catch {
      showToast('The decision was saved. Refresh purchasing to see the latest branch requests.', 'error');
    }
  }

  useEffect(() => {
    if (!authToken || activeSection !== 'purchase-orders') return;
    const controller = new AbortController();
    const headers = { Authorization: `Bearer ${authToken}` };
    const options = { headers, signal: controller.signal };
    Promise.allSettled([
      apiRequest('/api/v1/suppliers', options), apiRequest('/api/v1/purchase-orders', options),
      role === 'PURCHASER' ? apiRequest('/api/v1/purchase-orders/workspace', options) : null,
    ]).then(([supplierResponse, orderResponse, purchaserResponse]) => {
        if (controller.signal.aborted) return;
        setSuppliers(supplierResponse.value?.suppliers ?? []);
        setPurchaseOrders(orderResponse.value?.purchaseOrders ?? []);
        setRegisterResult({
          token: authToken, attempt: registerAttempt,
          suppliersError: supplierResponse.reason,
          ordersError: orderResponse.reason,
          purchaser: purchaserResponse.value,
          purchaserError: purchaserResponse.reason,
          nextCursor: orderResponse.value?.nextCursor ?? null,
        });
      });
    return () => {
      controller.abort();
      pageRequest.current?.abort();
      pageRequest.current = null;
    };
  }, [activeSection, authToken, role, registerAttempt]);

  async function loadOlderPurchaseOrders() {
    const cursor = purchaseRegister?.nextCursor;
    if (!cursor || pageRequest.current) return;
    const controller = new AbortController();
    pageRequest.current = controller;
    setRegisterResult((result) => ({ ...result, pagePending: true, pageError: '' }));
    try {
      const page = await apiRequest(`/api/v1/purchase-orders?cursor=${encodeURIComponent(cursor)}`, {
        headers: { Authorization: `Bearer ${authToken}` }, signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      setPurchaseOrders((current) => {
        const knownIds = new Set(current.map(({ id }) => id));
        return [...current, ...(page.purchaseOrders ?? []).filter(({ id }) => !knownIds.has(id))];
      });
      setRegisterResult((result) => ({ ...result, nextCursor: page.nextCursor ?? null, pagePending: false }));
    } catch (error) {
      if (!controller.signal.aborted) {
        setRegisterResult((result) => ({ ...result, pagePending: false, pageError: error.message }));
      }
    } finally {
      if (pageRequest.current === controller) pageRequest.current = null;
    }
  }

  async function createSupplier() {
    if (!newSupplier.name.trim()) return;
    try {
      setSubmitLoading(true);
      const body = Object.fromEntries(Object.entries(newSupplier).filter(([, value]) => String(value).trim() !== ''));
      const response = await apiRequest('/api/v1/suppliers', {
        method: 'POST', headers: { Authorization: `Bearer ${authToken}` }, body: JSON.stringify(body),
      });
      setSuppliers((current) => [...current, response.supplier]);
      setNewSupplier({ name: '', email: '', phone: '', contactName: '', leadTimeDays: '', moq: '', paymentTerms: '', categories: '' });
      showToast('Supplier created.', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to create supplier.', 'error');
    } finally { setSubmitLoading(false); }
  }

  async function createPurchaseOrder() {
    try {
      setSubmitLoading(true);
      const response = await apiRequest('/api/v1/purchase-orders', {
        method: 'POST', headers: { Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({
          supplierId: purchaseOrderForm.supplierId,
          locationId: purchaseOrderForm.locationId,
          expectedAt: purchaseOrderForm.expectedAt || undefined,
          notes: purchaseOrderForm.notes || undefined,
          lines: [{ itemId: purchaseOrderForm.itemId, quantity: Number(purchaseOrderForm.quantity), unitCost: Number(purchaseOrderForm.unitCost) }],
        }),
      });
      setPurchaseOrders((current) => [response.purchaseOrder, ...current]);
      setPurchaseOrderForm((current) => ({ ...current, quantity: 1, unitCost: 0, notes: '' }));
      showToast('Purchase order created.', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to create purchase order.', 'error');
    } finally { setSubmitLoading(false); }
  }

  function openPurchaseReceipt(order) {
    setReceivingPurchaseOrder(order);
    setPurchaseOrderReceipts(Object.fromEntries(order.lines.map((line) => [line.id, emptyReceiptLine()])));
    setReceiptRequestId(`po-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);
    setModalOpen('receivePurchaseOrder');
  }

  async function receivePurchaseOrder() {
    if (!receivingPurchaseOrder) return;
    try {
      setSubmitLoading(true);
      const response = await apiRequest(`/api/v1/purchase-orders/${receivingPurchaseOrder.id}/receive`, {
        method: 'POST', headers: { Authorization: `Bearer ${authToken}` },
        body: JSON.stringify(receiptBody(receivingPurchaseOrder, purchaseOrderReceipts, receiptRequestId)),
      });
      setPurchaseOrders((current) => current.map((order) => order.id === response.purchaseOrder.id ? response.purchaseOrder : order));
      setReceivingPurchaseOrder(null);
      setPurchaseOrderReceipts({});
      setModalOpen(null);
      showToast(response.duplicate ? 'This receipt was already saved; nothing was posted twice.' : 'Purchase order receipt saved.', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to receive purchase order.', 'error');
    } finally { setSubmitLoading(false); }
  }

  async function changePurchaseOrderStatus(order, status, note) {
    try {
      setSubmitLoading(true);
      const response = await apiRequest(`/api/v1/purchase-orders/${order.id}/status`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${authToken}` }, body: JSON.stringify({ status, ...(note ? { note } : {}) }),
      });
      setPurchaseOrders((current) => current.map((row) => row.id === order.id ? { ...row, ...response.purchaseOrder } : row));
      showToast(`Purchase order ${status.replaceAll('_', ' ').toLowerCase()}.`, 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to update the purchase order.', 'error');
    } finally { setSubmitLoading(false); }
  }

  async function loadPurchasePlan(locationId) {
    try {
      setSubmitLoading(true);
      setPurchasePlan(null);
      setPurchasePlan(await apiRequest(`/api/v1/purchase-orders/plan?locationId=${encodeURIComponent(locationId)}`, { headers: { Authorization: `Bearer ${authToken}` } }));
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to build the purchase plan.', 'error');
    } finally { setSubmitLoading(false); }
  }

  async function draftFromPlan(group, locationId, supplierId) {
    try {
      setSubmitLoading(true);
      const response = await apiRequest('/api/v1/purchase-orders/plan/draft', {
        method: 'POST', headers: { Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ locationId, groups: [{ supplierId: supplierId || group.supplierId, lines: group.lines.map((line) => ({ itemId: line.itemId, quantity: line.quantity, unitCost: line.estimatedCost && line.quantity ? line.estimatedCost / line.quantity : 0 })) }] }),
      });
      setPurchaseOrders((current) => [...response.purchaseOrders, ...current]);
      setPurchasePlan((current) => current && { ...current, groups: current.groups.filter((row) => row !== group) });
      showToast('Draft purchase order created from the plan.', 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'Unable to create the draft.', 'error');
    } finally { setSubmitLoading(false); }
  }

  return {
    suppliers,
    purchaseOrders,
    purchaseRegister,
    refreshBranchRequests,
    loadOlderPurchaseOrders,
    retryPurchaseRegister: () => setRegisterAttempt((attempt) => attempt + 1),
    receivingPurchaseOrder,
    setReceivingPurchaseOrder,
    purchaseOrderReceipts,
    setPurchaseOrderReceipts,
    newSupplier,
    setNewSupplier,
    purchaseOrderForm,
    setPurchaseOrderForm,
    createSupplier,
    createPurchaseOrder,
    receivePurchaseOrder,
    openPurchaseReceipt,
    changePurchaseOrderStatus,
    purchasePlan,
    loadPurchasePlan,
    draftFromPlan,
  };
}

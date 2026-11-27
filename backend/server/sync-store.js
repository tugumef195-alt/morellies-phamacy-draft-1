export const SYNC_TABLES = new Set([
  'business',
  'branches',
  'users',
  'categories',
  'units',
  'settings',
  'medicines',
  'batches',
  'inventory',
  'sales',
  'saleItems',
  'payments',
  'returns',
  'suppliers',
  'purchaseOrders',
  'poItems',
  'goodsReceipts',
  'transfers',
  'transferItems',
  'expenses',
  'cashShifts',
  'cashRecon',
  'customers',
  'prescriptions',
  'notifications',
  'auditLogs',
  'stockAdjustments',
  'writeOffs',
  'recalls',
  'purchaseReturns',
  'stockTakes',
  'controlledLog',
  'shifts',
  'backups',
  'insurance',
  'promotions',
  'invitations',
  'stockMovements',
  'creditActions',
  'medicineBranches',
  'categoryBranches',
]);

export function validateSyncRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new SyncRequestError('Invalid sync request.');
  if (typeof body.businessId !== 'string' || !body.businessId.trim() || body.businessId.length > 100)
    throw new SyncRequestError('A valid business ID is required.');
  if (!Array.isArray(body.changes) || body.changes.length > 100)
    throw new SyncRequestError('Sync requests can include at most 100 changes.');
  const cursor = Number(body.cursor ?? 0);
  if (!Number.isSafeInteger(cursor) || cursor < 0)
    throw new SyncRequestError('Invalid sync cursor.');

  const mutationIds = new Set();
  for (const change of body.changes) {
    if (!change || typeof change !== 'object' || Array.isArray(change))
      throw new SyncRequestError('Invalid sync change.');
    if (typeof change.mutationId !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(change.mutationId))
      throw new SyncRequestError('Invalid sync mutation ID.');
    if (mutationIds.has(change.mutationId))
      throw new SyncRequestError('Sync mutation IDs must be unique within a request.');
    mutationIds.add(change.mutationId);
    if (!SYNC_TABLES.has(change.table))
      throw new SyncRequestError('Unsupported sync table.');
    if (typeof change.recordId !== 'string' || !change.recordId || change.recordId.length > 512)
      throw new SyncRequestError('Invalid sync record ID.');
    if (
      change.baseRevision !== null &&
      change.baseRevision !== undefined &&
      (!Number.isSafeInteger(Number(change.baseRevision)) || Number(change.baseRevision) < 0)
    )
      throw new SyncRequestError('Invalid base revision.');
    if (typeof change.deleted !== 'boolean')
      throw new SyncRequestError('Invalid sync deletion marker.');
    if (!change.deleted && (!change.record || typeof change.record !== 'object' || Array.isArray(change.record)))
      throw new SyncRequestError('A sync record must be an object.');
  }

  return {
    businessId: body.businessId.trim(),
    clientId: String(body.clientId || '').slice(0, 100),
    cursor,
    changes: body.changes,
  };
}

export class SyncRequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export class PaymentOrderExistsError extends Error {
  constructor() {
    super('This transaction reference has already been used.');
    this.status = 409;
  }
}

export function createSyncStore({ url, serviceRoleKey, fetchImpl = fetch }) {
  const baseUrl = String(url || '').replace(/\/+$/, '');

  async function request(path, { method = 'GET', body, prefer } = {}) {
    if (!baseUrl || !serviceRoleKey)
      throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to enable hosted storage.');
    const response = await fetchImpl(`${baseUrl}/rest/v1/${path}`, {
      method,
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(prefer ? { Prefer: prefer } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      throw new Error('Supabase returned an unreadable response.');
    }
    if (!response.ok) {
      if (payload?.code === '23505' && path.startsWith('payment_orders'))
        throw new PaymentOrderExistsError();
      const error = new Error(payload?.message || payload?.hint || `Supabase request failed (${response.status}).`);
      error.status = response.status >= 400 && response.status < 500 ? response.status : 502;
      throw error;
    }
    return payload;
  }

  return {
    async authStatus() {
      return request('rpc/pharmacy_auth_status', {
        method: 'POST',
        body: {},
      });
    },

    async registerDirector(input) {
      return request('rpc/register_pharmacy_director', {
        method: 'POST',
        body: {
          p_auth_user_id: input.authUserId,
          p_business_id: input.businessId,
          p_app_user_id: input.appUserId,
          p_name: input.name,
          p_email: input.email,
        },
      });
    },

    async registerInvitedUser(input) {
      return request('rpc/redeem_pharmacy_invitation', {
        method: 'POST',
        body: {
          p_auth_user_id: input.authUserId,
          p_app_user_id: input.appUserId,
          p_name: input.name,
          p_email: input.email,
          p_code_hash: input.codeHash,
        },
      });
    },

    async getMembership(authUserId) {
      return request('rpc/get_pharmacy_membership', {
        method: 'POST',
        body: { p_auth_user_id: authUserId },
      });
    },

    async updateAccount(authUserId, input) {
      return request('rpc/update_pharmacy_account', {
        method: 'POST',
        body: {
          p_auth_user_id: authUserId,
          p_name: input.name,
          p_email: input.email,
        },
      });
    },

    async updateMember(authUserId, input) {
      return request('rpc/update_pharmacy_member', {
        method: 'POST',
        body: {
          p_actor_auth_user_id: authUserId,
          p_app_user_id: input.appUserId,
          p_name: input.name,
          p_email: input.email,
          p_role: input.role,
          p_branch_id: input.branchId,
        },
      });
    },

    async bootstrap(authUserId) {
      const result = await request('rpc/bootstrap_pharmacy', {
        method: 'POST',
        body: { p_auth_user_id: authUserId },
      });
      return result?.business || null;
    },

    async synchronize(authUserId, input) {
      const syncRequest = validateSyncRequest(input);
      return request('rpc/sync_pharmacy', {
        method: 'POST',
        body: { p_auth_user_id: authUserId, p_request: syncRequest },
      });
    },

    async getPaymentOrder(merchantReference, businessId) {
      const params = new URLSearchParams({
        select: 'order_data',
        merchant_reference: `eq.${merchantReference}`,
        limit: '1',
      });
      if (businessId) params.set('business_id', `eq.${businessId}`);
      const rows = await request(`payment_orders?${params}`);
      return rows[0]?.order_data || null;
    },

    async createPaymentOrder(order, businessId) {
      await request('payment_orders', {
        method: 'POST',
        body: {
          merchant_reference: order.merchantReference,
          business_id: businessId,
          created_by: order.createdBy,
          pesapal_mode: order.mode,
          order_data: order,
          updated_at: order.updatedAt,
        },
        prefer: 'return=minimal',
      });
    },

    async savePaymentOrder(order, businessId) {
      await request('payment_orders?on_conflict=merchant_reference', {
        method: 'POST',
        body: {
          merchant_reference: order.merchantReference,
          business_id: businessId,
          created_by: order.createdBy,
          pesapal_mode: order.mode,
          order_data: order,
          updated_at: order.updatedAt,
        },
        prefer: 'resolution=merge-duplicates,return=minimal',
      });
    },

    async getIpnId(registrationKey) {
      const params = new URLSearchParams({
        select: 'ipn_id',
        registration_key: `eq.${registrationKey}`,
        limit: '1',
      });
      const rows = await request(`pesapal_ipn_registrations?${params}`);
      return rows[0]?.ipn_id || '';
    },

    async saveIpnId(registrationKey, ipnId) {
      await request('pesapal_ipn_registrations?on_conflict=registration_key', {
        method: 'POST',
        body: { registration_key: registrationKey, ipn_id: ipnId },
        prefer: 'resolution=merge-duplicates,return=minimal',
      });
    },
  };
}

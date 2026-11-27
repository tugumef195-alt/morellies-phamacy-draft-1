import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  createSyncStore,
  PaymentOrderExistsError,
  SYNC_TABLES,
  SyncRequestError,
  validateSyncRequest,
} from './sync-store.js';

test('accepts a bounded sync request for supported pharmacy records', () => {
  const request = validateSyncRequest({
    businessId: 'business-1',
    clientId: 'device-1',
    cursor: 12,
    changes: [
      {
        mutationId: 'mutation-1',
        table: 'sales',
        recordId: 'sale-1',
        baseRevision: 3,
        deleted: false,
        record: { id: 'sale-1', businessId: 'business-1' },
      },
    ],
  });

  assert.equal(request.businessId, 'business-1');
  assert.equal(request.changes[0].table, 'sales');
});

test('accepts settings records for shared configuration sync', () => {
  const request = validateSyncRequest({
    businessId: 'business-1',
    cursor: 0,
    changes: [
      {
        mutationId: 'settings-mutation-1',
        table: 'settings',
        recordId: 'global',
        baseRevision: 0,
        deleted: false,
        record: { id: 'global', currency: 'UGX' },
      },
    ],
  });

  assert.equal(request.changes[0].table, 'settings');
});

test('database schema covers every synchronized collection and hosted workflow', async () => {
  const schema = await readFile(new URL('../database/setup.sql', import.meta.url), 'utf8');
  const html = await readFile(new URL('../../frontend/Morellies_Pharmacy.html', import.meta.url), 'utf8');
  const localSchema = html.match(/const DB_SCHEMA = \{([\s\S]*?)\n      \};/);
  assert.ok(localSchema, 'the app should declare its IndexedDB collections');
  const localTables = [
    ...[...localSchema[1].matchAll(/^\s{8}([A-Za-z]\w*):/gm)].map((match) => match[1]),
    'invitations',
    'stockMovements',
    'creditActions',
    'medicineBranches',
    'categoryBranches',
  ]
    .filter((table) => !['syncMeta', 'syncConflicts', 'syncState'].includes(table))
    .sort();
  assert.deepEqual(localTables, [...SYNC_TABLES].sort());

  const tableConstraint = schema.match(/table_name text not null check \(table_name in \(([\s\S]*?)\)\)/);
  assert.ok(tableConstraint, 'sync records should constrain the collection names');
  const databaseTables = [...tableConstraint[1].matchAll(/'([^']+)'/g)]
    .map((match) => match[1])
    .sort();
  assert.deepEqual(databaseTables, [...SYNC_TABLES].sort());
  for (const requiredDefinition of [
    'public.pharmacy_sync_records',
    'public.pharmacy_sync_changes',
    'public.pharmacy_sync_mutations',
    'public.pharmacy_auth_memberships',
    'public.payment_orders',
    'public.pesapal_ipn_registrations',
    'public.update_pharmacy_account(uuid, text, text)',
    'public.update_pharmacy_member(uuid, text, text, text, text, text)',
    'public.bootstrap_pharmacy(uuid)',
    'public.sync_pharmacy(p_auth_user_id uuid, p_request jsonb)',
    'enable row level security',
  ]) {
    assert.ok(schema.includes(requiredDefinition), `missing database definition: ${requiredDefinition}`);
  }
});

test('sends validated synchronization requests to the Supabase RPC', async () => {
  const calls = [];
  const expected = { acknowledged: [], conflicts: [], changes: [], cursor: 12, hasMore: false };
  const store = createSyncStore({
    url: 'https://project.supabase.co/',
    serviceRoleKey: 'server-only-key',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify(expected), { status: 200 });
    },
  });
  const result = await store.synchronize('auth-user-1', {
    businessId: 'business-1',
    cursor: 12,
    changes: [],
  });

  assert.deepEqual(result, expected);
  assert.equal(calls[0].url, 'https://project.supabase.co/rest/v1/rpc/sync_pharmacy');
  assert.equal(calls[0].options.headers.apikey, 'server-only-key');
  assert.equal(JSON.parse(calls[0].options.body).p_auth_user_id, 'auth-user-1');
  assert.equal(JSON.parse(calls[0].options.body).p_request.businessId, 'business-1');
});

test('reads the shared business bootstrap from the Supabase RPC', async () => {
  const calls = [];
  const store = createSyncStore({
    url: 'https://project.supabase.co',
    serviceRoleKey: 'server-only-key',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(
        JSON.stringify({
          business: { businessId: 'business-1', record: { id: 'business-1' }, revision: 1 },
        }),
        { status: 200 },
      );
    },
  });

  assert.deepEqual(await store.bootstrap('auth-user-1'), {
    businessId: 'business-1',
    record: { id: 'business-1' },
    revision: 1,
  });
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].url, 'https://project.supabase.co/rest/v1/rpc/bootstrap_pharmacy');
  assert.equal(JSON.parse(calls[0].options.body).p_auth_user_id, 'auth-user-1');
});

test('stores payment orders durably and maps duplicate references to a conflict', async () => {
  let inserted;
  const store = createSyncStore({
    url: 'https://project.supabase.co',
    serviceRoleKey: 'server-only-key',
    fetchImpl: async (url, options) => {
      if (!inserted && url.endsWith('/payment_orders') && options.method === 'POST') {
        inserted = JSON.parse(options.body);
        return new Response(null, { status: 201 });
      }
      return new Response(JSON.stringify({ code: '23505' }), { status: 409 });
    },
  });
  const order = {
    merchantReference: 'txn-1',
    mode: 'sandbox',
    amount: 1000,
    status: 'initiating',
  };

  await store.createPaymentOrder(order, 'business-1');
  assert.equal(inserted.merchant_reference, 'txn-1');
  assert.equal(inserted.business_id, 'business-1');
  assert.deepEqual(inserted.order_data, order);
  await assert.rejects(
    () => store.createPaymentOrder(order, 'business-1'),
    PaymentOrderExistsError,
  );
});

test('links hosted account mutations to the authenticated Supabase identity', async () => {
  const calls = [];
  const store = createSyncStore({
    url: 'https://project.supabase.co',
    serviceRoleKey: 'server-only-key',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ id: 'user-1', role: 'director' }), { status: 200 });
    },
  });

  await store.updateAccount('auth-1', { name: 'Director', email: 'director@gmail.com' });
  await store.updateMember('auth-1', {
    appUserId: 'user-2',
    name: 'Pharmacist',
    email: 'staff@gmail.com',
    role: 'pharmacist',
    branchId: 'branch-1',
  });

  assert.deepEqual(
    calls.map(({ url }) => url.split('/').pop()),
    ['update_pharmacy_account', 'update_pharmacy_member'],
  );
  assert.equal(JSON.parse(calls[0].options.body).p_auth_user_id, 'auth-1');
  assert.equal(JSON.parse(calls[1].options.body).p_actor_auth_user_id, 'auth-1');
  assert.equal(JSON.parse(calls[1].options.body).p_app_user_id, 'user-2');
});

test('preserves useful client errors returned by Supabase RPCs', async () => {
  const store = createSyncStore({
    url: 'https://project.supabase.co',
    serviceRoleKey: 'server-only-key',
    fetchImpl: async () =>
      new Response(JSON.stringify({ message: 'Invitation code has expired.' }), {
        status: 400,
      }),
  });

  await assert.rejects(
    () => store.authStatus(),
    (error) => error.status === 400 && error.message === 'Invitation code has expired.',
  );
});

test('rejects unknown tables and malformed records', () => {
  assert.throws(
    () =>
      validateSyncRequest({
        businessId: 'business-1',
        cursor: 0,
        changes: [
          {
            mutationId: 'mutation-1',
            table: 'passwords',
            recordId: 'secret',
            baseRevision: 0,
            deleted: false,
            record: {},
          },
        ],
      }),
    SyncRequestError,
  );

  assert.throws(
    () =>
      validateSyncRequest({
        businessId: 'business-1',
        cursor: 0,
        changes: [
          {
            mutationId: 'mutation-1',
            table: 'sales',
            recordId: 'sale-1',
            baseRevision: 0,
            deleted: false,
            record: null,
          },
        ],
      }),
    /must be an object/,
  );
});

test('rejects oversized batches and invalid revisions', () => {
  assert.throws(
    () =>
      validateSyncRequest({
        businessId: 'business-1',
        cursor: 0,
        changes: Array.from({ length: 101 }, (_, index) => ({
          mutationId: `mutation-${index}`,
          table: 'sales',
          recordId: `sale-${index}`,
          baseRevision: 0,
          deleted: true,
        })),
      }),
    /at most 100/,
  );

  assert.throws(
    () =>
      validateSyncRequest({
        businessId: 'business-1',
        cursor: 0,
        changes: [
          {
            mutationId: 'mutation-1',
            table: 'sales',
            recordId: 'sale-1',
            baseRevision: -1,
            deleted: true,
          },
        ],
      }),
    /base revision/,
  );

  assert.throws(
    () =>
      validateSyncRequest({
        businessId: 'business-1',
        cursor: 0,
        changes: [
          {
            mutationId: 'reused',
            table: 'sales',
            recordId: 'sale-1',
            baseRevision: 0,
            deleted: true,
          },
          {
            mutationId: 'reused',
            table: 'sales',
            recordId: 'sale-2',
            baseRevision: 0,
            deleted: true,
          },
        ],
      }),
    /must be unique/,
  );
});

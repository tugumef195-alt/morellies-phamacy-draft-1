-- Morellies Pharmacy hosted schema for Supabase (PostgreSQL 15+).
-- Run this file once in the Supabase SQL Editor before deploying the app.

create table if not exists public.pharmacy_sync_records (
  business_id text not null,
  table_name text not null check (table_name in (
    'business', 'branches', 'users', 'categories', 'units', 'settings',
    'medicines', 'batches', 'inventory', 'sales', 'saleItems', 'payments',
    'returns', 'suppliers', 'purchaseOrders', 'poItems', 'goodsReceipts',
    'transfers', 'transferItems', 'expenses', 'cashShifts', 'cashRecon',
    'customers', 'prescriptions', 'notifications', 'auditLogs',
    'stockAdjustments', 'writeOffs', 'recalls', 'purchaseReturns',
    'stockTakes', 'controlledLog', 'shifts', 'backups', 'insurance',
    'promotions', 'invitations', 'stockMovements', 'creditActions',
    'medicineBranches', 'categoryBranches'
  )),
  record_id text not null,
  revision bigint not null check (revision > 0),
  payload jsonb,
  deleted boolean not null default false,
  mutation_id text not null,
  updated_at timestamptz not null default now(),
  primary key (business_id, table_name, record_id),
  check (
    (deleted and payload is null)
    or (not deleted and jsonb_typeof(payload) is not distinct from 'object')
  )
);

comment on table public.pharmacy_sync_records is
  'Latest complete IndexedDB records for every Morellies pharmacy domain collection; JSONB preserves all app fields.';
create index if not exists pharmacy_sync_records_table_revision_idx
  on public.pharmacy_sync_records (table_name, revision);
create index if not exists pharmacy_sync_records_payload_gin_idx
  on public.pharmacy_sync_records using gin (payload jsonb_path_ops)
  where deleted = false;
create index if not exists pharmacy_sync_records_sales_branch_date_idx
  on public.pharmacy_sync_records (
    business_id,
    (payload ->> 'branchId'),
    (payload ->> 'createdAt')
  )
  where table_name = 'sales' and deleted = false;
create index if not exists pharmacy_sync_records_batches_branch_expiry_idx
  on public.pharmacy_sync_records (
    business_id,
    (payload ->> 'branchId'),
    (payload ->> 'expiryDate')
  )
  where table_name = 'batches' and deleted = false;
create index if not exists pharmacy_sync_records_audit_date_idx
  on public.pharmacy_sync_records (business_id, (payload ->> 'createdAt') desc)
  where table_name = 'auditLogs' and deleted = false;
create unique index if not exists pharmacy_sync_records_business_singleton_idx
  on public.pharmacy_sync_records ((table_name))
  where table_name = 'business' and deleted = false;

create table if not exists public.pharmacy_sync_changes (
  revision bigint generated always as identity primary key,
  business_id text not null,
  table_name text not null,
  record_id text not null,
  payload jsonb,
  deleted boolean not null,
  mutation_id text not null,
  created_at timestamptz not null default now(),
  check (
    (deleted and payload is null)
    or (not deleted and jsonb_typeof(payload) is not distinct from 'object')
  )
);

comment on table public.pharmacy_sync_changes is
  'Append-only synchronization journal used for device cursors, offline reconciliation, and conflict history.';
create index if not exists pharmacy_sync_changes_business_revision_idx
  on public.pharmacy_sync_changes (business_id, revision);
create index if not exists pharmacy_sync_changes_business_entity_idx
  on public.pharmacy_sync_changes (business_id, table_name, record_id, revision desc);

create table if not exists public.pharmacy_sync_mutations (
  business_id text not null,
  mutation_id text not null,
  revision bigint not null references public.pharmacy_sync_changes (revision),
  created_at timestamptz not null default now(),
  primary key (business_id, mutation_id)
);

comment on table public.pharmacy_sync_mutations is
  'Idempotency ledger preventing retried offline device writes from being applied twice.';

create table if not exists public.pharmacy_auth_memberships (
  auth_user_id uuid primary key references auth.users (id) on delete cascade,
  business_id text not null,
  app_user_id text not null,
  name text not null,
  email text not null,
  role text not null check (role in ('director', 'admin', 'pharmacist')),
  branch_id text,
  status text not null default 'active' check (status in ('active', 'inactive')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, app_user_id),
  check ((role = 'director' and branch_id is null) or role <> 'director')
);

comment on table public.pharmacy_auth_memberships is
  'Server-verified link between Supabase Auth identities and a pharmacy business, staff role, and branch.';
create unique index if not exists pharmacy_auth_one_director_idx
  on public.pharmacy_auth_memberships ((role))
  where role = 'director';
create index if not exists pharmacy_auth_business_branch_idx
  on public.pharmacy_auth_memberships (business_id, branch_id, role, status);
create index if not exists pharmacy_auth_email_idx
  on public.pharmacy_auth_memberships (lower(email));
create unique index if not exists pharmacy_auth_business_email_unique_idx
  on public.pharmacy_auth_memberships (business_id, lower(email));

create table if not exists public.payment_orders (
  merchant_reference text primary key,
  business_id text,
  created_by text,
  pesapal_mode text not null check (pesapal_mode in ('live', 'sandbox')),
  order_data jsonb not null check (jsonb_typeof(order_data) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.payment_orders is
  'Durable PesaPal checkout requests, tracking references, and verified payment outcomes.';
alter table public.payment_orders add column if not exists business_id text;
alter table public.payment_orders add column if not exists created_by text;
create index if not exists payment_orders_created_at_idx on public.payment_orders (created_at desc);
create index if not exists payment_orders_business_ref_idx
  on public.payment_orders (business_id, merchant_reference);
create index if not exists payment_orders_status_idx on public.payment_orders ((order_data ->> 'status'));

create table if not exists public.pesapal_ipn_registrations (
  registration_key text primary key,
  ipn_id text not null,
  created_at timestamptz not null default now()
);

comment on table public.pesapal_ipn_registrations is
  'Cached PesaPal IPN registration IDs keyed by environment and callback URL.';

alter table public.pharmacy_sync_records enable row level security;
alter table public.pharmacy_sync_changes enable row level security;
alter table public.pharmacy_sync_mutations enable row level security;
alter table public.pharmacy_auth_memberships enable row level security;
alter table public.payment_orders enable row level security;
alter table public.pesapal_ipn_registrations enable row level security;

revoke all on public.pharmacy_sync_records, public.pharmacy_sync_changes,
  public.pharmacy_sync_mutations, public.payment_orders,
  public.pharmacy_auth_memberships, public.pesapal_ipn_registrations
  from public, anon, authenticated;
grant select, insert, update, delete on public.pharmacy_sync_records,
  public.pharmacy_sync_changes, public.pharmacy_sync_mutations,
  public.pharmacy_auth_memberships, public.payment_orders,
  public.pesapal_ipn_registrations to service_role;

drop function if exists public.bootstrap_pharmacy();
drop function if exists public.sync_pharmacy(jsonb);

create or replace function public.pharmacy_auth_status()
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'directorAvailable',
    not exists (
      select 1 from public.pharmacy_auth_memberships
      where role = 'director'
    )
  )
$$;

create or replace function public.register_pharmacy_director(
  p_auth_user_id uuid,
  p_business_id text,
  p_app_user_id text,
  p_name text,
  p_email text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('morellies-director-registration', 0));
  if exists (select 1 from public.pharmacy_auth_memberships where role = 'director') then
    raise exception 'The director account has already been registered.';
  end if;
  if p_auth_user_id is null or p_business_id is null or p_app_user_id is null
     or p_name is null or p_email is null
     or length(trim(p_name)) not between 1 and 80
     or lower(trim(p_email)) !~ '^[^[:space:]@]+@gmail[.]com$' then
    raise exception 'Invalid director account details.';
  end if;
  insert into public.pharmacy_auth_memberships
    (auth_user_id, business_id, app_user_id, name, email, role, branch_id)
  values
    (p_auth_user_id, p_business_id, p_app_user_id, trim(p_name), lower(trim(p_email)), 'director', null);
  return jsonb_build_object(
    'id', p_app_user_id,
    'businessId', p_business_id,
    'name', trim(p_name),
    'email', lower(trim(p_email)),
    'role', 'director',
    'branchId', null,
    'status', 'active',
    'createdAt', now()
  );
end
$$;

create or replace function public.redeem_pharmacy_invitation(
  p_auth_user_id uuid,
  p_app_user_id text,
  p_name text,
  p_email text,
  p_code_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation public.pharmacy_sync_records%rowtype;
  v_branch public.pharmacy_sync_records%rowtype;
  v_business_id text;
  v_role text;
  v_branch_id text;
  v_payload jsonb;
  v_mutation_id text;
  v_revision bigint;
begin
  if p_auth_user_id is null or p_app_user_id is null or p_name is null
     or p_email is null or p_code_hash is null
     or length(trim(p_name)) not between 1 and 80
     or lower(trim(p_email)) !~ '^[^[:space:]@]+@gmail[.]com$'
     or p_code_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid invitation registration details.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('invitation-code:' || p_code_hash, 0));
  select records.* into v_invitation
  from public.pharmacy_sync_records as records
  where records.table_name = 'invitations'
    and records.deleted = false
    and records.payload ->> 'codeHash' = p_code_hash
  for update;
  if not found then raise exception 'Invitation code is invalid.'; end if;
  if v_invitation.payload ->> 'status' <> 'active' then
    raise exception 'Invitation code has already been used or revoked.';
  end if;
  if coalesce((v_invitation.payload ->> 'expiresAt')::timestamptz, '-infinity') <= now() then
    raise exception 'Invitation code has expired. Ask your manager for a new one.';
  end if;
  v_role := v_invitation.payload ->> 'role';
  v_branch_id := v_invitation.payload ->> 'branchId';
  v_business_id := v_invitation.business_id;
  if v_role not in ('admin', 'pharmacist') then
    raise exception 'Invitation is not valid for account creation.';
  end if;
  if nullif(v_invitation.payload ->> 'email', '') is not null
     and lower(v_invitation.payload ->> 'email') <> lower(trim(p_email)) then
    raise exception 'Use the email address assigned to this invitation.';
  end if;
  select records.* into v_branch
  from public.pharmacy_sync_records as records
  where records.business_id = v_business_id
    and records.table_name = 'branches'
    and records.record_id = v_branch_id
    and records.deleted = false
    and records.payload ->> 'status' = 'active';
  if not found then raise exception 'The branch for this invitation is no longer available.'; end if;

  insert into public.pharmacy_auth_memberships
    (auth_user_id, business_id, app_user_id, name, email, role, branch_id)
  values (
    p_auth_user_id, v_business_id, p_app_user_id, trim(p_name),
    lower(trim(p_email)), v_role, v_branch_id
  );

  v_payload := jsonb_set(
    jsonb_set(v_invitation.payload, '{status}', '"used"'::jsonb),
    '{usedAt}', to_jsonb(now())
  );
  v_payload := jsonb_set(v_payload, '{usedBy}', to_jsonb(p_app_user_id));
  v_mutation_id := 'invite-redeemed-' || replace(p_auth_user_id::text, '-', '');
  insert into public.pharmacy_sync_changes
    (business_id, table_name, record_id, payload, deleted, mutation_id)
  values
    (v_business_id, 'invitations', v_invitation.record_id, v_payload, false, v_mutation_id)
  returning revision into v_revision;
  update public.pharmacy_sync_records
  set revision = v_revision,
      payload = v_payload,
      mutation_id = v_mutation_id,
      updated_at = now()
  where business_id = v_business_id
    and table_name = 'invitations'
    and record_id = v_invitation.record_id;
  insert into public.pharmacy_sync_mutations (business_id, mutation_id, revision)
  values (v_business_id, v_mutation_id, v_revision);

  return jsonb_build_object(
    'id', p_app_user_id,
    'businessId', v_business_id,
    'name', trim(p_name),
    'email', lower(trim(p_email)),
    'role', v_role,
    'branchId', v_branch_id,
    'status', 'active',
    'createdAt', now()
  );
end
$$;

create or replace function public.get_pharmacy_membership(p_auth_user_id uuid)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', membership.app_user_id,
    'businessId', membership.business_id,
    'name', membership.name,
    'email', membership.email,
    'role', membership.role,
    'branchId', membership.branch_id,
    'status', membership.status
  )
  from public.pharmacy_auth_memberships as membership
  where membership.auth_user_id = p_auth_user_id
$$;

create or replace function public.update_pharmacy_account(
  p_auth_user_id uuid,
  p_name text,
  p_email text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_membership public.pharmacy_auth_memberships%rowtype;
begin
  if p_name is null or length(trim(p_name)) not between 1 and 80
     or p_email is null
     or lower(trim(p_email)) !~ '^[^[:space:]@]+@gmail[.]com$' then
    raise exception 'Invalid account profile.';
  end if;
  select membership.* into v_membership
  from public.pharmacy_auth_memberships as membership
  where membership.auth_user_id = p_auth_user_id and membership.status = 'active'
  for update;
  if not found or v_membership.role <> 'director' then
    raise exception 'Only an active director may update this account profile.';
  end if;
  if exists (
    select 1 from public.pharmacy_auth_memberships as other_membership
    where other_membership.business_id = v_membership.business_id
      and other_membership.auth_user_id <> p_auth_user_id
      and lower(other_membership.email) = lower(trim(p_email))
  ) then
    raise exception 'Another account already uses this email.';
  end if;
  update public.pharmacy_auth_memberships
  set name = trim(p_name), email = lower(trim(p_email)), updated_at = now()
  where auth_user_id = p_auth_user_id;
  return jsonb_build_object(
    'id', v_membership.app_user_id,
    'businessId', v_membership.business_id,
    'name', trim(p_name),
    'email', lower(trim(p_email)),
    'role', 'director',
    'branchId', null,
    'status', v_membership.status
  );
end
$$;

create or replace function public.update_pharmacy_member(
  p_actor_auth_user_id uuid,
  p_app_user_id text,
  p_name text,
  p_email text,
  p_role text,
  p_branch_id text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor public.pharmacy_auth_memberships%rowtype;
  v_target public.pharmacy_auth_memberships%rowtype;
begin
  if p_app_user_id is null or p_name is null
     or length(trim(p_name)) not between 1 and 80
     or p_email is null
     or lower(trim(p_email)) !~ '^[^[:space:]@]+@gmail[.]com$'
     or p_role is null or p_role not in ('admin', 'pharmacist')
     or p_branch_id is null then
    raise exception 'Invalid staff profile.';
  end if;
  select membership.* into v_actor
  from public.pharmacy_auth_memberships as membership
  where membership.auth_user_id = p_actor_auth_user_id and membership.status = 'active';
  if not found or v_actor.role not in ('director', 'admin') then
    raise exception 'This account may not manage staff.';
  end if;
  select membership.* into v_target
  from public.pharmacy_auth_memberships as membership
  where membership.business_id = v_actor.business_id
    and membership.app_user_id = p_app_user_id
  for update;
  if not found or v_target.role = 'director'
     or v_target.auth_user_id = p_actor_auth_user_id then
    raise exception 'This staff account may not be changed here.';
  end if;
  if v_actor.role = 'admin' and (
    v_actor.branch_id is distinct from v_target.branch_id
    or v_target.role <> 'pharmacist'
    or p_role <> 'pharmacist'
    or p_branch_id is distinct from v_actor.branch_id
  ) then
    raise exception 'Administrators may manage pharmacists in their own branch only.';
  end if;
  if not exists (
    select 1 from public.pharmacy_sync_records as branch
    where branch.business_id = v_actor.business_id
      and branch.table_name = 'branches'
      and branch.record_id = p_branch_id
      and branch.deleted = false
      and branch.payload ->> 'status' = 'active'
  ) then
    raise exception 'Select an active branch for this staff account.';
  end if;
  if exists (
    select 1 from public.pharmacy_auth_memberships as other_membership
    where other_membership.business_id = v_actor.business_id
      and other_membership.auth_user_id <> v_target.auth_user_id
      and lower(other_membership.email) = lower(trim(p_email))
  ) then
    raise exception 'Another account already uses this email.';
  end if;
  update public.pharmacy_auth_memberships
  set name = trim(p_name),
      email = lower(trim(p_email)),
      role = p_role,
      branch_id = p_branch_id,
      updated_at = now()
  where auth_user_id = v_target.auth_user_id;
  return jsonb_build_object(
    'authUserId', v_target.auth_user_id,
    'id', v_target.app_user_id,
    'businessId', v_target.business_id,
    'name', trim(p_name),
    'email', lower(trim(p_email)),
    'role', p_role,
    'branchId', p_branch_id,
    'status', v_target.status
  );
end
$$;

create or replace function public.bootstrap_pharmacy(p_auth_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business_id text;
  v_business jsonb;
begin
  select membership.business_id into v_business_id
  from public.pharmacy_auth_memberships as membership
  where membership.auth_user_id = p_auth_user_id and membership.status = 'active';
  if v_business_id is null then raise exception 'Active pharmacy membership is required.'; end if;
  select jsonb_build_object(
    'businessId', records.business_id,
    'record', records.payload,
    'revision', records.revision
  ) into v_business
  from public.pharmacy_sync_records as records
  where records.business_id = v_business_id
    and records.table_name = 'business'
    and records.deleted = false
  limit 1;
  return jsonb_build_object('business', v_business);
end
$$;

create or replace function public.sync_pharmacy(p_auth_user_id uuid, p_request jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business_id text;
  v_actor_app_user_id text;
  v_actor_role text;
  v_actor_branch_id text;
  v_actor_status text;
  v_cursor bigint;
  v_change jsonb;
  v_table_name text;
  v_record_id text;
  v_mutation_id text;
  v_base_revision bigint;
  v_current_revision bigint;
  v_current_payload jsonb;
  v_current_deleted boolean;
  v_revision bigint;
  v_other_business text;
  v_acknowledged jsonb := '[]'::jsonb;
  v_conflicts jsonb := '[]'::jsonb;
  v_changes jsonb := '[]'::jsonb;
  v_change_count integer := 0;
  v_has_more boolean := false;
  v_next_cursor bigint;
  v_new_payload jsonb;
  v_target_role text;
  v_target_branch_id text;
begin
  select membership.business_id, membership.app_user_id, membership.role,
         membership.branch_id, membership.status
    into v_business_id, v_actor_app_user_id, v_actor_role, v_actor_branch_id, v_actor_status
  from public.pharmacy_auth_memberships as membership
  where membership.auth_user_id = p_auth_user_id;
  if not found or v_actor_status <> 'active' then
    raise exception 'Active pharmacy membership is required.';
  end if;

  if p_request is null or jsonb_typeof(p_request) is distinct from 'object' then
    raise exception 'Invalid synchronization request.';
  end if;
  if jsonb_typeof(p_request -> 'changes') is distinct from 'array' then
    raise exception 'Invalid synchronization request.';
  end if;
  if jsonb_array_length(p_request -> 'changes') > 100 then
    raise exception 'Invalid synchronization request.';
  end if;

  if p_request ->> 'businessId' is distinct from v_business_id then
    raise exception 'The requested business is not linked to this account.';
  end if;
  v_cursor := coalesce((p_request ->> 'cursor')::bigint, 0);
  if v_cursor < 0 then raise exception 'Invalid synchronization cursor.'; end if;

  for v_change in select value from jsonb_array_elements(p_request -> 'changes')
  loop
    v_table_name := v_change ->> 'table';
    v_record_id := v_change ->> 'recordId';
    v_mutation_id := v_change ->> 'mutationId';
    v_base_revision := coalesce((v_change ->> 'baseRevision')::bigint, 0);

    if v_table_name is null or v_table_name not in (
      'business', 'branches', 'users', 'categories', 'units', 'settings',
      'medicines', 'batches', 'inventory', 'sales', 'saleItems', 'payments',
      'returns', 'suppliers', 'purchaseOrders', 'poItems', 'goodsReceipts',
      'transfers', 'transferItems', 'expenses', 'cashShifts', 'cashRecon',
      'customers', 'prescriptions', 'notifications', 'auditLogs',
      'stockAdjustments', 'writeOffs', 'recalls', 'purchaseReturns',
      'stockTakes', 'controlledLog', 'shifts', 'backups', 'insurance',
      'promotions', 'invitations', 'stockMovements', 'creditActions',
      'medicineBranches', 'categoryBranches'
    ) or v_record_id is null or length(v_record_id) not between 1 and 512
      or v_mutation_id is null or length(v_mutation_id) not between 1 and 100
      or v_base_revision < 0
      or jsonb_typeof(v_change -> 'deleted') is distinct from 'boolean'
      or (v_change ->> 'deleted')::boolean = false
         and jsonb_typeof(v_change -> 'record') is distinct from 'object' then
      raise exception 'Invalid synchronization change.';
    end if;

    perform pg_advisory_xact_lock(hashtextextended(
      'mutation:' || v_business_id || ':' || v_mutation_id, 0
    ));

    select mutation.revision into v_revision
    from public.pharmacy_sync_mutations as mutation
    where mutation.business_id = v_business_id
      and mutation.mutation_id = v_mutation_id;
    if found then
      v_acknowledged := v_acknowledged || jsonb_build_array(jsonb_build_object(
        'mutationId', v_mutation_id, 'revision', v_revision
      ));
      continue;
    end if;

    if v_table_name = 'business' and v_actor_role <> 'director' then
      raise exception 'Only the director may change business details.';
    end if;
    if v_table_name = 'branches' and v_actor_role <> 'director' then
      raise exception 'Only the director may manage branches.';
    end if;
    if v_table_name = 'settings' and v_actor_role not in ('director', 'admin') then
      raise exception 'This account may not change pharmacy settings.';
    end if;
    if v_table_name = 'invitations' then
      if v_actor_role not in ('director', 'admin') then
        raise exception 'This account may not manage invitations.';
      end if;
      if v_actor_role = 'admin' and not (v_change ->> 'deleted')::boolean then
        if v_change -> 'record' ->> 'role' <> 'pharmacist'
           or v_change -> 'record' ->> 'branchId' is distinct from v_actor_branch_id then
          raise exception 'Administrators may invite pharmacists only to their own branch.';
        end if;
      end if;
    end if;

    if v_table_name = 'users' and not (v_change ->> 'deleted')::boolean then
      v_new_payload := (v_change -> 'record') - 'passwordHash';
      if v_record_id = v_actor_app_user_id then
        if v_new_payload ->> 'role' is distinct from v_actor_role
           or v_new_payload ->> 'branchId' is distinct from v_actor_branch_id
           or v_new_payload ->> 'status' is distinct from 'active'
           or v_new_payload ->> 'businessId' is distinct from v_business_id then
          raise exception 'You may update your profile, but not your role or access.';
        end if;
      else
        if v_actor_role not in ('director', 'admin') then
          raise exception 'This account may not manage staff.';
        end if;
        if v_actor_role = 'admin' and (
          v_new_payload ->> 'role' is distinct from 'pharmacist'
          or v_new_payload ->> 'branchId' is distinct from v_actor_branch_id
        ) then
          raise exception 'Administrators may manage pharmacists in their own branch only.';
        end if;
        if coalesce(v_new_payload ->> 'role', '') = 'director' then
          raise exception 'Director access cannot be assigned through staff sync.';
        end if;
        select membership.role, membership.branch_id into v_target_role, v_target_branch_id
        from public.pharmacy_auth_memberships as membership
        where membership.business_id = v_business_id
          and membership.app_user_id = v_record_id;
        if not found then raise exception 'Staff account does not exist.'; end if;
        if v_actor_role = 'admin' and (
          v_target_role <> 'pharmacist' or v_target_branch_id is distinct from v_actor_branch_id
        ) then
          raise exception 'Administrators may manage pharmacists in their own branch only.';
        end if;
        if (v_new_payload ->> 'branchId') is null or not exists (
          select 1 from public.pharmacy_sync_records as branch
          where branch.business_id = v_business_id
            and branch.table_name = 'branches'
            and branch.record_id = (v_new_payload ->> 'branchId')
            and branch.deleted = false
            and branch.payload ->> 'status' = 'active'
        ) then
          raise exception 'Select an active branch for this staff account.';
        end if;
      end if;
    elsif v_table_name = 'users' and (v_change ->> 'deleted')::boolean then
      raise exception 'Staff records are retained; deactivate accounts instead.';
    end if;

    if v_table_name = 'business' and not (v_change ->> 'deleted')::boolean
       and v_change -> 'record' ->> 'id' is distinct from v_business_id then
      raise exception 'Business record does not match the authenticated account.';
    end if;

    perform pg_advisory_xact_lock(hashtextextended(
      'record:' || v_business_id || ':' || v_table_name || ':' || v_record_id, 0
    ));

    select records.revision, records.payload, records.deleted
      into v_current_revision, v_current_payload, v_current_deleted
    from public.pharmacy_sync_records as records
    where records.business_id = v_business_id
      and records.table_name = v_table_name
      and records.record_id = v_record_id
    for update;
    if not found then
      v_current_revision := 0;
      v_current_payload := null;
      v_current_deleted := false;
    end if;

    if v_current_revision <> v_base_revision then
      v_conflicts := v_conflicts || jsonb_build_array(jsonb_build_object(
        'mutationId', v_mutation_id,
        'table', v_table_name,
        'recordId', v_record_id,
        'remoteRevision', v_current_revision,
        'remoteRecord', v_current_payload,
        'remoteDeleted', v_current_deleted
      ));
      continue;
    end if;

    v_new_payload := case
      when (v_change ->> 'deleted')::boolean then null
      when v_table_name = 'users' then (v_change -> 'record') - 'passwordHash'
      else v_change -> 'record'
    end;
    insert into public.pharmacy_sync_changes
      (business_id, table_name, record_id, payload, deleted, mutation_id)
    values (
      v_business_id, v_table_name, v_record_id, v_new_payload,
      (v_change ->> 'deleted')::boolean, v_mutation_id
    )
    returning revision into v_revision;

    insert into public.pharmacy_sync_records
      (business_id, table_name, record_id, revision, payload, deleted, mutation_id, updated_at)
    values (
      v_business_id, v_table_name, v_record_id, v_revision, v_new_payload,
      (v_change ->> 'deleted')::boolean, v_mutation_id, now()
    )
    on conflict (business_id, table_name, record_id) do update
      set revision = excluded.revision,
          payload = excluded.payload,
          deleted = excluded.deleted,
          mutation_id = excluded.mutation_id,
          updated_at = excluded.updated_at;

    if v_table_name = 'users' then
      update public.pharmacy_auth_memberships
      set name = coalesce(v_new_payload ->> 'name', name),
          email = coalesce(v_new_payload ->> 'email', email),
          role = coalesce(v_new_payload ->> 'role', role),
          branch_id = v_new_payload ->> 'branchId',
          status = coalesce(v_new_payload ->> 'status', status),
          updated_at = now()
      where business_id = v_business_id and app_user_id = v_record_id;
    end if;

    insert into public.pharmacy_sync_mutations (business_id, mutation_id, revision)
    values (v_business_id, v_mutation_id, v_revision);
    v_acknowledged := v_acknowledged || jsonb_build_array(jsonb_build_object(
      'mutationId', v_mutation_id, 'revision', v_revision
    ));
  end loop;

  select count(*) into v_change_count
  from (
    select changes.revision from public.pharmacy_sync_changes as changes
    where changes.business_id = v_business_id and changes.revision > v_cursor
    order by changes.revision limit 501
  ) as page;
  v_has_more := v_change_count > 500;

  select coalesce(jsonb_agg(jsonb_build_object(
    'revision', page.revision,
    'table', page.table_name,
    'recordId', page.record_id,
    'record', page.payload,
    'deleted', page.deleted
  ) order by page.revision), '[]'::jsonb)
  into v_changes
  from (
    select changes.revision, changes.table_name, changes.record_id,
      changes.payload, changes.deleted
    from public.pharmacy_sync_changes as changes
    where changes.business_id = v_business_id and changes.revision > v_cursor
    order by changes.revision limit 500
  ) as page;

  select max((item.value ->> 'revision')::bigint) into v_next_cursor
  from jsonb_array_elements(v_changes) as item(value);
  v_next_cursor := coalesce(v_next_cursor, v_cursor);

  return jsonb_build_object(
    'acknowledged', v_acknowledged, 'conflicts', v_conflicts,
    'changes', v_changes, 'cursor', v_next_cursor, 'hasMore', v_has_more
  );
end
$$;

revoke all on function public.pharmacy_auth_status() from public, anon, authenticated;
revoke all on function public.register_pharmacy_director(uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.redeem_pharmacy_invitation(uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.get_pharmacy_membership(uuid) from public, anon, authenticated;
revoke all on function public.update_pharmacy_account(uuid, text, text) from public, anon, authenticated;
revoke all on function public.update_pharmacy_member(uuid, text, text, text, text, text) from public, anon, authenticated;
revoke all on function public.bootstrap_pharmacy(uuid) from public, anon, authenticated;
revoke all on function public.sync_pharmacy(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.pharmacy_auth_status() to service_role;
grant execute on function public.register_pharmacy_director(uuid, text, text, text, text) to service_role;
grant execute on function public.redeem_pharmacy_invitation(uuid, text, text, text, text) to service_role;
grant execute on function public.get_pharmacy_membership(uuid) to service_role;
grant execute on function public.update_pharmacy_account(uuid, text, text) to service_role;
grant execute on function public.update_pharmacy_member(uuid, text, text, text, text, text) to service_role;
grant execute on function public.bootstrap_pharmacy(uuid) to service_role;
grant execute on function public.sync_pharmacy(uuid, jsonb) to service_role;

-- Run-Gordo-Run profile sync: the server side, for a Supabase project.
-- Paste this whole file into the project's SQL Editor and press Run. It is safe
-- to run again.
--
-- What it stores: one row per sync code, holding a single block of text that
-- was encrypted on the device. The server cannot read it, and the row's id is
-- a fingerprint that cannot be turned back into the sync code.
--
-- Access: the table itself is closed to the public key. The app can only call
-- the two functions below, each of which needs the exact id of one row, so
-- nobody can list or browse what is stored.

create table if not exists public.sync_vaults (
  id text primary key check (id ~ '^[0-9a-f]{64}$'),
  data text not null check (char_length(data) <= 4000000),
  version bigint not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.sync_vaults enable row level security;
revoke all on table public.sync_vaults from anon, authenticated;

-- Returns {"data": ..., "version": ...} for one id, or null when there is none.
create or replace function public.vault_get(vault_id text)
returns json
language sql
stable
security definer
set search_path = ''
as $$
  select json_build_object('data', v.data, 'version', v.version)
  from public.sync_vaults v
  where v.id = vault_id;
$$;

-- Saves new data for one id, but only if nobody else saved since the caller
-- last looked (expected_version; 0 = "there is nothing yet").
-- Returns the new version, -1 when someone else saved in between, or -2 when
-- the table already holds as many sync codes as this project allows.
create or replace function public.vault_put(vault_id text, new_data text, expected_version bigint)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  stored_version bigint;
begin
  select v.version into stored_version from public.sync_vaults v where v.id = vault_id for update;
  if not found then
    if expected_version <> 0 then
      return -1;
    end if;
    if (select count(*) from public.sync_vaults) >= 200 then
      return -2;
    end if;
    insert into public.sync_vaults (id, data) values (vault_id, new_data);
    return 1;
  end if;
  if stored_version <> expected_version then
    return -1;
  end if;
  update public.sync_vaults
    set data = new_data, version = stored_version + 1, updated_at = now()
    where id = vault_id;
  return stored_version + 1;
exception
  when unique_violation then
    return -1;
end;
$$;

revoke execute on function public.vault_get(text) from public;
revoke execute on function public.vault_put(text, text, bigint) from public;
grant execute on function public.vault_get(text) to anon, authenticated;
grant execute on function public.vault_put(text, text, bigint) to anon, authenticated;

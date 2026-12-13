-- =====================================================================
--  Mess Portal  ·  Supabase setup
--  Supabase Dashboard -> SQL Editor -> New query -> paste ALL of this -> Run
--  Safe to run more than once.
-- =====================================================================

-- One row per mess. "data" holds that mess's whole record (members, meals,
-- deposits, bazar, messages ...). "version" goes up by 1 on every save and is
-- used so two phones never silently overwrite each other.
create table if not exists public.mess_data (
  mess_id    text primary key check (char_length(mess_id) between 1 and 64),
  data       jsonb       not null,
  version    bigint      not null default 1,
  updated_at timestamptz not null default now()
);

-- Lock the table: the public (anon) key can NOT read, list or write it directly.
-- The only way in is through the two functions below, and only for a Mess ID
-- the caller already knows (nobody can list all messes).
alter table public.mess_data enable row level security;
revoke all on public.mess_data from anon, authenticated;

-- ---------------------------------------------------------------------
-- get_mess: fetch one mess. If the phone already has the newest version,
-- only a tiny "unchanged" answer is returned (cheap to poll every few seconds).
-- ---------------------------------------------------------------------
create or replace function public.get_mess(p_mess_id text, p_known_version bigint default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.mess_data;
begin
  select * into r from public.mess_data where mess_id = p_mess_id;
  if not found then
    return null;
  end if;
  if p_known_version is not null and p_known_version = r.version then
    return jsonb_build_object('version', r.version, 'unchanged', true);
  end if;
  return jsonb_build_object('version', r.version, 'data', r.data);
end;
$$;

-- ---------------------------------------------------------------------
-- save_mess: save one mess.
--   * p_base_version = the version this phone last saw (0 = brand new mess)
--   * if nobody else saved in between  -> saved, new version returned
--   * if somebody else saved first     -> NOT saved; the newest copy is sent
--                                         back so the phone can merge and retry
-- ---------------------------------------------------------------------
create or replace function public.save_mess(p_mess_id text, p_data jsonb, p_base_version bigint default 0)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  r public.mess_data;
begin
  if p_mess_id is null or char_length(p_mess_id) not between 1 and 64 then
    raise exception 'invalid mess id';
  end if;
  if p_data is null or jsonb_typeof(p_data) <> 'object' then
    raise exception 'invalid data';
  end if;
  if pg_column_size(p_data) > 3000000 then
    raise exception 'data too large';
  end if;

  -- brand new mess (or row was deleted): create it
  if coalesce(p_base_version, 0) = 0
     or not exists (select 1 from public.mess_data where mess_id = p_mess_id) then
    insert into public.mess_data (mess_id, data)
    values (p_mess_id, p_data)
    on conflict (mess_id) do nothing
    returning * into r;
    if found then
      return jsonb_build_object('ok', true, 'version', r.version);
    end if;
    select * into r from public.mess_data where mess_id = p_mess_id;
    return jsonb_build_object('ok', false, 'version', r.version, 'data', r.data);
  end if;

  update public.mess_data
     set data = p_data, version = version + 1, updated_at = now()
   where mess_id = p_mess_id and version = p_base_version
   returning * into r;
  if found then
    return jsonb_build_object('ok', true, 'version', r.version);
  end if;

  select * into r from public.mess_data where mess_id = p_mess_id;
  return jsonb_build_object('ok', false, 'version', r.version, 'data', r.data);
end;
$$;

revoke all on function public.get_mess(text, bigint) from public;
revoke all on function public.save_mess(text, jsonb, bigint) from public;
grant execute on function public.get_mess(text, bigint) to anon, authenticated;
grant execute on function public.save_mess(text, jsonb, bigint) to anon, authenticated;

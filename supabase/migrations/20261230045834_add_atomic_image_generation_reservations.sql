create table public.ai_image_generation_reservations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  usage_date date not null,
  status text not null default 'reserved' check (status in ('reserved', 'completed', 'released')),
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz
);

create index ai_image_generation_reservations_user_day_status_idx
  on public.ai_image_generation_reservations (user_id, usage_date, status);

alter table public.ai_image_generation_reservations enable row level security;
revoke all on table public.ai_image_generation_reservations from public, anon, authenticated;
grant all on table public.ai_image_generation_reservations to service_role;

create or replace function public.reserve_ai_image_generation(
  p_user_id uuid,
  p_usage_date date
)
returns table(allowed boolean, reservation_id uuid, used_today integer)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_used integer;
  v_reservation_id uuid;
begin
  if p_user_id is null or p_usage_date is null then
    raise exception 'Image reservation requires a user and usage date';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':' || p_usage_date::text || ':image', 0)
  );

  update public.ai_image_generation_reservations
     set status = 'released'
   where user_id = p_user_id
     and usage_date = p_usage_date
     and status = 'reserved'
     and created_at <= pg_catalog.clock_timestamp() - interval '10 minutes';

  delete from public.ai_image_generation_reservations
   where user_id = p_user_id
     and usage_date < p_usage_date - 30;

  select count(*)::integer
    into v_used
    from public.ai_image_generation_reservations
   where user_id = p_user_id
     and usage_date = p_usage_date
     and status in ('reserved', 'completed');

  if v_used >= 1 then
    return query select false, null::uuid, v_used;
    return;
  end if;

  insert into public.ai_image_generation_reservations (user_id, usage_date, status)
  values (p_user_id, p_usage_date, 'reserved')
  returning id into v_reservation_id;

  return query select true, v_reservation_id, v_used + 1;
end;
$function$;

create or replace function public.release_ai_image_generation(
  p_reservation_id uuid,
  p_user_id uuid
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_usage_date date;
  v_rows integer;
begin
  if p_reservation_id is null or p_user_id is null then
    return false;
  end if;

  select usage_date
    into v_usage_date
    from public.ai_image_generation_reservations
   where id = p_reservation_id
     and user_id = p_user_id
     and status = 'reserved';

  if v_usage_date is null then
    return false;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':' || v_usage_date::text || ':image', 0)
  );

  update public.ai_image_generation_reservations
     set status = 'released'
   where id = p_reservation_id
     and user_id = p_user_id
     and status = 'reserved';

  get diagnostics v_rows = row_count;
  return v_rows = 1;
end;
$function$;

create or replace function public.complete_ai_image_generation(
  p_image_reservation_id uuid,
  p_chat_reservation_id uuid,
  p_user_id uuid,
  p_model text,
  p_input_tokens integer,
  p_output_tokens integer,
  p_estimated_cost_usd numeric
)
returns boolean
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_usage_date date;
  v_chat_date date;
  v_image_rows integer;
  v_chat_rows integer;
begin
  if p_image_reservation_id is null
     or p_chat_reservation_id is null
     or p_user_id is null
     or pg_catalog.btrim(coalesce(p_model, '')) = ''
     or coalesce(p_input_tokens, -1) < 0
     or coalesce(p_output_tokens, -1) < 0
     or coalesce(p_estimated_cost_usd, -1) < 0 then
    raise exception 'Invalid image generation completion arguments';
  end if;

  select usage_date
    into v_usage_date
    from public.ai_image_generation_reservations
   where id = p_image_reservation_id
     and user_id = p_user_id
     and status = 'reserved';

  if v_usage_date is null then
    raise exception 'Image generation reservation was not found or is no longer active';
  end if;

  select usage_date
    into v_chat_date
    from public.ai_chat_reservations
   where id = p_chat_reservation_id
     and user_id = p_user_id
     and status = 'reserved';

  if v_chat_date is null or v_chat_date <> v_usage_date then
    raise exception 'Shared AI quota reservation was not found or has a different usage date';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':' || v_usage_date::text, 0)
  );
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_user_id::text || ':' || v_usage_date::text || ':image', 0)
  );

  update public.ai_image_generation_reservations
     set status = 'completed',
         completed_at = pg_catalog.clock_timestamp()
   where id = p_image_reservation_id
     and user_id = p_user_id
     and status = 'reserved';
  get diagnostics v_image_rows = row_count;

  update public.ai_chat_reservations
     set status = 'completed',
         completed_at = pg_catalog.clock_timestamp(),
         model = p_model,
         input_tokens = p_input_tokens,
         output_tokens = p_output_tokens,
         estimated_cost_usd = p_estimated_cost_usd
   where id = p_chat_reservation_id
     and user_id = p_user_id
     and status = 'reserved';
  get diagnostics v_chat_rows = row_count;

  if v_image_rows <> 1 or v_chat_rows <> 1 then
    raise exception 'One or more image generation reservations could not be completed';
  end if;

  insert into public.usage_events (
    user_id, feature, model, input_tokens, output_tokens, estimated_cost_usd
  ) values (
    p_user_id, 'ai_content', p_model, p_input_tokens, p_output_tokens, p_estimated_cost_usd
  );

  return true;
end;
$function$;

revoke all on function public.reserve_ai_image_generation(uuid, date) from public, anon, authenticated;
revoke all on function public.release_ai_image_generation(uuid, uuid) from public, anon, authenticated;
revoke all on function public.complete_ai_image_generation(uuid, uuid, uuid, text, integer, integer, numeric) from public, anon, authenticated;
grant execute on function public.reserve_ai_image_generation(uuid, date) to service_role;
grant execute on function public.release_ai_image_generation(uuid, uuid) to service_role;
grant execute on function public.complete_ai_image_generation(uuid, uuid, uuid, text, integer, integer, numeric) to service_role;

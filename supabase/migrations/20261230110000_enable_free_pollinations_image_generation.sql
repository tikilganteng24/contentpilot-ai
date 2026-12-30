
-- Bootstrap the image generator on a genuinely no-payment provider.
-- Five successful image generations are allowed per authenticated user per Jakarta day.
-- Pollinations Classic is limited to one image per 45 seconds per caller IP, so
-- this server-side slot conservatively serializes requests for the shared Edge Function egress.

create table public.ai_image_provider_rate_limits (
  provider text primary key check (provider = 'pollinations-classic'),
  next_allowed_at timestamptz not null default '-infinity'::timestamptz,
  updated_at timestamptz not null default pg_catalog.clock_timestamp()
);

alter table public.ai_image_provider_rate_limits enable row level security;
revoke all on table public.ai_image_provider_rate_limits from public, anon, authenticated;
grant all on table public.ai_image_provider_rate_limits to service_role;

create policy "deny direct client access to image provider rate limits"
on public.ai_image_provider_rate_limits
for all
to anon, authenticated
using (false)
with check (false);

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

  if v_used >= 5 then
    return query select false, null::uuid, v_used;
    return;
  end if;

  insert into public.ai_image_generation_reservations (user_id, usage_date, status)
  values (p_user_id, p_usage_date, 'reserved')
  returning id into v_reservation_id;

  return query select true, v_reservation_id, v_used + 1;
end;
$function$;

create or replace function public.reserve_pollinations_image_slot()
returns table(allowed boolean, retry_after_seconds integer)
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_next_allowed_at timestamptz;
begin
  insert into public.ai_image_provider_rate_limits (provider, next_allowed_at)
  values ('pollinations-classic', '-infinity'::timestamptz)
  on conflict (provider) do nothing;

  select next_allowed_at
    into v_next_allowed_at
    from public.ai_image_provider_rate_limits
   where provider = 'pollinations-classic'
   for update;

  if v_next_allowed_at > v_now then
    return query
      select false,
             greatest(1, pg_catalog.ceil(pg_catalog.extract(epoch from (v_next_allowed_at - v_now)))::integer);
    return;
  end if;

  update public.ai_image_provider_rate_limits
     set next_allowed_at = v_now + interval '45 seconds',
         updated_at = v_now
   where provider = 'pollinations-classic';

  return query select true, 0;
end;
$function$;

create or replace function public.complete_free_ai_image_generation(
  p_image_reservation_id uuid,
  p_user_id uuid,
  p_model text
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
  if p_image_reservation_id is null
     or p_user_id is null
     or pg_catalog.btrim(coalesce(p_model, '')) = '' then
    raise exception 'Invalid free image generation completion arguments';
  end if;

  select usage_date
    into v_usage_date
    from public.ai_image_generation_reservations
   where id = p_image_reservation_id
     and user_id = p_user_id
     and status = 'reserved'
   for update;

  if v_usage_date is null then
    raise exception 'Image generation reservation was not found or is no longer active';
  end if;

  update public.ai_image_generation_reservations
     set status = 'completed',
         completed_at = pg_catalog.clock_timestamp()
   where id = p_image_reservation_id
     and user_id = p_user_id
     and status = 'reserved';

  get diagnostics v_rows = row_count;
  if v_rows <> 1 then
    raise exception 'Image generation reservation could not be completed';
  end if;

  insert into public.usage_events (
    user_id, feature, model, input_tokens, output_tokens, estimated_cost_usd
  ) values (
    p_user_id, 'ai_image_generation', p_model, 0, 0, 0
  );

  return true;
end;
$function$;

revoke all on function public.reserve_ai_image_generation(uuid, date) from public, anon, authenticated;
revoke all on function public.reserve_pollinations_image_slot() from public, anon, authenticated;
revoke all on function public.complete_free_ai_image_generation(uuid, uuid, text) from public, anon, authenticated;

grant execute on function public.reserve_ai_image_generation(uuid, date) to service_role;
grant execute on function public.reserve_pollinations_image_slot() to service_role;
grant execute on function public.complete_free_ai_image_generation(uuid, uuid, text) to service_role;

-- Add PayPal USD one-time checkout support while preserving all existing Midtrans IDR rows.
alter table public.payments
  alter column amount_idr drop not null,
  add column if not exists amount_minor integer,
  add column if not exists amount_currency text,
  add column if not exists provider_order_id text;

alter table public.payments
  drop constraint if exists payments_amount_idr_positive_check,
  drop constraint if exists payments_currency_check,
  drop constraint if exists payments_provider_check;

alter table public.payments
  add constraint payments_amount_idr_positive_check check (amount_idr is null or amount_idr > 0),
  add constraint payments_currency_check check (currency in ('IDR','USD')),
  add constraint payments_provider_check check (provider in ('midtrans','paypal')),
  add constraint payments_amount_minor_positive_check check (amount_minor is null or amount_minor > 0),
  add constraint payments_amount_currency_check check (amount_currency is null or amount_currency in ('IDR','USD'));

create unique index if not exists payments_provider_order_id_key
  on public.payments(provider_order_id) where provider_order_id is not null;

alter table public.payment_webhook_events
  drop constraint if exists payment_webhook_events_provider_check;
alter table public.payment_webhook_events
  add constraint payment_webhook_events_provider_check check (provider in ('midtrans','paypal'));

alter table public.subscriptions
  drop constraint if exists subscriptions_provider_check;
alter table public.subscriptions
  add constraint subscriptions_provider_check check (provider in ('midtrans','paypal'));

create or replace function public.process_paypal_payment_event(
  p_order_id text,p_event_key text,p_event_type text,p_capture_id text default null
) returns boolean language plpgsql security definer set search_path = ''
as $function$
declare
  v_payment public.payments%rowtype;
  v_event_id uuid;
  v_grant_access boolean := false;
  v_revoke_access boolean := false;
  v_next_status text;
begin
  if coalesce(p_order_id,'')='' or coalesce(p_event_key,'')='' or coalesce(p_event_type,'')='' then
    raise exception 'Missing PayPal event identifiers';
  end if;
  insert into public.payment_webhook_events(provider,event_key,order_id,event_type)
  values ('paypal',p_event_key,p_order_id,lower(p_event_type))
  on conflict (event_key) do nothing returning id into v_event_id;
  if v_event_id is null then return false; end if;
  select * into v_payment from public.payments
  where provider='paypal' and provider_order_id=p_order_id for update;
  if not found then raise exception 'PayPal order not found'; end if;
  if v_payment.currency<>'USD' or v_payment.amount_currency<>'USD' then
    raise exception 'PayPal payment currency mismatch';
  end if;
  v_next_status:=v_payment.status;
  case p_event_type
    when 'PAYMENT.CAPTURE.COMPLETED' then
      if v_payment.status='pending' then v_next_status:='paid';v_grant_access:=true;end if;
    when 'PAYMENT.CAPTURE.DENIED' then
      if v_payment.status='pending' then v_next_status:='failed';end if;
    when 'PAYMENT.CAPTURE.REFUNDED' then
      if v_payment.status in ('paid','partially_refunded') then v_next_status:='refunded';v_revoke_access:=true;end if;
    when 'PAYMENT.CAPTURE.REVERSED' then
      if v_payment.status in ('paid','partially_refunded') then v_next_status:='chargeback';v_revoke_access:=true;end if;
    else return false;
  end case;
  update public.payments set status=v_next_status,
    provider_transaction_id=coalesce(p_capture_id,provider_transaction_id),
    provider_status=lower(p_event_type),
    paid_at=case when v_grant_access then coalesce(paid_at,now()) else paid_at end,
    updated_at=now() where id=v_payment.id;
  if v_grant_access then
    update public.subscriptions set status='expired',updated_at=now()
      where user_id=v_payment.user_id and status='active';
    insert into public.subscriptions(user_id,plan,status,provider,current_period_start,current_period_end)
      values(v_payment.user_id,v_payment.plan,'active','paypal',now(),now()+interval '30 days')
      returning id into v_payment.subscription_id;
    update public.payments set subscription_id=v_payment.subscription_id where id=v_payment.id;
  elsif v_revoke_access and v_payment.subscription_id is not null then
    update public.subscriptions set status='cancelled',cancelled_at=coalesce(cancelled_at,now()),updated_at=now()
      where id=v_payment.subscription_id and user_id=v_payment.user_id and status='active';
  end if;
  perform public.reconcile_user_subscription(v_payment.user_id);
  return true;
end;
$function$;
revoke all on function public.process_paypal_payment_event(text,text,text,text) from public,anon,authenticated;
grant execute on function public.process_paypal_payment_event(text,text,text,text) to service_role;

-- Remain disabled until merchant sandbox credentials and webhook registration are verified.
update public.payment_provider_settings set enabled=false,currency='USD',updated_at=now() where provider='paypal';

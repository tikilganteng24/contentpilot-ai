-- Harden Midtrans amount/currency checks and persist refund accounting.
alter table public.payments
  add column if not exists refunded_amount_idr integer not null default 0;

alter table public.payments
  drop constraint if exists payments_refunded_amount_idr_check;
alter table public.payments
  add constraint payments_refunded_amount_idr_check
  check (refunded_amount_idr >= 0 and (amount_idr is null or refunded_amount_idr <= amount_idr));

drop function if exists public.process_midtrans_notification(text,text,text,text,text,text);

create or replace function public.process_midtrans_notification(
  p_order_id text,p_event_key text,p_transaction_status text,p_transaction_id text,
  p_payment_type text,p_fraud_status text,p_refund_amount numeric default null
) returns boolean language plpgsql security definer set search_path = ''
as $function$
declare
  v_payment public.payments%rowtype;
  v_event_id uuid;
  v_next_status text;
  v_apply boolean := false;
  v_grant_access boolean := false;
  v_revoke_access boolean := false;
  v_fraud text;
  v_refund_amount integer;
begin
  if coalesce(p_order_id,'')='' or coalesce(p_event_key,'')='' or coalesce(p_transaction_status,'')='' then
    raise exception 'Missing payment notification identifiers';
  end if;
  if p_refund_amount is not null then
    if p_refund_amount < 0 or p_refund_amount <> trunc(p_refund_amount) then raise exception 'Invalid refund amount'; end if;
    v_refund_amount := p_refund_amount::integer;
  end if;
  insert into public.payment_webhook_events(provider,event_key,order_id,event_type)
  values ('midtrans',p_event_key,p_order_id,lower(p_transaction_status))
  on conflict (event_key) do nothing returning id into v_event_id;
  if v_event_id is null then return false; end if;
  select * into v_payment from public.payments where order_id=p_order_id and provider='midtrans' for update;
  if not found then raise exception 'Payment order not found'; end if;
  perform 1 from public.profiles where id=v_payment.user_id for update;
  if not found then raise exception 'Payment owner profile not found'; end if;
  if v_payment.currency<>'IDR' or v_payment.amount_idr is null or v_payment.amount_idr<=0 then
    raise exception 'Payment currency or expected amount is invalid';
  end if;
  if v_refund_amount is not null and v_refund_amount>v_payment.amount_idr then raise exception 'Refund amount exceeds the original payment'; end if;
  v_next_status:=v_payment.status;
  v_fraud:=lower(coalesce(nullif(p_fraud_status,''),'accept'));
  case lower(p_transaction_status)
    when 'settlement','capture' then
      if v_fraud='accept' then
        if v_payment.status='pending' then v_next_status:='paid';v_apply:=true;v_grant_access:=true;
        elsif v_payment.status='paid' then v_next_status:='paid';v_apply:=true;
        elsif v_payment.status='failed' and coalesce(v_payment.provider_status,'') in ('checkout_network_error','checkout_creation_failed') then
          v_next_status:='paid';v_apply:=true;v_grant_access:=true;
        end if;
      elsif v_fraud='deny' and v_payment.status='pending' then v_next_status:='failed';v_apply:=true;end if;
    when 'pending' then if v_payment.status='pending' then v_next_status:='pending';v_apply:=true;end if;
    when 'expire' then if v_payment.status='pending' then v_next_status:='expired';v_apply:=true;end if;
    when 'cancel' then
      if v_payment.status in ('pending','paid','partially_refunded') then v_next_status:='cancelled';v_apply:=true;v_revoke_access:=v_payment.status in ('paid','partially_refunded');end if;
    when 'deny' then
      if v_payment.status='pending' then v_next_status:='failed';v_apply:=true;
      elsif v_payment.status in ('paid','partially_refunded') then v_next_status:='failed';v_apply:=true;v_revoke_access:=true;end if;
    when 'failure' then if v_payment.status='pending' then v_next_status:='failed';v_apply:=true;end if;
    when 'partial_refund','partial_chargeback' then
      if v_payment.status in ('paid','partially_refunded') then v_next_status:='partially_refunded';v_apply:=true;end if;
    when 'refund' then
      if v_payment.status in ('paid','partially_refunded') then v_next_status:='refunded';v_apply:=true;v_revoke_access:=true;end if;
    when 'chargeback' then
      if v_payment.status in ('paid','partially_refunded') then v_next_status:='chargeback';v_apply:=true;v_revoke_access:=true;end if;
    when 'authorize' then if v_payment.status='pending' then v_apply:=true;end if;
    else v_apply:=false;
  end case;
  if v_apply then
    update public.payments set status=v_next_status,
      provider_transaction_id=coalesce(p_transaction_id,provider_transaction_id),
      provider_status=lower(p_transaction_status),payment_type=coalesce(p_payment_type,payment_type),
      refunded_amount_idr=case
        when lower(p_transaction_status) in ('refund','chargeback') then coalesce(v_refund_amount,amount_idr)
        when lower(p_transaction_status) in ('partial_refund','partial_chargeback') then coalesce(v_refund_amount,refunded_amount_idr)
        else refunded_amount_idr end,
      paid_at=case when v_grant_access then coalesce(paid_at,now()) else paid_at end,updated_at=now()
    where id=v_payment.id;
  end if;
  if v_grant_access then
    update public.subscriptions set status='expired',updated_at=now() where user_id=v_payment.user_id and status='active';
    insert into public.subscriptions(user_id,plan,status,provider,current_period_start,current_period_end)
      values(v_payment.user_id,v_payment.plan,'active','midtrans',now(),now()+interval '30 days') returning id into v_payment.subscription_id;
    update public.payments set subscription_id=v_payment.subscription_id where id=v_payment.id;
  elsif v_revoke_access and v_payment.subscription_id is not null then
    update public.subscriptions set status='cancelled',cancelled_at=coalesce(cancelled_at,now()),updated_at=now()
      where id=v_payment.subscription_id and user_id=v_payment.user_id and status='active';
  end if;
  perform public.reconcile_user_subscription(v_payment.user_id);
  return v_apply;
end;
$function$;
revoke all on function public.process_midtrans_notification(text,text,text,text,text,text,numeric) from public,anon,authenticated;
grant execute on function public.process_midtrans_notification(text,text,text,text,text,text,numeric) to service_role;

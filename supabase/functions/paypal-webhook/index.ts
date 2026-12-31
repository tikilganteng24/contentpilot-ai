import { createClient } from "npm:@supabase/supabase-js@2";
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json"}});
function keyFromEnv(modern:string,legacy:string){const v=Deno.env.get(modern);if(v){try{const p=JSON.parse(v);if(p.default)return p.default;}catch{}}return Deno.env.get(legacy)??"";}
async function token(base:string,id:string,secret:string){const r=await fetch(base+"/v1/oauth2/token",{method:"POST",headers:{Authorization:"Basic "+btoa(id+":"+secret),"Content-Type":"application/x-www-form-urlencoded"},body:"grant_type=client_credentials",signal:AbortSignal.timeout(10000)});const j=await r.json().catch(()=>({}));if(!r.ok||!j.access_token)throw new Error("PayPal authentication failed");return j.access_token as string;}
async function api(base:string,path:string,access:string,method="GET",body?:unknown,requestId?:string){const h:Record<string,string>={Authorization:"Bearer "+access,Accept:"application/json"};if(body!==undefined)h["Content-Type"]="application/json";if(requestId)h["PayPal-Request-Id"]=requestId;const r=await fetch(base+path,{method,headers:h,body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(15000)});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error("PayPal API request failed");return j;}
Deno.serve(async(req:Request)=>{
 if(req.method!=="POST")return json({error:"Method not allowed"},405);
 const url=Deno.env.get("SUPABASE_URL")??"",svc=keyFromEnv("SUPABASE_SECRET_KEYS","SUPABASE_SERVICE_ROLE_KEY");
 const mode="sandbox",live=mode==="live",id=Deno.env.get(live?"PAYPAL_LIVE_CLIENT_ID":"PAYPAL_CLIENT_ID")??"",secret=Deno.env.get(live?"PAYPAL_LIVE_CLIENT_SECRET":"PAYPAL_CLIENT_SECRET")??"",webhookId=Deno.env.get(live?"PAYPAL_LIVE_WEBHOOK_ID":"PAYPAL_WEBHOOK_ID")??"";
 if(!["sandbox","live"].includes(mode))return json({error:"PAYPAL_MODE must be sandbox or live."},503);
 if(!url||!svc||!id||!secret||!webhookId)return json({error:live?"PayPal Live webhook credentials are not configured.":"PayPal Sandbox webhook credentials are not configured."},503);
 let event:any;try{event=await req.json();}catch{return json({error:"Invalid webhook body."},400);}
 const headers=req.headers;
 const transmissionId=headers.get("paypal-transmission-id")??"",transmissionTime=headers.get("paypal-transmission-time")??"",certUrl=headers.get("paypal-cert-url")??"",authAlgo=headers.get("paypal-auth-algo")??"",transmissionSig=headers.get("paypal-transmission-sig")??"";
 if(!transmissionId||!transmissionTime||!certUrl||!authAlgo||!transmissionSig||!event.id)return json({error:"Missing PayPal signature fields."},400);
 const base=live?"https://api-m.paypal.com":"https://api-m.sandbox.paypal.com";
 try{
  const access=await token(base,id,secret);
  const verification=await api(base,"/v1/notifications/verify-webhook-signature",access,"POST",{auth_algo:authAlgo,cert_url:certUrl, transmission_id:transmissionId,transmission_sig:transmissionSig,transmission_time:transmissionTime,webhook_id:webhookId,webhook_event:event});
  if(verification.verification_status!=="SUCCESS")return json({error:"Invalid PayPal webhook signature."},401);
  const type=String(event.event_type??""),resource=event.resource??{};
  let paypalOrderId=String(resource.supplementary_data?.related_ids?.order_id??resource.id??"");
  if(type==="CHECKOUT.ORDER.APPROVED"){
    paypalOrderId=String(resource.id??"");
    if(!paypalOrderId)return json({error:"Approved order ID missing."},400);
    await api(base,"/v2/checkout/orders/"+encodeURIComponent(paypalOrderId)+"/capture",access,"POST",{},"cp-capture-"+paypalOrderId);
  }
  if(type==="PAYMENT.CAPTURE.REFUNDED"){
    const refundId=String(resource.id??"");
    const captureId=String(resource.supplementary_data?.related_ids?.capture_id??"");
    const refundAmount=Number(resource.amount?.value);
    const refundCurrency=String(resource.amount?.currency_code??"").toUpperCase();
    if(!refundId||!captureId||refundCurrency!=="USD"||!Number.isFinite(refundAmount)||refundAmount<=0)
      return json({error:"PayPal refund details are incomplete or invalid."},400);
    const captureInfo=await api(base,"/v2/payments/captures/"+encodeURIComponent(captureId),access);
    const refundOrderId=String(captureInfo.supplementary_data?.related_ids?.order_id??"");
    if(!refundOrderId||String(captureInfo.id??"")!==captureId)
      return json({error:"Could not verify the PayPal refund's original capture."},400);
    const admin=createClient(url,svc,{auth:{persistSession:false,autoRefreshToken:false}});
    const {data:payment,error}=await admin.from("payments")
      .select("provider_order_id,provider_transaction_id,amount_minor,amount_currency,currency")
      .eq("provider","paypal").eq("provider_order_id",refundOrderId).maybeSingle();
    if(error||!payment)return json({error:"Original PayPal payment was not found."},404);
    if(payment.currency!=="USD"||payment.amount_currency!=="USD"||
       payment.provider_transaction_id!==captureId||Math.round(refundAmount*100)<=0)
      return json({error:"PayPal refund does not match the original payment."},400);
    const {data:processed,error:processError}=await admin.rpc("process_paypal_refund_event",{
      p_order_id:refundOrderId,
      p_event_key:"paypal:"+String(event.id)+":refund",
      p_event_type:type,
      p_refund_id:refundId,
      p_refund_amount_minor:Math.round(refundAmount*100)
    });
    if(processError)return json({error:"Could not safely apply the verified PayPal refund."},500);
    return json({ok:true,processed:processed===true});
  }

  const supported=["PAYMENT.CAPTURE.COMPLETED","PAYMENT.CAPTURE.DENIED","PAYMENT.CAPTURE.REVERSED"];
  if(!supported.includes(type))return json({ok:true,ignored:true});
  if(!paypalOrderId)return json({error:"Related PayPal order ID missing."},400);
  const order=await api(base,"/v2/checkout/orders/"+encodeURIComponent(paypalOrderId),access);
  const unit=order.purchase_units?.[0],capture=unit?.payments?.captures?.find((x:any)=>x.id===resource.id)||unit?.payments?.captures?.[0];
  const amount=String(capture?.amount?.value??unit?.amount?.value??""),currency=String(capture?.amount?.currency_code??unit?.amount?.currency_code??"");
  const admin=createClient(url,svc,{auth:{persistSession:false,autoRefreshToken:false}});
  const {data:payment,error}=await admin.from("payments").select("provider_order_id,amount_minor,amount_currency,currency").eq("provider","paypal").eq("provider_order_id",paypalOrderId).maybeSingle();
  if(error||!payment)return json({error:"PayPal payment order not found."},404);
  if(currency!=="USD"||payment.currency!=="USD"||payment.amount_currency!=="USD"||Math.round(Number(amount)*100)!==payment.amount_minor)return json({error:"Verified PayPal amount or currency mismatch."},400);
  const captureId=String(capture?.id??resource.id??"");
  const eventKey="paypal:"+String(event.id)+":"+type;
  const {data:processed,error:processError}=await admin.rpc("process_paypal_payment_event",{p_order_id:paypalOrderId,p_event_key:eventKey,p_event_type:type,p_capture_id:captureId||null});
  if(processError)return json({error:"Could not process verified PayPal event."},500);
  return json({ok:true,processed:processed===true});
 }catch(e){console.error("PayPal webhook error",e instanceof Error?e.message:"unknown");return json({error:"PayPal webhook verification or processing failed."},503);}
});
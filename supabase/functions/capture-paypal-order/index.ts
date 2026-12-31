import { createClient } from "npm:@supabase/supabase-js@2";
const ORIGIN="https://tikilganteng24.github.io";
const cors={"Access-Control-Allow-Origin":ORIGIN,"Access-Control-Allow-Headers":"authorization, apikey, content-type","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json"};
const reply=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:cors});
function keyFromEnv(modern:string,legacy:string){const v=Deno.env.get(modern);if(v){try{const p=JSON.parse(v);if(p.default)return p.default;}catch{}}return Deno.env.get(legacy)??"";}
async function getToken(base:string,id:string,secret:string){const r=await fetch(base+"/v1/oauth2/token",{method:"POST",headers:{Authorization:"Basic "+btoa(id+":"+secret),"Content-Type":"application/x-www-form-urlencoded"},body:"grant_type=client_credentials",signal:AbortSignal.timeout(10000)});const j=await r.json().catch(()=>({}));if(!r.ok||!j.access_token)throw new Error("PayPal authentication failed");return j.access_token as string;}
function extractCapture(order:any){const pu=order.purchase_units?.[0],cap=pu?.payments?.captures?.[0];return {capture:cap,amount:String(cap?.amount?.value??pu?.amount?.value??""),currency:String(cap?.amount?.currency_code??pu?.amount?.currency_code??"")};}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});if(req.method!=="POST")return reply({error:"Method not allowed"},405);
 const url=Deno.env.get("SUPABASE_URL")??"",pub=keyFromEnv("SUPABASE_PUBLISHABLE_KEYS","SUPABASE_ANON_KEY"),svc=keyFromEnv("SUPABASE_SECRET_KEYS","SUPABASE_SERVICE_ROLE_KEY");
 const mode="sandbox",live=mode==="live",id=Deno.env.get(live?"PAYPAL_LIVE_CLIENT_ID":"PAYPAL_CLIENT_ID")??"",secret=Deno.env.get(live?"PAYPAL_LIVE_CLIENT_SECRET":"PAYPAL_CLIENT_SECRET")??"";
 if(!["sandbox","live"].includes(mode))return reply({error:"PAYPAL_MODE must be sandbox or live."},503);
 if(!url||!pub||!svc||!id||!secret)return reply({error:live?"PayPal Live credentials are not configured.":"PayPal Sandbox credentials are not configured."},503);
 const auth=req.headers.get("Authorization")??"",jwt=auth.startsWith("Bearer ")?auth.slice(7):"";if(!jwt)return reply({error:"Please sign in first."},401);
 const userClient=createClient(url,pub,{auth:{persistSession:false,autoRefreshToken:false}}),{data:authData,error:authError}=await userClient.auth.getUser(jwt);
 if(authError||!authData.user)return reply({error:"Your session is invalid."},401);
 let body:any;try{body=await req.json();}catch{return reply({error:"Invalid request."},400);}
 const localOrder=String(body.order_id??"");if(!/^CP-[a-f0-9-]{20,}$/i.test(localOrder))return reply({error:"Invalid payment order."},400);
 const admin=createClient(url,svc,{auth:{persistSession:false,autoRefreshToken:false}});
 const {data:payment,error:paymentError}=await admin.from("payments").select("order_id,provider_order_id,plan,amount_minor,amount_currency,currency,status").eq("order_id",localOrder).eq("provider","paypal").eq("user_id",authData.user.id).maybeSingle();
 if(paymentError||!payment||!payment.provider_order_id)return reply({error:"PayPal order not found for your account."},404);
 if(payment.status==="paid")return reply({ok:true,status:"COMPLETED",message:"Payment is already recorded."});
 if(payment.status!=="pending"||payment.currency!=="USD"||payment.amount_currency!=="USD")return reply({error:"This PayPal order is not payable."},409);
 const base=live?"https://api-m.paypal.com":"https://api-m.sandbox.paypal.com";
 try{
  const access=await getToken(base,id,secret);
  const response=await fetch(base+"/v2/checkout/orders/"+encodeURIComponent(payment.provider_order_id)+"/capture",{method:"POST",headers:{Authorization:"Bearer "+access,"Content-Type":"application/json","PayPal-Request-Id":"cp-capture-"+payment.provider_order_id,"Prefer":"return=representation"},body:"{}",signal:AbortSignal.timeout(15000)});
  const result=await response.json().catch(()=>({}));
  if(!response.ok&&result?.details?.[0]?.issue!=="ORDER_ALREADY_CAPTURED")return reply({error:"PayPal could not capture this payment. Check the order status before retrying."},502);
  let verified=result;
  if(!response.ok){const check=await fetch(base+"/v2/checkout/orders/"+encodeURIComponent(payment.provider_order_id),{headers:{Authorization:"Bearer "+access,Accept:"application/json"},signal:AbortSignal.timeout(10000)});verified=await check.json().catch(()=>({}));if(!check.ok)return reply({error:"Could not verify the existing PayPal capture."},502);}
  const x=extractCapture(verified),status=String(x.capture?.status??"");
  if(status!=="COMPLETED"||x.currency!=="USD"||Math.round(Number(x.amount)*100)!==payment.amount_minor)return reply({error:"PayPal capture is not completed or its amount/currency does not match this order."},409);
  const eventKey="paypal:capture:"+String(x.capture.id)+":completed";
  const {data:processed,error:processError}=await admin.rpc("process_paypal_payment_event",{p_order_id:payment.provider_order_id,p_event_key:eventKey,p_event_type:"PAYMENT.CAPTURE.COMPLETED",p_capture_id:String(x.capture.id)});
  if(processError)return reply({error:"Payment was captured but subscription activation failed. Contact support; do not pay again."},500);
  return reply({ok:true,status:"COMPLETED",processed:processed===true,order_id:localOrder});
 }catch(e){return reply({error:e instanceof Error?e.message:"Could not verify PayPal payment."},502);}
});
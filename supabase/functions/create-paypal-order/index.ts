import { createClient } from "npm:@supabase/supabase-js@2";

const ORIGIN = "https://tikilganteng24.github.io";
const cors = { "Access-Control-Allow-Origin": ORIGIN, "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Content-Type": "application/json" };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });
const PLANS: Record<string,{cents:number,name:string}> = { starter:{cents:399,name:"ContentPilot Starter - 30 days"}, pro:{cents:999,name:"ContentPilot Pro - 30 days"}, business:{cents:1999,name:"ContentPilot Business - 30 days"} };
function keyFromEnv(modern:string,legacy:string) { const v=Deno.env.get(modern); if(v){try{const p=JSON.parse(v);if(p.default)return p.default;}catch{}} return Deno.env.get(legacy)??""; }
async function paypalToken(base:string,id:string,secret:string) {
 const r=await fetch(base+"/v1/oauth2/token",{method:"POST",headers:{Authorization:"Basic "+btoa(id+":"+secret),"Content-Type":"application/x-www-form-urlencoded"},body:"grant_type=client_credentials",signal:AbortSignal.timeout(10000)});
 const j=await r.json().catch(()=>({})); if(!r.ok||!j.access_token){const code=typeof j.error==="string"?j.error:"unknown_error";throw new Error("PayPal OAuth rejected credentials (HTTP "+r.status+"; "+code+")");} return j.access_token as string;
}
Deno.serve(async(req:Request)=>{
 if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
 if(req.method!=="POST")return reply({error:"Method not allowed"},405);
 const url=Deno.env.get("SUPABASE_URL")??"",pub=keyFromEnv("SUPABASE_PUBLISHABLE_KEYS","SUPABASE_ANON_KEY"),svc=keyFromEnv("SUPABASE_SECRET_KEYS","SUPABASE_SERVICE_ROLE_KEY");
 const mode="sandbox";
 const live=mode==="live",clientId=Deno.env.get(live?"PAYPAL_LIVE_CLIENT_ID":"PAYPAL_CLIENT_ID")??"",clientSecret=Deno.env.get(live?"PAYPAL_LIVE_CLIENT_SECRET":"PAYPAL_CLIENT_SECRET")??"";
 if(!["sandbox","live"].includes(mode))return reply({error:"PAYPAL_MODE must be sandbox or live."},503);
 if(!url||!pub||!svc||!clientId||!clientSecret)return reply({error:live?"PayPal Live credentials are not configured.":"PayPal Sandbox credentials are not configured."},503);
 const auth=req.headers.get("Authorization")??"",token=auth.startsWith("Bearer ")?auth.slice(7):"";
 if(!token)return reply({error:"Please sign in first."},401);
 const userClient=createClient(url,pub,{auth:{persistSession:false,autoRefreshToken:false}});
 const {data:authData,error:authError}=await userClient.auth.getUser(token);
 if(authError||!authData.user)return reply({error:"Your session is invalid. Please sign in again."},401);
 let body:any;try{body=await req.json();}catch{return reply({error:"Invalid request body."},400);}
 const plan=typeof body.plan==="string"?body.plan.toLowerCase():"",selected=PLANS[plan];
 if(!selected)return reply({error:"Choose Starter, Pro, or Business."},400);
 const admin=createClient(url,svc,{auth:{persistSession:false,autoRefreshToken:false}});
 const {data:settings,error:settingsError}=await admin.from("payment_provider_settings").select("enabled,currency").eq("provider","paypal").maybeSingle();
 if(settingsError||!settings)return reply({error:"PayPal configuration is unavailable."},503);
 if(!settings.enabled||settings.currency!=="USD")return reply({error:"International USD checkout is not enabled yet."},503);
 const base=live?"https://api-m.paypal.com":"https://api-m.sandbox.paypal.com";
 const localOrder="CP-"+crypto.randomUUID(),amount=(selected.cents/100).toFixed(2);
 const {data:payment,error:insertError}=await admin.from("payments").insert({
  user_id:authData.user.id,provider:"paypal",order_id:localOrder,plan,amount_idr:null,currency:"USD",
  amount_minor:selected.cents,amount_currency:"USD",base_currency:"USD",base_amount_minor:selected.cents,
  status:"pending",expires_at:new Date(Date.now()+24*60*60*1000).toISOString()
 }).select("id,order_id").single();
 if(insertError||!payment)return reply({error:"Could not create your payment record."},500);
 try {
  const access=await paypalToken(base,clientId,clientSecret);
  const response=await fetch(base+"/v2/checkout/orders",{method:"POST",headers:{Authorization:"Bearer "+access,"Content-Type":"application/json","PayPal-Request-Id":localOrder,"Prefer":"return=representation"},body:JSON.stringify({
   intent:"CAPTURE",purchase_units:[{reference_id:localOrder,custom_id:localOrder,invoice_id:localOrder,description:selected.name,amount:{currency_code:"USD",value:amount}}],
   payment_source:{paypal:{experience_context:{brand_name:"ContentPilot AI",user_action:"PAY_NOW",shipping_preference:"NO_SHIPPING",return_url:ORIGIN+"/contentpilot-ai/?paypal=success&order_id="+encodeURIComponent(localOrder),cancel_url:ORIGIN+"/contentpilot-ai/?paypal=cancel&order_id="+encodeURIComponent(localOrder)}}}
  }),signal:AbortSignal.timeout(15000)});
  const result=await response.json().catch(()=>({}));
  const approve=result.links?.find((x:any)=>x.rel==="approve"||x.rel==="payer-action")?.href;
  if(!response.ok||!result.id||!approve)throw new Error("PayPal could not create the approval link.");
  const {error:updateError}=await admin.from("payments").update({provider_order_id:result.id,checkout_url:approve,updated_at:new Date().toISOString()}).eq("id",payment.id);
  if(updateError)throw new Error("PayPal order was created but could not be linked to its payment record.");
  return reply({order_id:localOrder,provider_order_id:result.id,checkout_url:approve,plan,currency:"USD",amount:amount,provider:"paypal"});
 } catch(e) {
  await admin.from("payments").update({status:"failed",provider_status:"paypal_order_creation_failed"}).eq("id",payment.id);
  return reply({error:e instanceof Error?e.message:"PayPal checkout could not be created."},502);
 }
});
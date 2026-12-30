import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "https://tikilganteng24.github.io",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: cors });

const PLANS: Record<string, { usdCents: number; name: string }> = {
  starter: { usdCents: 399, name: "ContentPilot Starter - 30 days" },
  pro: { usdCents: 999, name: "ContentPilot Pro - 30 days" },
  business: { usdCents: 1999, name: "ContentPilot Business - 30 days" },
};

async function getUsdIdrRate(): Promise<{ rate: number; date: string }> {
  const response = await fetch("https://api.frankfurter.dev/v2/rate/usd/idr", {
    signal: AbortSignal.timeout(8000),
    headers: { "Accept": "application/json" },
  });
  if (!response.ok) throw new Error("Exchange-rate service unavailable");
  const data = await response.json();
  const rate = Number(data?.rate);
  const date = typeof data?.date === "string" ? data.date : "";
  if (!Number.isFinite(rate) || rate < 1000 || rate > 100000) throw new Error("Invalid USD/IDR exchange rate");
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) {
    throw new Error("Invalid exchange-rate observation date");
  }
  return { rate, date };
}

function keyFromEnv(modern: string, legacy: string): string {
  const json = Deno.env.get(modern);
  if (json) {
    try { const parsed = JSON.parse(json); if (parsed.default) return parsed.default; } catch { /* use legacy */ }
  }
  return Deno.env.get(legacy) ?? "";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const publishable = keyFromEnv("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
  const secret = keyFromEnv("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
  const midtransKey = Deno.env.get("MIDTRANS_SERVER_KEY") ?? "";
  if (!url || !publishable || !secret) return reply({ error: "Supabase server configuration is incomplete." }, 500);
  if (!midtransKey) return reply({ error: "Payment checkout is not configured yet. Add the Midtrans server key in Supabase Edge Function Secrets." }, 503);

  const bearer = req.headers.get("Authorization") ?? "";
  const token = bearer.startsWith("Bearer ") ? bearer.slice(7) : "";
  if (!token) return reply({ error: "Please sign in first." }, 401);

  const userClient = createClient(url, publishable, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: auth, error: authError } = await userClient.auth.getUser(token);
  if (authError || !auth.user) return reply({ error: "Your session is invalid. Please sign in again." }, 401);

  let body: { plan?: string };
  try { body = await req.json(); } catch { return reply({ error: "Invalid request body." }, 400); }
  const plan = typeof body.plan === "string" ? body.plan.toLowerCase() : "";
  const selected = PLANS[plan];
  if (!selected) return reply({ error: "Choose Starter, Pro, or Business." }, 400);
  const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: gateway, error: gatewayError } = await admin
    .from("payment_provider_settings")
    .select("enabled,currency")
    .eq("provider", "midtrans")
    .maybeSingle();
  if (gatewayError || !gateway) {
    console.error("Midtrans gateway configuration could not be read", gatewayError?.message);
    return reply({ error: "Payment configuration is unavailable. Please try again later." }, 503);
  }
  if (!gateway.enabled || gateway.currency !== "IDR") {
    return reply({ error: "Midtrans checkout is currently unavailable." }, 503);
  }

  let fx: { rate: number; date: string };
  try { fx = await getUsdIdrRate(); }
  catch { return reply({ error: "The latest published USD-to-IDR reference rate is temporarily unavailable. Please try again later." }, 503); }
  const amountIdr = Math.ceil((selected.usdCents / 100) * fx.rate);
  const orderId = "CP-" + crypto.randomUUID();
  const { data: payment, error: insertError } = await admin.from("payments").insert({
    user_id: auth.user.id,
    order_id: orderId,
    plan,
    amount_idr: amountIdr,
    currency: "IDR",
    base_currency: "USD",
    base_amount_minor: selected.usdCents,
    exchange_rate: fx.rate,
    exchange_rate_date: fx.date,
    exchange_rate_source: "Frankfurter",
    status: "pending",
    expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
  }).select("id,order_id").single();

  if (insertError || !payment) {
    console.error("Payment record creation failed", insertError?.message);
    return reply({ error: "Could not create your payment record. Please try again." }, 500);
  }

  const production = Deno.env.get("MIDTRANS_IS_PRODUCTION") === "true";
  const endpoint = production
    ? "https://app.midtrans.com/snap/v1/transactions"
    : "https://app.sandbox.midtrans.com/snap/v1/transactions";
  const basic = btoa(midtransKey + ":");
  const origin = "https://tikilganteng24.github.io/contentpilot-ai/";
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: { "Authorization": "Basic " + basic, "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({
        transaction_details: { order_id: orderId, gross_amount: amountIdr },
        item_details: [{ id: plan, price: amountIdr, quantity: 1, name: selected.name }],
        customer_details: {
          email: auth.user.email ?? "",
          first_name: auth.user.user_metadata?.full_name ?? auth.user.email?.split("@")[0] ?? "ContentPilot User",
        },
        callbacks: { finish: origin },
        expiry: { unit: "hour", duration: 24 },
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    await admin.from("payments").update({ status: "failed", provider_status: "checkout_network_error" }).eq("id", payment.id);
    return reply({ error: "Could not reach Midtrans. Please try again." }, 502);
  }

  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.token || !result.redirect_url) {
    await admin.from("payments").update({ status: "failed", provider_status: "checkout_creation_failed" }).eq("id", payment.id);
    console.error("Midtrans Snap creation failed", response.status, result?.error_messages ?? "unknown");
    return reply({ error: "Midtrans could not create checkout. Please check your merchant account and server key." }, 502);
  }

  const { error: updateError } = await admin.from("payments").update({
    snap_token: result.token,
    checkout_url: result.redirect_url,
    updated_at: new Date().toISOString(),
  }).eq("id", payment.id);
  if (updateError) return reply({ error: "Checkout was created but could not be saved. Contact support before retrying." }, 500);

  return reply({ order_id: orderId, checkout_url: result.redirect_url, plan, base_currency: "USD", base_amount: selected.usdCents / 100, currency: "IDR", amount_idr: amountIdr, exchange_rate: fx.rate, exchange_rate_date: fx.date, exchange_rate_source: "Frankfurter" });
});

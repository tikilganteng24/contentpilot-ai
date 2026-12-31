import { createClient } from "npm:@supabase/supabase-js@2";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "https://tikilganteng24.github.io", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" }
});


function confirmedMidtransRefunds(tx: any, expectedAmount: number): { status: "refund" | "partial_refund"; amount: number } | null {
  if (!Array.isArray(tx.refunds)) return null;
  let confirmedTotal = 0;
  for (const refund of tx.refunds) {
    if (!refund || !refund.bank_confirmed_at) continue;
    const amount = Number(refund.refund_amount);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new Error("Midtrans returned an invalid bank-confirmed refund amount.");
    }
    confirmedTotal += amount;
    if (!Number.isSafeInteger(confirmedTotal) || confirmedTotal > expectedAmount) {
      throw new Error("Midtrans confirmed refunds exceed the original payment.");
    }
  }
  if (confirmedTotal === 0) return null;
  return { status: confirmedTotal >= expectedAmount ? "refund" : "partial_refund", amount: confirmedTotal };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: {
    "Access-Control-Allow-Origin": "https://tikilganteng24.github.io",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS"
  }});
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL") ?? "";
  function keyFromEnv(modern: string, legacy: string): string {
    const json = Deno.env.get(modern);
    if (json) {
      try { const parsed = JSON.parse(json); if (parsed.default) return parsed.default; } catch { /* use legacy */ }
    }
    return Deno.env.get(legacy) ?? "";
  }
  const serviceKey = keyFromEnv("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
  const serverKey = Deno.env.get("MIDTRANS_SERVER_KEY") ?? "";
  if (!url || !serviceKey || !serverKey) return json({ error: "Payment sync is not configured." }, 503);

  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Please sign in again." }, 401);

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: authData, error: authError } = await admin.auth.getUser(token);
  if (authError || !authData.user) return json({ error: "Your session is invalid. Please sign in again." }, 401);

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const orderId = String(body.order_id ?? "");
  if (!/^CP-[a-f0-9-]{20,}$/i.test(orderId)) return json({ error: "Invalid payment order." }, 400);

  const { data: payment, error: paymentError } = await admin.from("payments")
    .select("order_id,plan,amount_idr,status")
    .eq("order_id", orderId).eq("user_id", authData.user.id).maybeSingle();
  if (paymentError || !payment) return json({ error: "Payment not found for your account." }, 404);
  const production = Deno.env.get("MIDTRANS_IS_PRODUCTION") === "true";
  const base = production ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com";
  let response: Response;
  try {
    response = await fetch(base + "/v2/" + encodeURIComponent(orderId) + "/status", {
      headers: { "Authorization": "Basic " + btoa(serverKey + ":"), "Accept": "application/json" },
      signal: AbortSignal.timeout(10000)
    });
  } catch {
    return json({ error: "Could not reach Midtrans to verify this payment. Please try again." }, 502);
  }
  const tx = await response.json().catch(() => ({}));
  if (!response.ok || tx.order_id !== orderId) return json({ error: "Midtrans could not verify this order. It may have expired or not completed." }, 400);
  if (!tx.transaction_status) return json({ error: "Midtrans did not return a transaction status." }, 400);
  if (tx.currency != null && String(tx.currency).toUpperCase() !== "IDR") return json({ error: "Payment currency does not match this IDR order." }, 400);
  const verifiedAmount = Number(tx.gross_amount);
  if (!Number.isSafeInteger(verifiedAmount) || !Number.isSafeInteger(payment.amount_idr) || verifiedAmount !== payment.amount_idr) return json({ error: "Payment amount does not match this plan." }, 400);

  let txStatus = String(tx.transaction_status ?? "");
  const fraud = String(tx.fraud_status ?? "accept");
  let refundAmount = tx.refund_amount == null ? null : Number(tx.refund_amount);
  if (refundAmount !== null && (!Number.isSafeInteger(refundAmount) || refundAmount < 0)) return json({ error: "Midtrans returned an invalid refund amount." }, 400);
  if (txStatus === "refund" || txStatus === "partial_refund") {
    let confirmed;
    try { confirmed = confirmedMidtransRefunds(tx, payment.amount_idr); }
    catch { return json({ error: "Midtrans returned invalid bank-confirmed refund details." }, 400); }
    if (!confirmed) {
      return json({ ok: true, status: txStatus, processed: false, message: "Refund request is awaiting bank confirmation; access has not been changed." });
    }
    txStatus = confirmed.status;
    refundAmount = confirmed.amount;
  }
  const eventKey = [orderId, txStatus, String(tx.transaction_id ?? ""), fraud, String(refundAmount ?? ""), "manual-sync"].join(":");
  const { data: processed, error: processError } = await admin.rpc("process_midtrans_notification", {
    p_order_id: orderId,
    p_event_key: eventKey,
    p_transaction_status: txStatus,
    p_transaction_id: tx.transaction_id ? String(tx.transaction_id) : null,
    p_payment_type: tx.payment_type ? String(tx.payment_type) : null,
    p_fraud_status: fraud,
    p_refund_amount: refundAmount
  });
  if (processError) return json({ error: "Verified payment could not be applied. Please contact support." }, 500);
  return json({ ok: true, status: txStatus, processed: processed === true, message: txStatus === "settlement" || txStatus === "capture" ? "Payment verified. Your subscription status is synchronized." : "Midtrans reports this payment as " + txStatus + "." });
});
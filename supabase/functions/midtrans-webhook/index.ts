import { createClient } from "npm:@supabase/supabase-js@2";

const responseJson = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function keyFromEnv(modern: string, legacy: string): string {
  const json = Deno.env.get(modern);
  if (json) {
    try { const parsed = JSON.parse(json); if (parsed.default) return parsed.default; } catch { /* use legacy */ }
  }
  return Deno.env.get(legacy) ?? "";
}

async function sha512Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-512", bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) {
    difference |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return difference === 0;
}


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
  if (req.method !== "POST") return responseJson({ error: "Method not allowed" }, 405);

  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const secret = keyFromEnv("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
  const serverKey = Deno.env.get("MIDTRANS_SERVER_KEY") ?? "";
  const signatureKey = Deno.env.get("MIDTRANS_SIGNATURE_KEY") ?? serverKey;
  if (!url || !secret || !serverKey || !signatureKey) {
    return responseJson({ error: "Webhook server configuration is incomplete." }, 503);
  }

  let notification: any;
  try { notification = await req.json(); } catch { return responseJson({ error: "Invalid notification body." }, 400); }

  const orderId = String(notification.order_id ?? "");
  const statusCode = String(notification.status_code ?? "");
  const grossAmount = String(notification.gross_amount ?? "");
  const signature = String(notification.signature_key ?? "").toLowerCase();
  if (!orderId || !statusCode || !grossAmount || !signature) return responseJson({ error: "Missing notification fields." }, 400);

  const expected = await sha512Hex(orderId + statusCode + grossAmount + signatureKey);
  if (!constantTimeEqual(expected, signature)) return responseJson({ error: "Invalid Midtrans signature." }, 401);

  const production = Deno.env.get("MIDTRANS_IS_PRODUCTION") === "true";
  const statusBase = production ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com";
  let statusResponse: Response;
  try {
    statusResponse = await fetch(statusBase + "/v2/" + encodeURIComponent(orderId) + "/status", {
      headers: { "Authorization": "Basic " + btoa(serverKey + ":"), "Accept": "application/json" },
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    return responseJson({ error: "Could not verify transaction status with Midtrans." }, 503);
  }
  const verified = await statusResponse.json().catch(() => ({}));
  if (!statusResponse.ok || verified.order_id !== orderId) {
    return responseJson({ error: "Midtrans transaction verification failed." }, 400);
  }
  if (!verified.transaction_status) {
    return responseJson({ error: "Midtrans did not return a transaction status." }, 400);
  }
  if (verified.currency != null && String(verified.currency).toUpperCase() !== "IDR") {
    return responseJson({ error: "Payment currency does not match this IDR order." }, 400);
  }

  const urlAmount = Number(grossAmount);
  const verifiedAmount = Number(verified.gross_amount);
  if (!Number.isSafeInteger(urlAmount) || !Number.isSafeInteger(verifiedAmount) || urlAmount !== verifiedAmount) {
    return responseJson({ error: "Payment amount mismatch." }, 400);
  }

  const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: payment, error: paymentError } = await admin
    .from("payments")
    .select("order_id,amount_idr")
    .eq("order_id", orderId)
    .maybeSingle();
  if (paymentError || !payment) return responseJson({ error: "Payment order not found." }, 404);
  if (!Number.isSafeInteger(payment.amount_idr) || verifiedAmount !== payment.amount_idr) return responseJson({ error: "Payment does not match the expected plan price." }, 400);

  let txStatus = String(verified.transaction_status ?? "");
  const fraudStatus = String(verified.fraud_status ?? "accept");
  const txId = String(verified.transaction_id ?? "");
  const paymentType = String(verified.payment_type ?? "");
  let refundAmount = verified.refund_amount == null ? null : Number(verified.refund_amount);
  if (refundAmount !== null && (!Number.isSafeInteger(refundAmount) || refundAmount < 0)) {
    return responseJson({ error: "Midtrans returned an invalid refund amount." }, 400);
  }
  if (txStatus === "refund" || txStatus === "partial_refund") {
    let confirmed;
    try { confirmed = confirmedMidtransRefunds(verified, payment.amount_idr); }
    catch { return responseJson({ error: "Midtrans returned invalid bank-confirmed refund details." }, 400); }
    if (!confirmed) {
      return responseJson({ ok: true, processed: false, refund_confirmation: "awaiting_bank_confirmation" });
    }
    txStatus = confirmed.status;
    refundAmount = confirmed.amount;
  }
  const eventKey = [orderId, txStatus, txId, fraudStatus, String(refundAmount ?? "")].join(":");

  const { data: processed, error: processError } = await admin.rpc("process_midtrans_notification", {
    p_order_id: orderId,
    p_event_key: eventKey,
    p_transaction_status: txStatus,
    p_transaction_id: txId || null,
    p_payment_type: paymentType || null,
    p_fraud_status: fraudStatus,
    p_refund_amount: refundAmount,
  });
  if (processError) {
    console.error("Midtrans notification processing failed", processError.message);
    return responseJson({ error: "Could not process payment notification." }, 500);
  }

  return responseJson({ ok: true, processed: processed === true });
});

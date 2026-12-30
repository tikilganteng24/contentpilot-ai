import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://tikilganteng24.github.io",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

const PLAN_LIMITS: Record<string, number> = {
  free: 20,
  starter: 100,
  pro: 500,
  business: 2000,
};

function safeTokenCount(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function jakartaUsageDate(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

async function releaseReservation(admin: ReturnType<typeof createClient>, reservationId: string | null, userId: string) {
  if (!reservationId) return;
  const { error } = await admin.rpc("release_ai_chat_reservation", {
    p_reservation_id: reservationId,
    p_user_id: userId,
  });
  if (error) console.error("Could not release AI chat reservation", error.message);
}

function keyFromEnv(modern: string, legacy: string): string {
  const json = Deno.env.get(modern);
  if (json) {
    try {
      const parsed = JSON.parse(json);
      if (typeof parsed.default === "string" && parsed.default) return parsed.default;
    } catch { /* fall back to legacy key */ }
  }
  return Deno.env.get(legacy) ?? "";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = keyFromEnv("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
  const serviceKey = keyFromEnv("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
  const openaiKey = Deno.env.get("OPENAI_API_KEY");

  if (!supabaseUrl || !anonKey || !serviceKey) {
    return json({ error: "Server configuration is incomplete." }, 500);
  }
  if (!openaiKey) {
    return json({ error: "AI service is not configured yet. Add the OPENAI_API_KEY secret in Supabase." }, 503);
  }

  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!token) return json({ error: "Please sign in first." }, 401);

  const authClient = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await authClient.auth.getUser(token);
  if (authError || !authData.user) return json({ error: "Your session is invalid. Please sign in again." }, 401);
  const userId = authData.user.id;

  let body: { message?: string; conversation_id?: string | null };
  try {
    body = await req.json();
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }

  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) return json({ error: "Write a message first." }, 400);
  if (message.length > 8000) return json({ error: "Message is too long (8,000 characters max)." }, 400);

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const { data: reconciledPlan, error: reconcileError } = await admin.rpc(
    "reconcile_user_subscription",
    { p_user_id: userId },
  );
  if (reconcileError) {
    console.error("Subscription reconciliation failed", reconcileError.message);
    return json({ error: "Could not verify your subscription. Please try again." }, 503);
  }
  const plan = typeof reconciledPlan === "string" &&
    Object.prototype.hasOwnProperty.call(PLAN_LIMITS, reconciledPlan)
    ? reconciledPlan
    : "free";

  const dailyLimit = PLAN_LIMITS[plan];
  const usageDate = jakartaUsageDate();

  const { data: reservationRows, error: reservationError } = await admin.rpc("reserve_ai_chat_message", {
    p_user_id: userId,
    p_usage_date: usageDate,
    p_daily_limit: dailyLimit,
  });

  if (reservationError) {
    console.error("AI chat quota reservation failed", reservationError.message);
    return json({ error: "Could not reserve your AI chat allowance. Please try again." }, 503);
  }

  const reservation = Array.isArray(reservationRows) ? reservationRows[0] : null;
  if (!reservation) return json({ error: "Could not verify your AI chat allowance. Please try again." }, 503);
  if (!reservation.allowed) {
    return json({
      error: "You've reached today's chat limit for your plan. Upgrade for more messages.",
      plan,
      remaining_today: 0,
    }, 429);
  }

  const reservationId = reservation.reservation_id as string;

  let conversationId = typeof body.conversation_id === "string" ? body.conversation_id : null;
  if (conversationId) {
    const { data: existing, error: conversationError } = await admin
      .from("conversations")
      .select("id")
      .eq("id", conversationId)
      .eq("user_id", userId)
      .maybeSingle();

    if (conversationError || !existing) {
      await releaseReservation(admin, reservationId, userId);
      return json({ error: "Conversation not found. Please start a new chat." }, 404);
    }
  } else {
    const title = message.slice(0, 72) || "New conversation";
    const { data: created, error: createError } = await admin
      .from("conversations")
      .insert({ user_id: userId, title })
      .select("id")
      .single();

    if (createError || !created) {
      await releaseReservation(admin, reservationId, userId);
      console.error("Could not create conversation", createError?.message);
      return json({ error: "Could not start a conversation. Please try again." }, 500);
    }
    conversationId = created.id;
  }

  const { data: history, error: historyError } = await admin
    .from("messages")
    .select("role, content")
    .eq("conversation_id", conversationId)
    .eq("user_id", userId)
    .order("created_at", { ascending: true })
    .limit(24);

  if (historyError) {
    await releaseReservation(admin, reservationId, userId);
    return json({ error: "Could not load conversation history." }, 500);
  }

  const input = [
    {
      role: "system",
      content: "You are ContentPilot AI, a capable, friendly AI assistant for creators and businesses. Help with content strategy, writing, marketing, planning, research, and general problem-solving. Be honest, practical, and clear. Never claim to have performed actions you did not perform. Keep answers useful and appropriately concise.",
    },
    ...(history ?? []).map((item: { role: string; content: string }) => ({
      role: item.role,
      content: item.content,
    })),
    { role: "user", content: message },
  ];

  let aiResponse: Response;
  try {
    aiResponse = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${openaiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-6-luna",
        input,
        max_output_tokens: 1200,
      }),
      signal: AbortSignal.timeout(70_000),
    });
  } catch (error) {
    await releaseReservation(admin, reservationId, userId);
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      return json({ error: "The AI provider took too long to respond. Your reserved request was released. Please try again." }, 504);
    }
    console.error("AI chat provider connection failed", error);
    return json({ error: "The AI provider could not be reached. Your reserved request was released." }, 502);
  }

  const result = await aiResponse.json().catch(() => ({}));
  if (!aiResponse.ok) {
    await releaseReservation(admin, reservationId, userId);
    console.error("OpenAI API error", aiResponse.status, result?.error?.code ?? "unknown");
    return json({ error: "The AI request failed. Please check the API account and try again." }, 502);
  }

  let reply = typeof result.output_text === "string" ? result.output_text : "";
  if (!reply && Array.isArray(result.output)) {
    reply = result.output
      .flatMap((item: any) => Array.isArray(item.content) ? item.content : [])
      .filter((part: any) => part.type === "output_text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("\n");
  }

  if (!reply) {
    await releaseReservation(admin, reservationId, userId);
    return json({ error: "The AI returned an empty response. Please try again." }, 502);
  }

  const inputTokens = safeTokenCount(result.usage?.input_tokens);
  const outputTokens = safeTokenCount(result.usage?.output_tokens);
  const estimatedCost = Math.max(0, (inputTokens * 0.10 + outputTokens * 0.50) / 1_000_000);

  const { data: completed, error: completionError } = await admin.rpc("complete_ai_chat_reservation", {
    p_reservation_id: reservationId,
    p_user_id: userId,
    p_model: "gpt-6-luna",
    p_input_tokens: inputTokens,
    p_output_tokens: outputTokens,
    p_estimated_cost_usd: estimatedCost,
  });

  if (completionError || completed !== true) {
    await releaseReservation(admin, reservationId, userId);
    console.error("AI chat usage finalization failed", completionError?.message ?? "reservation not completed");
    return json({ error: "The AI generated a reply, but usage tracking could not be finalized. Please refresh and try again." }, 503);
  }

  const { error: saveMessagesError } = await admin.from("messages").insert([
    {
      conversation_id: conversationId,
      user_id: userId,
      role: "user",
      content: message,
    },
    {
      conversation_id: conversationId,
      user_id: userId,
      role: "assistant",
      content: reply,
      model: "gpt-6-luna",
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    },
  ]);

  if (saveMessagesError) {
    console.error("Could not save chat exchange", saveMessagesError.message);
    return json({ error: "The reply was generated and usage recorded, but the conversation could not be saved. Please try again." }, 500);
  }

  const { error: conversationUpdateError } = await admin
    .from("conversations")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", conversationId)
    .eq("user_id", userId);

  if (conversationUpdateError) console.error("Could not update conversation timestamp", conversationUpdateError.message);

  return json({
    reply,
    conversation_id: conversationId,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    plan,
    remaining_today: Math.max(0, dailyLimit - Number(reservation.used_today ?? 0)),
  });
});

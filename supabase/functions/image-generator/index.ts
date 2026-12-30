import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://tikilganteng24.github.io",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: corsHeaders });
const PLAN_LIMITS: Record<string, number> = { free: 20, starter: 100, pro: 500, business: 2000 };
const MODEL = "gpt-image-2.6-flare";
const MAX_REFERENCE_BYTES = 8 * 1024 * 1024;
const MODES = new Set(["anime", "photorealistic", "illustration", "product", "marketing", "3d", "branding"]);
const STYLES = new Set(["auto", "clean-studio", "luxury-advertising", "lifestyle", "editorial", "creative-background", "cinematic", "gothic-fantasy", "minimal"]);
const SIZES: Record<string, string> = { "1:1": "1024x1024", "9:16": "1088x1936", "16:9": "1936x1088", "4:5": "1024x1280" };

function keyFromEnv(modern: string, legacy: string): string {
  const raw = Deno.env.get(modern);
  if (raw) { try { const parsed = JSON.parse(raw); if (typeof parsed.default === "string" && parsed.default) return parsed.default; } catch { /* use legacy key */ } }
  return Deno.env.get(legacy) ?? "";
}
function jakartaDate(): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
async function safetyIdentifier(userId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(userId));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
function safeInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.min(2_000_000_000, Math.floor(n))) : 0;
}
async function release(admin: ReturnType<typeof createClient>, id: string, userId: string) {
  const { error } = await admin.rpc("release_ai_chat_reservation", { p_reservation_id: id, p_user_id: userId });
  if (error) console.error("Image reservation release failed", error.message);
}
async function releaseImage(admin: ReturnType<typeof createClient>, id: string, userId: string) {
  const { error } = await admin.rpc("release_ai_image_generation", { p_reservation_id: id, p_user_id: userId });
  if (error) console.error("Daily image reservation release failed", error.message);
}
function modeGuidance(mode: string): string {
  const guidance: Record<string, string> = {
    anime: "Create polished anime or manga artwork with intentional character design and coherent visual storytelling.",
    photorealistic: "Create a convincing photorealistic image with natural materials, lighting, and physically plausible details.",
    illustration: "Create refined illustration or digital artwork with deliberate composition, texture, and visual hierarchy.",
    product: "Create professional product photography. Prioritize accurate geometry, materials, proportions, and clear presentation of the supplied product reference.",
    marketing: "Create a polished advertising visual with a clear focal point, strong composition, and usable negative space for campaign copy.",
    "3d": "Create a polished 3D render with coherent geometry, materials, lighting, and camera perspective.",
    branding: "Create a clean, distinctive logo or branding concept. Keep lettering simple and legible; do not imitate an existing brand."
  };
  return guidance[mode];
}
function styleGuidance(style: string): string {
  const guidance: Record<string, string> = {
    "clean-studio": "Use a clean studio setup and controlled product lighting.",
    "luxury-advertising": "Use premium luxury advertising art direction, refined lighting, and elegant composition.",
    lifestyle: "Place the subject in a believable lifestyle environment.",
    editorial: "Use sophisticated editorial art direction and photographic composition.",
    "creative-background": "Use an imaginative background that supports, rather than competes with, the subject.",
    cinematic: "Use cinematic lighting, atmosphere, depth, and intentional framing.",
    "gothic-fantasy": "Use dark fantasy and gothic atmosphere, with no modern objects unless explicitly requested.",
    minimal: "Use restrained elements, clean negative space, and a minimal composition."
  };
  return style === "auto" ? "" : guidance[style] ?? "";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);
  if (Deno.env.get("IMAGE_GENERATION_ENABLED") !== "true") return json({ error: "Image generation is locked until the project spending limit is approved." }, 503);
  const contentLength = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > 10 * 1024 * 1024) return json({ error: "The image request is too large. Keep the reference image under 8 MB." }, 413);
  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const anon = keyFromEnv("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
  const service = keyFromEnv("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
  const openaiKey = Deno.env.get("OPENAI_API_KEY") ?? "";
  if (!url || !anon || !service || !openaiKey) return json({ error: "Image generation is not configured." }, 503);

  const authorization = req.headers.get("Authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return json({ error: "Please sign in first." }, 401);
  const authClient = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: authData, error: authError } = await authClient.auth.getUser(token);
  if (authError || !authData.user) return json({ error: "Your session is invalid. Please sign in again." }, 401);
  const userId = authData.user.id;

  let form: FormData;
  try { form = await req.formData(); } catch { return json({ error: "Invalid image request." }, 400); }
  const prompt = String(form.get("prompt") ?? "").trim();
  const mode = String(form.get("mode") ?? "");
  const style = String(form.get("style") ?? "auto");
  const aspect = String(form.get("aspect") ?? "1:1");
  const quality = String(form.get("quality") ?? "medium");
  if (!prompt || prompt.length > 4000) return json({ error: "Enter a prompt of up to 4,000 characters." }, 400);
  if (!MODES.has(mode) || !STYLES.has(style) || !Object.hasOwn(SIZES, aspect)) return json({ error: "Unsupported image settings." }, 400);
  if (!["low", "medium", "high"].includes(quality)) return json({ error: "Unsupported image quality." }, 400);

  const reference = form.get("reference");
  if (reference !== null && !(reference instanceof File)) return json({ error: "Invalid reference image." }, 400);
  if (reference instanceof File) {
    if (reference.size <= 0 || reference.size > MAX_REFERENCE_BYTES) return json({ error: "Reference images must be smaller than 8 MB." }, 413);
    if (!["image/png", "image/jpeg", "image/webp"].includes(reference.type)) return json({ error: "Use a PNG, JPEG, or WebP reference image." }, 415);
  }

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: reconciledPlan, error: reconcileError } = await admin.rpc("reconcile_user_subscription", { p_user_id: userId });
  if (reconcileError) { console.error("Image subscription check failed", reconcileError.message); return json({ error: "Could not verify your plan. Please try again." }, 503); }
  const plan = typeof reconciledPlan === "string" && Object.hasOwn(PLAN_LIMITS, reconciledPlan) ? reconciledPlan : "free";
  const usageDate = jakartaDate();
  const { data: imageReservations, error: imageReserveError } = await admin.rpc("reserve_ai_image_generation", {
    p_user_id: userId, p_usage_date: usageDate,
  });
  if (imageReserveError) { console.error("Daily image reservation failed", imageReserveError.message); return json({ error: "Could not reserve your daily image allowance. Try again." }, 503); }
  const imageReservation = Array.isArray(imageReservations) ? imageReservations[0] : null;
  if (!imageReservation?.allowed) return json({ error: "You've reached your one-image daily limit. Try again tomorrow.", image_remaining_today: 0 }, 429);
  const imageReservationId = String(imageReservation.reservation_id);

  const { data: reservations, error: reserveError } = await admin.rpc("reserve_ai_chat_message", {
    p_user_id: userId, p_usage_date: usageDate, p_daily_limit: PLAN_LIMITS[plan],
  });
  if (reserveError) { await releaseImage(admin, imageReservationId, userId); return json({ error: "Could not reserve your daily AI allowance. Try again." }, 503); }
  const reservation = Array.isArray(reservations) ? reservations[0] : null;
  if (!reservation?.allowed) { await releaseImage(admin, imageReservationId, userId); return json({ error: "You've reached today's shared AI request limit.", remaining_today: 0 }, 429); }
  const reservationId = String(reservation.reservation_id);

  const composedPrompt = [modeGuidance(mode), styleGuidance(style), prompt,
    reference instanceof File ? "Use the uploaded reference image as visual guidance. Preserve its important subject identity, shape, materials, and visible details as closely as possible; do not claim exact logo or text fidelity." : ""
  ].filter(Boolean).join("\n\n");
  const upstream = new FormData();
  upstream.append("model", MODEL);
  upstream.append("prompt", composedPrompt);
  upstream.append("size", SIZES[aspect]);
  upstream.append("quality", quality);
  upstream.append("output_format", "png");
  upstream.append("n", "1");
  upstream.append("complexity", "low");
  upstream.append("safety_identifier", await safetyIdentifier(userId));
  if (reference instanceof File) upstream.append("image", reference, reference.name || "reference-image");
  let response: Response;
  try {
    response = await fetch(reference instanceof File ? "https://api.openai.com/v1/images/edits" : "https://api.openai.com/v1/images/generations", {
      method: "POST", headers: { Authorization: `Bearer ${openaiKey}` }, body: upstream,
      // Keep below Supabase Free's 150-second wall-clock ceiling, with response/cleanup margin.
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    await Promise.all([release(admin, reservationId, userId), releaseImage(admin, imageReservationId, userId)]);
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      return json({ error: "Image generation exceeded the server time limit. Your reservations were released. Please try again." }, 504);
    }
    console.error("Image provider connection failed", error);
    return json({ error: "The image provider could not be reached. Your reservations were released." }, 502);
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    await Promise.all([release(admin, reservationId, userId), releaseImage(admin, imageReservationId, userId)]);
    const providerCode = result?.error?.code ?? "unknown";
    const providerRequestId = response.headers.get("x-request-id");
    console.error("Image provider rejected request", response.status, providerCode, providerRequestId);
    if (providerCode === "moderation_blocked") return json({ error: "This prompt or reference image was blocked by the image safety checks. Revise it and try again." }, 400);
    const status = response.status === 429 ? 429 : response.status === 401 || response.status === 403 ? 503 : 502;
    return json({ error: status === 429 ? "The image provider is busy or rate-limited. Please try again later." : "Image generation is not available yet. Check API organization verification and image model access.", request_id: providerRequestId }, status);
  }
  const image = Array.isArray(result.data) ? result.data[0]?.b64_json : null;
  if (typeof image !== "string" || !image) {
    await Promise.all([release(admin, reservationId, userId), releaseImage(admin, imageReservationId, userId)]);
    return json({ error: "The image provider returned no image. Your reserved request was released." }, 502);
  }

  const inputTokens = safeInt(result.usage?.input_tokens);
  const outputTokens = safeInt(result.usage?.output_tokens);
  // Use the higher image-input rate for every input token so reference-image requests are never undercounted.
  // This is intentionally conservative for text-only prompts; exact line-item reconciliation can replace it later.
  const cost = Math.max(0, (inputTokens * 8 + outputTokens * 30) / 1_000_000);
  const { data: completed, error: completionError } = await admin.rpc("complete_ai_image_generation", {
    p_image_reservation_id: imageReservationId, p_chat_reservation_id: reservationId,
    p_user_id: userId, p_model: MODEL, p_input_tokens: inputTokens,
    p_output_tokens: outputTokens, p_estimated_cost_usd: cost,
  });
  if (completionError || completed !== true) {
    console.error("Atomic image usage finalization failed", completionError?.message ?? "not completed", response.headers.get("x-request-id"));
    return json({ error: "The image was generated, but usage tracking failed. Please contact support before retrying.", request_id: response.headers.get("x-request-id") }, 503);
  }
  const binary = Uint8Array.from(atob(image), (character) => character.charCodeAt(0));
  const headers = new Headers(corsHeaders);
  headers.set("Content-Type", "image/png");
  headers.set("Cache-Control", "private, no-store");
  headers.set("Access-Control-Expose-Headers", "X-ContentPilot-Model, X-ContentPilot-Plan, X-ContentPilot-Remaining-Today, X-ContentPilot-Image-Remaining-Today, X-Request-ID");
  headers.set("X-ContentPilot-Model", result.model ?? MODEL);
  headers.set("X-ContentPilot-Plan", plan);
  headers.set("X-ContentPilot-Remaining-Today", String(Math.max(0, PLAN_LIMITS[plan] - Number(reservation.used_today ?? 0))));
  headers.set("X-ContentPilot-Image-Remaining-Today", String(Math.max(0, 1 - Number(imageReservation.used_today ?? 0))));
  if (response.headers.get("x-request-id")) headers.set("X-Request-ID", response.headers.get("x-request-id")!);
  return new Response(binary, { status: 200, headers });
});

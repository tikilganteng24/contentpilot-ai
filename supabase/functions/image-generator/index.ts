import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://tikilganteng24.github.io",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const json = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, ...extraHeaders } });
const FREE_IMAGE_DAILY_LIMIT = 5;
const PROVIDER = "pollinations-classic";
const MODEL = "SANA (Pollinations Classic)";
const MAX_PROMPT_LENGTH = 2000;
const SIZES: Record<string, { width: number; height: number }> = {
  "1:1": { width: 768, height: 768 },
  "9:16": { width: 432, height: 768 },
  "16:9": { width: 768, height: 432 },
  "4:5": { width: 614, height: 768 },
};
const MODES = new Set(["anime", "photorealistic", "illustration", "product", "marketing", "3d", "branding"]);
const STYLES = new Set(["auto", "clean-studio", "luxury-advertising", "lifestyle", "editorial", "creative-background", "cinematic", "gothic-fantasy", "minimal"]);

function keyFromEnv(modern: string, legacy: string): string {
  const raw = Deno.env.get(modern);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed.default === "string" && parsed.default) return parsed.default;
    } catch { /* use legacy key */ }
  }
  return Deno.env.get(legacy) ?? "";
}
function jakartaDate(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  return part("year") + "-" + part("month") + "-" + part("day");
}
function modeGuidance(mode: string): string {
  const guidance: Record<string, string> = {
    anime: "Create polished anime or manga artwork with intentional character design and coherent visual storytelling.",
    photorealistic: "Create a convincing photorealistic image with natural materials, lighting, and physically plausible details.",
    illustration: "Create refined illustration or digital artwork with deliberate composition, texture, and visual hierarchy.",
    product: "Create professional product photography. Prioritize accurate geometry, materials, proportions, and clear presentation.",
    marketing: "Create a polished advertising visual with a clear focal point, strong composition, and usable negative space for campaign copy.",
    "3d": "Create a polished 3D render with coherent geometry, materials, lighting, and camera perspective.",
    branding: "Create a clean, distinctive logo or branding concept. Keep lettering simple and legible; do not imitate an existing brand.",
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
    minimal: "Use restrained elements, clean negative space, and a minimal composition.",
  };
  return style === "auto" ? "" : guidance[style] ?? "";
}
function parseRetryAfter(response: Response): number {
  const raw = response.headers.get("retry-after") ?? "";
  const seconds = Number.parseInt(raw, 10);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 3600) : 45;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);

  const contentLength = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > 16 * 1024) {
    return json({ error: "The image request is too large." }, 413);
  }

  const url = Deno.env.get("SUPABASE_URL") ?? "";
  const anon = keyFromEnv("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
  const service = keyFromEnv("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anon || !service) return json({ error: "The free image service is not configured." }, 503);

  const authorization = req.headers.get("Authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return json({ error: "Please sign in first." }, 401);

  const authClient = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: authData, error: authError } = await authClient.auth.getUser(token);
  if (authError || !authData.user) return json({ error: "Your session is invalid. Please sign in again." }, 401);
  const userId = authData.user.id;

  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json({ error: "Invalid image request." }, 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ error: "Invalid image request." }, 400);
  }

  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  const mode = typeof body.mode === "string" ? body.mode : "";
  const style = typeof body.style === "string" ? body.style : "auto";
  const aspect = typeof body.aspect === "string" ? body.aspect : "1:1";
  if (!prompt || prompt.length > MAX_PROMPT_LENGTH) {
    return json({ error: "Enter an image prompt of up to 2,000 characters." }, 400);
  }
  if (!MODES.has(mode) || !STYLES.has(style) || !Object.hasOwn(SIZES, aspect)) {
    return json({ error: "Unsupported image settings." }, 400);
  }
  if (body.reference) {
    return json({ error: "Reference-image editing is not available with the free image model yet. Remove the reference image and try a text prompt." }, 400);
  }

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const usageDate = jakartaDate();
  const { data: reservations, error: reserveError } = await admin.rpc("reserve_ai_image_generation", {
    p_user_id: userId,
    p_usage_date: usageDate,
  });
  if (reserveError) {
    console.error("Daily free image reservation failed", reserveError.message);
    return json({ error: "Could not check your daily image allowance. Please try again." }, 503);
  }
  const imageReservation = Array.isArray(reservations) ? reservations[0] : null;
  if (!imageReservation?.allowed) {
    return json({
      error: "You've used all 5 free image generations for today. Your allowance resets at midnight Jakarta time.",
      image_remaining_today: 0,
      daily_limit: FREE_IMAGE_DAILY_LIMIT,
    }, 429);
  }
  const imageReservationId = String(imageReservation.reservation_id);

  const { data: providerSlots, error: providerSlotError } = await admin.rpc("reserve_pollinations_image_slot");
  if (providerSlotError) {
    await admin.rpc("release_ai_image_generation", { p_reservation_id: imageReservationId, p_user_id: userId });
    console.error("Free image provider rate reservation failed", providerSlotError.message);
    return json({ error: "The free image service is temporarily unavailable. Please try again." }, 503);
  }
  const providerSlot = Array.isArray(providerSlots) ? providerSlots[0] : null;
  if (!providerSlot?.allowed) {
    const retryAfter = Math.max(1, Number(providerSlot?.retry_after_seconds ?? 45));
    await admin.rpc("release_ai_image_generation", { p_reservation_id: imageReservationId, p_user_id: userId });
    return json(
      { error: "The free image service allows one generation every 45 seconds across the app. Please try again shortly.", retry_after_seconds: retryAfter },
      429,
      { "Retry-After": String(retryAfter) },
    );
  }

  const composedPrompt = [modeGuidance(mode), styleGuidance(style), prompt]
    .filter(Boolean)
    .join("\n\n");
  const dimensions = SIZES[aspect];
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  const providerUrl = new URL("https://image.pollinations.ai/prompt/" + encodeURIComponent(composedPrompt));
  providerUrl.searchParams.set("width", String(dimensions.width));
  providerUrl.searchParams.set("height", String(dimensions.height));
  providerUrl.searchParams.set("seed", String(seed));

  let providerResponse: Response;
  try {
    providerResponse = await fetch(providerUrl.toString(), {
      method: "GET",
      headers: { Accept: "image/*" },
      signal: AbortSignal.timeout(115_000),
    });
  } catch (error) {
    await admin.rpc("release_ai_image_generation", { p_reservation_id: imageReservationId, p_user_id: userId });
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      return json({ error: "Image generation took too long. Your daily image allowance was restored. Please try again." }, 504);
    }
    console.error("Free image provider connection failed", error);
    return json({ error: "Could not connect to the free image provider. Your daily image allowance was restored." }, 502);
  }

  const contentType = providerResponse.headers.get("content-type") ?? "";
  const isImageResponse = contentType.toLowerCase().startsWith("image/");
  // Some provider/CDN responses carry a usable JPEG while incorrectly returning HTTP 400.
  // Trust the image MIME type and validate the bytes below instead of discarding that image.
  const contentType = providerResponse.headers.get("content-type") ?? "";
  const isImageResponse = contentType.toLowerCase().startsWith("image/");
  // A provider may return a JPEG containing a rate-limit notice with HTTP 400.
  // Never treat an image MIME type alone as proof that generation succeeded.
  if (!providerResponse.ok) {
    const retryAfter = parseRetryAfter(providerResponse);
    const failedStatus = providerResponse.status;
    const errorText = await providerResponse.text().catch(() => "");
    console.error("Free image provider rejected request", failedStatus, errorText.slice(0, 300));
    await admin.rpc("release_ai_image_generation", { p_reservation_id: imageReservationId, p_user_id: userId });
    if (failedStatus === 400 || failedStatus === 402 || failedStatus === 429) {
      return json(
        { error: "The free image provider is busy or rate-limited. Please wait and try again; your daily allowance was restored.", retry_after_seconds: retryAfter },
        429,
        { "Retry-After": String(retryAfter) },
      );
    }
    if (failedStatus === 400 || failedStatus === 422) {
      return json({ error: "The free image provider could not accept this prompt. Try changing the wording." }, 400);
    }
    return json({ error: "The free image provider is temporarily unavailable. Your daily allowance was restored." }, 502);
  }

  if (!isImageResponse) {
    const unexpected = await providerResponse.text().catch(() => "");
    console.error("Free image provider returned a non-image response", contentType, unexpected.slice(0, 300));
    await admin.rpc("release_ai_image_generation", { p_reservation_id: imageReservationId, p_user_id: userId });
    return json({ error: "The free image provider returned an invalid response. Your daily allowance was restored." }, 502);
  }

  const contentLengthHeader = Number(providerResponse.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLengthHeader) && contentLengthHeader > 12 * 1024 * 1024) {
    await admin.rpc("release_ai_image_generation", { p_reservation_id: imageReservationId, p_user_id: userId });
    return json({ error: "The generated image was too large to process. Your daily allowance was restored." }, 502);
  }

  const imageBytes = new Uint8Array(await providerResponse.arrayBuffer());
  if (!imageBytes.byteLength || imageBytes.byteLength > 12 * 1024 * 1024) {
    await admin.rpc("release_ai_image_generation", { p_reservation_id: imageReservationId, p_user_id: userId });
    return json({ error: "The image response was empty or too large. Your daily allowance was restored." }, 502);
  }

  const { data: completed, error: completionError } = await admin.rpc("complete_free_ai_image_generation", {
    p_image_reservation_id: imageReservationId,
    p_user_id: userId,
    p_model: MODEL,
  });
  if (completionError || completed !== true) {
    await admin.rpc("release_ai_image_generation", { p_reservation_id: imageReservationId, p_user_id: userId });
    console.error("Free image usage finalization failed", completionError?.message ?? "not completed");
    return json({ error: "The image was created, but daily usage tracking failed. Please contact support before generating again." }, 503);
  }

  const headers = new Headers(corsHeaders);
  headers.set("Content-Type", contentType);
  headers.set("Cache-Control", "private, no-store");
  headers.set("Access-Control-Expose-Headers", "X-ContentPilot-Provider, X-ContentPilot-Model, X-ContentPilot-Image-Remaining-Today, X-ContentPilot-Image-Daily-Limit");
  headers.set("X-ContentPilot-Provider", "Pollinations Classic");
  headers.set("X-ContentPilot-Model", MODEL);
  headers.set("X-ContentPilot-Image-Remaining-Today", String(Math.max(0, FREE_IMAGE_DAILY_LIMIT - Number(imageReservation.used_today ?? 1))));
  headers.set("X-ContentPilot-Image-Daily-Limit", String(FREE_IMAGE_DAILY_LIMIT));
  return new Response(imageBytes, { status: 200, headers });
});

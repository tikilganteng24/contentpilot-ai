create policy "deny direct client access to image generation reservations"
on public.ai_image_generation_reservations
for all
to anon, authenticated
using (false)
with check (false);

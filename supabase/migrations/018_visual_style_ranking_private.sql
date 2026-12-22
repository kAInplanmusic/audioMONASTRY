-- =============================================================================
-- 018 · visual_style_ranking nicht mehr öffentlich lesbar (Prüfung 2026-12-22)
-- =============================================================================
-- Befund (Supabase-Advisor 0010, live): Die View aus 011 lief mit den Rechten ihres
-- Erstellers und umging damit RLS auf visual_generations/visual_feedback. anon hatte
-- SELECT, der Key dafür liegt im öffentlichen Client-Bundle.
-- Einziger Leser ist der Server (server/cloudAutomation.ts, service_role).
-- Idempotent. Muss nach 011 laufen: deren `create or replace view` setzt die Option zurück.
-- =============================================================================

alter view public.visual_style_ranking set (security_invoker = true);
revoke all on public.visual_style_ranking from public, anon, authenticated;
grant select on public.visual_style_ranking to service_role;

insert into public.ai_migrations (version, description)
values ('018_visual_style_ranking_private', 'visual_style_ranking: security_invoker, Lesen nur noch service_role')
on conflict (version) do nothing;

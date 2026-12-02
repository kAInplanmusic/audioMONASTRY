-- =============================================================================
-- 017 · ai_migrations: eindeutige Registry (Audit 2026-12-02)
-- =============================================================================
-- Befund: Die Registry-Eintraege passten nicht zu den Dateinamen. 007 meldete
-- '009', 008 '001', 009 '003' (kollidierte mit 003 und wurde nie registriert),
-- 010 '007', 014 '011', 015 '012', 016 '013'; 011 und 012 meldeten gar nichts.
-- Die Nummern stammten aus dem historischen Satz database/ (siehe dort README).
--
-- Neu: Jede Datei in supabase/migrations/ registriert genau ihren Dateinamen
-- ohne Endung (z. B. '007_rls_harden_anon_read'). Das ist eindeutig und
-- kollisionsfrei. Dateien werden NICHT umbenannt (scripts/apply-supabase-
-- migrations.ts spielt alle Dateien idempotent in Namensreihenfolge ein).
-- Luecken in der Dateinummerierung (kein 001, kein 013) sind historisch und
-- harmlos: 001 lebt nur im Satz database/, 013 wurde nie angelegt.
--
-- Diese Migration ist idempotent:
--   1. Eintraege unter Dateinamen fuer alle bisherigen Dateien (falls eine
--      Datenbank sie noch nicht hat, weil die Dateien vor 017 liefen).
--   2. Alte Zahlen-Eintraege bleiben als Historie, bekommen aber einen Hinweis,
--      zu welcher Datei sie gehoeren. Nichts wird geloescht.
-- =============================================================================

begin;

insert into public.ai_migrations (version, description) values
  ('002_ai_schema', 'system_prompts, plugin_prompt_versions, ai_evaluations, ai_eval_runs'),
  ('003_ai_policies', 'Row Level Security Policies fuer AI-Infrastruktur'),
  ('004_pgvector_extensions_schema', 'pgvector extension in extensions schema (Lint 0014 compliance)'),
  ('005_library_embeddings', 'Semantische Bibliotheks-Suche: sample_embeddings + match_samples-RPC'),
  ('006_query_performance', 'AI-Session-Tabellen + Indizes (WF-5)'),
  ('007_rls_harden_anon_read', 'RLS-Haertung: anon-SELECT entzogen fuer AI-/MCP-/Prompt-/Eval-Tabellen (RC1-004)'),
  ('008_ai_runtime_tables', 'AI sessions/jobs/model_usage/errors/cost_estimates/mcp_audit'),
  ('009_prompt_eval_indexes', 'Prompt-/Eval-Indizes (konsolidiert aus database/ai_migration_003.sql)'),
  ('010_audio_embeddings', 'Audio-Embedding-Space (CLAP 512-dim) fuer dropMONK-Sample-Suche'),
  ('011_visual_tables', 'Visual-Tabellen visual_generations/_feedback/_embeddings + match_visuals'),
  ('012_library_tables', 'Bibliothekstabellen samples, sample_tags, music_tracks'),
  ('014_rls_contract_report', 'rls_contract_report() - RLS-Zustand live abfragbar (nur service_role)'),
  ('015_drop_library_links', 'Tabelle library_links entfernt'),
  ('016_library_rls_private', 'anon-SELECT auf samples/music_tracks auf is_public eingeengt'),
  ('017_ai_migrations_registry', 'Registry auf Dateinamen umgestellt, alte Zahlen-Eintraege zugeordnet')
on conflict (version) do nothing;

-- Alte Zahlen-Eintraege (nur auf Datenbanken vorhanden, die vor 017 liefen):
-- Zuordnung zur Datei, die sie geschrieben hat. Nur einmal anhaengen.
update public.ai_migrations m
set description = m.description || ' [Legacy-Nummer, Datei: supabase/migrations/' || map.file || '.sql]'
from (values
  ('001', '008_ai_runtime_tables'),
  ('002', '002_ai_schema'),
  ('003', '003_ai_policies'),
  ('004', '004_pgvector_extensions_schema'),
  ('005', '005_library_embeddings'),
  ('006', '006_query_performance'),
  ('007', '010_audio_embeddings'),
  ('009', '007_rls_harden_anon_read'),
  ('011', '014_rls_contract_report'),
  ('012', '015_drop_library_links'),
  ('013', '016_library_rls_private')
) as map(version, file)
where m.version = map.version
  and m.description not like '%[Legacy-Nummer, Datei:%';

commit;

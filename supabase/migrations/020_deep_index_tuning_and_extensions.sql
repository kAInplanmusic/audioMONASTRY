-- ============================================================================
-- audioMONASTRY · Migration 020 – Deep Index Tuning & PostgreSQL Extensions
-- ============================================================================
-- Zweck: Index-Tuning vertiefen (HNSW-Parameter, Partial/Composite-Indizes,
--        GIN-Optimierung) und Extensions finalisieren (pg_trgm, unaccent).
-- Idempotent, nicht-destruktiv. Baut auf 019 auf.
-- ============================================================================

begin;

-- Registry
insert into public.ai_migrations (version, description)
values ('020_deep_index_tuning_and_extensions', 'Deep Index Tuning + pg_trgm/unaccent + HNSW-Optimierung für biblioMONK')
on conflict (version) do nothing;

-- ----------------------------------------------------------------------------
-- Extensions finalisieren
-- ----------------------------------------------------------------------------
create schema if not exists extensions;

-- pg_trgm für Fuzzy-/Trigram-Suche (Name, Artist, Tags)
create extension if not exists pg_trgm with schema extensions;

-- unaccent für bessere deutsche Suche (Umlaute, Akzente)
create extension if not exists unaccent with schema extensions;

-- pgvector nochmal sicherstellen (in extensions)
create extension if not exists vector with schema extensions;

-- ----------------------------------------------------------------------------
-- HNSW-Index-Tuning (bessere Recall, höhere ef_construction)
-- ----------------------------------------------------------------------------
-- Text-Embeddings (256-dim)
drop index if exists sample_embeddings_hnsw_idx;
create index if not exists sample_embeddings_hnsw_idx
  on public.sample_embeddings
  using hnsw (embedding vector_cosine_ops)
  with (m = 16, ef_construction = 64);

-- Audio-Embeddings (512-dim CLAP)
drop index if exists sample_audio_embeddings_hnsw_idx;
create index if not exists sample_audio_embeddings_hnsw_idx
  on public.sample_audio_embeddings
  using hnsw (embedding vector_cosine_ops)
  with (m = 16, ef_construction = 64);

-- ----------------------------------------------------------------------------
-- Zusätzliche / optimierte Indizes für biblioMONK
-- ----------------------------------------------------------------------------
-- Partial + Composite für häufige Filter (category + bpm)
create index if not exists samples_category_bpm_idx
  on public.samples (category, bpm)
  where bpm is not null;

create index if not exists samples_style_idx
  on public.samples (style)
  where style is not null;

create index if not exists samples_kind_source_idx
  on public.samples (kind, source);

-- Trigram-Indizes für Fuzzy-Suche auf Name/Artist (pg_trgm)
create index if not exists samples_name_trgm_idx
  on public.samples using gin (name extensions.gin_trgm_ops);

create index if not exists music_name_trgm_idx
  on public.music_tracks using gin (name extensions.gin_trgm_ops);

create index if not exists music_artist_trgm_idx
  on public.music_tracks using gin (artist extensions.gin_trgm_ops);

-- GIN mit jsonb_path_ops (schneller für @> Containment)
create index if not exists samples_tags_path_gin_idx
  on public.samples using gin (tags jsonb_path_ops);

create index if not exists music_tags_path_gin_idx
  on public.music_tracks using gin (tags jsonb_path_ops);

-- Covering-Index-Beispiel für Sortierung nach Name + häufig abgefragte Spalten
create index if not exists samples_name_covering_idx
  on public.samples (name)
  include (category, type, url);

-- ----------------------------------------------------------------------------
-- Verbesserte Full-Text (optional: unaccent-Wrapper, falls gewünscht)
-- ----------------------------------------------------------------------------
-- Hinweis: Für noch bessere deutsche Suche kann man eine eigene Text-Search-Config
-- mit unaccent anlegen. Hier nur die Extensions bereitstellen.

-- ----------------------------------------------------------------------------
-- Wartungs-Hinweis / ANALYZE
-- ----------------------------------------------------------------------------
analyze public.samples;
analyze public.music_tracks;
analyze public.sample_embeddings;
analyze public.sample_audio_embeddings;
analyze public.sample_tags;

commit;

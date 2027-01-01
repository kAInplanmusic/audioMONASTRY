-- ============================================================================
-- audioMONASTRY · Migration 021 – HNSW-Parameter-Optimierung
-- ============================================================================
-- Zweck: HNSW-Indizes für Text- und Audio-Embeddings weiter optimieren
--        gemäß Best Practices (höhere Recall bei akzeptabler Latenz).
--        - Build: m=32, ef_construction=128
--        - Query: ef_search=100 (via SET LOCAL in den RPCs)
-- Idempotent. Baut auf 020 auf.
-- ============================================================================

begin;

-- Registry
insert into public.ai_migrations (version, description)
values ('021_hnsw_parameter_optimization', 'HNSW m=32 / ef_construction=128 + ef_search=100 in RPCs für biblioMONK')
on conflict (version) do nothing;

-- ----------------------------------------------------------------------------
-- HNSW-Indizes neu mit optimierten Build-Parametern
-- ----------------------------------------------------------------------------
-- Text-Embeddings (256-dim)
drop index if exists sample_embeddings_hnsw_idx;
create index if not exists sample_embeddings_hnsw_idx
  on public.sample_embeddings
  using hnsw (embedding vector_cosine_ops)
  with (m = 32, ef_construction = 128);

-- Audio-Embeddings (512-dim CLAP)
drop index if exists sample_audio_embeddings_hnsw_idx;
create index if not exists sample_audio_embeddings_hnsw_idx
  on public.sample_audio_embeddings
  using hnsw (embedding vector_cosine_ops)
  with (m = 32, ef_construction = 128);

-- ----------------------------------------------------------------------------
-- RPCs aktualisieren: SET LOCAL hnsw.ef_search = 100 für bessere Recall
-- ----------------------------------------------------------------------------
create or replace function public.match_samples(
  query_embedding vector,
  match_count integer default 10
)
returns table (sample_id text, similarity double precision)
language plpgsql stable
as $$
begin
  -- Query-Time Tuning: mehr Kandidaten → höhere Recall (~96%+ statt ~92%)
  perform set_config('hnsw.ef_search', '100', true);

  return query
  select
    se.sample_id,
    1 - (se.embedding <=> query_embedding) as similarity
  from public.sample_embeddings se
  order by se.embedding <=> query_embedding
  limit match_count;
end;
$$;

create or replace function public.match_audio_samples(
  query_embedding vector(512),
  match_count integer default 10
)
returns table (sample_id text, similarity double precision)
language plpgsql stable
as $$
begin
  perform set_config('hnsw.ef_search', '100', true);

  return query
  select
    se.sample_id,
    1 - (se.embedding <=> query_embedding) as similarity
  from public.sample_audio_embeddings se
  order by se.embedding <=> query_embedding
  limit match_count;
end;
$$;

-- Grants beibehalten
revoke all on function public.match_samples(vector, integer) from public;
grant execute on function public.match_samples(vector, integer) to service_role;

revoke all on function public.match_audio_samples(vector, integer) from public;
grant execute on function public.match_audio_samples(vector, integer) to service_role;

-- ANALYZE nach Index-Rebuild
analyze public.sample_embeddings;
analyze public.sample_audio_embeddings;

commit;

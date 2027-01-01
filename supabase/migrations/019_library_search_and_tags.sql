-- ============================================================================
-- audioMONASTRY · Migration 019 – Bibliotheks-Suche & Verschlagwortung
-- ============================================================================
-- Zweck: Sinnvolle Suchmechanismen (Full-Text + GIN auf Tags), automatische
--        Normalisierung der Tags in sample_tags, bessere Sortierbarkeit.
-- Idempotent, nicht-destruktiv.
-- ============================================================================

begin;

-- Registry
insert into public.ai_migrations (version, description)
values ('019_library_search_and_tags', 'GIN auf tags, tsvector Full-Text, Tag-Normalisierung für biblioMONK')
on conflict (version) do nothing;

-- ----------------------------------------------------------------------------
-- Full-Text Search Vector (deutsch) für Samples
-- ----------------------------------------------------------------------------
alter table public.samples
  add column if not exists search_vector tsvector
  generated always as (
    to_tsvector('german',
      coalesce(name, '') || ' ' ||
      coalesce(description, '') || ' ' ||
      coalesce(type, '') || ' ' ||
      coalesce(style, '') || ' ' ||
      coalesce(artist, '') || ' ' ||
      coalesce(key, '') || ' ' ||
      coalesce(tags::text, '')
    )
  ) stored;

create index if not exists samples_search_vector_idx
  on public.samples using gin (search_vector);

-- GIN auf denormalisierte Tags (JSONB) für schnelle Contains-Abfragen
create index if not exists samples_tags_gin_idx
  on public.samples using gin (tags);

-- ----------------------------------------------------------------------------
-- Full-Text + GIN für Music Tracks
-- ----------------------------------------------------------------------------
alter table public.music_tracks
  add column if not exists search_vector tsvector
  generated always as (
    to_tsvector('german',
      coalesce(name, '') || ' ' ||
      coalesce(artist, '') || ' ' ||
      coalesce(style, '') || ' ' ||
      coalesce(key, '') || ' ' ||
      coalesce(tags::text, '')
    )
  ) stored;

create index if not exists music_search_vector_idx
  on public.music_tracks using gin (search_vector);

create index if not exists music_tags_gin_idx
  on public.music_tracks using gin (tags);

-- Zusätzliche Sortier-Indizes
create index if not exists samples_created_at_idx on public.samples (created_at desc);
create index if not exists samples_bpm_idx on public.samples (bpm) where bpm is not null;
create index if not exists music_bpm_idx on public.music_tracks (bpm) where bpm is not null;
create index if not exists music_created_at_idx on public.music_tracks (created_at desc);

-- ----------------------------------------------------------------------------
-- Trigger: tags JSONB automatisch in sample_tags normalisieren
-- ----------------------------------------------------------------------------
create or replace function public.sync_sample_tags()
returns trigger
language plpgsql
as $$
declare
  tag_text text;
begin
  -- Alte Tags für dieses Sample entfernen
  delete from public.sample_tags where sample_id = new.id;

  -- Neue Tags aus JSONB einfügen (array of text erwartet)
  if jsonb_typeof(new.tags) = 'array' then
    for tag_text in select jsonb_array_elements_text(new.tags)
    loop
      if length(trim(tag_text)) > 0 then
        insert into public.sample_tags (sample_id, tag)
        values (new.id, lower(trim(tag_text)))
        on conflict do nothing;
      end if;
    end loop;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_sync_sample_tags on public.samples;
create trigger trg_sync_sample_tags
  after insert or update of tags on public.samples
  for each row
  execute function public.sync_sample_tags();

-- Einmalige Backfill für bestehende Zeilen
do $$
declare
  r record;
begin
  for r in select id, tags from public.samples where tags is not null and tags != '[]'::jsonb
  loop
    insert into public.sample_tags (sample_id, tag)
    select r.id, lower(trim(t))
    from jsonb_array_elements_text(r.tags) as t
    where length(trim(t)) > 0
    on conflict do nothing;
  end loop;
end $$;

-- ----------------------------------------------------------------------------
-- Hilfs-RPC für Full-Text-Suche (für /api/library/search erweiterbar)
-- ----------------------------------------------------------------------------
create or replace function public.search_library(
  q text,
  match_count integer default 20
)
returns table (
  kind text,
  id text,
  name text,
  rank real
)
language sql stable
as $$
  (
    select 'sample'::text as kind, s.id, s.name,
           ts_rank(s.search_vector, plainto_tsquery('german', q)) as rank
    from public.samples s
    where s.search_vector @@ plainto_tsquery('german', q)
    order by rank desc
    limit match_count
  )
  union all
  (
    select 'music'::text as kind, m.id, m.name,
           ts_rank(m.search_vector, plainto_tsquery('german', q)) as rank
    from public.music_tracks m
    where m.search_vector @@ plainto_tsquery('german', q)
    order by rank desc
    limit match_count
  )
  order by rank desc
  limit match_count;
$$;

revoke all on function public.search_library(text, integer) from public;
grant execute on function public.search_library(text, integer) to service_role;

commit;

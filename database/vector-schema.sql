-- Enable the vector extension
create extension if not exists vector;

-- Add embedding columns (384 dimensions for bge-small-en-v1.5)
alter table content_movies add column if not exists embedding vector(384);
alter table content_tv add column if not exists embedding vector(384);

-- Create HNSW indexes for fast similarity search
create index if not exists movies_embedding_idx on content_movies using hnsw (embedding vector_cosine_ops);
create index if not exists tv_embedding_idx on content_tv using hnsw (embedding vector_cosine_ops);

-- Hybrid Search Function (RPC)
create or replace function hybrid_search(
  query_text text,
  query_embedding vector(384),
  match_threshold float,
  match_count int,
  sort_by_popularity boolean default false
)
returns table (
  id bigint,
  title text,
  media_type text,
  popularity float,
  poster_path text,
  release_date text,
  similarity float
)
language plpgsql
as $$
begin
  return query
  with vector_matches as (
    select 
      m.id, 
      m.title, 
      'movie' as media_type, 
      m.popularity, 
      m.poster_path, 
      m.release_date::text,
      1 - (m.embedding <=> query_embedding) as similarity
    from content_movies m
    where m.embedding is not null
    and 1 - (m.embedding <=> query_embedding) > match_threshold
    union all
    select 
      t.id, 
      t.title, 
      'tv' as media_type, 
      t.popularity, 
      t.poster_path, 
      t.first_air_date::text as release_date,
      1 - (t.embedding <=> query_embedding) as similarity
    from content_tv t
    where t.embedding is not null
    and 1 - (t.embedding <=> query_embedding) > match_threshold
  )
  select * from vector_matches
  order by similarity desc
  limit match_count;
end;
$$;

create table public.news_articles (
  url text primary key,
  publisher text not null,
  topic text not null,
  title text not null,
  description text not null,
  published_at timestamptz,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index news_articles_last_seen_idx on public.news_articles (last_seen_at);

create table public.news_digests (
  digest_date date primary key,
  payload jsonb not null,
  retry_key uuid not null default gen_random_uuid() unique,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'failed')),
  last_slot integer not null default 0 check (last_slot between 0 and 3),
  last_outcome text,
  attempted_at timestamptz,
  accepted_at timestamptz
);

alter table public.news_articles enable row level security;
alter table public.news_digests enable row level security;
revoke all on public.news_articles, public.news_digests from public, anon, authenticated;
grant select, insert, update, delete on public.news_articles, public.news_digests to service_role;

create function public.store_news_articles(articles jsonb)
returns void language sql set search_path = '' as $$
  insert into public.news_articles (url, publisher, topic, title, description, published_at)
  select url, publisher, topic, title, description, published_at
  from jsonb_to_recordset(articles) as source(
    url text, publisher text, topic text, title text, description text, published_at timestamptz
  )
  where published_at is null or published_at >= now() - interval '7 days'
  on conflict (url) do update set
    title = excluded.title,
    description = excluded.description,
    published_at = coalesce(excluded.published_at, news_articles.published_at),
    last_seen_at = now();

  delete from public.news_articles
  where last_seen_at < now() - interval '7 days';
$$;

create function public.news_candidates(cutoff timestamptz)
returns setof public.news_articles language sql stable set search_path = '' as $$
  select (ranked.article).*
  from (
    select article, row_number() over (
      partition by topic order by coalesce(published_at, first_seen_at) desc, url
    ) as rank
    from public.news_articles article
    where coalesce(published_at, first_seen_at)
      between cutoff - interval '24 hours' and cutoff
  ) ranked
  where ranked.rank <= 30
  order by coalesce((ranked.article).published_at, (ranked.article).first_seen_at) desc,
    (ranked.article).url;
$$;

create function public.claim_news_delivery(day date, slot integer)
returns table(payload jsonb, retry_key uuid) language sql set search_path = '' as $$
  update public.news_digests as digest
  set last_slot = slot, attempted_at = now(), last_outcome = 'attempting'
  where digest.digest_date = day and digest.status = 'pending' and slot between 1 and 3
    and digest.last_slot < slot
    and (digest.attempted_at is null or digest.attempted_at <= now() - interval '1 minute')
  returning digest.payload, digest.retry_key;
$$;

create function public.finish_news_delivery(day date, slot integer, outcome text, detail text)
returns void language sql set search_path = '' as $$
  update public.news_digests
  set status = case when outcome = 'accepted' then 'accepted'
                    when outcome = 'permanent' or slot = 3 then 'failed'
                    else 'pending' end,
      last_outcome = detail,
      accepted_at = case when outcome = 'accepted' then now() end
  where digest_date = day and last_slot = slot and status = 'pending'
    and last_outcome = 'attempting';
$$;

revoke execute on function public.store_news_articles(jsonb),
  public.news_candidates(timestamptz), public.claim_news_delivery(date, integer),
  public.finish_news_delivery(date, integer, text, text) from public, anon, authenticated;
grant execute on function public.store_news_articles(jsonb),
  public.news_candidates(timestamptz), public.claim_news_delivery(date, integer),
  public.finish_news_delivery(date, integer, text, text) to service_role;

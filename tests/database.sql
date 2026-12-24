-- Run against a local database after applying the migration.
begin;
set local role service_role;

insert into public.news_articles (url, publisher, topic, title, description, first_seen_at, last_seen_at)
values ('https://test.invalid/undated', 'Test', 'Japan', 'Original title', '', now() - interval '2 hours', now()),
       ('https://test.invalid/stale', 'Test', 'World', 'Stale', '', now() - interval '8 days', now() - interval '8 days'),
       ('https://test.invalid/still-listed', 'Test', 'World', 'Old but still listed', '', now() - interval '8 days', now());

select public.store_news_articles(jsonb_build_array(
  jsonb_build_object('url', 'https://test.invalid/undated', 'publisher', 'Test',
    'topic', 'Japan', 'title', 'Revised title', 'description', ''),
  jsonb_build_object('url', 'https://test.invalid/published', 'publisher', 'Test',
    'topic', 'Korea', 'title', 'Published this morning', 'description', '', 'published_at', now() - interval '1 hour'),
  jsonb_build_object('url', 'https://test.invalid/future', 'publisher', 'Test',
    'topic', 'Korea', 'title', 'Future publication', 'description', '', 'published_at', now() + interval '1 hour'),
  jsonb_build_object('url', 'https://test.invalid/backdated', 'publisher', 'Test',
    'topic', 'World', 'title', 'Outside the lookback', 'description', '', 'published_at', now() - interval '2 days')
));

insert into public.news_digests (digest_date, payload)
values ('2099-01-01', '{"to":"test-recipient","messages":[{"type":"flex"}]}'),
       ('2099-01-02', '{}'),
       ('2099-01-03', '{}');

do $$
declare
  original record;
  retry record;
begin
  if exists (select 1 from public.news_articles where url = 'https://test.invalid/stale')
    or not exists (select 1 from public.news_articles where url = 'https://test.invalid/still-listed')
    or not exists (select 1 from public.news_articles where url = 'https://test.invalid/undated'
      and first_seen_at = now() - interval '2 hours' and title = 'Revised title') then
    raise exception 'Retention or URL upsert failed';
  end if;
  if (select array_agg(url order by url) from public.news_candidates(now())
      where url like 'https://test.invalid/%')
    is distinct from array['https://test.invalid/published', 'https://test.invalid/undated'] then
    raise exception 'Candidate time window failed';
  end if;

  select * into strict original from public.claim_news_delivery('2099-01-01', 1);
  if original.retry_key is null or exists (select 1 from public.claim_news_delivery('2099-01-01', 1))
    or exists (select 1 from public.claim_news_delivery('2099-01-01', 2)) then
    raise exception 'Delivery claim did not enforce uniqueness and the in-flight window';
  end if;
  perform public.finish_news_delivery('2099-01-01', 1, 'temporary', 'timeout');
  update public.news_digests set attempted_at = now() - interval '5 minutes' where digest_date = '2099-01-01';
  select * into strict retry from public.claim_news_delivery('2099-01-01', 2);
  if original is distinct from retry then
    raise exception 'Retry changed the saved payload or retry key';
  end if;
  perform public.finish_news_delivery('2099-01-01', 2, 'accepted', 'LINE HTTP 409');
  if exists (select 1 from public.claim_news_delivery('2099-01-01', 3))
    or not exists (select 1 from public.news_digests where digest_date = '2099-01-01'
      and status = 'accepted' and accepted_at is not null) then
    raise exception 'Previously accepted delivery was not final';
  end if;

  perform public.claim_news_delivery('2099-01-02', 1);
  perform public.finish_news_delivery('2099-01-02', 1, 'permanent', 'LINE HTTP 401');
  update public.news_digests set attempted_at = now() - interval '5 minutes' where digest_date = '2099-01-02';
  if exists (select 1 from public.claim_news_delivery('2099-01-02', 2)) then
    raise exception 'Permanent failure was retried';
  end if;

  perform public.claim_news_delivery('2099-01-03', 1);
  perform public.finish_news_delivery('2099-01-03', 1, 'temporary', 'LINE HTTP 503');
  update public.news_digests set attempted_at = now() - interval '15 minutes' where digest_date = '2099-01-03';
  perform public.claim_news_delivery('2099-01-03', 3);
  perform public.finish_news_delivery('2099-01-03', 3, 'temporary', 'LINE HTTP 503');
  if not exists (select 1 from public.news_digests where digest_date = '2099-01-03'
      and status = 'failed' and last_slot = 3) then
    raise exception 'The final unsuccessful attempt did not close delivery';
  end if;
end;
$$;

reset role;
do $$
begin
  if has_table_privilege('anon', 'public.news_digests', 'select')
    or has_function_privilege('authenticated', 'public.claim_news_delivery(date, integer)', 'execute') then
    raise exception 'Public access to delivery state was granted';
  end if;
end;
$$;
rollback;

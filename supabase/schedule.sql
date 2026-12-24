-- Run separately after deployment and Vault setup. Schedules below use UTC.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create or replace function public.invoke_news_digest(job jsonb)
returns bigint language plpgsql set search_path = '' as $$
declare
  project_url text;
  cron_secret text;
begin
  select decrypted_secret into strict project_url
  from vault.decrypted_secrets where name = 'news_digest_project_url';
  select decrypted_secret into strict cron_secret
  from vault.decrypted_secrets where name = 'news_digest_cron_secret';

  return net.http_post(
    url := rtrim(project_url, '/') || '/functions/v1/news-digest',
    headers := jsonb_build_object('content-type', 'application/json', 'x-cron-secret', cron_secret),
    body := job,
    timeout_milliseconds := 120000
  );
end;
$$;

revoke execute on function public.invoke_news_digest(jsonb) from public, anon, authenticated;

select cron.schedule('news-digest-collect', '0 * * * *',
  $$select public.invoke_news_digest('{"action":"collect"}'::jsonb)$$);
select cron.schedule('news-digest-prepare', '57 23 * * *',
  $$select public.invoke_news_digest('{"action":"prepare"}'::jsonb)$$);
select cron.schedule('news-digest-send', '0 0 * * *',
  $$select public.invoke_news_digest('{"action":"deliver","slot":1}'::jsonb)$$);
select cron.schedule('news-digest-retry-1', '5 0 * * *',
  $$select public.invoke_news_digest('{"action":"deliver","slot":2}'::jsonb)$$);
select cron.schedule('news-digest-retry-2', '15 0 * * *',
  $$select public.invoke_news_digest('{"action":"deliver","slot":3}'::jsonb)$$);

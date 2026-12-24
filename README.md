# latest-news-bot

<img src="assets/line-digest-preview.png" width="720" alt="Two views of a morning LINE digest with Korean headlines, summaries and original article links for World, Japan and Korea">

## Manage the bot

- [Google AI Studio · Gemini API usage](https://aistudio.google.com/usage)
- [LINE Official Account Manager · Account list](https://manager.line.biz/)
- [Supabase · Project list](https://supabase.com/dashboard/projects)

A personal Korean news digest delivered to LINE every morning. The function collects publisher RSS and Atom feeds hourly. Gemini reviews the previous 24 hours of coverage and groups stories about the same event. The digest selects three distinct stories each for 🌍 World, 🇯🇵 Japan, and 🇰🇷 Korea. Each bold Korean headline appears above its summary and original link. A region with insufficient valid coverage may have fewer stories.

| Job | Japan and Korea (UTC+09:00) | Cron in UTC |
| --- | --- | --- |
| Collect feeds | Every hour at minute 00 | `0 * * * *` |
| Prepare digest | 08:57 | `57 23 * * *` on the previous UTC date |
| Send | 09:00 | `0 0 * * *` |
| First retry | 09:05 | `5 0 * * *` |
| Final retry | 09:15 | `15 0 * * *` |

All jobs run daily, including weekends. Postgres saves the full push request and its UUID before delivery. Transport errors and LINE 5xx responses leave the request eligible for the next scheduled retry. A LINE 409 with an accepted request ID confirms that LINE already accepted the request. Other LINE 4xx responses close delivery for the day. [LINE retry behavior](https://developers.line.biz/en/docs/messaging-api/retrying-api-request/)

## How the bot chooses stories

At 08:57 JST/KST, Postgres takes the 30 newest articles per feed topic from
the previous 24 hours. The topics are World, Japan, Korea, IT, and autonomous
driving. Articles without a publication time use the time the bot first saw them.

The bot removes repeated titles before Gemini groups reports about the same
event across publishers and languages. Gemini assigns events by subject. For
example, a Korean outlet's report about a Japanese rail shutdown belongs in
Japan. IT and autonomous-driving stories compete for places in the same three
sections.

Gemini ranks events by importance within each region and proposes three picks
and one backup when available. The bot checks the source, Korean text and
length limits, skips overlapping coverage and repeated headlines across
sections, and takes the first three valid stories per region. Each link comes
from the selected feed article.

## Run tests locally

From the project root, use Deno 2. If Deno is unavailable and npm is installed, substitute `npx --yes deno@2.9.6` for `deno`.

```sh
deno test --config supabase/functions/news-digest/deno.json tests
deno check --config supabase/functions/news-digest/deno.json supabase/functions/news-digest/index.ts
deno lint supabase/functions/news-digest tests
deno fmt --check supabase/functions/news-digest tests
```

The full-flow test calls the Edge Function handler with mocked publisher feeds, Gemini, PostgREST, and LINE. It covers a LINE timeout at 09:00, reuse of the exact request and UUID at 09:05, and suppression of the 09:15 push after acceptance. Runs require no credentials or service calls.

To test the migration and delivery state transitions against local Postgres, start the local Supabase stack with Docker and the Supabase CLI, then run:

```sh
supabase start
psql 'postgresql://postgres:postgres@127.0.0.1:54322/postgres' \
  -v ON_ERROR_STOP=1 -f tests/database.sql
```

Use an empty local stack so the migration is applied on startup. The SQL test rolls back its fixtures.

## Set up LINE once

1. In LINE Official Account Manager, create a LINE Official Account and enable **Messaging API**. [LINE setup guide](https://developers.line.biz/en/docs/messaging-api/getting-started/)
2. Open that channel in the LINE Developers Console. On the **Messaging API** tab, issue a channel access token and add the Official Account as a friend from your own LINE app using the displayed QR code. You can turn off automated greetings in Official Account Manager if you want the bot to send only digests. [Channel token and account settings](https://developers.line.biz/en/docs/messaging-api/building-bot/)
3. On the channel’s **Basic settings** tab, copy **Your user ID**. It is the recipient ID for the personal digest. [Where to find your user ID](https://developers.line.biz/en/faq/#where-can-i-find-my-user-id)

## Deploy to Supabase

1. Create a Supabase project. In the project root, keep the following values in a private `.env.supabase` file (ignored by Git). The function reads these names at startup.

   | Name | Value |
   | --- | --- |
   | `LINE_CHANNEL_ACCESS_TOKEN` | Messaging API channel access token |
   | `LINE_RECIPIENT_ID` | Your user ID from Basic settings |
   | `GEMINI_API_KEY` | Google AI Studio API key |
   | `DIGEST_CRON_SECRET` | A random secret generated once with `openssl rand -hex 32` |

   Supabase provides `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. Set `GEMINI_MODEL` in the file only to override the default `gemini-3.6-flash`. Keep the LINE channel ID and channel secret out of the upload file.

2. From the project root, replace `YOUR_PROJECT_REF` with the Supabase project reference and run the following commands. Check the target project and pending migration in the dry run before applying it.

   ```sh
   npx --yes supabase@3.8.0 login
   npx --yes supabase@3.8.0 link --project-ref YOUR_PROJECT_REF
   npx --yes supabase@3.8.0 db push --remote --dry-run
   npx --yes supabase@3.8.0 db push --remote
   npx --yes supabase@3.8.0 secrets set --env-file .env.supabase
   npx --yes supabase@3.8.0 functions deploy news-digest --use-api
   ```

   The function checks the `x-cron-secret` header before accepting a job. To update credentials later, edit the private file and repeat the secrets command. [Edge Function secrets](https://supabase.com/docs/guides/functions/secrets) · [Gemini models](https://ai.google.dev/gemini-api/docs/models)
3. In Supabase Vault, create these two entries.

   | Vault name | Value |
   | --- | --- |
   | `news_digest_project_url` | The base project URL, such as `https://YOUR_PROJECT_REF.supabase.co` |
   | `news_digest_cron_secret` | The same value as the Edge Function’s `DIGEST_CRON_SECRET` |

4. When you are ready for the first real push, verify that Supabase Cron uses UTC and run [`supabase/schedule.sql`](supabase/schedule.sql) in the SQL editor. The five named jobs can be inspected in the Cron dashboard. Enable the schedule before an hourly collection ahead of the first 08:57 preparation so it has feed data. [Scheduling Edge Functions](https://supabase.com/docs/guides/functions/schedule-functions)

## Send today's digest manually

This uses the daily delivery record and sends a real LINE message. Check the status
below first. An accepted digest cannot be sent again for the same date. A manual
send before 09:00 takes the place of that morning's scheduled send.

In the Supabase SQL editor, run **one statement at a time**. Each returns a request
ID. Wait for each HTTP response before starting the next step.

```sql
select public.invoke_news_digest('{"action":"collect"}'::jsonb);
select public.invoke_news_digest('{"action":"prepare","fresh":true}'::jsonb);
select public.invoke_news_digest('{"action":"deliver","slot":1}'::jsonb);
```

Replace `123` with the returned ID after each step. An empty result can mean the
request is still running. Check for HTTP 200, collected articles, and a positive
story count before delivery. The manual `fresh` option uses the last 24 hours as of
the request. Scheduled preparation uses the 08:57 cutoff. An existing digest for
the date is reused.

```sql
select id, status_code, content, timed_out
from net._http_response where id = 123;
```

## Check a run

In the SQL editor, inspect recent delivery status without printing the recipient, message or retry key.

```sql
select digest_date, status, last_slot, last_outcome, attempted_at, accepted_at
from public.news_digests
order by digest_date desc
limit 7;
```

The Edge Function logs feed failures, preparation errors and LINE failures. If some feeds fail, the successful feeds are still stored. If no digest was saved, a delivery slot reports the missing digest without sending. Supabase Cron records dispatches, while the Edge Function logs and digest row record the delivery outcome. To pause future pushes, disable the three delivery jobs in the Cron dashboard.

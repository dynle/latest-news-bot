# Daily LINE news digest

This project collects publisher feeds and sends one Korean news digest per day to a personal LINE recipient. It uses TypeScript on one Supabase Edge Function, Postgres, and Supabase Cron.

- `supabase/functions/news-digest/index.ts` starts the Edge Function. `handler.ts` handles collection, preparation, and delivery. `feeds.ts` parses publisher feeds and validates URLs. `editorial.ts` calls Gemini and builds the LINE Flex message.
- `supabase/migrations/` defines article storage and the delivery state machine. `supabase/schedule.sql` is the separate, opt-in schedule. Keep credential values in Supabase Edge Function secrets and the Cron credential in Supabase Vault.
- Gemini ranks consequential World, Japan, and Korea coverage alongside significant IT and autonomous-driving developments. Group duplicate coverage by event and publish three distinct stories per region whenever enough coverage is available. Each story uses its original publisher link.
- Send one Flex bubble with bold **🌍 World**, **🇯🇵 Japan**, and **🇰🇷 Korea** headings in that order and a blank line of spacing between regions. Each story has a bold, bulleted Korean headline, a one-sentence Korean summary, and a tappable **원문 보기** link.
- All jobs run on weekends. Collect hourly at minute 00 and prepare at 08:57 JST/KST (23:57 UTC the previous day). Delivery slots are 09:00, 09:05, and 09:15 JST/KST (00:00, 00:05, and 00:15 UTC). Persist the complete LINE payload and UUID before sending. Every retry uses those saved values.
- Run `deno test --config supabase/functions/news-digest/deno.json tests`, `deno lint supabase/functions/news-digest tests`, and `deno check --config supabase/functions/news-digest/deno.json supabase/functions/news-digest/index.ts`. The [README](README.md) covers local database tests and operations.

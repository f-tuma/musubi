# Telemetry receiver

The project's own endpoint for the anonymous daily reports of self-hosted
servers. Only the project runs it; a self-hosted server does not need it. What a
report holds is in
[the public field list](../packages/docs/src/content/docs/operations/telemetry.mdx).

It is a second program in the API image, `apps/api/src/telemetry/receiver_main.ts`,
without a database and without the API's configuration. It

- takes only the closed form of `report.ts` (400 for anything else, 4 kB at most),
- stores 4 reports an hour from one address (one /64 network for IPv6), answers 20
  requests an hour from it, refused and repeated ones included, and stores 50 000
  reports a day,
- keeps addresses in memory for at most an hour, never in a file or in its log
  (Cloudflare, in front of it, sees them too),
- keeps the reports of the running day in one file, sends the totals of a finished
  day to Rustrak within the hour, and deletes the file once Rustrak has taken them.
  A report that arrives around midnight goes into the day that runs when it is
  written; a day that was added up takes no more.

## Why not straight to Rustrak

Measured with Rustrak 0.40.2:

| | Straight to Rustrak | Receiver |
|---|---|---|
| Sender's IP address | Not stored with a metric, but in the access log together with the user agent unless `RUSTRAK_SCRUB_IP_ADDRESSES` is set | Memory only, for at most an hour |
| Server's host name | The Sentry SDK adds it as `server.address` | Not in the form |
| Key | In every public image. Anybody can send any metric name and value with it | Only in the receiver |
| Wrong or invented values | Stored | Refused, or limited by address and day |
| What is stored | Every server's report | Totals |

Invented reports that fit the form are still possible: one address can add at most
4 in an hour, 96 in a day. The rest gets a 429 and is neither stored nor logged,
and more than 25 versions in a day are counted as `other`.

## Run it

[`ops/telemetry/docker-compose.yml`](../ops/telemetry/docker-compose.yml) is a
Compose project of its own for a host with Traefik (tried with 3.8.0), behind
Cloudflare. It needs `MUSUBI_TAG`, a published version, and `TELEMETRY_RECEIVER_DSN`,
the DSN of a Rustrak project used for nothing else.

| Part | What it does |
|---|---|
| `edge` | A small Caddy, the only part on the network it shares with Traefik. Accepts only what came from a Cloudflare address, and hands on the sender's address that Cloudflare names |
| `receiver` | The program above, on a network of its own. It cannot reach Musubi or its database |

Both run without root, on a read-only file system and with a memory limit. The
reports of the running day are in the volume `telemetry-data`. Run one copy.

- **The sender's address comes from Cloudflare only.** `CF-Connecting-IP` counts when
  the other end of the connection is in
  [Cloudflare's ranges](https://www.cloudflare.com/ips/). A request that goes around
  Cloudflare gets a 403, whatever its headers say.
  Another Cloudflare customer who knows the origin might still get an invented address
  through. That gains only more invented reports, up to the limit for a day.
- **A new Cloudflare range shows up as `musubi_refused_reports`.** Its reports are
  refused until the range is in the file. The edge tells the receiver only that it
  refused a report, without the address, headers or body, and the receiver counts
  them for the day, up to 50 000. A few are people who try the origin. When the
  number rises, compare the ranges in the file with the published ones. Compare them
  also when you update the file.
- Traefik must see the real other end of the connection and must not trust forwarded
  headers of others: no `forwardedHeaders.insecure` on its entry points.
- **Nothing may log addresses for this name.** Both routes switch off Traefik's access
  log for themselves, and Caddy leaves out its lines about failed requests, which hold
  the sender's address. While the project is stopped, Traefik has no route for the name
  and its access log, if there is one, gets Cloudflare's address, not the sender's.
- **Cloudflare must not challenge the reports.** They come from programs in data
  centres, which cannot solve a challenge. Bot Fight Mode cannot be switched off for
  one name; Super Bot Fight Mode and Browser Integrity Check can, with a skip rule. The
  managed transform "Remove visitor IP headers" must be off, or all servers count as
  one address.
- Start it right after the publication of the first version that sends: the first
  reports come 24 hours later at the earliest. After a release that adds a value to
  `report.ts`, update it at once. Until then it refuses reports with the new value.
- musubi.pro runs the same image as everybody else, so its API needs
  `MUSUBI_TELEMETRY=off`.

## Read it

Every metric is a gauge with one sample for each day, at noon UTC of the day it
describes. The value is the number of servers, except in the last row.

| Metric | Attributes |
|---|---|
| `musubi_servers` | `version` |
| `musubi_servers_by_arch` | `arch` |
| `musubi_servers_by_people`, `_by_calendars`, `_by_events` | the range |
| `musubi_servers_by_provider` | `provider` |
| `musubi_servers_by_feature` | `feature` |
| `musubi_servers_by_error` | `code`, `count`, `version` |
| `musubi_refused_reports` | None. Reports that did not come through Cloudflare. 0 on a day with reports and no refused one; a day with neither has no sample |

The sum of `musubi_servers` is the number of servers that reported on that day.
There is no number of different servers in a week or month: the random number in a
report is new every day, and only the totals of a finished day are kept.

Rustrak keeps the totals for as long as its retention for **metrics** says, which is
separate from the one for errors. A new Rustrak 0.40.2 has no limit.

`telemetry.receiver.forward_failed` in its log means that Rustrak did not take a
finished day. The file stays and the next hour tries again.

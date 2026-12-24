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
- keeps addresses in memory for at most an hour, never in a file or in its log,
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

```yaml
services:
  telemetry:
    image: frgtndev/musubi:${MUSUBI_TAG:?}
    command: ["node_modules/.bin/tsx", "src/telemetry/receiver_main.ts"]
    environment:
      TELEMETRY_RECEIVER_DSN: ${TELEMETRY_RECEIVER_DSN:?}
      TELEMETRY_RECEIVER_DIR: /app/data/telemetry
      TELEMETRY_RECEIVER_PORT: 7540
    volumes:
      - telemetry-data:/app/data
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:7540/ok').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 30s
    expose:
      - "7540"
    restart: unless-stopped
volumes:
  telemetry-data: {}
```

Run one copy. Use a Rustrak project of its own, so its key opens nothing else.

- Route `telemetry.musubi.pro` straight to it over HTTPS, not through a CDN. The
  proxy must set `X-Forwarded-For`, or every server counts as one address.
- **The proxy must not log addresses for this name.** Neither Traefik nor Caddy
  has an access log until somebody turns it on. Check it before the first release.
- Start it before the first release that sends, and update it before each release
  that adds a value to `report.ts`. An older receiver refuses reports with values it
  does not know.
- musubi.pro runs the same image as everybody else, so its API needs
  `MUSUBI_TELEMETRY=off`.

## Read it

Every metric is a gauge with one sample for each day, at noon UTC of the day it
describes. The value is the number of servers.

| Metric | Attributes |
|---|---|
| `musubi_servers` | `version` |
| `musubi_servers_by_arch` | `arch` |
| `musubi_servers_by_people`, `_by_calendars`, `_by_events` | the range |
| `musubi_servers_by_provider` | `provider` |
| `musubi_servers_by_feature` | `feature` |
| `musubi_servers_by_error` | `code`, `count`, `version` |

The sum of `musubi_servers` is the number of servers that reported on that day.
There is no number of different servers in a week or month: the random number in a
report is new every day, and only the totals of a finished day are kept.

`telemetry.receiver.forward_failed` in its log means that Rustrak did not take a
finished day. The file stays and the next hour tries again.

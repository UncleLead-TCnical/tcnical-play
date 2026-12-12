# Portal performance

## How the web app is delivered

- The web build writes `.br` and `.gz` next to every text file; the backend
  serves them as they are. Nothing is compressed per request.
- `/assets/*` names contain a content hash: cached for a year, `immutable`.
  A missing asset is a 404, never `index.html`.
- HTML: `max-age=300, stale-while-revalidate=3300`. A release reaches open
  browsers within about an hour; a reload gets it at once.
- React is its own file (unchanged by most releases). The admin console is
  downloaded only by admins, while the page is idle.
- Fleet, calendar and bookings show their last data at once and refresh in the
  background (`web/src/lib/queryCache.js`: memory only, cleared on sign-out).
- A returning user's first page data is requested together with `/api/me`.

API responses are not compressed: they are small, and the event stream must
not be buffered.

## Solved: stalls in the reverse proxy (2026-12-12)

**Symptom.** Every site behind Pangolin paused for 1.3 to 2 s on the first
request after a short pause, and about every 5 s during steady use. The portal
itself answered in about 1 ms.

**Cause.** For each request Pangolin looks up the site's access settings and
caches them for 5 s. That lookup joins 14 tables. Most of them are empty and have
no planner statistics, so Postgres expected 739 billion rows instead of 1 and
JIT-compiled the query each time. Compiling took over a second; the query itself
takes under 1 ms.

**Fix.** Turn JIT off in Pangolin's Postgres (run on the Pangolin host, no restart):

```sh
docker exec postgres psql -U pangolin -d pangolin \
  -c "ALTER SYSTEM SET jit = off" -c "SELECT pg_reload_conf()"
```

| Request after a pause | Time |
|---|---|
| JIT on, older host (4th-gen i5) | about 2.05 s |
| JIT on, newer host (Ryzen 9 3950X) | about 1.35 s |
| JIT off, newer host | about 0.04 s |

The setting is stored with the database and survives restarts. Set it again if
the Postgres data directory is ever recreated. Undo with
`ALTER SYSTEM RESET jit` and the same reload.

**To check**, from a machine that uses the proxy:

```sh
for gap in 0 7 0 7; do
  sleep $gap
  curl -s -o /dev/null -w "gap=$gap %{time_starttransfer}s\n" https://play.tcnical.com/api/health
done
```

Healthy: every line well under 0.2 s. If the lines after a gap of 7 take a second
or more, check `SHOW jit` in Pangolin's Postgres first.

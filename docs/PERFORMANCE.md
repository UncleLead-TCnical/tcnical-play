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

## Known: 2-second stalls in the reverse proxy

Measured 2026-12-12. Through the proxy (10.0.40.10), a request took about
2.05 s whenever none had been checked in the last 5 seconds or so. The same
request straight to the portal took about 1 ms, and the request reached the
portal 2 s after it was sent. Other sites behind the same proxy showed the same
delay; the Pangolin dashboard itself did not.

That fits Pangolin's per-request access check (Badger) waiting for something
that times out after 2 s, with the answer cached for about 5 s. The cause has
to be found on the Pangolin host. The portal cannot remove this delay.

To check, from a machine that uses the proxy:

```sh
for gap in 0 7 0 7; do
  sleep $gap
  curl -s -o /dev/null -w "gap=$gap %{time_starttransfer}s\n" https://play.tcnical.com/api/health
done
```

Healthy: every line well under 0.2 s. Stalling: about 2 s after each gap of 7.

On the Pangolin host, look at the Pangolin and Traefik logs while this runs, for
lookups or connections that time out (DNS, GeoIP, an unreachable service).

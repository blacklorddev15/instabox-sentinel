# InstaBox sentinel — run ALEXA XMD on the free plan for 30 days unattended

`sentinel.mjs` is a 230-line, zero-dependency Node script that keeps an **InstaBox Free** machine up
forever, run from **GitHub Actions** cron. It is deliberately separate from the
[`instabox-watchdog`](../instabox-watchdog/README.md) Cloudflare Worker: the watchdog is the fast
keeper, this is the one that survives the watchdog dying. Nothing inside a paused machine can un-pause
it, so a keeper needs a peer that lives somewhere else.

## What it does on every run

| Situation | Action | Why |
| --- | --- | --- |
| `running`, run younger than `RECYCLE_AFTER_MIN` | nothing, just knock `/health` | knocking counts as "use" on Free |
| `running`, run older than `RECYCLE_AFTER_MIN` | `suspend` → wait → `resume` | ending a run yourself owes **no cooldown** and resets the escalation ladder; letting the 120-min cap hit costs 5–20 min, then 60–75, then 120–135 |
| `paused` / `suspended` | `resume`, else `wake`, else `start` | which one is legal depends on why it stopped; the API answers 409 for the wrong one |
| `stopped` | `start`, else `resume` | a hand-stopped machine wakes for nothing, not even a port request |
| `cooldownUntil` in the future | wait it out; alert if ≥ 60 min | every wake is refused with 409 until it expires |

## The measured numbers behind it

Measured on `m_agq7wpealhzjdkyhdowfwncxaq`, 2026-11-27:

- Free-plan `maxRunMinutes` = **120**, and it did **not** grow after an hour of continuous activity
  (execs + requests on the published port). Plan on 2-hour runs, not 8.
- A `suspend` → `resume` cycle cost **~20 seconds** of downtime, and `sessions` came back at `1` with
  the bot's process uptime unchanged — suspend preserves processes and the WhatsApp connection, so
  nobody has to re-pair.
- A machine paused **by you** wakes instantly (revive measured at **7.1 s**). A machine paused by
  *itself* for idleness wakes on a port request. A machine paused by a human or by a dead worker wakes
  for **nothing**.
- Hitting the cap on purpose is the expensive path. So `RECYCLE_AFTER_MIN=80` recycles with 40 minutes
  of slack for GitHub's cron delays.

Net effect: about one 20-second blip an hour, ~2% of the day in the worst case, indefinitely.

## Why GitHub Actions

- Scheduled workflows on **public** repos are free and unmetered. A `*/5` cron is 288 runs a day.
- No second account, no credit card, no always-on box.
- GitHub disables scheduled workflows in a repo with no activity for **60 days**. `heartbeat.yml`
  pushes one empty commit a week to prevent exactly that — it is the difference between "30 days" and
  "silently dead in month two".

Honest caveat: Actions is intended for CI. A 5-minute keeper on a public repo is small, but if GitHub
ever decides otherwise the fix is a self-hosted runner or a \$2 VPS, not a redesign — `sentinel.mjs`
runs anywhere Node runs.

## Deploy

```bash
export GH_TOKEN=ghp_...                      # classic token, repo + workflow scopes
export INSTABOX_API_KEY=ibk_...              # the key the machine is watched with
bash deploy.sh
```

That creates `blacklorddev15/instabox-sentinel` (public), pushes it, sets the Actions secret, and
prints the registered workflows. Verify with:

```bash
gh run list --repo blacklorddev15/instabox-sentinel --limit 3
```

Expected log line from a healthy machine:

```
m_agq7wpealhzjdkyhdowfwncxaq running - run age 6 min of 120 cap, recycles at 80
knock https://3001-....instabox.tech HTTP 200
```

## Test it without touching production

```bash
# read-only pass against the real machine: recycling impossible, revive still armed
RECYCLE_AFTER_MIN=999 node sentinel.mjs

# full decision test against a stubbed API that reports a 100-minute-old run
node /tmp/stub.mjs &   # see git history; returns state=running, runStartedAt=now-100min
INSTABOX_API_BASE=http://127.0.0.1:8099 INSTABOX_API_KEY=test MACHINE_IDS=m_test \
  WAIT_RUNNING_SECONDS=6 node sentinel.mjs
```

The stub run proves the call sequence and headers:

```
GET  /v1/machines/m_test
POST /v1/machines/m_test/suspend   idem=yes ct=application/json
GET  /v1/machines/m_test
POST /v1/machines/m_test/resume    idem=yes ct=application/json
GET  /v1/machines/m_test
→ {"action":"recycled"}
```

## Secrets

| Name | Required | Notes |
| --- | --- | --- |
| `INSTABOX_API_KEY` | yes | rotate it and you must re-run `deploy.sh`, or the keeper fails silently |
| `PORT_TOKEN` | no | only if the published port is switched from public to private |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | no | without them a failure is only a red run in the Actions tab |

## Files

- `sentinel.mjs` — the whole keeper
- `.github/workflows/keepalive.yml` — `*/5 * * * *`, the only workflow with the InstaBox secret
- `.github/workflows/heartbeat.yml` — weekly empty commit, `contents: write`
- `deploy.sh` — create repo, push, set secrets

## Deployed state — 2026-11-27

Live at **https://github.com/blacklorddev15/instabox-sentinel** (public).

| Item | Verified value |
| --- | --- |
| Workflows | `keep-alexaxmd-awake` (id 433142760) and `heartbeat` (id 433142758), both `active` |
| Secret | `INSTABOX_API_KEY`, created 20:40:27Z, rendered as `***` in logs |
| First run | `workflow_dispatch`, completed **success** in ~20 s |
| Real recycle | run 46065832906: `run age 3 min … pausing on purpose` → `recycled -> running (resume HTTP 202)` → `knock …/health HTTP 200`, total **12 s** |

Machine evidence for that recycle, from the InstaBox API: `runStartedAt` moved
`20:44:xx` → **`2026-11-27T20:46:07.829Z`** with `cooldown=None` and `/health` still `sessions: 1`.

### The bug the first live test found

The very first forced recycle **failed in production**:

```
action: "error"   error: "fetch failed"      → ALERT: 1 machine(s) could not be brought up
machine: state=suspended  runStartedAt=None
```

A single transient network error from the GitHub runner, landing *after* the successful `suspend`
and *before* the `resume`, left the box paused. Nothing inside it could fix that; it sat suspended
for about two minutes until resumed by hand.

Two changes, both proven afterwards:

1. `retry()` wraps every API call — 4 attempts, linear backoff, retries thrown errors *and* HTTP
   5xx/429. Against a stub that returned 500, 500, 200 to `resume`: 3 attempts, `recycled`, exit 0.
2. `recycle()` no longer has any path from "suspended by us" to "return" without a resume. The
   wait-for-pause is inside its own `try`, and the resume is a 5-attempt loop. If all 5 fail the run
   exits non-zero and alerts with `IS LEFT SUSPENDED`, so the next scheduled run picks it up as a
   plain revive.

### Forcing a recycle by hand

Actions → `keep-alexaxmd-awake` → **Run workflow** → set `recycle_after_min` to `0`. Or:

```bash
gh workflow run keepalive.yml -f recycle_after_min=0   # actually: gh workflow run
```

### Not yet observed

The `*/5 * * * *` schedule had not produced a run by 20:56 (6 minutes past the 20:50 boundary), and
`GET /repos/.../actions/workflows/{id}/schedule` returns 404 for both workflows. GitHub delays
scheduled runs, most often by several minutes, and the `workflow_dispatch` path proves the script and
the secret work. Until a run with `event = schedule` appears in `gh run list`, the cron is *configured
but unproven* — check with:

```bash
gh run list --repo blacklorddev15/instabox-sentinel --limit 10
```

Until then the Cloudflare Worker remains the primary recycler and this is the backup.

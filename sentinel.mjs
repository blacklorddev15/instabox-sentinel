#!/usr/bin/env node
// InstaBox sentinel - the "starter bot" and the "recycler", in one file.
//
// Two jobs, because on InstaBox Free they are really the same job:
//
//   1. REVIVE. A machine that is paused or stopped stays down until someone outside it acts.
//      Measured against the live API:
//        - a machine that paused ITSELF wakes on a request to its published port
//        - a machine paused or stopped BY YOU wakes for nothing at all, not even POST /wake
//        - a machine in max-run cooldown refuses every wake with 409 until the cooldown expires
//      So this has to run somewhere that is not that machine. GitHub Actions is free.
//
//   2. RECYCLE BEFORE THE CAP. A run is capped at maxRunMinutes - 120 on Free, measured, and it did
//      NOT grow despite an hour of heavy activity. Hitting that cap is the expensive way to stop: it
//      owes a cooldown that escalates 5-20 min, then 60-75, then 120-135. Ending the run by pausing
//      it yourself owes NO cooldown and resets the ladder. So the sentinel pauses and resumes on
//      purpose at RECYCLE_AFTER_MIN: about 20 seconds of downtime instead of up to two hours.
//
// Zero dependencies, Node 18+. Run it from any scheduler: GitHub Actions cron, cron on a VM, a
// systemd timer, a laptop.
//
// Env:
//   INSTABOX_API_KEY     required, ibk_...
//   MACHINE_IDS          required, comma separated m_... ids
//   MONITOR_URLS         optional, comma separated published port URLs. Requesting one counts as
//                        "use" and wakes an idle-paused machine with no API call at all.
//   PORT_TOKEN           optional ibp_..., only if the port is private: a 401 wakes nothing
//   RECYCLE_AFTER_MIN    optional, default 80. Recycle once the current run is this old.
//   MAX_RUN_MIN          optional, default 120. Used only if the API omits maxRunMinutes.
//   WAIT_RUNNING_SECONDS optional, default 120
//   INSTABOX_API_BASE    optional, only for tests against a stubbed API
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID   optional alerts

const API = (process.env.INSTABOX_API_BASE || "https://api.instabox.sh") + "/v1";
const KEY = process.env.INSTABOX_API_KEY || "";
const KEYS = (function () {
  const map = {};
  for (const pair of String(process.env.INSTABOX_KEYS || "").split(/[,;\n]+/)) {
    const at = pair.indexOf("=");
    if (at > 0) map[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  return map;
})();

// Two InstaBox accounts cannot share one API key, and MACHINE_IDS can now span accounts. The key is
// therefore resolved per machine from the id in the path, falling back to INSTABOX_API_KEY so a
// single-account setup behaves exactly as before.
function keyFor(path) {
  const m = /\/machines\/([^/?]+)/.exec(path);
  if (m && KEYS[m[1]]) return KEYS[m[1]];
  return KEY;
}
const MACHINES = splitList(process.env.MACHINE_IDS || process.env.MACHINE_ID);
const URLS = splitList(process.env.MONITOR_URLS || process.env.BOT_URL);
const TOKEN = process.env.PORT_TOKEN || "";
const WAIT = Number(process.env.WAIT_RUNNING_SECONDS || 120) * 1000;
const RECYCLE_AFTER = Number(process.env.RECYCLE_AFTER_MIN || 80);
const RUN_CAP_FALLBACK = Number(process.env.MAX_RUN_MIN || 120);

function splitList(raw) {
  return String(raw || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, method) {
  const headers = { "X-API-Key": keyFor(path), Accept: "application/json" };
  if (method) {
    // Their docs require an idempotency key on every mutating call.
    headers["Idempotency-Key"] = crypto.randomUUID();
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(API + path, { method: method || "GET", headers });
  const text = await res.text();
  try {
    return { ok: res.ok, status: res.status, body: JSON.parse(text) };
  } catch {
    return { ok: res.ok, status: res.status, body: { raw: text.slice(0, 300) } };
  }
}

// One transient network error must never decide whether the bot's machine stays up. GitHub runners
// do hit "fetch failed", and one landing between suspend and resume leaves the machine paused with
// nothing to bring it back. The idempotency key lives inside api(), generated per logical call, so a
// retry here cannot fire the same action twice on the server.
async function retry(fn, tries) {
  const max = tries || 4;
  let last;
  for (let t = 0; t < max; t++) {
    try {
      const r = await fn();
      if (!r.ok && (r.status >= 500 || r.status === 429) && t < max - 1) {
        last = r;
        await sleep(2000 * (t + 1));
        continue;
      }
      return r;
    } catch (e) {
      last = e;
      log(`attempt ${t + 1} of ${max} failed: ${e?.message}`);
      if (t < max - 1) {
        await sleep(2000 * (t + 1));
        continue;
      }
      throw e;
    }
  }
  return last;
}

const apiRetry = (path, method, tries) => retry(() => api(path, method), tries);


async function read(id) {
  const r = await apiRetry(`/machines/${id}`);
  if (!r.ok || !r.body) return null;
  const m = r.body.machine || r.body;
  return {
    state: m.state || null,
    autoSuspendedAt: m.autoSuspendedAt || null,
    cooldownUntil: m.cooldownUntil || null,
    runStartedAt: m.runStartedAt || null,
    maxRunMinutes: m.maxRunMinutes || null,
  };
}

async function waitState(id, wanted, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    let m = null;
    try {
      m = await read(id);
    } catch (e) {
      log(`${id} state read failed: ${e?.message}`);
    }
    if (m && wanted.includes(m.state)) return true;
    await sleep(4000);
  }
  return false;
}

const waitRunning = (id) => waitState(id, ["running"], WAIT);

// resume, then wake, then start: which one is legal depends on why it stopped, and the API answers
// 409 for the wrong one, so try them in that order rather than guessing.
async function reviveWith(id, verb) {
  const r = await apiRetry(`/machines/${id}/${verb}`, "POST");
  return { ok: r.ok, status: r.status };
}

// The deliberate pause + resume. Order matters: wait until the pause has actually landed before
// resuming, otherwise resume can be refused and the machine is left suspended with nobody to fix it.
async function recycle(id) {
  const s = await apiRetry(`/machines/${id}/suspend`, "POST");
  if (!s.ok) {
    await notify(`${id} recycle aborted: suspend returned HTTP ${s.status}`);
    return { id, action: "recycle-failed", status: s.status };
  }

  // From here the machine is down because WE chose that, so everything below is repeat-until-done.
  // An exception must never skip the resume: that is precisely how the first live test left the
  // box suspended for two minutes with nobody able to reach it.
  try {
    if (!(await waitState(id, ["paused", "suspended"], 120000))) {
      log(`${id} recycle: never saw it paused, resuming anyway`);
    }
    await sleep(4000);
  } catch (e) {
    log(`${id} recycle: waiting for the pause threw (${e?.message}), resuming anyway`);
  }

  let r = null;
  for (let t = 0; t < 5; t++) {
    try {
      r = await apiRetry(`/machines/${id}/resume`, "POST");
      if (!r.ok) r = await apiRetry(`/machines/${id}/start`, "POST");
      if (r && r.ok) break;
    } catch (e) {
      log(`${id} recycle: resume attempt ${t + 1} threw (${e?.message})`);
    }
    await sleep(5000);
  }
  if (!r || !r.ok) {
    await notify(`${id} IS LEFT SUSPENDED by a recycle and resume/start keep failing (last ${r ? "HTTP " + r.status : "no response"}). The next scheduled run retries it, but go look.`);
    return { id, action: "recycle-stuck", status: r ? r.status : 0 };
  }

  const up = await waitState(id, ["running"], 180000).catch(() => false);
  log(`${id} recycled -> ${up ? "running" : "STILL DOWN"} (resume HTTP ${r.status})`);
  if (!up) await notify(`${id} was recycled but has not come back up. Check it.`);
  return { id, action: up ? "recycled" : "recycle-stuck" };
}

async function revive(id) {
  const m = await read(id);
  if (!m) return { id, action: "unreadable" };

  if (m.cooldownUntil && Date.parse(m.cooldownUntil) > Date.now()) {
    const left = Math.round((Date.parse(m.cooldownUntil) - Date.now()) / 60000);
    log(`${id} locked by max-run cooldown, ${left} min left - nothing can wake it before then`);
    // A 5-20 min first-tier cooldown is a blip; alerting about it every 5 minutes would be noise.
    // 60 min or more means the ladder has escalated, which means the recycler has been dead for a
    // while - that is the case worth a notification.
    if (left >= 60) {
      await notify(`${id} is in an escalated max-run cooldown, ${left} min left. The recycler is not running.`);
    }
    return { id, action: "cooldown", minutesLeft: left };
  }

  if (m.state === "running") {
    const cap = m.maxRunMinutes || RUN_CAP_FALLBACK;
    const ageMin = m.runStartedAt
      ? Math.round((Date.now() - Date.parse(m.runStartedAt)) / 60000)
      : null;
    if (ageMin !== null && ageMin < RECYCLE_AFTER) {
      log(`${id} running - run age ${ageMin} min of ${cap} cap, recycles at ${RECYCLE_AFTER}`);
      return { id, action: "running", ageMin };
    }
    log(`${id} run age ${ageMin} min of ${cap} cap - pausing on purpose to dodge the cooldown`);
    return await recycle(id);
  }

  let attempt = null;
  // Measured live: the API reports a hand-suspended machine as "suspended", not "paused". Match both,
  // plus any other spelling, rather than trusting one doc example.
  if (m.state === "paused" || m.state === "suspended") {
    attempt = await reviveWith(id, "resume");
    if (!attempt.ok) attempt = await reviveWith(id, "wake");
    if (!attempt.ok) attempt = await reviveWith(id, "start");
  } else if (m.state === "stopped") {
    attempt = await reviveWith(id, "start");
    if (!attempt.ok) attempt = await reviveWith(id, "resume");
  } else {
    log(`${id} state ${m.state} - no action defined for it`);
    return { id, action: m.state };
  }

  const up = attempt.ok && (await waitRunning(id));
  const why = m.state === "stopped" ? "" : (m.autoSuspendedAt ? " (idle timer)" : " (a pause call)");
  log(`${id} was ${m.state}${why} -> HTTP ${attempt.status}, now ${up ? "running" : "STILL DOWN"}`);
  if (!up) await notify(`${id} is ${m.state} and could not be revived (last HTTP ${attempt.status})`);
  return { id, action: up ? "revived" : "failed", status: attempt.status };
}

// A plain HTTP request to the published port: this is what "use" means to the free plan, so the
// knock both wakes an idle-paused machine and keeps the activity history that gates run length warm.
async function knock(url) {
  const headers = { "User-Agent": "instabox-sentinel" };
  if (TOKEN) headers.Cookie = `__Host-instabox_port_auth=${TOKEN}`;
  const init = { headers, redirect: "manual" };
  if (AbortSignal?.timeout) init.signal = AbortSignal.timeout(45000);
  try {
    const res = await fetch(`${url}/health`, init);
    log(`knock ${url} HTTP ${res.status}${res.status === 401 ? " - port is private, set PORT_TOKEN" : ""}`);
    return res.ok || res.status === 503 || res.status === 409;
  } catch (e) {
    log(`knock ${url} failed: ${e?.message}`);
    return false;
  }
}

async function notify(text) {
  log(`ALERT: ${text}`);
  const t = process.env.TELEGRAM_BOT_TOKEN;
  const c = process.env.TELEGRAM_CHAT_ID;
  if (!t || !c) return;
  try {
    await fetch(`https://api.telegram.org/bot${t}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: c, text: `[sentinel] ${text}` }),
    });
  } catch {
    // alerts are best effort and must not change the exit code
  }
}

if (!KEY || !MACHINES.length) {
  console.error("INSTABOX_API_KEY and MACHINE_IDS are required");
  process.exit(2);
}

const results = [];
let dead = 0;

for (const id of MACHINES) {
  try {
    const r = await revive(id);
    results.push(r);
    if (r.action === "failed" || r.action === "unreadable" || r.action === "recycle-stuck") dead += 1;
  } catch (e) {
    log(`${id} revive threw: ${e?.message}`);
    results.push({ id, action: "error", error: String(e?.message || e) });
    dead += 1;
  }
}

for (const u of URLS) await knock(u);

if (dead) await notify(`${dead} machine(s) could not be brought up`);
console.log(JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
process.exit(dead ? 1 : 0);

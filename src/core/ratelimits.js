'use strict';
const fs = require('node:fs');
const { rateLimitsFile, antigravityQuotaFile } = require('./paths');

/**
 * Reads the ONLY defensible source of a usage percentage: the rate-limit
 * numbers Claude Code hands to its status line, captured by
 * `bridge/claude-statusline.mjs`.
 *
 * Per ADR-001 Decision 1, a percentage is never derived from token
 * arithmetic — there is no published denominator, the quota-per-token rate is
 * time-of-day weighted, and local files cannot see usage from claude.ai or
 * other machines, so any local estimate is biased optimistic. When this file
 * is absent, stale or malformed the answer is "unknown", never a guess.
 */

/**
 * The status line only runs while Claude Code is rendering, so a capture goes
 * "stale" quickly whenever the user steps away.
 *
 * ADR-001 amendment 2: stale no longer means discarded. A capture past this
 * budget is still a true statement about its window until that window resets —
 * see `snapshot.js`, which decides that per window. This constant only marks
 * the boundary between "exact" and "as of".
 */
const MAX_AGE_MS = 30 * 60 * 1000;
/**
 * A reset instant is only credible within roughly one window's length of now,
 * bounded per window rather than by one flat figure. 30 days is nonsense for a
 * 5-hour window: it would accept a reset instant four weeks out, which then
 * keeps a dead percentage alive indefinitely because `now >= resetsAt` never
 * becomes true. The slack absorbs clock skew and the time-of-day weighting
 * Anthropic applies to the 5h window.
 */
const RESET_SKEW_MS = {
  fiveHour: 6 * 60 * 60 * 1000,           // 5h window + 1h slack
  sevenDay: 8 * 24 * 60 * 60 * 1000,      // 7d window + 1d slack
};

function percentage(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  if (v < 0 || v > 100) return null;
  return v;
}

function resetInstant(v, now, skewMs) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  // The payload carries epoch SECONDS.
  const ms = v * 1000;
  if (Math.abs(ms - now) > skewMs) return null;
  return ms;
}

function windowOf(raw, now, skewMs) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    usedPercentage: percentage(raw.usedPercentage),
    resetsAtMs: resetInstant(raw.resetsAt, now, skewMs),
  };
}

function emptyCapture(state) {
  return { state, capturedAt: null, capturedAtMs: null, ageMs: null, fiveHour: null, sevenDay: null };
}

/**
 * Opens a bridge capture file and applies the ONE aging rule this app has.
 *
 * Shared by both providers on purpose: two readers holding two copies of "when
 * is a capture too old" is how the second one silently drifts from the first.
 * The caller owns only the payload-specific part — which fields carry the
 * percentages — and never its own staleness rule.
 *
 * @returns {{state:'ok', raw:object, capturedAt:string, capturedAtMs:number, ageMs:number}
 *          |{state:'missing'|'invalid'}}
 */
function readCapture(file, now) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { state: (err && err.code) === 'ENOENT' ? 'missing' : 'invalid' };
  }

  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    return { state: 'invalid' };
  }
  if (!raw || typeof raw !== 'object') return { state: 'invalid' };

  const capturedMs = Date.parse(raw.capturedAt);
  if (!Number.isFinite(capturedMs)) return { state: 'invalid' };

  return {
    state: 'ok',
    raw,
    capturedAt: new Date(capturedMs).toISOString(),
    capturedAtMs: capturedMs,
    ageMs: now - capturedMs,
  };
}

/**
 * @returns {{state:'missing'|'invalid'|'absent'|'stale'|'fresh', capturedAt:string|null,
 *            capturedAtMs:number|null, ageMs:number|null,
 *            fiveHour:object|null, sevenDay:object|null}}
 *   - `missing`  no file at all: the bridge was never installed
 *   - `invalid`  file unreadable or not the expected shape
 *   - `absent`   bridge ran but the payload carried no `rate_limits`
 *   - `stale`    older than MAX_AGE_MS
 *   - `fresh`    usable
 */
function readClaudeRateLimits(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const maxAgeMs = options.maxAgeMs ?? MAX_AGE_MS;
  const cap = readCapture(options.file || rateLimitsFile(), now);
  if (cap.state !== 'ok') return emptyCapture(cap.state);

  const { raw, capturedAt, capturedAtMs, ageMs } = cap;
  if (raw.present !== true) {
    return { state: 'absent', capturedAt, capturedAtMs, ageMs, fiveHour: null, sevenDay: null };
  }

  const fiveHour = windowOf(raw.fiveHour, now, RESET_SKEW_MS.fiveHour);
  const sevenDay = windowOf(raw.sevenDay, now, RESET_SKEW_MS.sevenDay);

  // A capture from the future (clock skew) is as untrustworthy as an old one.
  const state = (ageMs > maxAgeMs || ageMs < -maxAgeMs) ? 'stale' : 'fresh';
  return { state, capturedAt, capturedAtMs, ageMs, fiveHour, sevenDay };
}

/**
 * Reconciles one window's fresh reading against the last VALID figure held for
 * it, and returns the window to use plus the figure to hold going forward.
 *
 * @param {object|null} win  the reading's window, `{ usedPercentage, resetsAtMs }`
 *                           or null when the capture carried no window at all
 * @param {object|null} held last valid `{ resetsAtMs, usedPercentage }`, or null
 * @param {number} now
 * @returns {{ win: object|null, held: object|null }}
 */
function retainWindow(win, held, now) {
  // A real figure: this reading IS the new last-valid statement for its window.
  // Held verbatim, `resetsAtMs` and all, so a later transient null can be tied
  // back to the exact window this number describes.
  if (win && typeof win.usedPercentage === 'number' && Number.isFinite(win.usedPercentage)) {
    return { win, held: { resetsAtMs: win.resetsAtMs, usedPercentage: win.usedPercentage } };
  }

  // No window at all in this reading (a missing / invalid / absent capture). We
  // learn nothing about the window from it, so we neither substitute nor drop:
  // the read guard below only ever resurfaces a held figure once a LATER reading
  // proves the window is the same and still current, so holding it here in the
  // face of a momentary blank capture can never surface anything stale.
  if (!win) return { win, held };

  // A window is present but carries no figure. Substitute the held one ONLY when
  // it belongs to THIS window (same reset instant) and that window is still
  // current. That is Claude Code omitting the percentage for a render while the
  // window it already reported on runs on unchanged.
  if (
    held
    && typeof held.usedPercentage === 'number'
    && Number.isFinite(win.resetsAtMs)
    && win.resetsAtMs === held.resetsAtMs
    && now < win.resetsAtMs
  ) {
    return { win: { usedPercentage: held.usedPercentage, resetsAtMs: win.resetsAtMs }, held };
  }

  // A DIFFERENT reset instant (a genuine renewal), a window whose instant has
  // passed (rolled over), an absent instant, or no held figure at all: the held
  // figure no longer describes the current window. Drop it so it can never
  // resurface, and let `awaiting-report` / `rolled-over` stand on their own.
  return { win, held: null };
}

/**
 * Retains the last VALID per-window figure across a transient null.
 *
 * Claude Code's statusline payload occasionally omits
 * `rate_limits.<window>.used_percentage` for a render — a reset-tail, or a gap
 * between reports — while still stating that window's `resets_at`. The bridge
 * copies the payload faithfully, so a FRESH capture can carry
 * `{ usedPercentage: null, resetsAtMs: <future> }` for a window that has NOT
 * reset. Untouched, `snapshot.js` reads that as `awaiting-report` ("yeni veri
 * bekleniyor") and discards a figure that is still true, until Claude Code next
 * restates a number — which can be a long while when the user is not coding.
 *
 * This holds, per window and IN MEMORY only, the last reading whose
 * `usedPercentage` was a real number. When a later reading has no figure but
 * names the SAME window and that window is still current, the held figure is
 * substituted back in: it remains a true, server-computed statement about a
 * live window, so `windowFrom` presents it exactly as it would have the reading
 * that produced it.
 *
 * It NEVER bridges a genuine renewal (a new `resets_at`) or a rollover
 * (`now >= resets_at`): those are the cases the caller's `awaiting-report` /
 * `rolled-over` words are for, and the held figure is dropped in both.
 *
 * The `held` map is the caller's, and it must live only for the process's
 * lifetime — a restart starts empty, so a figure from a previous run can never
 * be presented as current. This function is otherwise pure: it reads `rl` and
 * `held`, mutates neither, and returns fresh objects.
 *
 * @param {object} rl        result of `readClaudeRateLimits()`
 * @param {{fiveHour:object|null, sevenDay:object|null}|null} held
 * @param {number} now
 * @returns {{ rateLimits: object, retained: {fiveHour:object|null, sevenDay:object|null} }}
 */
function retainClaudeFigures(rl, held, now) {
  const prev = held || {};
  const five = retainWindow(rl.fiveHour, prev.fiveHour || null, now);
  const seven = retainWindow(rl.sevenDay, prev.sevenDay || null, now);
  return {
    rateLimits: { ...rl, fiveHour: five.win, sevenDay: seven.win },
    retained: { fiveHour: five.held, sevenDay: seven.held },
  };
}

/** Window lengths, for placing a desktop sample inside a bridge window. */
const WINDOW_MS = {
  fiveHour: 5 * 60 * 60 * 1000,
  sevenDay: 7 * 24 * 60 * 60 * 1000,
};

/**
 * Folds the Claude desktop app's newest plan-usage sample
 * (`claude-desktop.readDesktopPlanUsage`) into the bridge reading.
 *
 * Both are server-computed figures for the same account, but neither says
 * when its figure was computed. The bridge stamps the moment a status line
 * RENDERED, and Claude Code re-renders an idle session with the rate limits
 * of its last request: owner, 2026-09-29, the panel read 25% at 11:05 from
 * such a render while the desktop app had written 67% at 11:00 and claude.ai
 * read 70%. So "the newer stamp wins" is wrong. Within one window usage only
 * grows, so:
 *
 *   - a sample inside the window the bridge names: the HIGHER figure, with
 *     the bridge's reset instant;
 *   - a sample from before that window: the bridge's figure;
 *   - a sample after that window reset: the desktop's, with no known reset
 *     instant (`windowFrom` accepts that only while the reading is fresh, or
 *     for the weekly figure until `untilMs`, when its week has surely ended);
 *   - a bridge window with no reset instant: the newer stamp.
 *
 * A sample with `noFiveHour` says the plan has no five-hour limit. The result
 * then has `fiveHour: null` and `fiveHourNotInPlan: true`, and the snapshot
 * shows no five-hour window at all. Only a LATER capture naming a window that
 * was open when it was taken outranks that (the user changed plan back).
 *
 * @param {object} rl       result of `readClaudeRateLimits()`
 * @param {{atMs:number, fiveHour:number|null, sevenDay:number|null, noFiveHour?:true}|null} desktop
 * @param {number} now
 * @returns {object} the reading to use, same shape as `rl`
 */
function mergeDesktopReading(rl, desktop, now, maxAgeMs = MAX_AGE_MS) {
  if (!desktop || !Number.isFinite(desktop.atMs)) return rl;
  const bridge = rl.state === 'fresh' || rl.state === 'stale';
  const bridgeAtMs = bridge && Number.isFinite(rl.capturedAtMs) ? rl.capturedAtMs : null;

  const slot = (key) => {
    const b = bridge ? rl[key] : null;
    const pct = desktop[key];
    if (pct === null) return { win: b || null, desktop: false };
    const fromDesktop = (resetsAtMs) => {
      const win = { usedPercentage: pct, resetsAtMs };
      if (resetsAtMs === null && key === 'sevenDay' && Number.isFinite(desktop.sevenDayUntilMs)) {
        win.untilMs = desktop.sevenDayUntilMs;
        win.measuredAtMs = desktop.atMs;
      }
      return { win, desktop: true };
    };
    if (b && Number.isFinite(b.resetsAtMs)) {
      if (desktop.atMs < b.resetsAtMs - WINDOW_MS[key]) return { win: b, desktop: false };
      if (desktop.atMs >= b.resetsAtMs) return fromDesktop(null);
      const bPct = typeof b.usedPercentage === 'number' ? b.usedPercentage : null;
      return bPct === null || pct > bPct ? fromDesktop(b.resetsAtMs) : { win: b, desktop: false };
    }
    if (b && bridgeAtMs !== null && bridgeAtMs >= desktop.atMs) return { win: b, desktop: false };
    return fromDesktop(null);
  };

  const b5 = bridge ? rl.fiveHour : null;
  const bridgeNamesFive = !!b5 && bridgeAtMs !== null && bridgeAtMs >= desktop.atMs
    && typeof b5.usedPercentage === 'number'
    && Number.isFinite(b5.resetsAtMs) && b5.resetsAtMs > bridgeAtMs;
  const notInPlan = desktop.noFiveHour === true && !bridgeNamesFive;

  const five = notInPlan ? { win: null, desktop: true } : slot('fiveHour');
  const seven = slot('sevenDay');
  if (!five.desktop && !seven.desktop) return rl;
  // Both sources were seen; the reading is as current as the newer of them.
  const atMs = bridgeAtMs !== null ? Math.max(bridgeAtMs, desktop.atMs) : desktop.atMs;
  const ageMs = now - atMs;
  return {
    state: (ageMs > maxAgeMs || ageMs < -maxAgeMs) ? 'stale' : 'fresh',
    capturedAt: new Date(atMs).toISOString(),
    capturedAtMs: atMs,
    ageMs,
    fiveHour: five.win,
    sevenDay: seven.win,
    source: 'desktop',
    ...(notInPlan ? { fiveHourNotInPlan: true } : {}),
  };
}

/**
 * Marks a window full when Claude Code has recorded that the usage limit was
 * reached (`claude-limit-note.js`).
 *
 * The bridge stops at the last successful request's figure, so a full window
 * kept reading 99% (owner, 2026-10-05). The note is Claude Code's own
 * statement that the limit was hit, not an estimate from tokens, so ADR-001
 * holds: the 100 is the server's refusal, written down.
 *
 * The note does not say WHICH limit, so that is decided ONCE, the first time
 * the note meets a reading in which both windows have a known reset instant
 * and both contain the note's instant: the more consumed of the two is the one
 * that ran out. The decision names that window by its reset instant and is
 * kept by the caller. From then on the note marks that window only while it is
 * the current one, so a 5h refusal ends with its 5h window, and a weekly one
 * outlives any number of 5h renewals.
 *
 * Deciding later would be wrong: once the 5h window has renewed, only the
 * weekly one still contains the note, and a 5h refusal would read as "weekly
 * limit full" for days. A note that cannot be placed at first sight (a window
 * already renewed, a reset instant unknown) is decided as "no window" and
 * changes nothing; the reading is never guessed at.
 *
 * @param {object} rl       the reading, after `retainClaudeFigures`
 * @param {{atMs:number, note:string}|null} note  newest note across sessions
 * @param {number} now
 * @param {{key:string, slot:string|null, resetsAtMs:number|null}|null} decided
 *        the caller's decision from an earlier call, or null
 * @returns {{ rateLimits: object, decided: object|null }}
 */
function applyLimitNote(rl, note, now, decided) {
  if (!note || note.note !== 'wrap_up' || !Number.isFinite(note.atMs)) return { rateLimits: rl, decided: null };
  const key = `${note.atMs}:${note.note}`;
  let d = decided && decided.key === key ? decided : null;
  if (!d) {
    let slot = null;
    let best = -Infinity;
    let placeable = true;
    for (const k of ['fiveHour', 'sevenDay']) {
      const w = rl[k];
      const holds = w && Number.isFinite(w.resetsAtMs)
        && note.atMs >= w.resetsAtMs - WINDOW_MS[k] && note.atMs < w.resetsAtMs;
      if (!holds) { placeable = false; break; }
      const pct = typeof w.usedPercentage === 'number' ? w.usedPercentage : -1;
      if (pct > best) { best = pct; slot = k; }
    }
    d = placeable ? { key, slot, resetsAtMs: rl[slot].resetsAtMs } : { key, slot: null, resetsAtMs: null };
  }
  const w = d.slot ? rl[d.slot] : null;
  if (!w || w.resetsAtMs !== d.resetsAtMs || now >= d.resetsAtMs || w.usedPercentage === 100) {
    return { rateLimits: rl, decided: d };
  }
  return { rateLimits: { ...rl, [d.slot]: { ...w, usedPercentage: 100 } }, decided: d };
}

/* ------------------------------------------------------------ Antigravity */

/**
 * The `agy` CLI's statusline payload, captured by
 * `bridge/antigravity-statusline.mjs`.
 *
 * Same rule as Claude's, and for the same reason: the ONLY percentage this app
 * may show is one the server computed. Antigravity states it as
 * `quota[bucket].remaining_fraction`, a 0..1 REMAINING share
 * (https://antigravity.google/docs/cli/statusline/). This app displays USED.
 *
 *   THE CONVERSION HAPPENS HERE AND NOWHERE ELSE:
 *       usedPercentage = (1 - remaining_fraction) * 100
 *
 * The bridge writes `remainingFraction` verbatim, so the file on disk stays a
 * faithful copy of what the CLI said, and `snapshot.js` consumes only
 * `usedPercentage`. A second conversion site is exactly the failure this
 * arrangement prevents: a figure that reads 94 on one surface and 6 on another.
 *
 * Nothing here derives a percentage from tokens. When `remaining_fraction` is
 * absent or unparseable the answer is "unknown", never an estimate.
 */

/**
 * Which contract window slot a quota bucket may occupy, decided by the
 * bucket's own ID.
 *
 * The contract has two fixed slots and the renderer labels them: a five-hour
 * window and a weekly one. Antigravity instead names its buckets — the doc's
 * example is `"gemini-weekly"` — so a bucket may only take a slot whose LABEL
 * its name makes true. `gemini-weekly` in the weekly slot is a restatement of
 * what the CLI called it; anything else would be us renaming the user's quota.
 *
 * An earlier version classified by reset HORIZON (`reset_time - capturedAt`)
 * instead, and it was wrong: the horizon is time-until-reset, not window
 * length. A weekly bucket read thirty minutes before it rolls over has a
 * thirty-minute horizon and would have been labelled a five-hour window. The
 * test `a reset_time already in the past is never presented as current` found
 * exactly that.
 *
 * The five-hour slot went unmapped until the CLI was seen in the wild. The
 * documentation named only `*-weekly`, so a five-hour pattern would once have
 * been a guess at a name nobody had observed. A live agy session settles it: it
 * emits `3p-5h` and `gemini-5h` beside the weekly buckets, so `5h` in a bucket
 * name is now an OBSERVED label and takes the five-hour slot for exactly the
 * reason `week` takes the weekly one — the name makes the label true. `week` is
 * tested first so any name that somehow carried both words still reads weekly.
 *
 * An unmatched bucket is DROPPED and counted. A partial answer is honest; a
 * mislabelled one is not.
 */
const BUCKET_SLOTS = [
  { slot: 'sevenDay', test: /week/i, skewMs: RESET_SKEW_MS.sevenDay },
  { slot: 'fiveHour', test: /5-?h/i, skewMs: RESET_SKEW_MS.fiveHour },
];

/**
 * 0..1 remaining -> 0..100 used.
 *
 * Rejects anything outside the stated range rather than clamping it: a
 * fraction of 1.4 proves the producer is wrong, and clamping would turn that
 * proof into a confident number. Same rule as `percentage()` above.
 */
function usedFromRemaining(fraction) {
  if (typeof fraction !== 'number' || !Number.isFinite(fraction)) return null;
  if (fraction < 0 || fraction > 1) return null;
  // Rounded to 2dp: the source carries four decimals (0.01% resolution), and
  // the raw subtraction produces float noise like 6.219999999999999.
  return Math.round((1 - fraction) * 10000) / 100;
}

/**
 * The bucket's reset instant in ms: the absolute `resetTime` when it parses,
 * otherwise the CLI's own `resetInSeconds` measured from the capture. Null
 * when neither is stated, which makes the bucket unclassifiable.
 */
function bucketResetMs(bucket, capturedAtMs) {
  if (bucket && typeof bucket.resetTime === 'string') {
    const ms = Date.parse(bucket.resetTime);
    if (Number.isFinite(ms)) return ms;
  }
  if (bucket && typeof bucket.resetInSeconds === 'number' && Number.isFinite(bucket.resetInSeconds)) {
    return capturedAtMs + bucket.resetInSeconds * 1000;
  }
  return null;
}

/**
 * Ids are echoed into a log line, so they get the same treatment the bridge
 * gives them before printing. The capture file is a plaintext file in the
 * user's profile and anything may write one; the bridge is not the only
 * possible author.
 */
function safeId(id) {
  if (typeof id !== 'string') return null;
  // Same class as `CONTROL_CHARS` in the bridge and in the renderer's
  // sanitizer: control, zero-width and bidi-override characters.
  const clean = id.replace(
    /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g,
    '',
  );
  return clean.length > 0 && clean.length <= 64 ? clean : null;
}

/**
 * @returns the same shape as `readClaudeRateLimits`, so that
 *   `snapshot.windowFrom` governs rollover for both providers through one
 *   implementation, plus diagnostics: `bucketsSeen`, `bucketsMapped`,
 *   `unmappedIds` and a `reason` naming WHY an `absent` is absent.
 *
 *   `bucketsSeen - bucketsMapped` is a count of buckets this reader could not
 *   put in a slot, for ANY cause: a non-object entry, a fraction it does not
 *   understand or will not accept, or a name neither window label describes.
 *   It is not a per-cause breakdown; `unmappedIds` names the buckets so the
 *   cause can be found in the capture file itself.
 *
 *   - `missing`  no file: the bridge was never installed
 *   - `invalid`  file unreadable or not the expected shape
 *   - `absent`   the bridge ran, but nothing could be stated truthfully.
 *                `reason` says which:
 *                  'no-quota'     the payload carried no `quota` object
 *                  'unrecognised' buckets arrived, none of them usable
 *                  'truncated'    more buckets than the bridge's cap, so the
 *                                 most-consumed one may have been dropped
 *   - `stale`    older than MAX_AGE_MS
 *   - `fresh`    usable
 */
function readAntigravityQuota(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const maxAgeMs = options.maxAgeMs ?? MAX_AGE_MS;
  const cap = readCapture(options.file || antigravityQuotaFile(), now);
  if (cap.state !== 'ok') {
    return { ...emptyCapture(cap.state), bucketsSeen: 0, bucketsMapped: 0, unmappedIds: [], reason: null };
  }

  const { raw, capturedAt, capturedAtMs, ageMs } = cap;
  const quota = raw.present === true && raw.quota && typeof raw.quota === 'object' && !Array.isArray(raw.quota)
    ? raw.quota
    : null;
  if (!quota) {
    return {
      state: 'absent', capturedAt, capturedAtMs, ageMs,
      fiveHour: null, sevenDay: null, bucketsSeen: 0, bucketsMapped: 0, unmappedIds: [], reason: 'no-quota',
    };
  }

  const ids = Object.keys(quota).sort();

  // The bridge caps how many buckets it copies, and the cap drops
  // alphabetically last — which is arbitrary with respect to consumption. The
  // slot below keeps the MOST consumed bucket as the binding constraint, so a
  // set we know is incomplete cannot yield a trustworthy maximum: the dropped
  // bucket may have been the binding one, and reporting the roomiest survivor
  // would be an OPTIMISTIC error manufactured by a size guard. We refuse the
  // whole reading instead of presenting a maximum we were told is partial.
  if (raw.truncated === true) {
    return {
      state: 'absent', capturedAt, capturedAtMs, ageMs,
      fiveHour: null, sevenDay: null,
      bucketsSeen: ids.length, bucketsMapped: 0,
      unmappedIds: ids.map(safeId).filter((x) => x !== null).slice(0, 16),
      reason: 'truncated',
    };
  }

  const slots = { fiveHour: null, sevenDay: null };
  const unmapped = [];
  let mapped = 0;

  for (const id of ids) {
    const bucket = quota[id];
    if (!bucket || typeof bucket !== 'object') { unmapped.push(id); continue; }

    const used = usedFromRemaining(bucket.remainingFraction);
    // No server-computed fraction means no percentage. Not an estimate and not
    // a zero: the bucket simply contributes nothing.
    if (used === null) { unmapped.push(id); continue; }

    const target = BUCKET_SLOTS.find((b) => b.test.test(id));
    if (!target) { unmapped.push(id); continue; }

    mapped += 1;
    // The same credibility guard as Claude's `resetInstant`: an instant far
    // outside this window's own length would keep a dead percentage alive
    // forever, because `now >= resetsAt` never becomes true. A bucket with no
    // usable instant at all keeps its figure and gets `resetsAtMs: null` —
    // identical to Claude's `windowOf`, and `snapshot.windowFrom` already
    // knows that such a reading may not outlive its freshness budget.
    const resetMs = bucketResetMs(bucket, capturedAtMs);
    const resetsAtMs = resetMs !== null && Math.abs(resetMs - now) <= target.skewMs ? resetMs : null;
    const candidate = { usedPercentage: used, resetsAtMs };

    // Two buckets in one slot: keep the MORE consumed one. It is the binding
    // constraint on the user, and it errs pessimistic — the same direction the
    // rest of this file takes when it has to choose.
    const held = slots[target.slot];
    if (!held || candidate.usedPercentage > held.usedPercentage) slots[target.slot] = candidate;
  }

  // Bounded and sanitised because the caller logs them. Sorted already, so the
  // slice is deterministic and the same run produces the same line twice.
  const unmappedIds = unmapped.map(safeId).filter((x) => x !== null).slice(0, 16);

  if (mapped === 0) {
    return {
      state: 'absent', capturedAt, capturedAtMs, ageMs,
      fiveHour: null, sevenDay: null, bucketsSeen: ids.length, bucketsMapped: 0,
      unmappedIds,
      // The distinction the collector logs. `no-quota` is "the CLI had nothing
      // to say"; this is "the CLI said something and we could not read it",
      // which is the likeliest real-world failure of this provider — the
      // bucket id space is undocumented — and the only one a user report can
      // be acted on from.
      reason: ids.length > 0 ? 'unrecognised' : 'no-quota',
    };
  }

  const state = (ageMs > maxAgeMs || ageMs < -maxAgeMs) ? 'stale' : 'fresh';
  return {
    state, capturedAt, capturedAtMs, ageMs,
    fiveHour: slots.fiveHour, sevenDay: slots.sevenDay,
    bucketsSeen: ids.length, bucketsMapped: mapped,
    unmappedIds,
    reason: null,
  };
}

module.exports = {
  readClaudeRateLimits,
  retainClaudeFigures,
  mergeDesktopReading,
  applyLimitNote,
  readAntigravityQuota,
  usedFromRemaining,
  MAX_AGE_MS,
  RESET_SKEW_MS,
  BUCKET_SLOTS,
};

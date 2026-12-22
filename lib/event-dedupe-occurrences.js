"use strict";

const { DateTime } = require("luxon");
const { setTimeout: pause } = require("node:timers/promises");

const { compareDuplicateMatches, findLikelyEventDuplicates, hasPotentialDuplicateTitle } = require("./event-dedupe");

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_WINDOW_MS = 366 * DAY_MS;
// Padding includes overnight/multi-day sessions and whole local dates near
// UTC/DST boundaries. The public generator caps template durations at 14 days.
const WINDOW_PADDING_MS = 16 * DAY_MS;
const MAX_KNOWN_DURATION_MS = 14 * DAY_MS;
const PACIFIC_ZONE = "America/Los_Angeles";
const MAX_OCCURRENCES = 400;
const MAX_CANDIDATE_EXPANSIONS = 96;
const MAX_PAIR_CHECKS = 1200;
const MAX_TOTAL_PAIR_CHECKS = 50000;
const MAX_WEEKLY_DAYS = 6400;
const MAX_CUSTOM_ENTRIES = 24000;
const MAX_GENERATED = 16000;
const WEEKLY_BATCH_DAYS = 16;
const CUSTOM_BATCH_SIZE = 64;
const SLICE_MS = 4;
const YIELD_MS = 16;
const START_TOLERANCE_MS = 15 * 60 * 1000;
const SESSION_MATCH = { requireMatchingSession: true };

function recurrenceRule(event) {
  if (Number(event.hasRecurrence) !== 1) return null;
  try {
    const rule = typeof event.recurrenceRule === "string" ? JSON.parse(event.recurrenceRule) : event.recurrenceRule;
    return rule?.type ? rule : null;
  } catch {
    return null;
  }
}

function cannotReachWindow(event, from, to) {
  const start = Date.parse(event.startDateTime);
  if (Number.isFinite(start) && start > to) return true;
  const cutoff = String(event.recurrenceUntilDate || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(cutoff)) {
    const utc = Date.parse(cutoff + "T00:00:00Z");
    // Two UTC days safely contain the last local day in any offset.
    if (Number.isFinite(utc) && new Date(utc).toISOString().slice(0, 10) === cutoff &&
        utc + 2 * DAY_MS < from) return true;
  }

  return false;
}

function weeklyWindowStart(from) {
  // Step from the previous UTC noon instead of the submitted wall-clock
  // hour. Noon stays well inside a Pacific local date on both sides of DST.
  // The generator may also clamp this to a stored local start date.
  return Math.floor(from / DAY_MS) * DAY_MS - DAY_MS / 2;
}

// With all seven weekdays and interval one, a template already active
// before the scan's first local date has no remaining anchor dependency.
// Retain rule, cutoff, wall time and elapsed duration in the cache key.
function activeDailyTiming(row, rule, from) {
  if (String(rule.type).toLowerCase() !== "weekly" || Number(rule.interval || 1) !== 1 ||
      row.recurrenceStartDate || !Array.isArray(rule.byDay) ||
      !["SU", "MO", "TU", "WE", "TH", "FR", "SA"].every(day => rule.byDay.includes(day))) return null;
  const start = Date.parse(row.startDateTime);
  const duration = Date.parse(row.endDateTime) - start;
  const offsetIso = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2})[+-]\d{2}:\d{2}$/;
  const clock = offsetIso.exec(row.startDateTime)?.[1];
  if (!clock || !offsetIso.test(row.endDateTime) || !Number.isFinite(duration) || duration < 0 ||
      !(start <= weeklyWindowStart(from) - DAY_MS)) return null;
  return [clock, duration];
}

// A deliberately broad UTC envelope for modern Pacific daily schedules.
// Both offsets are considered on every date, including DST transition dates.
// Early-morning wall times fall back to canonical expansion.
function dailyCannotOverlap(timing, submittedRanges) {
  const [hour, minute, second] = timing[0].split(":").map(Number);
  if (hour < 4) return false;
  const clock = ((hour * 60 + minute) * 60 + second) * 1000;
  return submittedRanges.every(({ start, end }) => {
    if (start < Date.UTC(2000, 0, 1) || end >= Date.UTC(2100, 0, 1)) return false;
    const earliest = start - timing[1] - START_TOLERANCE_MS;
    const latest = end + START_TOLERANCE_MS;
    return [7, 8].every(hours => {
      const offsetClock = clock + hours * 3600000;
      const next = Math.ceil((earliest - offsetClock) / DAY_MS) * DAY_MS + offsetClock;
      return next > latest;
    });
  });
}

function retainOccurrences(rows, incoming, window) {
  for (const item of incoming) {
    const start = Date.parse(item.startDateTime);
    const end = Date.parse(item.endDateTime);
    if (start <= window.lastStart && (Number.isFinite(end) ? end : start) >= window.from) rows.push(item);
  }
}

async function expandWeekly(row, window, generate, budget, startGrid = false) {
  const rows = [];
  const first = weeklyWindowStart(window.from);
  for (let start = first; start <= window.lastStart && (startGrid || rows.length <= MAX_OCCURRENCES); start += WEEKLY_BATCH_DAYS * DAY_MS) {
    const next = start + WEEKLY_BATCH_DAYS * DAY_MS;
    const end = Math.min(next + DAY_MS - 1, window.to);
    const from = start === first ? first : start - DAY_MS;
    if (!budget.spend("weeklyDays", Math.ceil((end - from + 1) / DAY_MS), MAX_WEEKLY_DAYS)) break;
    if (budget.shouldYield()) await budget.yield();
    const batch = generate(row, from, end);
    if (!batch || !budget.spend("generated", batch.length, MAX_GENERATED)) break;
    retainOccurrences(rows, batch.filter(item => {
      const time = Date.parse(item.startDateTime);
      // Own each start in exactly one batch, including overnight sessions
      // emitted by the overlapping query before the following boundary.
      return (start === first || time >= start) && time < next;
    }), window);
  }
  return rows;
}

async function expandCustom(row, rule, window, generate, budget) {
  const hasItems = Array.isArray(rule.items) && rule.items.length > 0;
  let source = hasItems ? rule.items : row.recurrenceDates;
  if (typeof source === "string") {
    try { source = JSON.parse(source); } catch { return []; }
  }
  if (!Array.isArray(source) || !budget.spend("customEntries", source.length, MAX_CUSTOM_ENTRIES)) return [];

  // Order the stored inputs before generation so unsorted dates cannot use
  // up the occurrence limit ahead of earlier valid sessions.
  const inputs = [];
  for (let index = 0; index < source.length; index++) {
    if (index % CUSTOM_BATCH_SIZE === 0 && budget.shouldYield()) await budget.yield();
    const item = source[index];
    const value = String((hasItems ? item?.start : item) || "").trim();
    const start = Date.parse(value);
    if (!Number.isFinite(start)) continue;
    const end = hasItems ? Date.parse(item?.end) : NaN;
    // Skip intervals only when their stated offsets make their position
    // certain. The generator still handles inferred ends and date-only rules.
    if (hasItems && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) &&
        (start > window.lastStart ||
          (/(?:Z|[+-]\d{2}:\d{2})$/i.test(String(item.end || "").trim()) && end >= start && end < window.from))) continue;
    inputs.push({ item, start });
  }
  inputs.sort((a, b) => a.start - b.start);

  const rows = [];
  for (let index = 0; index < inputs.length && rows.length <= MAX_OCCURRENCES; index += CUSTOM_BATCH_SIZE) {
    if (budget.shouldYield()) await budget.yield();
    const batch = inputs.slice(index, index + CUSTOM_BATCH_SIZE).map(entry => entry.item);
    const sourceRow = hasItems
      ? { ...row, recurrenceRule: { ...rule, items: batch } }
      : { ...row, recurrenceDates: batch };
    const generated = generate(sourceRow, window.from, window.to);
    if (!generated || !budget.spend("generated", generated.length, MAX_GENERATED)) break;
    retainOccurrences(rows, generated, window);
  }
  return rows;
}

function hasScheduledSessions(event) {
  return !["cancelled", "postponed", "archived"].includes(String(event.lifecycleState || "").trim().toLowerCase());
}

function timeRanges(rows) {
  return rows.slice(0, MAX_OCCURRENCES).map(row => {
    const start = Date.parse(row.startDateTime);
    const end = Date.parse(row.endDateTime);
    return { row, start, end: Number.isFinite(end) ? Math.max(start, end) : start };
  }).filter(item => Number.isFinite(item.start)).sort((a, b) => a.start - b.start);
}

async function bestOccurrenceMatch(submitted, evidence, submittedRanges, candidateRanges, candidateRecurring, budget, exactScores, evidenceKey) {
  let best = null;
  let bestOccurrence;
  let bestIncoming;
  const finish = complete => {
    if (!best) return { best, comparisons, complete };
    const endDateTime = bestOccurrence.projected
      ? DateTime.fromMillis(bestOccurrence.end, { zone: PACIFIC_ZONE }).toISO({ suppressMilliseconds: true })
      : bestOccurrence.row.endDateTime;
    return {
      best: {
        ...best,
        ...bestOccurrence.row,
        endDateTime,
        occurrenceMatch: {
          candidateRecurring,
          submittedRecurring: Boolean(bestIncoming.row.occurrenceDate),
          existingOccurrenceDate: bestOccurrence.row.occurrenceDate || null,
          submittedOccurrenceDate: bestIncoming.row.occurrenceDate || null,
          submittedStartDateTime: bestIncoming.row.startDateTime,
        },
      },
      comparisons,
      complete,
    };
  };
  let first = 0;
  let comparisons = 0;
  let steps = 0;
  for (const incoming of submittedRanges) {
    while (first < candidateRanges.length && candidateRanges[first].end < incoming.start - START_TOLERANCE_MS) first++;
    for (let index = first; index < candidateRanges.length; index++) {
      if (++steps % 64 === 0 && budget.shouldYield()) await budget.yield();
      const existing = candidateRanges[index];
      if (existing.start > incoming.end + START_TOLERANCE_MS) break;
      if (existing.end < incoming.start - START_TOLERANCE_MS) continue;
      if (comparisons >= MAX_PAIR_CHECKS || budget.pairs >= MAX_TOTAL_PAIR_CHECKS) {
        budget.complete = false;
        return finish(false);
      }
      comparisons++;
      budget.pairs++;
      // For identical start instants the scorer does not consult duration,
      // and all timestamp-derived score inputs are constant. Reuse evidence,
      // but always attach this candidate's occurrence and actual end.
      const sameStart = exactScores && existing.projected && incoming.start === existing.start;
      let match;
      if (sameStart && exactScores.has(evidenceKey)) {
        match = exactScores.get(evidenceKey);
      } else {
        const occurrence = existing.projected && !sameStart
          ? { ...existing.row, endDateTime: new Date(existing.end).toISOString() }
          : existing.row;
        [match] = findLikelyEventDuplicates(
          { ...submitted, ...incoming.row },
          [{ ...evidence, ...occurrence }],
          SESSION_MATCH
        );
        if (sameStart) exactScores.set(evidenceKey, match || null);
      }
      if (match && (!best || match.score > best.score ||
          (match.score === best.score && existing.row.startDateTime.localeCompare(bestOccurrence.row.startDateTime) > 0))) {
        best = match;
        bestOccurrence = existing;
        bestIncoming = incoming;
      }
    }
  }
  return finish(true);
}

// A positive result identifies one actual pair. A miss covers only the scan
// window and limits here. It never establishes that entire series are disjoint.
async function findEventOccurrenceDuplicates(submitted, candidates, { generateOccurrences, normalizeRowTimes, timezone }) {
  const submittedRule = recurrenceRule(submitted);
  const submittedType = String(submittedRule?.type || "").toLowerCase();
  const template = submittedType ? normalizeRowTimes(submitted) : submitted;
  const start = Date.parse(template.startDateTime);
  if (!Number.isFinite(start) || !hasScheduledSessions(submitted)) return { matches: [], complete: true };

  const end = Math.max(start, Date.parse(template.endDateTime) || start);
  const horizon = start + MAX_WINDOW_MS;
  const scanEnd = submittedType ? horizon : Math.min(end, horizon);
  const from = start - WINDOW_PADDING_MS;
  const cache = new Map();
  const startGrids = new Map();
  const exactScores = new Map();
  const comparisonCache = new WeakMap();
  let deadline = performance.now() + SLICE_MS;
  const budget = {
    complete: true,
    pairs: 0,
    weeklyDays: 0,
    customEntries: 0,
    generated: 0,
    exhausted: new Set(),
    spend(resource, amount, limit) {
      if (this.exhausted.has(resource) || this[resource] + amount > limit) {
        this.exhausted.add(resource);
        this.complete = false;
        return false;
      }
      this[resource] += amount;
      return true;
    },
    shouldYield: () => performance.now() >= deadline,
    async yield() {
      // A timer gives I/O callbacks room to run when several saves are
      // simultaneously queuing additional recurrence work.
      await pause(YIELD_MS);
      deadline = performance.now() + SLICE_MS;
    },
  };

  async function expand(row, rule, to, submittedSchedule = false, timing = null) {
    const type = String(rule.type).toLowerCase();
    const dailyTiming = activeDailyTiming(row, rule, from);
    const key = JSON.stringify([
      timezone, from, to, submittedSchedule, dailyTiming || [row.startDateTime, row.endDateTime],
      row.recurrenceRule, row.recurrenceDates, row.recurrenceStartDate, row.recurrenceUntilDate,
    ]);
    let schedule = cache.get(key);
    if (!schedule) {
      const gridKey = timing && JSON.stringify([
        timezone, from, to, timing[0], row.recurrenceRule, row.recurrenceStartDate, row.recurrenceUntilDate,
      ]);
      if (!submittedSchedule && type !== "custom" && !startGrids.has(gridKey) &&
          candidateExpansions >= MAX_CANDIDATE_EXPANSIONS) {
        budget.complete = false;
        return [];
      }
      let expanded = false;
      const generate = (...args) => {
        if (!expanded && !submittedSchedule) {
          if (candidateExpansions >= MAX_CANDIDATE_EXPANSIONS) {
            budget.complete = false;
            return null;
          }
          candidateExpansions++;
          expanded = true;
        }
        return generateOccurrences(...args);
      };
      const window = { from, to, lastStart: submittedSchedule ? scanEnd : to };
      if (gridKey) {
        let grid = startGrids.get(gridKey);
        if (!grid) {
          // The canonical engine uses the end to decide whether the start
          // overlaps the lower window edge. Its longest supported duration
          // makes this a superset for every eligible candidate duration.
          const longEnd = DateTime.fromMillis(Date.parse(row.startDateTime) + MAX_KNOWN_DURATION_MS, { zone: timezone })
            .toISO({ suppressMilliseconds: true });
          const starts = await expandWeekly({ ...row, endDateTime: longEnd }, window, generate, budget, true);
          grid = starts.map(({ endDateTime, ...occurrence }) => ({
            row: occurrence, start: Date.parse(occurrence.startDateTime),
          }));
          startGrids.set(gridKey, grid);
        }
        const duration = timing[1];
        const ranges = [];
        for (const occurrence of grid) {
          const end = occurrence.start + duration;
          if (end >= from) ranges.push({ row: occurrence.row, start: occurrence.start, end, projected: true });
        }
        schedule = { ranges: ranges.slice(0, MAX_OCCURRENCES), truncated: ranges.length > MAX_OCCURRENCES };
      } else {
        let rows = [];
        if (type === "weekly") {
          rows = await expandWeekly(row, window, generate, budget);
        } else if (type === "custom") {
          rows = await expandCustom(row, rule, window, generate, budget);
        } else {
          const generated = generate(row, from, to);
          if (generated && budget.spend("generated", generated.length, MAX_GENERATED)) retainOccurrences(rows, generated, window);
        }
        schedule = { ranges: timeRanges(rows), truncated: rows.length > MAX_OCCURRENCES };
      }
      cache.set(key, schedule);
    }
    if (schedule.truncated) budget.complete = false;
    return schedule.ranges;
  }

  let submittedRanges;
  let candidateExpansions = 0;
  const matches = [];
  for (const candidate of candidates) {
    if (budget.shouldYield()) await budget.yield();
    if (!hasPotentialDuplicateTitle(submitted.title, candidate.title)) continue;
    const candidateRule = recurrenceRule(candidate);
    const candidateType = String(candidateRule?.type || "").toLowerCase();
    if (!submittedType && !candidateType) {
      matches.push(...findLikelyEventDuplicates(submitted, [candidate], SESSION_MATCH));
      continue;
    }
    if (!hasScheduledSessions(candidate)) continue;
    if (budget.pairs >= MAX_TOTAL_PAIR_CHECKS) {
      budget.complete = false;
      continue;
    }
    const candidateTemplate = candidateType ? normalizeRowTimes(candidate) : candidate;
    const candidateWindowEnd = scanEnd + WINDOW_PADDING_MS;
    if (candidateType && cannotReachWindow(candidateTemplate, from, candidateWindowEnd)) continue;

    submittedRanges ??= submittedType
      ? await expand(template, submittedRule, scanEnd + DAY_MS, true)
      : timeRanges([submitted]);
    if (!submittedRanges.length) continue;

    const modernPacificWindow = timezone === PACIFIC_ZONE && from >= Date.UTC(2000, 0, 1) &&
      candidateWindowEnd < Date.UTC(2100, 0, 1);
    const dailyTiming = candidateType && modernPacificWindow
      ? activeDailyTiming(candidateTemplate, candidateRule, from) : null;
    const timing = dailyTiming && dailyTiming[1] <= MAX_KNOWN_DURATION_MS ? dailyTiming : null;
    if (timing && dailyCannotOverlap(timing, submittedRanges)) continue;

    if (budget.shouldYield()) await budget.yield();
    const candidateRanges = candidateType
      ? await expand(candidateTemplate, candidateRule, candidateWindowEnd, false, timing)
      : timeRanges([candidate]);
    // Equivalent ranges with identical scoring inputs yield the same best
    // pair. Reattach record data after comparison, so this never shares
    // identity, review links or permission decisions between records.
    const evidence = {
      title: candidate.title, location: candidate.location, organizer: candidate.organizer,
      ticketUrl: candidate.ticketUrl, eventLink: candidate.eventLink, sourceUrl: candidate.sourceUrl,
    };
    const key = JSON.stringify(evidence);
    let scores = comparisonCache.get(candidateRanges);
    let result = scores?.get(key);
    if (result && budget.pairs + result.comparisons <= MAX_TOTAL_PAIR_CHECKS) {
      // Keep the same logical pair limit even when the score is reused.
      budget.pairs += result.comparisons;
    } else {
      result = await bestOccurrenceMatch(
        submitted, evidence, submittedRanges, candidateRanges, Boolean(candidateType), budget, exactScores, key,
      );
      if (candidateType && result.complete) {
        if (!scores) comparisonCache.set(candidateRanges, scores = new Map());
        scores.set(key, result);
      }
    }
    if (result.best) matches.push({ ...candidate, ...result.best });
  }
  return { matches: matches.sort(compareDuplicateMatches), complete: budget.complete };
}

module.exports = { findEventOccurrenceDuplicates };

import { UsageError } from './errors.js';
import { templateKey } from './normalize.js';

/**
 * Meta lets a WABA create at most 100 templates per hour.
 */
export const META_CREATES_PER_HOUR = 100;

/**
 * Share (percent) of Meta's limits `deploy` uses by default: of the template creates per hour and of
 * the API allowance in `X-Business-Use-Case-Usage`. 80 stays 20 % below Meta's limits.
 */
export const DEFAULT_LIMIT_PERCENT = 80;

/**
 * Graph error code when Meta throttles the app for a WABA (business use case rate limit).
 */
export const THROTTLED_CODE = 80_008;

/**
 * Wait after error 80008 when Meta gives no estimate: its rate-limit window is one hour.
 */
export const DEFAULT_THROTTLE_MINUTES = 60;

/**
 * Reports warn about Meta's API usage from this percentage on (or from the limit, when lower).
 */
export const USAGE_WARN_PERCENT = 50;

const HOUR = 3_600_000;

// Writes sent in one go free their slots one right after the other: slots less than a minute apart
// (the schedule shows minutes) are one batch, sent when the last of them is free.
const SAME_BATCH_GAP = 60_000;

/**
 * Template creates per WABA and hour for a limit percentage: `floor(100 × percent / 100)`.
 *
 * @param {number} limitPercent - 1 to 100.
 * @returns {number}
 */
export function writesPerHour(limitPercent) {
    return Math.floor((META_CREATES_PER_HOUR * validateLimitPercent(limitPercent)) / 100);
}

/**
 * Why writing to a WABA must stop, from the highest usage Meta reported, or `undefined`: any
 * percentage at or above the limit, or a time to regain access.
 *
 * @param {import('./graph.js').UsageInfo|undefined} usage
 * @param {number} [limitPercent]
 * @returns {string|undefined}
 */
export function usageStopReason(usage, limitPercent = DEFAULT_LIMIT_PERCENT) {
    if (!usage) {
        return;
    }
    if (usage.regainAccessMinutes > 0) {
        return `Meta throttles this WABA for about ${usage.regainAccessMinutes} min (X-Business-Use-Case-Usage)`;
    }
    const peak = Math.max(usage.callCount, usage.totalCputime, usage.totalTime);
    return peak >= limitPercent
        ? `Meta reports ${peak} % of the hourly API allowance used (stop at ${limitPercent} %)`
        : undefined;
}

/**
 * @typedef {object} RecentWrite
 * @property {string} wabaId - WABA the template was created or edited in.
 * @property {string} name
 * @property {string} language
 * @property {'create'|'update'} [action] - Default `create`. Only creates count against Meta's
 * hourly limit; a logged `update` tells the budget that a recent `last_updated_time` was an edit.
 * @property {string|number|Date} at - When it was sent: ISO text, `Date`, or Unix time in seconds
 * or milliseconds.
 */

/**
 * @typedef {object} WriteBudget
 * @property {number} limit - Creates allowed per hour.
 * @property {number} usedLastHour - Creates counted in the last hour.
 * @property {number} left - What may still be sent now (never below 0).
 * @property {number[]} times - Time (ms) of every counted write, oldest first.
 */

/**
 * Time in milliseconds from Meta's `last_updated_time` (`2026-11-27T12:55:37+0000` or Unix seconds)
 * or a logged write time.
 *
 * @param {unknown} value
 * @returns {number} `NaN` when it is not a time.
 */
export function parseTime(value) {
    if (value instanceof Date) {
        return value.getTime();
    }
    if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) {
        const number = Number(value);
        // Unix seconds until the year 33658; anything larger is milliseconds.
        return number < 1e12 ? number * 1000 : number;
    }
    return typeof value === 'string' ? Date.parse(value) : NaN;
}

/**
 * Checks the `recentWrites` option of `deploy`.
 *
 * @param {unknown} recentWrites
 * @returns {RecentWrite[]}
 */
export function validateRecentWrites(recentWrites) {
    if (!Array.isArray(recentWrites)) {
        throw new UsageError('recentWrites must be a list of {wabaId, name, language, at}.');
    }
    for (const [index, write] of recentWrites.entries()) {
        const isValid =
            typeof write?.wabaId === 'string' &&
            typeof write.name === 'string' &&
            typeof write.language === 'string' &&
            Number.isFinite(parseTime(write.at)) &&
            [undefined, 'create', 'update'].includes(write.action);
        if (!isValid) {
            throw new UsageError(
                `recentWrites[${index}] needs wabaId, name, language, a valid time "at" and action "create" or "update" (optional).`,
            );
        }
    }
    return recentWrites;
}

/**
 * Checks the `limitPercent` option of `deploy`.
 *
 * @param {unknown} value
 * @returns {number}
 */
export function validateLimitPercent(value) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
        throw new UsageError('The limit must be a whole percentage from 1 to 100.');
    }
    return value;
}

/**
 * How many creates a target WABA had in the last hour, and how many are left. Meta's list cannot tell
 * a create from an edit, so every live template whose `last_updated_time` is within the hour counts,
 * unless the caller logged an update of it in that hour (and no create). Logged creates within the
 * hour whose name + language is not in the list count too (e.g. created and deleted again).
 *
 * @param {object} input
 * @param {number} input.limit
 * @param {object[]} input.live - Live templates of the target (with `last_updated_time`).
 * @param {RecentWrite[]} [input.recentWrites] - Logged writes of this target WABA.
 * @param {number} input.now - Milliseconds.
 * @returns {WriteBudget}
 */
export function writeBudget({ limit, live, recentWrites = [], now }) {
    const isRecent = (time) => Number.isFinite(time) && time > now - HOUR && time <= now;
    const server = live
        .map((template) => ({
            key: templateKey(template),
            time: parseTime(template.last_updated_time),
        }))
        .filter(({ time }) => isRecent(time));
    const writes = recentWrites
        .map((write) => ({
            key: templateKey(write),
            time: parseTime(write.at),
            isCreate: write.action !== 'update',
        }))
        .filter(({ time }) => isRecent(time));
    const createdKeys = new Set(writes.filter(({ isCreate }) => isCreate).map(({ key }) => key));
    const editedKeys = new Set(
        writes
            .filter(({ key, isCreate }) => !isCreate && !createdKeys.has(key))
            .map(({ key }) => key),
    );
    const counted = server.filter(({ key }) => !editedKeys.has(key));
    const serverKeys = new Set(server.map(({ key }) => key));
    const logged = writes.filter(({ key, isCreate }) => isCreate && !serverKeys.has(key));
    const times = [...counted, ...logged].map(({ time }) => time).toSorted((a, b) => a - b);
    return {
        limit,
        usedLastHour: times.length,
        left: Math.max(0, limit - times.length),
        times,
    };
}

/**
 * When the next batch can go: the last of the first slots that free up less than a minute apart, or
 * the one that frees enough.
 *
 * @param {[number, number][]} window - Counted writes as [time, count], oldest first, not empty.
 * @param {number} needed - Slots that must free up for everything still to send.
 * @returns {number} Milliseconds.
 */
function nextBatchTime(window, needed) {
    let [last, freed] = window[0];
    for (const [at, count] of window.slice(1)) {
        if (freed >= needed || at - last >= SAME_BATCH_GAP) {
            break;
        }
        freed += count;
        last = at;
    }
    return last + HOUR;
}

/**
 * Batch schedule for `wanted` creates under an hourly limit: send what fits now, then each
 * time counted writes are one hour old, send as many as that frees. Slots that free up less than a
 * minute apart are one batch, sent when the last one it needs is free. Pure; feed it a deploy
 * report's `budget.limit` and `budget.countedAt`.
 *
 * @param {object} input
 * @param {number} input.wanted - Writes still to send (whole number, 0 or more).
 * @param {number} input.limit - Writes per hour (whole number, 1 or more).
 * @param {(string|number|Date)[]} [input.countedAt] - Writes already counted in the last hour.
 * @param {number|string|Date} [input.now] - Default: now.
 * @returns {{at: string, count: number}[]} ISO time and number of writes per batch, earliest first.
 */
export function planBatches({ wanted, limit, countedAt = [], now = Date.now() }) {
    if (!Number.isSafeInteger(wanted) || wanted < 0) {
        throw new UsageError('planBatches: wanted must be a whole number of 0 or more.');
    }
    if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new UsageError('planBatches: limit must be a whole number of 1 or more.');
    }
    let time = parseTime(now);
    if (!Number.isFinite(time)) {
        throw new UsageError('planBatches: now is not a valid time.');
    }
    // Counted writes as [time, count], oldest first.
    let window = countedAt
        .map((value) => parseTime(value))
        .filter((value) => Number.isFinite(value) && value > time - HOUR)
        .toSorted((a, b) => a - b)
        .map((value) => [value, 1]);
    const batches = [];
    let remaining = wanted;
    while (remaining > 0) {
        window = window.filter(([at]) => at + HOUR > time);
        const used = window.reduce((sum, [, count]) => sum + count, 0);
        const count = Math.min(limit - used, remaining);
        if (count > 0) {
            batches.push({ at: new Date(time).toISOString(), count });
            window.push([time, count]);
            remaining -= count;
        }
        // never empty here: either this batch is in it or the limit is used up
        const free = limit - used - Math.max(0, count);
        time = nextBatchTime(window, remaining - free);
    }
    return batches;
}

/**
 * Time of the batch that sends write number `index` (0-based) of a `planBatches` schedule; the last
 * batch's time when the index is beyond the schedule.
 *
 * @param {{at: string, count: number}[]} schedule
 * @param {number} index
 * @returns {string|undefined} ISO time, or `undefined` for an empty schedule.
 */
export function batchTime(schedule, index) {
    let end = 0;
    for (const batch of schedule) {
        end += batch.count;
        if (index < end) {
            return batch.at;
        }
    }
    return schedule.at(-1)?.at;
}

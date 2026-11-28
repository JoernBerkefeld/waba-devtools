import { DEFAULT_LIMIT_PERCENT, USAGE_WARN_PERCENT } from './budget.js';

/**
 * Human-readable report lines. `--json` prints the report object instead.
 *
 * @param {object} report - Result of a command.
 * @returns {string[]}
 */
export function formatReport(report) {
    switch (report.command) {
        case 'retrieve': {
            return [
                `Retrieved ${report.files.length} template(s) from ${report.stage} (WABA ${report.wabaId}):`,
                ...report.files.map((file) => `  ${file.result.padEnd(9)} ${file.path}`),
            ];
        }
        case 'import': {
            return [
                `Imported ${report.files.length} row(s) from ${report.csv}:`,
                ...cleanupLines(report.csvCleanup),
                ...report.files.map((file) => `  ${file.result.padEnd(9)} ${file.path}`),
                ...rowErrorLines(report.rowErrors, report.rowWarnings),
            ];
        }
        case 'deploy': {
            return deployLines(report);
        }
        case 'list': {
            return report.wabas.flatMap((waba) => [
                `${waba.stage} — WABA ${waba.wabaId}:`,
                ...usageLines(waba.usage),
                ...(waba.error
                    ? [`  FAILED  ${waba.error}`]
                    : [
                          ...waba.templates.map(
                              (template) =>
                                  `  ${template.name} (${template.language}) ${template.category} [${template.status}]`,
                          ),
                          `  = ${waba.templates.length} template(s)`,
                      ]),
            ]);
        }
        case 'discover': {
            const { tokenInfo } = report;
            const tokenLines = tokenInfo
                ? [
                      `  Token: ${tokenInfo.type ?? 'unknown type'}, ${
                          tokenInfo.expiresAt ? `expires ${tokenInfo.expiresAt}` : 'never expires'
                      }`,
                      ...(tokenInfo.type === 'USER'
                          ? [
                                '  Warning: a user token stops working within hours. Use a system-user ' +
                                    'token (README: Access tokens).',
                            ]
                          : []),
                  ]
                : [];
            return [
                ...tokenLines,
                ...report.wabas.map((waba) =>
                    waba.error
                        ? `  FAILED  WABA ${waba.wabaId}: ${waba.error}`
                        : `  WABA ${waba.wabaId}  ${waba.name ?? ''}  ${waba.phoneNumbers
                              .map((phone) => `${phone.displayPhoneNumber} (${phone.verifiedName})`)
                              .join(', ')}`,
                ),
            ];
        }
        case 'backup': {
            return report.sets.map((set) =>
                set.error
                    ? `  FAILED  ${set.stage}  WABA ${set.wabaId}: ${set.error}`
                    : `  OK      ${set.stage}  WABA ${set.wabaId} → ${set.backup} (${set.templateCount} templates)`,
            );
        }
        case 'compare': {
            return compareLines(report);
        }
        case 'check': {
            return report.entries.flatMap((entry) =>
                entry.ok
                    ? [
                          `  OK      ${entry.stage}  WABA ${entry.wabaId} (${entry.wabaName ?? 'no name'})`,
                          ...(entry.warnings ?? []).map(
                              (warning) => `  WARN    ${warning.message}`,
                          ),
                      ]
                    : `  FAILED  ${entry.stage}  WABA ${entry.wabaId}: ${entry.error}`,
            );
        }
        default: {
            return [JSON.stringify(report)];
        }
    }
}

/**
 * @param {{wabaId: string, stage?: string, createdAt: string, phase?: string}} info
 * @returns {string}
 */
function setLine(info) {
    if (info.phase === 'live') {
        return `WABA ${info.wabaId} (${info.stage ?? '-'}) right now`;
    }
    const phase = info.phase ? ` ${info.phase}` : '';
    return `WABA ${info.wabaId} (${info.stage ?? '-'}) backup ${info.createdAt}${phase}`;
}

/**
 * @param {{name: string, language: string}} template
 * @returns {string}
 */
function itemLine(template) {
    return `  ${template.name} (${template.language})`;
}

/**
 * Compare report: the two sets, then added / removed / changed with field details.
 *
 * @param {object} report
 * @returns {string[]}
 */
function compareLines(report) {
    const lines = [`Before: ${setLine(report.before)}`, `After:  ${setLine(report.after)}`];
    if (!report.sameWaba) {
        lines.push('Note: before and after are different WABAs.');
    }
    lines.push(
        `Added (${report.added.length}):`,
        ...report.added.map((template) => itemLine(template)),
        `Removed (${report.removed.length}):`,
        ...report.removed.map((template) => itemLine(template)),
        `Changed (${report.changed.length}):`,
    );
    for (const template of report.changed) {
        lines.push(itemLine(template));
        for (const change of template.changes) {
            lines.push(
                `    ${change.field}:`,
                `      before: ${change.before ?? '—'}`,
                `      after:  ${change.after ?? '—'}`,
            );
        }
    }
    lines.push(`Unchanged: ${report.unchanged}`);
    return lines;
}

/**
 * One line about the CSV cleanup, when anything was cleaned up.
 *
 * @param {import('./csv.js').CsvCleanup} [cleanup]
 * @returns {string[]}
 */
function cleanupLines(cleanup) {
    if (
        !cleanup ||
        cleanup.removedColumns + cleanup.removedRecords + cleanup.skippedRecords === 0
    ) {
        return [];
    }
    const rows = cleanup.removedRecords + cleanup.skippedRecords;
    return [
        `  CSV cleanup: removed ${cleanup.removedColumns} empty column(s) on the right and ${rows} empty row(s).`,
    ];
}

/**
 * @param {{row: number, message: string}[]} [rowErrors] - Rows left out.
 * @param {{row: number, message: string}[]} [rowWarnings] - Rows read, something ignored.
 * @param {boolean} [isStopped] - deploy --stop-on-error stopped because of them.
 * @returns {string[]}
 */
function rowErrorLines(rowErrors = [], rowWarnings = [], isStopped = false) {
    return [
        ...(rowErrors.length > 0
            ? [
                  `CSV rows with errors, ${isStopped ? 'so nothing is sent' : 'left out'} (${rowErrors.length}):`,
                  ...rowErrors.map((error) => `  row ${error.row}: ${error.message}`),
              ]
            : []),
        ...(rowWarnings.length > 0
            ? [
                  `CSV rows with warnings (${rowWarnings.length}):`,
                  ...rowWarnings.map((warning) => `  row ${warning.row}: ${warning.message}`),
              ]
            : []),
    ];
}

/**
 * @param {object} report - Deploy report.
 * @returns {string[]}
 */
function deployLines(report) {
    const lines = [];
    const from =
        report.source.type === 'waba'
            ? `${report.source.stage} (WABA ${report.source.wabaId})`
            : (report.source.csv ?? report.source.dir);
    lines.push(
        `${report.dryRun ? 'Dry run — nothing is sent. ' : ''}Source: ${from}`,
        ...cleanupLines(report.source.cleanup),
    );
    for (const target of report.targets) {
        lines.push(`${target.stage} — WABA ${target.wabaId}:`);
        if (target.error) {
            lines.push(`  FAILED  ${target.error}`);
            continue;
        }
        for (const [label, value] of [
            ['backup before', target.backup],
            ['backup after', target.backupAfter],
            ['WARNING', target.backupAfterError],
        ]) {
            if (value) {
                lines.push(`  ${label}: ${value}`);
            }
        }
        lines.push(...usageLines(target.usage, target.budget?.limitPercent));
        if (target.budget) {
            const { limitPercent, limit, usedLastHour, left, schedule = [] } = target.budget;
            lines.push(
                `  hourly budget (${limitPercent} %): ${usedLastHour} of ${limit} creates in the last hour, ${left} left`,
            );
            if (schedule.length > 1) {
                lines.push(`  schedule: ${scheduleText(schedule)}`);
            }
        }
        if (target.throttled) {
            lines.push(
                `  STOPPED  Meta throttles this WABA; the rest is deferred until ${target.throttled.retryAfter}`,
            );
        }
        for (const action of target.actions) {
            const status = action.status ? ` [${action.status}]` : '';
            const after = action.statusAfter ? ` → ${action.statusAfter}` : '';
            const retry = action.retryAfter ? ` until ${action.retryAfter}` : '';
            const result = action.result ? ` ${action.result}${after}${retry}` : '';
            const detail =
                action.error ??
                (action.deferredReason === 'budget' ? 'hourly create limit used up' : action.note);
            lines.push(
                `  ${action.action.padEnd(9)} ${action.name} (${action.language})${status}${result}` +
                    (detail ? ` — ${detail}` : ''),
            );
        }
        const counts = {};
        for (const action of target.actions) {
            counts[action.action] = (counts[action.action] ?? 0) + 1;
        }
        const summary = Object.entries(counts)
            .map(([action, count]) => `${count} ${action}`)
            .join(', ');
        lines.push(`  = ${summary || 'nothing to do'}`);
    }
    lines.push(...rowErrorLines(report.rowErrors, report.rowWarnings, report.stoppedByRowErrors));
    const retry = nextRetry(report);
    if (retry) {
        lines.push(
            `Deferred templates: run the same command again after ${clockTime(retry)} (${retry}) — ` +
                'only what is still missing or different is sent.',
        );
    }
    return lines;
}

/**
 * Earliest time a deferred template of a deploy report can be sent, or `undefined`.
 *
 * @param {object} report - Deploy report.
 * @returns {string|undefined} ISO time.
 */
export function nextRetry(report) {
    const times = (report.targets ?? [])
        .flatMap((target) => target.actions ?? [])
        .filter((action) => action.result === 'deferred' && action.retryAfter)
        .map((action) => action.retryAfter)
        .toSorted((a, b) => Date.parse(a) - Date.parse(b));
    return times[0];
}

/**
 * Local `HH:MM` of an ISO time.
 *
 * @param {string} iso
 * @returns {string}
 */
function clockTime(iso) {
    const date = new Date(iso);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * E.g. `3 batches: 100 now, 100 at 15:05, 50 at 16:05` (the first batch is "now").
 *
 * @param {{at: string, count: number}[]} schedule
 * @returns {string}
 */
function scheduleText(schedule) {
    const parts = schedule.map(
        (batch, index) => `${batch.count} ${index === 0 ? 'now' : `at ${clockTime(batch.at)}`}`,
    );
    return `${schedule.length} batches: ${parts.join(', ')}`;
}

/**
 * Meta's API usage for a WABA, with a warning from `USAGE_WARN_PERCENT` (or the limit, when lower) on.
 *
 * @param {import('./graph.js').UsageInfo} [usage]
 * @param {number} [limitPercent] - Where `deploy` stops writing.
 * @returns {string[]}
 */
function usageLines(usage, limitPercent = DEFAULT_LIMIT_PERCENT) {
    if (!usage) {
        return [];
    }
    const peak = Math.max(usage.callCount, usage.totalCputime, usage.totalTime);
    const text =
        `Meta API usage this hour: calls ${usage.callCount} %, CPU ${usage.totalCputime} %, ` +
        `time ${usage.totalTime} %` +
        (usage.regainAccessMinutes > 0 ? `, throttled for ${usage.regainAccessMinutes} min` : '');
    const isHigh =
        peak >= Math.min(USAGE_WARN_PERCENT, limitPercent) || usage.regainAccessMinutes > 0;
    return [
        `  ${isHigh ? 'WARNING  ' : ''}${text}${isHigh ? ` — waba stops writing at ${limitPercent} %` : ''}`,
    ];
}

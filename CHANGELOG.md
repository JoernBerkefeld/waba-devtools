# Changelog

## 0.2.0

### Added

- `deploy` stays below Meta's hourly limits, by default at 80 % (`--limit-percent <n>`, 1–100;
  library: `limitPercent`):
  - At most 80 template creates per target WABA and hour (Meta allows 100). Updates and deletes
    are not limited. Templates others created or edited in the last hour count too
    (`last_updated_time` from Meta; edits logged in `recentWrites` with `action: 'update'` do
    not).
  - Meta's API usage (`X-Business-Use-Case-Usage` header) is read on every answer and shown in the
    `deploy` and `list` reports, with a warning from 50 %. Writing to a WABA stops when a value
    reaches the limit percentage, when Meta names a time to regain access, or on Meta's throttle
    error 80008.
  - What does not fit is reported as `deferred` with the time it can be sent, plus the batch
    schedule (e.g. "3 batches: 80 now, 80 at 15:05, 40 at 16:05") and when to run the same
    command again. `--dry-run` shows the same. Exit code 1 while anything is deferred.
    Slots that free up less than a minute apart are one batch.
  - `--wait` keeps running and sends each batch when its time comes.
  - Library: `recentWrites` (the caller's own write log), per target `budget`, `usage` and
    `throttled` in the report, `planBatches()`, `writeBudget()`, `writesPerHour()`,
    `META_CREATES_PER_HOUR`, `DEFAULT_LIMIT_PERCENT`.
- CSV import (`import --csv`, `deploy --csv`) reads named variables such as `{{first_name}}`, with
  examples written as `first_name=Jane|order_id=A-1234`.
- CSV examples are checked per row before anything is sent: one error per row names every variable
  without an example (the row is left out); examples no variable needs are warnings (`rowWarnings`
  in the report; the row is used).
- `deploy --csv --stop-on-error` (library: `stopOnRowErrors`): when any CSV row has an error, nothing
  is sent to any target. Without it, rows with errors are left out and the others are sent.
- Library: `templatesToCsv(templates)` writes templates in the CSV columns the importer reads, and
  lists the templates the columns cannot hold.

### Changed

- CSV import needs the example columns: `Body examples` always, `Header example` with `Header`,
  `URL example` with `URL button`. Meta accepts templates without examples, but WhatsApp Manager
  cannot edit them until examples are added.

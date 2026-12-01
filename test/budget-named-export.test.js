import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { main } from '../lib/cli.js';
import { parseTime, writeBudget } from '../lib/budget.js';
import * as library from '../lib/index.js';
import { readCsvTemplates, templatesFromRows } from '../lib/csv.js';
import { parseUsage, TEMPLATE_FIELDS } from '../lib/graph.js';
import {
    DEFAULT_LIMIT_PERCENT,
    deploy,
    META_CREATES_PER_HOUR,
    planBatches,
    writesPerHour,
    retrieve,
    templatesToCsv,
    UsageError,
    validateConfig,
} from '../lib/index.js';
import { normalizeTemplate } from '../lib/normalize.js';
import { bodyTemplate, createFakeGraph, createRunRoot } from './helpers.js';

const run = createRunRoot();
after(() => run.cleanup());

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * A time as Meta writes `last_updated_time` (whole seconds, `+0000`).
 *
 * @param {number} minutesAgo
 * @returns {string}
 */
function metaTime(minutesAgo) {
    return new Date(Date.now() - minutesAgo * MINUTE).toISOString().replace(/\.\d+Z$/, '+0000');
}

/**
 * Source WABA 1 and target WABA 2, one token, in memory.
 *
 * @param {object[]} source
 * @param {object[]} target
 * @param {(graph: object) => typeof fetch} [wrapFetch] - Replaces the fake's fetch (e.g. throttling).
 * @returns {{graph: object, common: object, writes: () => object[]}}
 */
function setup(source, target, wrapFetch) {
    const graph = createFakeGraph({
        wabas: { 1: { token: 'tok', templates: source }, 2: { token: 'tok', templates: target } },
    });
    const config = validateConfig(
        {
            stages: {
                dev: [{ wabaId: '1', tokenEnv: 'T' }],
                qa: [{ wabaId: '2', tokenEnv: 'T' }],
            },
        },
        run.root,
    );
    const common = {
        cwd: run.root,
        config,
        environment: { T: 'tok' },
        fetchImpl: wrapFetch ? wrapFetch(graph) : graph.fetchImpl,
    };
    const writes = () => graph.calls.filter((call) => call.method !== 'GET');
    return { graph, common, writes };
}

describe('last_updated_time', () => {
    it('is listed, but never written to template files or compared', async () => {
        assert.match(TEMPLATE_FIELDS, /(^|,)last_updated_time(,|$)/);
        const { graph, common } = setup(
            [bodyTemplate('a', 'fr', 'A', { last_updated_time: metaTime(5) })],
            [bodyTemplate('a', 'fr', 'A', { last_updated_time: metaTime(500) })],
        );
        const config = { ...common.config, templatesDir: run.add('lut-templates') };
        await retrieve({ ...common, config, fromWaba: '1' });
        const file = readFileSync(path.join(config.templatesDir, 'a', 'fr.json'), 'utf8');
        assert.doesNotMatch(file, /last_updated_time/);
        assert.equal(graph.calls[0].query.fields, TEMPLATE_FIELDS);
        const report = await deploy({ ...common, fromWaba: '1', toWabas: ['2'], dryRun: true });
        assert.equal(report.targets[0].actions[0].action, 'unchanged');
    });

    it('parses Meta times, Unix seconds and milliseconds', () => {
        assert.equal(parseTime('2026-11-27T12:55:37+0000'), Date.UTC(2026, 10, 27, 12, 55, 37));
        assert.equal(parseTime(1_795_000_000), 1_795_000_000_000);
        assert.equal(parseTime('1795000000'), 1_795_000_000_000);
        assert.equal(parseTime(1_795_000_000_000), 1_795_000_000_000);
        assert.ok(Number.isNaN(parseTime('soon')));
        assert.ok(Number.isNaN(parseTime()));
    });
});

describe('hourly write budget', () => {
    it('defaults to 80 %, which allows 80 template writes per hour', () => {
        assert.equal(DEFAULT_LIMIT_PERCENT, 80);
        assert.equal(META_CREATES_PER_HOUR, 100);
        assert.equal(writesPerHour(80), 80);
        assert.equal(writesPerHour(1), 1);
        assert.equal(writesPerHour(100), 100);
        assert.throws(() => writesPerHour(101), UsageError);
    });

    it('counts server changes and logged writes once each, within the last hour only', () => {
        const now = Date.now();
        const budget = writeBudget({
            limit: 5,
            now,
            live: [
                bodyTemplate('seen', 'fr', 'x', { last_updated_time: metaTime(10) }),
                bodyTemplate('old', 'fr', 'x', { last_updated_time: metaTime(90) }),
                bodyTemplate('never', 'fr', 'x'),
            ],
            recentWrites: [
                { wabaId: '2', name: 'seen', language: 'fr', at: new Date(now - 15 * MINUTE) },
                { wabaId: '2', name: 'gone', language: 'fr', at: now - 20 * MINUTE },
                { wabaId: '2', name: 'gone', language: 'fr', at: now - 70 * MINUTE },
            ],
        });
        assert.deepEqual(
            { usedLastHour: budget.usedLastHour, left: budget.left },
            { usedLastHour: 2, left: 3 },
        );
    });

    it('is exported for callers that count without deploying (usage overview)', () => {
        assert.equal(library.writeBudget, writeBudget);
    });

    it('does not count a recent server change the caller logged as an update', () => {
        const now = Date.now();
        const budget = writeBudget({
            limit: 5,
            now,
            live: [
                bodyTemplate('edited', 'fr', 'x', { last_updated_time: metaTime(10) }),
                bodyTemplate('recreated', 'fr', 'x', { last_updated_time: metaTime(5) }),
                bodyTemplate('by_others', 'fr', 'x', { last_updated_time: metaTime(20) }),
            ],
            recentWrites: [
                {
                    wabaId: '2',
                    name: 'edited',
                    language: 'fr',
                    at: now - 10 * MINUTE,
                    action: 'update',
                },
                {
                    wabaId: '2',
                    name: 'recreated',
                    language: 'fr',
                    at: now - 30 * MINUTE,
                    action: 'update',
                },
                {
                    wabaId: '2',
                    name: 'recreated',
                    language: 'fr',
                    at: now - 5 * MINUTE,
                    action: 'create',
                },
                {
                    wabaId: '2',
                    name: 'edit_gone',
                    language: 'fr',
                    at: now - 5 * MINUTE,
                    action: 'update',
                },
            ],
        });
        assert.equal(budget.usedLastHour, 2, '"recreated" and "by_others" count; edits do not');
    });

    it('never defers updates: only creates count against the hourly limit', async () => {
        const { common, writes } = setup(
            [
                bodyTemplate('a', 'fr', 'new A'),
                bodyTemplate('b', 'fr', 'new B'),
                bodyTemplate('c', 'fr', 'C'),
            ],
            [bodyTemplate('a', 'fr', 'A'), bodyTemplate('b', 'fr', 'B')],
        );
        const options = { ...common, fromWaba: '1', toWabas: ['2'], limitPercent: 1 };
        const preview = await deploy({ ...options, dryRun: true });
        assert.deepEqual(
            preview.targets[0].actions.map((action) => [action.name, action.action, action.result]),
            [
                ['a', 'update', undefined],
                ['b', 'update', undefined],
                ['c', 'create', undefined],
            ],
        );
        assert.deepEqual(
            preview.targets[0].budget.schedule.map((batch) => batch.count),
            [1],
        );
        const result = await deploy({ ...options, expectedActions: preview.targets });
        assert.equal(result.ok, true);
        assert.equal(writes().length, 3);
    });

    it('sends the first creates, defers the rest with the time the budget frees up', async () => {
        const source = ['a', 'b', 'c'].map((name) => bodyTemplate(name, 'fr', name));
        const recentServer = metaTime(10);
        const { common, writes } = setup(source, [
            bodyTemplate('x', 'fr', 'x', { last_updated_time: recentServer }),
        ]);
        const loggedAt = Date.now() - 20 * MINUTE;
        const options = {
            ...common,
            fromWaba: '1',
            toWabas: ['2'],
            limitPercent: 3,
            recentWrites: [
                { wabaId: '2', name: 'deleted_again', language: 'fr', at: loggedAt },
                { wabaId: '2', name: 'x', language: 'fr', at: Date.now() - 12 * MINUTE },
                { wabaId: '99', name: 'other_waba', language: 'fr', at: Date.now() },
            ],
        };
        const preview = await deploy({ ...options, dryRun: true });
        const [target] = preview.targets;
        const { schedule, ...budget } = target.budget;
        assert.deepEqual(budget, {
            limitPercent: 3,
            limit: 3,
            usedLastHour: 2,
            left: 1,
            countedAt: [
                new Date(loggedAt).toISOString(),
                new Date(parseTime(recentServer)).toISOString(),
            ],
        });
        assert.deepEqual(
            schedule.map((batch) => batch.count),
            [1, 1, 1],
        );
        assert.deepEqual(
            target.actions.map((action) => [action.name, action.action, action.result]),
            [
                ['a', 'create', undefined],
                ['b', 'create', 'deferred'],
                ['c', 'create', 'deferred'],
                ['x', 'extra', undefined],
            ],
        );
        assert.equal(preview.ok, false, 'a deferred template makes ok false');
        assert.equal(writes().length, 0);
        assert.equal(target.actions[1].retryAfter, new Date(loggedAt + HOUR).toISOString());
        assert.equal(
            target.actions[2].retryAfter,
            new Date(parseTime(recentServer) + HOUR).toISOString(),
        );

        const result = await deploy({ ...options, expectedActions: preview.targets });
        assert.equal(result.ok, false);
        assert.equal(writes().length, 1, 'only "a" is sent');
        const [sent, ...deferred] = result.targets[0].actions;
        assert.equal(sent.result, 'done');
        assert.ok(Number.isFinite(Date.parse(sent.at)), 'the write time is reported');
        assert.deepEqual(
            deferred.slice(0, 2).map((action) => [action.result, action.deferredReason]),
            [
                ['deferred', 'budget'],
                ['deferred', 'budget'],
            ],
        );
    });

    it('does not count deletes, and keeps what the confirmed preview deferred', async () => {
        const { common, writes } = setup(
            [bodyTemplate('a', 'fr', 'A'), bodyTemplate('b', 'fr', 'B')],
            [bodyTemplate('extra', 'fr', 'E')],
        );
        const options = { ...common, fromWaba: '1', toWabas: ['2'], prune: true, yes: true };
        const preview = await deploy({ ...options, limitPercent: 1, dryRun: true });
        assert.deepEqual(
            preview.targets[0].actions.map((action) => [action.name, action.result]),
            [
                ['a', undefined],
                ['b', 'deferred'],
                ['extra', undefined],
            ],
        );
        const result = await deploy({
            ...options,
            limitPercent: 10,
            expectedActions: preview.targets,
        });
        assert.deepEqual(
            writes().map((call) => [call.method, call.body?.name ?? call.query.name]),
            [
                ['POST', 'a'],
                ['DELETE', 'extra'],
            ],
        );
        assert.equal(result.targets[0].actions[1].result, 'deferred');
        assert.equal(result.ok, false);
    });

    it('rejects a wrong limit or write log', async () => {
        const { common } = setup([], []);
        const options = { ...common, fromWaba: '1', toWabas: ['2'], dryRun: true };
        for (const limitPercent of [0, 1.5, '80', 101]) {
            await assert.rejects(deploy({ ...options, limitPercent }), UsageError);
        }
        await assert.rejects(
            deploy({ ...options, recentWrites: [{ wabaId: '2', name: 'a', language: 'fr' }] }),
            /recentWrites\[0\] needs/,
        );
        await assert.rejects(deploy({ ...options, recentWrites: {} }), /must be a list/);
    });

    it('waba deploy --limit-percent', async () => {
        const project = cliProject(
            'limit-percent',
            [bodyTemplate('a', 'fr', 'A')],
            [bodyTemplate('b', 'fr', 'B', { last_updated_time: metaTime(1) })],
        );
        const deployArguments = ['deploy', '--from', 'dev', '--to', 'qa', '--limit-percent'];
        assert.equal(await project.main([...deployArguments, 'x']), 2);
        assert.match(project.output.at(-1), /--limit-percent needs a whole number/);
        assert.equal(await project.main([...deployArguments, '101']), 2);
        assert.match(project.output.at(-1), /whole percentage from 1 to 100/);
        assert.equal(await project.main([...deployArguments, '1', '--dry-run']), 1);
        const text = project.output.at(-1);
        assert.match(text, /hourly budget \(1 %\): 1 of 1 creates in the last hour, 0 left/);
        assert.match(text, /create\s+a \(fr\) deferred until \S+ — hourly create limit used up/);
        assert.match(text, /run the same command again after \d\d:\d\d/);
        assert.equal(await project.main([...deployArguments, '100', '--dry-run']), 0);
        assert.ok(project.output.some((line) => /Warning: --limit-percent 100/.test(line)));
        const warnings = project.output.filter((line) => line.startsWith('Warning')).length;
        assert.equal(await project.main([...deployArguments, '80', '--dry-run']), 0);
        assert.equal(
            project.output.filter((line) => line.startsWith('Warning')).length,
            warnings,
            'no warning at 80 %',
        );
    });

    it('waba deploy prints the batch schedule', async () => {
        const project = cliProject(
            'schedule',
            ['a', 'b', 'c', 'd', 'e'].map((name) => bodyTemplate(name, 'fr', name)),
            [],
        );
        const arguments_ = [
            'deploy',
            '--from',
            'dev',
            '--to',
            'qa',
            '--limit-percent',
            '2',
            '--dry-run',
        ];
        assert.equal(await project.main(arguments_), 1);
        assert.match(project.output.at(-1), /schedule: 3 batches: 2 now, 2 at \d\d:\d\d, 1 at/);
    });

    it('waba deploy --wait sends each batch when its time comes', async () => {
        const project = cliProject(
            'wait',
            ['a', 'b', 'c'].map((name) => bodyTemplate(name, 'fr', name)),
            [],
        );
        const arguments_ = ['deploy', '--from', 'dev', '--to', 'qa', '--limit-percent', '2'];
        assert.equal(await project.main([...arguments_, '--wait', '--dry-run']), 2);
        assert.equal(await project.main([...arguments_, '--wait']), 0);
        assert.deepEqual(
            project.writes().map((call) => call.body.name),
            ['a', 'b', 'c'],
        );
        const slept = project.sleeps.reduce((sum, ms) => sum + ms, 0);
        assert.ok(slept > 59 * MINUTE && slept <= HOUR + 2000, `slept ${slept} ms`);
        assert.ok(project.sleeps.every((ms) => ms <= 10 * MINUTE));
        assert.ok(project.output.some((line) => /Waiting for the next batch at/.test(line)));
        assert.ok(project.output.some((line) => /^ {2}\d+ min left$/.test(line)));
    });
});

/**
 * A CLI project folder with source stage `dev` (WABA 1) and target stage `qa` (WABA 2).
 *
 * @param {string} name - Folder name in the run root.
 * @param {object[]} source
 * @param {object[]} target
 * @param {(graph: object) => typeof fetch} [wrapFetch]
 * @returns {{main: (argv: string[]) => Promise.<number>, output: string[], sleeps: number[],
 *   writes: () => object[]}}
 */
function cliProject(name, source, target, wrapFetch) {
    const root = run.add(name);
    mkdirSync(root);
    writeFileSync(
        path.join(root, '.wabadevrc.json'),
        JSON.stringify({
            stages: { dev: [{ wabaId: '1', tokenEnv: 'T' }], qa: [{ wabaId: '2', tokenEnv: 'T' }] },
        }),
    );
    const graph = createFakeGraph({
        wabas: { 1: { token: 'tok', templates: source }, 2: { token: 'tok', templates: target } },
    });
    const output = [];
    const sleeps = [];
    const io = {
        cwd: root,
        environment: { T: 'tok' },
        out: (text) => {
            output.push(text);
        },
        err: (text) => {
            output.push(text);
        },
        fetchImpl: wrapFetch ? wrapFetch(graph) : graph.fetchImpl,
        sleep: async (ms) => {
            sleeps.push(ms);
        },
    };
    return {
        main: (argv) => main(argv, io),
        output,
        sleeps,
        writes: () => graph.calls.filter((call) => call.method !== 'GET'),
    };
}

/**
 * Fake whose second template create is throttled with Graph error 80008.
 *
 * @param {Object.<string, string>} headers
 * @returns {(graph: object) => typeof fetch}
 */
function throttleSecondCreate(headers) {
    return (graph) => {
        let creates = 0;
        return async (input, init = {}) => {
            const isCreate =
                init.method === 'POST' && new URL(input).pathname.endsWith('/message_templates');
            if (isCreate && ++creates === 2) {
                graph.calls.push({ method: 'POST', throttled: true });
                return Response.json(
                    { error: { message: 'Rate limit hit', code: 80_008 } },
                    { status: 400, headers },
                );
            }
            return graph.fetchImpl(input, init);
        };
    };
}

/**
 * Fake that adds an `X-Business-Use-Case-Usage` header to every response.
 *
 * @param {object} entry - One usage entry (call_count, total_cputime, …).
 * @returns {(graph: object) => typeof fetch}
 */
function withUsage(entry) {
    return (graph) => async (input, init) => {
        const response = await graph.fetchImpl(input, init);
        const headers = new Headers(response.headers);
        headers.set(
            'X-Business-Use-Case-Usage',
            JSON.stringify({
                2: [{ type: 'whatsapp_business_management', ...entry }],
                1: [{ type: 'whatsapp_business_management', call_count: 1 }],
            }),
        );
        return new Response(await response.text(), { status: response.status, headers });
    };
}

describe('planBatches', () => {
    it('splits into hourly batches', () => {
        const now = Date.UTC(2026, 10, 27, 14, 5);
        const at = (minutes) => new Date(now + minutes * MINUTE).toISOString();
        assert.deepEqual(planBatches({ wanted: 250, limit: 100, now }), [
            { at: at(0), count: 100 },
            { at: at(60), count: 100 },
            { at: at(120), count: 50 },
        ]);
        assert.deepEqual(
            planBatches({
                wanted: 4,
                limit: 3,
                countedAt: [at(-50), new Date(now - 10 * MINUTE), at(-70)],
                now: at(0),
            }),
            [
                { at: at(0), count: 1 },
                { at: at(10), count: 1 },
                { at: at(50), count: 1 },
                { at: at(60), count: 1 },
            ],
        );
        assert.deepEqual(planBatches({ wanted: 0, limit: 80, now }), []);
        assert.throws(() => planBatches({ wanted: -1, limit: 80 }), UsageError);
        assert.throws(() => planBatches({ wanted: 1, limit: 0 }), UsageError);
        assert.throws(() => planBatches({ wanted: 1, limit: 80, now: 'x' }), UsageError);
    });

    it('sends slots that free up less than a minute apart as one batch, never early', () => {
        const now = Date.UTC(2026, 10, 27, 14, 5);
        const iso = (ms) => new Date(now + ms).toISOString();
        // five creates half an hour ago, sent one right after the other
        const burst = [0, 20, 40, 60, 80].map((ms) => iso(ms - 30 * MINUTE));
        assert.deepEqual(planBatches({ wanted: 121, limit: 80, countedAt: burst, now }), [
            { at: iso(0), count: 75 },
            { at: iso(30 * MINUTE + 80), count: 5 },
            { at: iso(60 * MINUTE), count: 41 },
        ]);
        // no longer wait than the rest needs
        assert.deepEqual(planBatches({ wanted: 77, limit: 80, countedAt: burst, now }), [
            { at: iso(0), count: 75 },
            { at: iso(30 * MINUTE + 20), count: 2 },
        ]);
        // a run just before: its slots and those of the first batch free up together
        const recent = [-50_000, -40_000, -30_000, -20_000, -10_000].map((ms) => iso(ms));
        assert.deepEqual(planBatches({ wanted: 121, limit: 80, countedAt: recent, now }), [
            { at: iso(0), count: 75 },
            { at: iso(60 * MINUTE), count: 46 },
        ]);
        // more counted than the limit allows: wait until a slot is really free
        assert.deepEqual(planBatches({ wanted: 1, limit: 4, countedAt: burst, now }), [
            { at: iso(30 * MINUTE + 20), count: 1 },
        ]);
    });

    it('never plans more than the limit within any hour', () => {
        const now = Date.UTC(2026, 10, 27, 14, 5);
        const limit = 10;
        const countedAt = [-55, -54.5, -54, -30, -29, -2, -1.5].map((m) => now + m * MINUTE);
        const schedule = planBatches({ wanted: 35, limit, countedAt, now });
        const writes = [
            ...countedAt.map((at) => ({ at, count: 1 })),
            ...schedule.map(({ at, count }) => ({ at: Date.parse(at), count })),
        ];
        assert.equal(
            schedule.reduce((sum, { count }) => sum + count, 0),
            35,
        );
        for (const { at: end } of writes) {
            const inHour = writes
                .filter(({ at }) => at > end - HOUR && at <= end)
                .reduce((sum, { count }) => sum + count, 0);
            assert.ok(
                inHour <= limit,
                `${inHour} in the hour up to ${new Date(end).toISOString()}`,
            );
        }
    });
});

describe('X-Business-Use-Case-Usage', () => {
    it('reads the highest values of all entries', () => {
        const headers = new Headers({
            'x-business-use-case-usage': JSON.stringify({
                1: [{ call_count: 6, total_cputime: 1, total_time: 1 }],
                2: [{ call_count: 3, total_cputime: 9, estimated_time_to_regain_access: 0 }],
            }),
        });
        assert.deepEqual(parseUsage(headers), {
            callCount: 6,
            totalCputime: 9,
            totalTime: 1,
            regainAccessMinutes: 0,
        });
        assert.equal(parseUsage(new Headers()), undefined);
        assert.equal(
            parseUsage(new Headers({ 'x-business-use-case-usage': 'no json' })),
            undefined,
        );
    });

    it('writes and warns from 50 %, and reports usage in deploy and list', async () => {
        const project = cliProject(
            'usage-55',
            [bodyTemplate('a', 'fr', 'A')],
            [],
            withUsage({
                call_count: 55,
                total_cputime: 2,
                total_time: 3,
            }),
        );
        assert.equal(await project.main(['deploy', '--from', 'dev', '--to', 'qa']), 0);
        assert.equal(project.writes().length, 1);
        assert.match(
            project.output.at(-1),
            /WARNING {2}Meta API usage this hour: calls 55 %, CPU 2 %, time 3 % — waba stops writing at 80 %/,
        );
        assert.equal(await project.main(['list', '--to', 'qa', '--json']), 0);
        assert.deepEqual(JSON.parse(project.output.at(-1)).wabas[0].usage, {
            callCount: 55,
            totalCputime: 2,
            totalTime: 3,
            regainAccessMinutes: 0,
        });
    });

    it('stops writing at 80 % and defers the rest', async () => {
        const { common, writes } = setup(
            [bodyTemplate('a', 'fr', 'A'), bodyTemplate('b', 'fr', 'B')],
            [],
            withUsage({ call_count: 10, total_cputime: 80, total_time: 5 }),
        );
        const before = Date.now();
        const result = await deploy({ ...common, fromWaba: '1', toWabas: ['2'] });
        const [target] = result.targets;
        assert.equal(writes().length, 0);
        assert.deepEqual(
            target.actions.map((action) => [action.result, action.deferredReason]),
            [
                ['deferred', 'throttled'],
                ['deferred', 'throttled'],
            ],
        );
        assert.match(target.throttled.error, /80 % of the hourly API allowance/);
        assert.ok(Date.parse(target.throttled.retryAfter) >= before + HOUR);
        assert.equal(target.usage.totalCputime, 80);
        assert.equal(result.ok, false);
    });

    it('uses the same limit percentage for the usage stop', async () => {
        const usage = withUsage({ call_count: 55, total_cputime: 85 });
        const below = setup([bodyTemplate('a', 'fr', 'A')], [], usage);
        await deploy({ ...below.common, fromWaba: '1', toWabas: ['2'], limitPercent: 90 });
        assert.equal(below.writes().length, 1, '85 % < 90 %: written');
        const above = setup([bodyTemplate('a', 'fr', 'A')], [], usage);
        const result = await deploy({
            ...above.common,
            fromWaba: '1',
            toWabas: ['2'],
            limitPercent: 50,
        });
        assert.equal(above.writes().length, 0);
        assert.match(result.targets[0].throttled.error, /85 % .*stop at 50 %/);
    });

    it('stops writing while Meta names a time to regain access', async () => {
        const { common, writes } = setup(
            [bodyTemplate('a', 'fr', 'A')],
            [],
            withUsage({
                call_count: 20,
                estimated_time_to_regain_access: 7,
            }),
        );
        const before = Date.now();
        const result = await deploy({ ...common, fromWaba: '1', toWabas: ['2'] });
        assert.equal(writes().length, 0);
        const retryAfter = Date.parse(result.targets[0].throttled.retryAfter);
        assert.ok(retryAfter >= before + 7 * MINUTE && retryAfter <= Date.now() + 7 * MINUTE);
    });
});

describe('Graph error 80008', () => {
    it('stops the target and defers the rest, using Meta’s estimate', async () => {
        const usage = { 2: [{ call_count: 100, estimated_time_to_regain_access: 30 }] };
        const { common, writes } = setup(
            ['a', 'b', 'c'].map((name) => bodyTemplate(name, 'fr', name)),
            [bodyTemplate('extra', 'fr', 'E')],
            throttleSecondCreate({ 'X-Business-Use-Case-Usage': JSON.stringify(usage) }),
        );
        const before = Date.now();
        const result = await deploy({
            ...common,
            fromWaba: '1',
            toWabas: ['2'],
            prune: true,
            yes: true,
        });
        const [target] = result.targets;
        assert.deepEqual(
            target.actions.map((action) => [action.name, action.result, action.deferredReason]),
            [
                ['a', 'done', undefined],
                ['b', 'deferred', 'throttled'],
                ['c', 'deferred', 'throttled'],
                ['extra', 'deferred', 'throttled'],
            ],
        );
        assert.equal(writes().length, 2, 'nothing is sent after the throttle');
        const retryAfter = Date.parse(target.throttled.retryAfter);
        assert.ok(retryAfter >= before + 30 * MINUTE && retryAfter <= Date.now() + 30 * MINUTE);
        assert.match(target.actions[1].error, /#80008/);
        assert.equal(target.actions[3].retryAfter, target.throttled.retryAfter);
        assert.equal(result.ok, false);
    });

    it('waits one hour when Meta gives no estimate', async () => {
        const { common } = setup(
            ['a', 'b'].map((name) => bodyTemplate(name, 'fr', name)),
            [],
            throttleSecondCreate({}),
        );
        const before = Date.now();
        const result = await deploy({ ...common, fromWaba: '1', toWabas: ['2'] });
        const retryAfter = Date.parse(result.targets[0].actions[1].retryAfter);
        assert.ok(retryAfter >= before + HOUR && retryAfter <= Date.now() + HOUR);
    });
});

/**
 * A CSV row (keys are lower-case headers).
 *
 * @param {object} cells
 * @returns {object}
 */
function namedRow(cells) {
    return {
        'template name': 'order_named',
        category: 'Utility',
        language: 'en_US',
        body: 'Hi {{first_name}}, order {{order_id}} is ready, {{first_name}}.',
        'body examples': 'order_id=A-1 | first_name=Jane',
        header: 'Order {{order_id}}',
        'header example': 'order_id=A-1',
        'url button': 'Track|https://ex.com/t/{{1}}',
        'url example': 'A-1',
        ...cells,
    };
}

describe('CSV named variables', () => {
    it('builds named examples for body and header, in the order of the text', () => {
        const { templates, errors } = templatesFromRows([namedRow({})]);
        assert.deepEqual(errors, []);
        const [template] = templates;
        assert.equal(template.parameter_format, 'NAMED');
        const [header, body, buttons] = template.components;
        assert.deepEqual(header.example, {
            header_text_named_params: [{ example: 'A-1', param_name: 'order_id' }],
        });
        assert.deepEqual(body.example, {
            body_text_named_params: [
                { example: 'Jane', param_name: 'first_name' },
                { example: 'A-1', param_name: 'order_id' },
            ],
        });
        assert.deepEqual(buttons.buttons[0].example, ['https://ex.com/t/A-1']);
    });

    it('reports wrong named rows: every missing example is an error, the rest a warning', () => {
        const rows = [
            { body: 'Hi {{first_name}} {{1}}' },
            { header: 'Order {{1}}', 'header example': 'A-1' },
            { 'body examples': 'first_name=Jane' },
            { 'body examples': '' },
            { 'body examples': 'Jane|A-1' },
            { 'body examples': 'first_name=|order_id=A-1' },
            { 'header example': '' },
            { header: 'Order {{order_id}} {{first_name}}' },
            { 'url button': 'Track|https://ex.com/t/{{order_id}}' },
            { body: 'Hi {{2nd}}', 'body examples': '2nd=x' },
            { 'body examples': '', 'header example': '', 'url example': '' },
            // warnings only
            { 'body examples': 'first_name=Jane|order_id=A-1|city=Rome' },
            { 'body examples': 'first_name=Jane|first_name=Ann|order_id=A-1' },
            { 'header example': 'order_id=A-1|name=A-1' },
            { 'body examples': 'first_name=Jane|order_id=A-1|oops' },
        ].map((cells, index) => namedRow({ 'template name': `row_${index + 2}`, ...cells }));
        const { templates, errors, warnings } = templatesFromRows(rows);
        assert.deepEqual(
            errors.map((error) => [error.row, error.message]),
            [
                [
                    2,
                    'variables must be all numbered like {{1}} or all named in lower case like ' +
                        '{{first_name}} (letters, digits, _), found {{first_name}}, {{1}}, {{order_id}}',
                ],
                [
                    3,
                    'variables must be all numbered like {{1}} or all named in lower case like ' +
                        '{{first_name}} (letters, digits, _), found {{first_name}}, {{order_id}}, {{1}}',
                ],
                [
                    4,
                    'Body examples: no example for {{order_id}} (write name=value, separated by |, e.g. "first_name=Jane|order_id=A-1234")',
                ],
                [
                    5,
                    'Body examples: no example for {{first_name}}, {{order_id}} (write name=value, separated by |, e.g. "first_name=Jane|order_id=A-1234")',
                ],
                [
                    6,
                    'Body examples: no example for {{first_name}}, {{order_id}} (write name=value, separated by |, e.g. "first_name=Jane|order_id=A-1234")',
                ],
                [
                    7,
                    'Body examples: no example for {{first_name}} (write name=value, separated by |, e.g. "first_name=Jane|order_id=A-1234")',
                ],
                [
                    8,
                    'Header example: no example for {{order_id}} (write name=value, separated by |, e.g. "first_name=Jane|order_id=A-1234")',
                ],
                [9, 'Header: at most one variable'],
                [10, 'URL button: only one variable, {{1}} at the very end of the URL'],
                [
                    11,
                    'variables must be all numbered like {{1}} or all named in lower case like ' +
                        '{{first_name}} (letters, digits, _), found {{2nd}}, {{order_id}}',
                ],
                [
                    12,
                    'Header example: no example for {{order_id}} (write name=value, separated by |, e.g. "first_name=Jane|order_id=A-1234"); ' +
                        'Body examples: no example for {{first_name}}, {{order_id}} (write name=value, separated by |, e.g. "first_name=Jane|order_id=A-1234"); ' +
                        'URL example: no example for {{1}} of the URL button',
                ],
            ],
        );
        assert.deepEqual(
            warnings.map((warning) => [warning.row, warning.message]),
            // rows with errors are left out; their error names what is missing
            [
                [13, 'Body examples: {{city}} is not in the text, ignored'],
                [14, 'Body examples: first_name is given twice, the first one is used'],
                [15, 'Header example: {{name}} is not in the text, ignored'],
                [16, 'Body examples: "oops" is not name=value, ignored'],
            ],
        );
        assert.deepEqual(
            templates.map((template) => template.name),
            ['row_13', 'row_14', 'row_15', 'row_16'],
        );
        assert.equal(
            templates[1].components.find((component) => component.type === 'BODY').example
                .body_text_named_params[0].example,
            'Jane',
        );
    });
});

describe('templatesToCsv', () => {
    const exportable = [
        {
            name: 'order_shipped',
            language: 'en_US',
            category: 'UTILITY',
            parameter_format: 'POSITIONAL',
            components: [
                {
                    type: 'HEADER',
                    format: 'TEXT',
                    text: 'Your order {{1}}',
                    example: { header_text: ['A-1234'] },
                },
                {
                    type: 'BODY',
                    text: 'Hi {{1}}, "order" {{2}} shipped,\nthanks 🎉',
                    example: { body_text: [['Jane', 'A-1234']] },
                },
                { type: 'FOOTER', text: 'Reply STOP to opt out' },
                {
                    type: 'BUTTONS',
                    buttons: [
                        { type: 'QUICK_REPLY', text: 'Yes' },
                        { type: 'QUICK_REPLY', text: 'No' },
                        {
                            type: 'URL',
                            text: 'Track',
                            url: 'https://ex.com/t/{{1}}',
                            example: ['https://ex.com/t/A-1234'],
                        },
                        { type: 'PHONE_NUMBER', text: 'Call us', phone_number: '+15550100' },
                    ],
                },
            ],
            // Read-only fields of a live template are ignored.
            id: '123',
            status: 'APPROVED',
            last_updated_time: '2026-11-27T12:55:37+0000',
        },
        {
            name: 'order_named',
            language: 'de',
            category: 'MARKETING',
            parameter_format: 'NAMED',
            components: [
                {
                    type: 'HEADER',
                    format: 'TEXT',
                    text: 'Hallo {{first_name}}',
                    example: {
                        header_text_named_params: [{ param_name: 'first_name', example: 'Jana' }],
                    },
                },
                {
                    type: 'BODY',
                    text: 'Bestellung {{order_id}} für {{first_name}}',
                    example: {
                        body_text_named_params: [
                            { param_name: 'order_id', example: 'A=1' },
                            { param_name: 'first_name', example: 'Jana' },
                        ],
                    },
                },
            ],
        },
        bodyTemplate('plain_named', 'fr', 'Bonjour', { parameter_format: 'NAMED' }),
    ];

    it('writes rows the importer reads back as the same templates', async () => {
        const { csv, skipped } = templatesToCsv(exportable);
        assert.deepEqual(skipped, []);
        assert.equal(csv.split('\n', 1)[0], EXPECTED_HEADER);
        assert.doesNotMatch(csv, /\r/);
        const file = run.add('export.csv');
        writeFileSync(file, csv);
        const { templates, errors } = await readCsvTemplates(file);
        assert.deepEqual(errors, []);
        assert.deepEqual(templates.slice(0, 2), exportable.slice(0, 2).map(normalizeTemplate));
        assert.equal(templates[2].parameter_format, 'POSITIONAL', 'no variables: POSITIONAL');
        assert.deepEqual(templates[2].components, exportable[2].components);
    });

    it('lists templates the columns cannot hold, with the reason', () => {
        const button = (buttons) =>
            bodyTemplate('b', 'fr', 'Hi', {}).components.concat({ type: 'BUTTONS', buttons });
        const cases = [
            bodyTemplate('media', 'fr', 'Hi', {
                components: [
                    { type: 'HEADER', format: 'IMAGE' },
                    { type: 'BODY', text: 'Hi' },
                ],
            }),
            bodyTemplate('otp', 'fr', 'Code', { category: 'AUTHENTICATION' }),
            bodyTemplate('copy', 'fr', 'Hi', {
                components: button([{ type: 'COPY_CODE', example: 'X' }]),
            }),
            bodyTemplate('two_urls', 'fr', 'Hi', {
                components: button([
                    { type: 'URL', text: 'A', url: 'https://a.example' },
                    { type: 'URL', text: 'B', url: 'https://b.example' },
                ]),
            }),
            bodyTemplate('pipe', 'fr', 'Hi', {
                components: button([{ type: 'QUICK_REPLY', text: 'Yes|No' }]),
            }),
            bodyTemplate('no_example', 'fr', 'Hi {{1}}'),
        ];
        const { csv, skipped } = templatesToCsv(cases);
        assert.equal(csv, `${EXPECTED_HEADER}\n`);
        assert.deepEqual(
            skipped.map((item) => [item.name, item.language]),
            cases.map((item) => [item.name, 'fr']),
        );
        const reasons = skipped.map((item) => item.reason);
        assert.match(reasons[0], /media headers/);
        assert.match(reasons[1], /authentication/);
        assert.match(reasons[2], /COPY_CODE buttons cannot be written/);
        assert.match(reasons[3], /more than one URL button/);
        assert.match(reasons[4], /read back differently/);
        assert.match(reasons[5], /would not read back: Body examples: no example for \{\{1\}\}/);
    });
});

const EXPECTED_HEADER =
    'Template name,Category,Language,Body,Body examples,Header,Header example,Footer,' +
    'Quick replies,URL button,URL example,Call button';

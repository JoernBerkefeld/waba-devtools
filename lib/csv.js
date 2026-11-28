import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import csv, { replayFiles, validateFile } from '@joern.berkefeld/csv-parser';
import { UsageError } from './errors.js';
import {
    assertSafeIdentity,
    comparableContent,
    normalizeTemplate,
    templateKey,
    unsupportedReason,
} from './normalize.js';

/**
 * CSV columns: our key → accepted header names (compared case-insensitively, trimmed). Other
 * columns are ignored.
 */
export const CSV_COLUMNS = {
    name: ['template name'],
    category: ['category'],
    language: ['language'],
    body: ['body', 'meta template'],
    examples: ['body examples', 'examples'],
    header: ['header'],
    headerExample: ['header example'],
    footer: ['footer'],
    quickReplies: ['quick replies'],
    urlButton: ['url button'],
    urlExample: ['url example'],
    callButton: ['call button'],
};

const REQUIRED_COLUMNS = ['name', 'category', 'body', 'language', 'examples'];
/**
 * Example columns a sheet needs when it has the column they belong to. Meta accepts templates
 * without examples, but its UI then refuses to edit them until examples are given.
 */
const EXAMPLE_COLUMNS = new Map([
    ['header', 'headerExample'],
    ['urlButton', 'urlExample'],
]);
const BUTTON_COLUMNS = new Map([
    ['quickReplies', 'QUICK_REPLY'],
    ['urlButton', 'URL'],
    ['callButton', 'PHONE_NUMBER'],
]);
const VARIABLE = /\{\{\s*([^{}]*?)\s*\}\}/g;

/**
 * Meta's rule for named variables: lower-case letters, digits and `_`, starting with a letter.
 */
const NAMED_VARIABLE = /^[a-z][a-z0-9_]*$/;
const NUMBERED_VARIABLE = /^\d+$/;

/**
 * @typedef {object} CsvRowError
 * @property {number} row - Line number in the sheet (header = 1).
 * @property {string} message
 */

/**
 * @typedef {object} CsvResult
 * @property {import('./normalize.js').Template[]} templates - One template per good row.
 * @property {CsvRowError[]} errors - Rows left out, e.g. a variable without an example (all
 * problems of a row in one message).
 * @property {CsvRowError[]} warnings - Rows read, with something ignored (an example for no
 * variable, an unknown variable name, …).
 * @property {string[]} parts - Template parts the sheet defines (BODY always; HEADER, FOOTER,
 * BUTTON:<type> per button column it has).
 * @property {CsvCleanup} [cleanup] - What was cleaned up while reading the file.
 */

/**
 * @typedef {object} CsvCleanup
 * @property {number} removedColumns - Empty columns removed on the right (no header, no values).
 * @property {number} removedRecords - Empty rows removed at the bottom.
 * @property {number} skippedRecords - Empty rows skipped in between.
 */

/**
 * Parser options, the same as sfmc-dataloader uses for its CSV imports: strict width and quoting,
 * BOM removal, empty rows skipped, empty right-padding columns and bottom rows removed.
 */
const PARSER_OPTIONS = {
    bom: true,
    strict: true,
    strictQuotes: true,
    skipEmptyLines: true,
    sanitizeRightPadding: true,
    sanitizeBottom: true,
    mapHeaders: ({ header }) => header.trim().toLowerCase(),
    outputByteOffset: true,
};

/**
 * Line ending of the file, taken from the end of the header line: `\r` for old Mac exports,
 * otherwise `\n` (the parser handles `\r\n` with it).
 *
 * @param {string} file
 * @returns {Promise.<string>}
 */
async function detectNewline(file) {
    const handle = await open(file);
    try {
        const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(64 * 1024) });
        const text = buffer.subarray(0, bytesRead).toString('latin1');
        const end = text.search(/[\r\n]/);
        return end !== -1 && text[end] === '\r' && text[end + 1] !== '\n' ? '\r' : '\n';
    } finally {
        await handle.close();
    }
}

/**
 * Row number in the sheet of every record in the file, by byte offset. Counts every record,
 * also the empty ones that are skipped while parsing.
 *
 * @param {string} file
 * @param {string} newline - From `detectNewline`, so both passes split records the same way.
 * @returns {Promise.<Map.<number, number>>} Byte offset to row number.
 */
async function recordOffsets(file, newline) {
    const rowNumbers = new Map();
    const parser = createReadStream(file).pipe(
        csv({ bom: true, headers: false, skipEmptyLines: false, outputByteOffset: true, newline }),
    );
    for await (const { byteOffset } of parser) {
        rowNumbers.set(byteOffset, rowNumbers.size + 1);
    }
    return rowNumbers;
}

/**
 * Reads a Google Sheets (or other) CSV export into body-only templates.
 *
 * @param {string} file - CSV path.
 * @returns {Promise.<CsvResult>}
 */
export async function readCsvTemplates(file) {
    const rows = [];
    const rowNumbers = [];
    let validation;
    try {
        const newline = await detectNewline(file);
        validation = await validateFile(file, { ...PARSER_OPTIONS, newline });
        const offsets = await recordOffsets(file, newline);
        for await (const { row, byteOffset } of replayFiles(validation)) {
            rows.push(row);
            const rowNumber = offsets.get(byteOffset);
            if (rowNumber === undefined) {
                throw new Error(`no row number for the record at byte ${byteOffset}`);
            }
            rowNumbers.push(rowNumber);
        }
    } catch (ex) {
        throw new UsageError(`Could not read CSV ${file}: ${ex.message}`);
    }
    if (!validation.headers || validation.headers.length === 0) {
        throw new UsageError(`CSV ${file} has no header row.`);
    }
    const { removedColumns, removedRecords, skippedRecords } = validation.cleanup;
    return {
        ...templatesFromRows(rows, rowNumbers),
        cleanup: { removedColumns, removedRecords, skippedRecords },
    };
}

/**
 * @param {Object.<string, string>[]} rows - Parsed rows keyed by lower-case header.
 * @param {number[]} [rowNumbers] - Row number in the sheet per row (default: header = 1, no gaps).
 * @returns {CsvResult}
 */
export function templatesFromRows(rows, rowNumbers = rows.map((_, index) => index + 2)) {
    const columns = resolveColumns(rows.length > 0 ? Object.keys(rows[0]) : []);
    if (rows.length > 0) {
        const missing = [
            ...REQUIRED_COLUMNS,
            ...[...EXAMPLE_COLUMNS].filter(([key]) => columns.has(key)).map(([, key]) => key),
        ].filter((key) => !columns.has(key));
        if (missing.length > 0) {
            const names = missing
                .map((key) => CSV_COLUMNS[key].map((alias) => `"${alias}"`).join(' or '))
                .join(', ');
            throw new UsageError(`CSV is missing the column(s) ${names}.`);
        }
    }
    const templates = [];
    const errors = [];
    const warnings = [];
    const seen = new Map();
    for (const [index, row] of rows.entries()) {
        const line = rowNumbers[index];
        try {
            const { template, warnings: rowWarnings } = templateFromRow(row, columns);
            warnings.push(...rowWarnings.map((message) => ({ row: line, message })));
            const key = templateKey(template);
            if (seen.has(key)) {
                throw new Error(
                    `duplicate of row ${seen.get(key)} (${template.name}, ${template.language})`,
                );
            }
            seen.set(key, line);
            templates.push(template);
        } catch (ex) {
            errors.push({ row: line, message: ex.message });
        }
    }
    return { templates, errors, warnings, parts: partsOf(columns) };
}

/**
 * Which of our columns the sheet has, mapped to the sheet's (lower-case) header.
 *
 * @param {string[]} headers
 * @returns {Map.<string, string>} Column key to header.
 */
function resolveColumns(headers) {
    const present = new Set(headers);
    const columns = new Map();
    for (const [key, aliases] of Object.entries(CSV_COLUMNS)) {
        const header = aliases.find((alias) => present.has(alias));
        if (header) {
            columns.set(key, header);
        }
    }
    return columns;
}

/**
 * The template parts the sheet defines. A part without a column stays as it is in the target.
 *
 * @param {Map.<string, string>} columns
 * @returns {string[]}
 */
function partsOf(columns) {
    const parts = ['BODY'];
    if (columns.has('header')) {
        parts.push('HEADER');
    }
    if (columns.has('footer')) {
        parts.push('FOOTER');
    }
    for (const [key, type] of BUTTON_COLUMNS) {
        if (columns.has(key)) {
            parts.push(`BUTTON:${type}`);
        }
    }
    return parts;
}

/**
 * The variables of a text, each once, in the order they first appear.
 *
 * @param {string} text
 * @returns {string[]}
 */
function variablesOf(text) {
    return [...new Set(text.matchAll(VARIABLE).map(([, variable]) => variable))];
}

/**
 * Highest variable number of a text with numbered variables (0 = none).
 *
 * @param {string} text
 * @returns {number}
 */
function variableCount(text) {
    return Math.max(0, ...variablesOf(text).map(Number));
}

/**
 * Variable format of a row, from the variables in its body and header: all numbered (`{{1}}`) →
 * POSITIONAL, all named (`{{first_name}}`) → NAMED. No variables → POSITIONAL.
 *
 * @param {string[]} texts
 * @returns {'POSITIONAL'|'NAMED'}
 */
function parameterFormatOf(texts) {
    const variables = texts.flatMap((text) => variablesOf(text));
    if (variables.every((variable) => NUMBERED_VARIABLE.test(variable))) {
        return 'POSITIONAL';
    }
    if (variables.every((variable) => NAMED_VARIABLE.test(variable))) {
        return 'NAMED';
    }
    throw new Error(
        'variables must be all numbered like {{1}} or all named in lower case like {{first_name}} ' +
            `(letters, digits, _), found ${variables.map((variable) => `{{${variable}}}`).join(', ')}`,
    );
}

/**
 * Problems found in one row: errors leave the row out, warnings only inform.
 *
 * @typedef {object} RowNotes
 * @property {string[]} errors
 * @property {string[]} warnings
 */

/**
 * @param {string[]} variables
 * @returns {string}
 */
function variableList(variables) {
    return variables.map((variable) => `{{${variable}}}`).join(', ');
}

/**
 * Reads `name=value|other=value` examples for named variables (any order). A variable without an
 * example is an error; an unknown name, a name given twice or an unreadable part only a warning.
 *
 * @param {string} cell
 * @param {string[]} names - Variables of the text.
 * @param {string} column - For the messages.
 * @param {RowNotes} notes
 * @returns {{param_name: string, example: string}[]} In the order of `names`.
 */
function namedExamples(cell, names, column, notes) {
    const examples = new Map();
    const parts = cell
        .split('|')
        .map((item) => item.trim())
        .filter(Boolean);
    for (const part of parts) {
        const separator = part.indexOf('=');
        const name = separator === -1 ? '' : part.slice(0, separator).trim();
        const example = separator === -1 ? '' : part.slice(separator + 1).trim();
        if (!name || !example) {
            notes.warnings.push(`${column}: "${part}" is not name=value, ignored`);
        } else if (!names.includes(name)) {
            notes.warnings.push(`${column}: {{${name}}} is not in the text, ignored`);
        } else if (examples.has(name)) {
            notes.warnings.push(`${column}: ${name} is given twice, the first one is used`);
        } else {
            examples.set(name, example);
        }
    }
    const missing = names.filter((name) => !examples.has(name));
    if (missing.length > 0) {
        notes.errors.push(
            `${column}: no example for ${variableList(missing)} ` +
                '(write name=value, separated by |, e.g. "first_name=Jane|order_id=A-1234")',
        );
    }
    return names.map((name) => ({ param_name: name, example: examples.get(name) ?? '' }));
}

/**
 * Reads `value|value` examples for numbered variables `{{1}}`…`{{count}}`, in that order. A
 * variable without an example is an error; examples beyond `count` are only a warning.
 *
 * @param {string} cell
 * @param {number} count - Highest variable number of the text (0 = none).
 * @param {string} column - For the messages.
 * @param {RowNotes} notes
 * @returns {string[]} `count` examples.
 */
function numberedExamples(cell, count, column, notes) {
    const examples = cell === '' ? [] : cell.split('|').map((example) => example.trim());
    const missing = Array.from({ length: count }, (_, index) => index + 1).filter(
        (number) => (examples.at(number - 1) ?? '') === '',
    );
    if (missing.length > 0) {
        notes.errors.push(
            `${column}: no example for ${variableList(missing.map(String))} ` +
                '(one per variable in the order {{1}}, {{2}}, …, separated by |)',
        );
    }
    const extra = examples.slice(count).filter(Boolean).length;
    if (extra > 0) {
        notes.warnings.push(
            count === 0
                ? `${column}: the text has no variables, the example(s) are ignored`
                : `${column}: ${extra} example(s) more than the text's ${count} variable(s), ignored`,
        );
    }
    return Array.from({ length: count }, (_, index) => examples[index] ?? '');
}

/**
 * Splits `label|value` cells (URL and call buttons).
 *
 * @param {string} cell
 * @param {string} column - For the error message.
 * @returns {[string, string]}
 */
function splitPair(cell, column) {
    const separator = cell.indexOf('|');
    const label = separator === -1 ? '' : cell.slice(0, separator).trim();
    const value = separator === -1 ? '' : cell.slice(separator + 1).trim();
    if (!label || !value) {
        throw new Error(`${column}: write label|value, e.g. "Track|https://example.com/{{1}}"`);
    }
    return [label, value];
}

/**
 * @param {(key: string) => string} value
 * @param {'POSITIONAL'|'NAMED'} format
 * @param {RowNotes} notes
 * @returns {object|undefined} BODY component.
 */
function bodyComponent(value, format, notes) {
    const text = value('body');
    const body = { type: 'BODY', text };
    if (format === 'NAMED') {
        const names = variablesOf(text);
        if (names.length > 0) {
            body.example = {
                body_text_named_params: namedExamples(
                    value('examples'),
                    names,
                    'Body examples',
                    notes,
                ),
            };
        }
        return body;
    }
    const count = variableCount(text);
    const examples = numberedExamples(value('examples'), count, 'Body examples', notes);
    if (count > 0) {
        body.example = { body_text: [examples] };
    }
    return body;
}

/**
 * @param {(key: string) => string} value
 * @param {'POSITIONAL'|'NAMED'} format
 * @param {RowNotes} notes
 * @returns {object|undefined} HEADER component (text only), or none for an empty cell.
 */
function headerComponent(value, format, notes) {
    const text = value('header');
    const example = value('headerExample');
    if (!text) {
        if (example) {
            notes.warnings.push('Header example: the row has no header, the example is ignored');
        }
        return;
    }
    const header = { type: 'HEADER', format: 'TEXT', text };
    if (format === 'NAMED') {
        const names = variablesOf(text);
        if (names.length > 1) {
            throw new Error('Header: at most one variable');
        }
        if (names.length === 1) {
            header.example = {
                header_text_named_params: namedExamples(example, names, 'Header example', notes),
            };
        } else if (example) {
            notes.warnings.push(
                'Header example: the header has no variable, the example is ignored',
            );
        }
        return header;
    }
    const count = variableCount(text);
    if (count > 1 || (count === 1 && !text.includes('{{1}}'))) {
        throw new Error('Header: at most one variable, written {{1}}');
    }
    if (count === 1 && example) {
        header.example = { header_text: [example] };
    } else if (count === 1) {
        notes.errors.push('Header example: no example for {{1}}');
    } else if (example) {
        notes.warnings.push('Header example: the header has no variable, the example is ignored');
    }
    return header;
}

/**
 * @param {(key: string) => string} value
 * @returns {object|undefined} FOOTER component, or none for an empty cell.
 */
function footerComponent(value) {
    const text = value('footer');
    if (!text) {
        return;
    }
    if (text.includes('{{')) {
        throw new Error('Footer: variables are not allowed');
    }
    return { type: 'FOOTER', text };
}

/**
 * @param {(key: string) => string} value
 * @param {RowNotes} notes
 * @returns {object|undefined} BUTTONS component, or none when all button cells are empty.
 */
function buttonsComponent(value, notes) {
    const buttons = value('quickReplies')
        .split('|')
        .map((label) => label.trim())
        .filter(Boolean)
        .map((text) => ({ type: 'QUICK_REPLY', text }));
    const example = value('urlExample');
    if (value('urlButton')) {
        const [text, url] = splitPair(value('urlButton'), 'URL button');
        if (!/^https?:\/\//.test(url)) {
            throw new Error('URL button: the URL must start with https:// or http://');
        }
        const variables = variablesOf(url);
        const button = { type: 'URL', text, url };
        if (variables.length > 0) {
            if (variables.length > 1 || variables[0] !== '1' || !url.endsWith('{{1}}')) {
                throw new Error('URL button: only one variable, {{1}} at the very end of the URL');
            }
            if (example) {
                button.example = [url.replace('{{1}}', () => example)];
            } else {
                notes.errors.push('URL example: no example for {{1}} of the URL button');
            }
        } else if (example) {
            notes.warnings.push('URL example: the URL has no variable, the example is ignored');
        }
        buttons.push(button);
    } else if (example) {
        notes.warnings.push('URL example: the row has no URL button, the example is ignored');
    }
    if (value('callButton')) {
        const [text, phone] = splitPair(value('callButton'), 'Call button');
        const phoneNumber = phone.replaceAll(/[\s()-]/g, '');
        if (!/^\+\d{6,15}$/.test(phoneNumber)) {
            throw new Error('Call button: phone number with country code, e.g. +15550100');
        }
        buttons.push({ type: 'PHONE_NUMBER', text, phone_number: phoneNumber });
    }
    return buttons.length > 0 ? { type: 'BUTTONS', buttons } : undefined;
}

/**
 * @param {Object.<string, string>} row
 * @param {Map.<string, string>} columns - From `resolveColumns`.
 * @returns {{template: import('./normalize.js').Template, warnings: string[]}}
 */
function templateFromRow(row, columns) {
    const value = (key) =>
        columns.has(key)
            ? String(row[columns.get(key)] ?? '')
                  .replaceAll(/\r\n?/g, '\n')
                  .trim()
            : '';
    const name = value('name');
    const language = value('language');
    const category = value('category');
    if (!name || !language || !category || !value('body')) {
        throw new Error('template name, language, category and body text are all required');
    }
    assertSafeIdentity({ name, language });
    if (category.toUpperCase() === 'AUTHENTICATION') {
        throw new Error('authentication (OTP) templates are not supported yet');
    }
    const format = parameterFormatOf([value('body'), value('header')]);
    /**
    @type {RowNotes}
     */
    const notes = { errors: [], warnings: [] };
    const components = [
        headerComponent(value, format, notes),
        bodyComponent(value, format, notes),
        footerComponent(value),
        buttonsComponent(value, notes),
    ].filter(Boolean);
    if (notes.errors.length > 0) {
        throw new Error(notes.errors.join('; '));
    }
    return {
        template: normalizeTemplate({
            name,
            language,
            category,
            parameter_format: format,
            components,
        }),
        warnings: notes.warnings,
    };
}

/**
 * Header row written by `templatesToCsv`: every column the importer reads.
 */
const EXPORT_HEADERS = [
    ['name', 'Template name'],
    ['category', 'Category'],
    ['language', 'Language'],
    ['body', 'Body'],
    ['examples', 'Body examples'],
    ['header', 'Header'],
    ['headerExample', 'Header example'],
    ['footer', 'Footer'],
    ['quickReplies', 'Quick replies'],
    ['urlButton', 'URL button'],
    ['urlExample', 'URL example'],
    ['callButton', 'Call button'],
];

/**
 * @param {{param_name: string, example: string}[]|undefined} parameters
 * @returns {string} `name=value|other=value`.
 */
function namedCell(parameters) {
    return (parameters ?? []).map((item) => `${item.param_name}=${item.example}`).join('|');
}

/**
 * Cells of the buttons of a template (quick replies, one URL button, one call button).
 *
 * @param {object[]} buttons
 * @param {Object.<string, string>} cells - Updated in place.
 * @returns {void}
 */
function buttonCells(buttons, cells) {
    const quickReplies = [];
    for (const button of buttons) {
        if (button.type === 'QUICK_REPLY') {
            quickReplies.push(button.text);
        } else if (button.type === 'URL' && !cells.urlButton) {
            cells.urlButton = `${button.text}|${button.url}`;
            if (String(button.url).endsWith('{{1}}')) {
                const prefix = button.url.slice(0, -'{{1}}'.length);
                const example = String(button.example?.[0] ?? '');
                cells.urlExample = example.startsWith(prefix) ? example.slice(prefix.length) : '';
            }
        } else if (button.type === 'PHONE_NUMBER' && !cells.callButton) {
            cells.callButton = `${button.text}|${button.phone_number}`;
        } else {
            throw new Error(
                ['URL', 'PHONE_NUMBER'].includes(button.type)
                    ? `more than one ${button.type} button cannot be written to CSV`
                    : `${button.type} buttons cannot be written to CSV`,
            );
        }
    }
    cells.quickReplies = quickReplies.join('|');
}

/**
 * Fills the cells of one template component. Throws for what the columns cannot hold.
 *
 * @param {object} component
 * @param {Object.<string, string>} cells - Updated in place.
 * @param {boolean} isNamed - The template uses named variables.
 * @returns {void}
 */
function componentCells(component, cells, isNamed) {
    switch (component.type) {
        case 'HEADER': {
            if (component.format !== 'TEXT') {
                throw new Error(`${component.format ?? 'this'} headers cannot be written to CSV`);
            }
            cells.header = component.text ?? '';
            cells.headerExample = isNamed
                ? namedCell(component.example?.header_text_named_params)
                : (component.example?.header_text?.[0] ?? '');
            return;
        }
        case 'BODY': {
            cells.body = component.text ?? '';
            cells.examples = isNamed
                ? namedCell(component.example?.body_text_named_params)
                : (component.example?.body_text?.[0] ?? []).join('|');
            return;
        }
        case 'FOOTER': {
            cells.footer = component.text ?? '';
            return;
        }
        case 'BUTTONS': {
            buttonCells(component.buttons ?? [], cells);
            return;
        }
        default: {
            throw new Error(`${component.type} components cannot be written to CSV`);
        }
    }
}

/**
 * The CSV cells of one template, keyed like `CSV_COLUMNS`. Throws for what the columns cannot hold.
 *
 * @param {import('./normalize.js').Template} template - Normalized.
 * @returns {Object.<string, string>}
 */
function cellsOf(template) {
    const reason = unsupportedReason(template);
    if (reason) {
        throw new Error(reason);
    }
    const isNamed = template.parameter_format === 'NAMED';
    const cells = Object.fromEntries(EXPORT_HEADERS.map(([key]) => [key, '']));
    Object.assign(cells, {
        name: template.name ?? '',
        category: template.category ?? '',
        language: template.language ?? '',
    });
    const components = template.components ?? [];
    for (const component of components) {
        componentCells(component, cells, isNamed);
    }
    return cells;
}

/**
 * True when the template read back from its CSV row is the same template. The variable format only
 * counts when the template has variables (a row without variables always reads as POSITIONAL).
 *
 * @param {import('./normalize.js').Template} original
 * @param {import('./normalize.js').Template} parsed
 * @returns {boolean}
 */
function isSameTemplate(original, parsed) {
    const hasVariables = JSON.stringify(original.components ?? []).includes('{{');
    const content = (template) =>
        comparableContent({
            ...template,
            parameter_format: hasVariables ? template.parameter_format : undefined,
        });
    return (
        templateKey(original) === templateKey(parsed) &&
        original.category === parsed.category &&
        content(original) === content(parsed)
    );
}

/**
 * Quotes a CSV field when needed (RFC 4180).
 *
 * @param {string} field
 * @returns {string}
 */
function csvField(field) {
    return /[",\r\n]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field;
}

/**
 * Writes templates as CSV with the columns the importer reads (`import --csv` / `deploy --csv`), so
 * the file can be edited in a spreadsheet and read back. Every exported row reads back as exactly the
 * same template; templates the columns cannot hold are listed in `skipped` instead (media headers,
 * carousels, authentication, other button types, more than one URL or call button, a `|` inside a
 * label or example, missing examples, …).
 *
 * @param {object[]} templates - Templates from files, a backup set or the Graph API.
 * @returns {{csv: string, skipped: {name: string, language: string, reason: string}[]}} `csv` has a
 * header row and LF line endings, without a byte-order mark.
 */
export function templatesToCsv(templates) {
    const columns = resolveColumns(EXPORT_HEADERS.map(([, header]) => header.toLowerCase()));
    const lines = [EXPORT_HEADERS.map(([, header]) => csvField(header)).join(',')];
    const skipped = [];
    for (const raw of templates) {
        const template = normalizeTemplate(raw);
        try {
            const cells = cellsOf(template);
            const row = Object.fromEntries(
                EXPORT_HEADERS.map(([key, header]) => [header.toLowerCase(), cells[key]]),
            );
            let parsed;
            try {
                ({ template: parsed } = templateFromRow(row, columns));
            } catch (ex) {
                throw new Error(`it would not read back: ${ex.message}`, { cause: ex });
            }
            if (!isSameTemplate(template, parsed)) {
                throw new Error(
                    'it would read back differently (e.g. a | inside a label or example, spaces ' +
                        'around a text, or buttons in another order)',
                );
            }
            lines.push(EXPORT_HEADERS.map(([key]) => csvField(cells[key])).join(','));
        } catch (ex) {
            skipped.push({ name: template.name, language: template.language, reason: ex.message });
        }
    }
    return { csv: `${lines.join('\n')}\n`, skipped };
}

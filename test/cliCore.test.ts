import * as assert from 'node:assert/strict';
import test from 'node:test';
import { buildStartRequest, exitCodeFor, helpText, parseArguments } from '../src/cliCore';

test('general help documents every command and agent run option', () => {
    const help = helpText();
    for (const value of ['status', 'config', 'profiles', 'run', 'output', 'wait', 'stop']) assert.match(help, new RegExp(value));
    for (const flag of ['--test', '--module', '--goal', '--profile', '--no-profiles', '--property', '--arg', '--recursive', '--clean-reports', '--no-clean-reports']) {
        assert.match(help, new RegExp(flag));
    }
});

test('parses persistent multi-profile selection and clearing', () => {
    const selected = parseArguments(['profiles', '--profile', 'local', '--profile', 'parallel']);
    assert.deepEqual(selected.options.get('profile'), ['local', 'parallel']);
    const cleared = parseArguments(['profiles', '--clear']);
    assert.equal(cleared.options.has('clear'), true);
    assert.throws(() => parseArguments(['profiles', '--clear', '--profile', 'local']), /cannot|clear/i);
});

test('command help documents wait inputs', () => {
    assert.match(helpText('wait'), /wait --run <id> --timeout <seconds>/);
});

test('run distinguishes omitted, empty, and explicit profile lists', () => {
    const profiles = (...args: string[]) => buildStartRequest(parseArguments(['run', ...args]).options).profiles;
    assert.equal(profiles(), undefined);
    assert.deepEqual(profiles('--no-profiles'), []);
    assert.deepEqual(profiles('--profile', 'ci', '--profile', 'parallel'), ['ci', 'parallel']);
    assert.throws(() => profiles('--profile', 'ci', '--no-profiles'), /cannot be used together/);
});

test('parses repeatable run options and report preservation', () => {
    const parsed = parseArguments(['run', '--test', 'OneTest', '--test', 'TwoTest#works', '--property', 'HEADLESS=true', '--no-clean-reports']);
    assert.deepEqual(buildStartRequest(parsed.options), {
        scope: { kind: 'tests', selectors: ['OneTest', 'TwoTest#works'], moduleKey: undefined },
        goals: undefined,
        profiles: undefined,
        properties: { HEADLESS: 'true' },
        additionalArgs: undefined,
        nonRecursive: undefined,
        cleanReports: false,
        label: undefined,
    });
});

test('requests a recursive run and forwards long Maven options verbatim', () => {
    const parsed = parseArguments(['run', '--recursive', '--arg', '--projects', '--arg', ':consumer', '--arg', '--also-make']);
    const request = buildStartRequest(parsed.options);
    assert.equal(request.nonRecursive, false);
    assert.deepEqual(request.additionalArgs, ['--projects', ':consumer', '--also-make']);
});

test('validates wait arguments and conflicting cleanup flags', () => {
    assert.throws(() => parseArguments(['wait', '--run', 'abc']), /--timeout is required/);
    assert.throws(() => parseArguments(['wait', '--run', 'abc', '--timeout', '0']), /positive integer/);
    const conflicting = parseArguments(['run', '--clean-reports', '--no-clean-reports']);
    assert.throws(() => buildStartRequest(conflicting.options), /cannot be used together/);
    assert.equal(exitCodeFor('RUN_WAIT_TIMEOUT'), 5);
});

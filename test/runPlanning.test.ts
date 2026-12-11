import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildAgentRunArgs,
    determineRunOutcome,
    ensureNonRecursiveArgs,
    MavenExecutionRecord,
    reportsStillMatchLastRun,
    resolveRunProfiles,
    shouldPersistRun,
} from '../src/runPlanning';

const execution = (exitCode: number): MavenExecutionRecord => ({
    moduleKey: 'module',
    moduleDir: '/module',
    exitCode,
});

test('adds non-recursive mode only to scoped Maven commands', () => {
    assert.deepEqual(ensureNonRecursiveArgs(['mvn', 'clean', 'test'], true), ['mvn', '-N', 'clean', 'test']);
    assert.deepEqual(ensureNonRecursiveArgs(['mvn', '-N', 'test'], true), ['mvn', '-N', 'test']);
    assert.deepEqual(ensureNonRecursiveArgs(['mvn', '--non-recursive', 'test'], true), ['mvn', '--non-recursive', 'test']);
    assert.deepEqual(ensureNonRecursiveArgs(['mvn', 'test'], false), ['mvn', 'test']);
});

test('agent profiles are independent of the interactive selection', () => {
    const settings = { defaultProfiles: ['manual'], agentDefaultProfiles: ['ci'] };
    assert.deepEqual(resolveRunProfiles({ ...settings, agentDefaultProfiles: [] }, 'agent'), []);
    assert.deepEqual(resolveRunProfiles(settings, 'agent'), ['ci']);
    assert.deepEqual(resolveRunProfiles(settings, 'agent', ['parallel']), ['parallel']);
    assert.deepEqual(resolveRunProfiles(settings, 'agent', []), []);
    assert.deepEqual(resolveRunProfiles(settings, 'webview'), ['manual']);
    assert.deepEqual(resolveRunProfiles(settings, 'testing-api'), ['manual']);
    assert.deepEqual(resolveRunProfiles(settings, undefined), ['manual']);
});

test('scoped agent runs honor the automatic flag and preserve explicit Maven arguments', () => {
    const args = ['mvn', '-Dtest=Example#works', 'test'];
    const properties = ['-Dnote=--projects', '-fae'];
    assert.deepEqual(buildAgentRunArgs(args, properties, true), ['mvn', '-N', ...properties, ...args.slice(1)]);
    assert.deepEqual(buildAgentRunArgs(args, [], false), args);
    for (const enabled of [true, false]) {
        assert.deepEqual(buildAgentRunArgs(args, ['-N'], enabled), ['mvn', '-N', ...args.slice(1)]);
    }
});

test('reactor flags from the request or configured command suppress automatic -N', () => {
    const selector = '-Dtest=VerifyEmailTest#shouldOpenVerifyEmailPageAfterCredentials';
    for (const flags of [
        ['-f', '../pom.xml', '-pl', ':consumer', '-am'],
        ['-pl', ':consumer'], ['--projects=:consumer'], ['--projects', ':consumer'],
        ['-am'], ['--also-make'], ['-f', '../pom.xml'], ['--file=../pom.xml'], ['--file', '../pom.xml'],
    ]) {
        const expected = ['mvn', ...flags, selector, 'test'];
        assert.deepEqual(buildAgentRunArgs(['mvn', selector, 'test'], flags, true), expected);
        assert.deepEqual(buildAgentRunArgs(expected, [], true), expected);
    }
});

test('uses cancelled > failed > completed outcome precedence', () => {
    assert.equal(determineRunOutcome(false, [execution(0)]), 'completed');
    assert.equal(determineRunOutcome(false, [execution(1), execution(0)]), 'failed');
    assert.equal(determineRunOutcome(true, [execution(1)]), 'cancelled');
    assert.equal(determineRunOutcome(false, []), 'completed');
});

test('history keeps failed and cancelled runs even without XML results', () => {
    assert.equal(shouldPersistRun('completed', 0), false);
    assert.equal(shouldPersistRun('completed', 1), true);
    assert.equal(shouldPersistRun('failed', 0), true);
    assert.equal(shouldPersistRun('cancelled', 0), true);
});

test('delayed watcher events preserve the outcome only for unchanged run reports', () => {
    const previous = [{ suiteName: 'Example', xmlPath: '/module/target/TEST-Example.xml', testCases: [] }];
    assert.equal(reportsStillMatchLastRun(previous, previous), true);
    assert.equal(reportsStillMatchLastRun([], previous), false);
    assert.equal(reportsStillMatchLastRun(previous, [...previous, { ...previous[0], xmlPath: '/module/target/TEST-Other.xml' }]), false);
    assert.equal(reportsStillMatchLastRun(
        [{ ...previous[0], suiteName: 'Changed' }],
        previous,
    ), false);
    assert.equal(reportsStillMatchLastRun(
        previous,
        [{ ...previous[0], testCases: [{
            className: 'Example', methodName: 'blocked', status: 'skipped', durationMs: 0,
            failureMessage: undefined, failureType: undefined, stackTrace: undefined,
            systemOut: undefined, systemErr: undefined, synthetic: true,
        }] }],
    ), true);
});

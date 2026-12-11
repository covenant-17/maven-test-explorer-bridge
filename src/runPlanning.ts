import type { CustomTestNode } from './customTestModel';
import type { RunSource } from './agentProtocol';
import type { ExtensionSettings } from './settings';

export type RunOutcome = 'completed' | 'failed' | 'cancelled';

export interface TestPlan {
    readonly total: number;
    readonly approximate: boolean;
    readonly testsByClass: ReadonlyMap<string, number>;
}

export function buildTestPlan(nodes: ReadonlyMap<string, CustomTestNode>, selectedIds: readonly string[]): TestPlan {
    let total = 0;
    let approximate = false;
    const testsByClass = new Map<string, number>();
    const moduleByClass = new Map<string, string>();
    const ambiguousClasses = new Set<string>();
    for (const id of new Set(selectedIds)) {
        const node = nodes.get(id);
        if (node?.kind !== 'virtualMethod' && !(node?.kind === 'method' && !node.hasVirtualInvocations)) {
            continue;
        }
        total++;
        approximate ||= !!node.dynamicInvocations;
        if (node.fqcn) {
            const owner = moduleByClass.get(node.fqcn);
            if (owner !== undefined && owner !== node.moduleId) {
                ambiguousClasses.add(node.fqcn);
            }
            testsByClass.set(node.fqcn, (testsByClass.get(node.fqcn) ?? 0) + 1);
            moduleByClass.set(node.fqcn, node.moduleId);
        }
    }
    // Surefire console summaries cannot disambiguate the same FQCN in two reactor modules.
    for (const name of ambiguousClasses) testsByClass.delete(name);
    return { total, approximate, testsByClass };
}

export interface MavenExecutionRecord {
    readonly moduleKey: string;
    readonly moduleDir: string;
    readonly exitCode: number;
}

export function ensureNonRecursiveArgs(args: readonly string[], enabled: boolean): string[] {
    if (!enabled || args.includes('-N') || args.includes('--non-recursive') || args.length === 0) {
        return [...args];
    }
    return [args[0], '-N', ...args.slice(1)];
}

const reactorOptions = new Set(['-pl', '--projects', '-am', '--also-make', '-f', '--file']);

export function resolveRunProfiles(
    settings: Pick<ExtensionSettings, 'agentDefaultProfiles' | 'defaultProfiles'>,
    source: RunSource | undefined,
    requested?: readonly string[],
): readonly string[] {
    return source === 'agent' ? requested ?? settings.agentDefaultProfiles : settings.defaultProfiles;
}

export function buildAgentRunArgs(baseArgs: readonly string[], extraArgs: readonly string[], nonRecursive: boolean): string[] {
    if (baseArgs.length === 0) return [];
    const [executable, ...configuredArgs] = baseArgs;
    const args = [...extraArgs, ...configuredArgs];
    const hasReactorOption = args.some(arg => reactorOptions.has(arg.split('=', 1)[0]));
    return ensureNonRecursiveArgs([executable, ...args], nonRecursive && !hasReactorOption);
}

export function determineRunOutcome(
    cancelled: boolean,
    executions: readonly MavenExecutionRecord[],
): RunOutcome {
    if (cancelled) {
        return 'cancelled';
    }
    return executions.some((execution) => execution.exitCode !== 0) ? 'failed' : 'completed';
}

export function shouldPersistRun(outcome: RunOutcome, suiteCount: number): boolean {
    return suiteCount > 0 || outcome !== 'completed';
}

export function reportsStillMatchLastRun(
    changedResults: readonly SuiteResult[],
    lastRunResults: readonly SuiteResult[],
): boolean {
    if (changedResults.length === 0 || changedResults.length !== lastRunResults.length) {
        return false;
    }
    const previousByPath = new Map(lastRunResults.map((suite) => [reportKey(suite.xmlPath), suite]));
    return changedResults.every((suite) => {
        const previous = previousByPath.get(reportKey(suite.xmlPath));
        return previous !== undefined
            && JSON.stringify(withoutSyntheticCases(previous)) === JSON.stringify(withoutSyntheticCases(suite));
    });
}

function withoutSyntheticCases(suite: SuiteResult): SuiteResult {
    return {
        ...suite,
        testCases: suite.testCases.filter((testCase) => !testCase.synthetic),
    };
}

function reportKey(xmlPath: string): string {
    const normalized = path.normalize(xmlPath);
    return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}
import * as path from 'path';
import type { SuiteResult } from './surefireParser';

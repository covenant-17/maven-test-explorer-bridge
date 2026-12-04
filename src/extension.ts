import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { MavenOutputChannel } from './outputChannel';
import { findMavenModules, MavenModule } from './mavenProjectDetector';
import {
    buildReactorGroups,
    buildMavenProfileCatalog,
    dedupeMavenModules,
    isPathInside,
    moduleItemId,
    moduleKeyForDir,
    parseMavenPom,
    resolveModuleForResult,
} from './mavenModule';
import { ModuleTestIndex, sourcePathKey, type TestClassInfo } from './javaTestScanner';
import { findTestFiles } from './workspaceTestScanner';
import { parseReportFile, SuiteResult, TestCaseResult } from './surefireParser';
import { InlineTestBridge } from './inlineTestBridge';
import { publishResults } from './resultPublisher';
import {
    buildRerunFailedArgs,
    buildRunAllArgs,
    buildRunClassArgs,
    clearReportDirectories,
    resolveExecutable,
    runMaven,
    tokenizeArgs,
} from './mavenRunner';
import { readSettings } from './settings';
import { buildAgentRunArgs, determineRunOutcome, ensureNonRecursiveArgs, MavenExecutionRecord, reportsStillMatchLastRun } from './runPlanning';
import { fullPathForNode } from './sourceReference';
import {
    CMD_REVEAL_IN_CUSTOM_EXPLORER,
    CMD_CONFIGURE_TREE_PARTS,
    CMD_CONFIGURE_LIST_PARTS,
    CMD_CLEAN_REPORTS,
    CMD_COPY_AGENT_SETUP,
    CMD_CLEAR_RESULTS,
    CMD_CLEAR_RESULTS_AND_HISTORY,
    CMD_COLLAPSE_ALL,
    CMD_EXPAND_ALL,
    CMD_REFRESH_TESTS,
    CMD_RERUN_FAILED,
    CMD_RUN_ALL_TESTS,
    CMD_STOP_RUN,
    CMD_SHOW_HISTORY,
    CMD_SORT_BY_DURATION,
    CMD_SORT_BY_DURATION_ASC,
    CMD_SORT_BY_DURATION_DESC,
    CMD_SORT_BY_LOCATION,
    CMD_SORT_BY_LOCATION_ASC,
    CMD_SORT_BY_LOCATION_DESC,
    CMD_SORT_BY_NAME,
    CMD_SORT_BY_NAME_ASC,
    CMD_SORT_BY_NAME_DESC,
    CMD_SORT_BY_STATUS,
    CMD_SORT_BY_STATUS_ASC,
    CMD_SORT_BY_STATUS_DESC,
    CMD_SHOW_LIST_VIEW,
    CMD_SHOW_TREE_VIEW,
    CONFIG_DEFAULT_PROFILES,
    CONTROLLER_LABEL,
    EXTENSION_ID,
    OUTPUT_CHANNEL_NAME,
    POM_GLOB,
    RUN_PROFILE_LABEL,
} from './constants';
import { clearHistory, loadHistory, saveRunToHistory, trimHistory, type RunHistoryEntry } from './runHistory';
import { resolveRunResultView } from './runResultView';
import { statusFilterFacets } from './statusFilter';
import {
    buildCustomTree,
    CustomSortDirection,
    CustomSortMode,
    CustomTestNode,
    CustomTreeSnapshot,
    findRunnableClassTargets,
    ModuleClasses,
    nodePathLabel,
} from './customTestModel';
import {
    CUSTOM_VIEW_ID,
    CustomTestWebviewProvider,
    WebviewRunSummary,
} from './customTestWebview';
import {
    CONFIGURABLE_TEST_ROW_PARTS,
    normalizeTestMetadataParts,
    normalizeTestRowParts,
    TEST_METADATA_PART_LABELS,
    TEST_METADATA_PARTS,
    TEST_ROW_PART_LABELS,
    TEST_ROW_PARTS,
    TestMetadataPart,
    TestRowPart,
} from './rowVisibility';
import {
    AgentConfigurationSnapshot,
    AgentRequest,
    AgentStartRunRequest,
    RunSource,
    validateStartRunRequest,
} from './agentProtocol';
import { AgentBridgeServer, removeStaleDescriptors } from './agentBridgeServer';
import { bridgeError, RunCoordinator } from './runCoordinator';
import { buildAgentSetupPacket } from './agentSetup';
import { summarizeAgentRun } from './agentRunResults';
import { ReportChangeTracker } from './reportChangeTracker';
import { resolveActiveMavenProfiles } from './mavenProfileResolver';
import { buildRunProgressLabels } from './runtimeVisuals';
import { formatRunSummary } from './progressOutput';
import { pruneAgentClientCache } from './agentClientCache';

interface RunTarget {
    module: MavenModule;
    scopeModules: readonly MavenModule[];
    mode: 'reactor' | 'module';
    classNames: readonly string[];
    runningNodeIds?: readonly string[];
    expectedTestCount?: number;
}

interface RunInvocationOptions {
    readonly source?: RunSource;
    readonly profiles?: readonly string[];
    readonly goals?: readonly string[];
    readonly extraArgs?: readonly string[];
    readonly nonRecursive?: boolean;
    readonly cleanReports?: boolean;
}

interface FailedClassTarget {
    readonly moduleKey: string;
    readonly fqcn: string;
}

let outputChannel: MavenOutputChannel;
let currentModules: MavenModule[] = [];
let modulesWithClasses: ModuleClasses[] = [];
let sourceIndexes = new Map<string, ModuleTestIndex>();
let discoveryQueue = Promise.resolve();
let currentTree: CustomTreeSnapshot = emptyTree();
let activeFilterExpression = '';
let activeSortMode: CustomSortMode = 'location';
let activeSortDirection: CustomSortDirection = 'asc';
let activeViewMode: 'tree' | 'list' = 'tree';
let selectedNodeId: string | undefined;
let running = false;
let activeCancellationSource: vscode.CancellationTokenSource | undefined;
let runtimeRunningNodeIds = new Set<string>();
let runtimeResultByXmlPath = new Map<string, SuiteResult>();
let activeHistoryEntryDuringRun: RunHistoryEntry | undefined;
let runStartedAt: number | undefined;
let lastRunDurationMs: number | undefined;
let lastRunResults: SuiteResult[] = [];
let lastRunCancelled = false;
let lastRunFailed = false;
let totalRunClasses = 0;
const currentRunClasses = new Set<string>();
const completedRunClasses = new Set<string>();
let selectedNodePersistTimer: ReturnType<typeof setTimeout> | undefined;
const runCoordinator = new RunCoordinator();
let agentBridgeServer: AgentBridgeServer | undefined;
let agentClientLaunchers: { cli: string; mcp: string } | undefined;
let effectiveActiveProfiles: string[] = [];
let activeProfileErrors: string[] = [];
let activeProfilesResolving = false;
let activeProfileResolutionGeneration = 0;
let runStatusBarItem: vscode.StatusBarItem;
let progressUpdateTimer: NodeJS.Timeout | undefined;
let activeViewProgress: vscode.Progress<{ message?: string; increment?: number }> | undefined;
let resolveViewProgress: (() => void) | undefined;

const resultCache = new Map<string, SuiteResult>();
const expandedIds = new Set<string>();
const lastFailedClassTargets = new Map<string, FailedClassTarget>();
const RESULT_CACHE_KEY = 'mavenTestExplorer.resultCache';
const EXPANDED_IDS_KEY = 'mavenTestExplorer.customExpandedIds';
const SELECTED_ID_KEY = 'mavenTestExplorer.customSelectedId';
const FILTER_KEY = 'mavenTestExplorer.customFilter';
const SORT_MODE_KEY = 'mavenTestExplorer.customSortMode';
const SORT_DIRECTION_KEY = 'mavenTestExplorer.customSortDirection';
const VIEW_MODE_KEY = 'mavenTestExplorer.customViewMode';
let treeVisibleParts: readonly TestRowPart[] = TEST_ROW_PARTS;
let listVisibleParts: readonly TestRowPart[] = TEST_ROW_PARTS;
let treeMetadataParts: readonly TestMetadataPart[] = TEST_METADATA_PARTS;
let listMetadataParts: readonly TestMetadataPart[] = TEST_METADATA_PARTS;

let provider: CustomTestWebviewProvider;
let inlineController: vscode.TestController;
let inlineTestBridge: InlineTestBridge;
let inlineResultFingerprint = '';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    outputChannel = new MavenOutputChannel(
        vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, 'log'),
        () => vscode.env.logLevel,
    );
    runStatusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    runStatusBarItem.name = 'Maven Test Explorer Run';
    runStatusBarItem.command = `${CUSTOM_VIEW_ID}.focus`;
    context.subscriptions.push(runStatusBarItem);
    agentClientLaunchers = provisionAgentClients(context);
    void vscode.commands.executeCommand('setContext', 'mavenTestExplorer.running', false);
    context.subscriptions.push(outputChannel);
    outputChannel.debug('[Extension] Maven Test Explorer activating custom view...');

    inlineController = vscode.tests.createTestController(EXTENSION_ID, CONTROLLER_LABEL);
    inlineTestBridge = new InlineTestBridge(inlineController);
    context.subscriptions.push(inlineController);
    inlineController.createRunProfile(
        RUN_PROFILE_LABEL,
        vscode.TestRunProfileKind.Run,
        async (request) => runInlineRequest(context, request),
        true,
    );

    activeFilterExpression = context.workspaceState.get<string>(FILTER_KEY, '');
    activeSortMode = context.workspaceState.get<CustomSortMode>(SORT_MODE_KEY, 'location');
    activeSortDirection = context.workspaceState.get<CustomSortDirection>(SORT_DIRECTION_KEY, 'asc');
    activeViewMode = context.workspaceState.get<'tree' | 'list'>(VIEW_MODE_KEY, 'tree');
    loadRowVisibility();
    selectedNodeId = context.workspaceState.get<string>(SELECTED_ID_KEY);
    for (const id of context.workspaceState.get<string[]>(EXPANDED_IDS_KEY, [])) {
        expandedIds.add(id);
    }

    provider = new CustomTestWebviewProvider(context.extensionUri, {
        refresh: () => refresh(context, true),
        runAll: () => runAll(context),
        stopRun: () => stopRun(),
        rerunFailed: () => rerunFailed(context),
        clearResults: () => clearResults(context, false),
        clearResultsAndHistory: () => clearResults(context, true),
        showHistory: () => showHistory(context),
        selectProfiles: (profiles) => setSelectedProfiles(profiles),
        openProfile: (profile) => openProfile(profile),
        applyFilter: (value) => applyFilter(context, value),
        clearFilter: () => applyFilter(context, ''),
        openNode: (id, target) => openNode(id, target),
        runNode: (id) => runNode(context, id),
        runNodes: (ids) => runNodes(context, ids),
        selectNode: (id) => selectNode(context, id),
        setExpanded: (id, expanded) => setExpanded(context, id, expanded),
        copy: (kind, id) => copyNode(kind, id),
    });
    context.subscriptions.push(vscode.window.registerWebviewViewProvider(CUSTOM_VIEW_ID, provider));

    registerCommands(context);
    registerJavaAutoRefresh(context);
    registerMavenProfileWatcher(context);
    registerReportWatcher(context);
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('mavenTestExplorer.rowLayout')) {
            loadRowVisibility();
            rebuildTree();
        }
        if (event.affectsConfiguration('mavenTestExplorer.maxHistoryEntries')) {
            void trimHistory(context, readSettings().maxHistoryEntries);
        }
        if (event.affectsConfiguration(`mavenTestExplorer.${CONFIG_DEFAULT_PROFILES}`)) {
            rebuildTree();
            void refreshEffectiveProfiles();
        }
        if (event.affectsConfiguration('mavenTestExplorer.additionalArgs')
            || event.affectsConfiguration('mavenTestExplorer.mavenExecutable')
            || event.affectsConfiguration('mavenTestExplorer.preferMavenWrapper')) {
            void refreshEffectiveProfiles();
        }
    }));

    await refresh(context, false);
    if (currentModules.length === 0) {
        vscode.window.showInformationMessage('Maven Test Explorer: No pom.xml detected in workspace.');
    }
    removeStaleDescriptors();
    const workspaceFolders = vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [];
    if (workspaceFolders.length > 0) {
        try {
            agentBridgeServer = new AgentBridgeServer(workspaceFolders, {
                handle: (request) => handleAgentRequest(context, request),
            });
            const descriptor = await agentBridgeServer.start();
            context.subscriptions.push(new vscode.Disposable(() => { void agentBridgeServer?.dispose(); }));
            outputChannel.debug(`[Agent Bridge] Ready for session ${descriptor.sessionId}`);
        } catch (error) {
            agentBridgeServer = undefined;
            outputChannel.error(`[Agent Bridge] Failed to start: ${String(error)}`);
        }
    }
    outputChannel.debug('[Extension] Maven Test Explorer custom view activated.');
}

export function deactivate(): void {
    stopRunProgressIndicators();
    activeCancellationSource?.cancel();
    activeCancellationSource?.dispose();
    activeCancellationSource = undefined;
    void agentBridgeServer?.dispose();
    agentBridgeServer = undefined;
}

function queueDiscovery(work: () => Promise<void>): Promise<void> {
    const result = discoveryQueue.then(work);
    discoveryQueue = result.catch(error => outputChannel.error(`[Discovery] ${String(error)}`));
    return result;
}

function refresh(context: vscode.ExtensionContext, showMessage: boolean): Promise<void> {
    return queueDiscovery(() => refreshWorkspace(context, showMessage));
}

function moduleSourceFiles(module: MavenModule, globs: readonly string[]): Promise<string[]> {
    const nestedDirs = currentModules.filter(candidate => candidate.key !== module.key
        && isPathInside(module.moduleDir, candidate.moduleDir)).map(candidate => candidate.moduleDir);
    return findTestFiles(module.moduleDir, globs, nestedDirs);
}

async function refreshWorkspace(context: vscode.ExtensionContext, showMessage: boolean): Promise<void> {
    const settings = readSettings();
    restoreResultCacheIfNeeded(context);
    currentModules = await discoverModules();
    await migrateLegacyTreeState(context);
    if (pruneResultCacheForModules(currentModules) > 0) {
        await saveResultCache(context);
    }
    const nextModules: ModuleClasses[] = [];
    const nextIndexes = new Map<string, ModuleTestIndex>();
    for (const module of currentModules) {
        const index = new ModuleTestIndex();
        const classes = index.scan(await moduleSourceFiles(module, settings.testSourceGlobs));
        nextModules.push({ module, classes });
        nextIndexes.set(module.key, index);
        outputChannel.debug(`[Discovery] ${module.artifactId}: ${classes.length} test class(es)`);
    }
    sourceIndexes = nextIndexes;
    publishDiscovery(nextModules);
    void refreshEffectiveProfiles();
    if (showMessage) {
        vscode.window.showInformationMessage('Maven Test Explorer: Test tree refreshed.');
    }
}

function publishDiscovery(modules: ModuleClasses[]): void {
    modulesWithClasses = modules;
    inlineTestBridge.buildTree(modules);
    inlineResultFingerprint = '';
    rebuildTree();
}

function rebuildTree(): void {
    const resultView = resolveRunResultView(
        Array.from(resultCache.values()),
        Array.from(runtimeResultByXmlPath.values()),
        runtimeRunningNodeIds,
        running ? activeHistoryEntryDuringRun?.suiteResults : undefined,
    );
    currentTree = buildCustomTree(
        modulesWithClasses,
        resultView.baseResults,
        activeFilterExpression,
        {
            runningNodeIds: resultView.runningNodeIds,
            suiteResults: resultView.runtimeResults,
            sortMode: activeSortMode,
            sortDirection: activeSortDirection,
        },
    );
    if (!selectedNodeId || !currentTree.nodesById.has(selectedNodeId)) {
        selectedNodeId = undefined;
    }
    const activeProfiles = [...readSettings().defaultProfiles];
    const profileCatalog = buildMavenProfileCatalog(
        currentModules,
        [...activeProfiles, ...effectiveActiveProfiles],
    );
    const profileRepositories = profileRepositoriesForSources(profileCatalog.sources);
    provider?.updateState({
        roots: currentTree.filteredRoots,
        availableTags: collectProjectTags(currentTree.roots),
        availableAnnotations: collectProjectAnnotations(currentTree.roots),
        filterFacets: collectFilterFacets(currentTree.roots),
        availableProfiles: profileCatalog.profiles,
        activeProfiles,
        effectiveActiveProfiles,
        activeProfilesResolving,
        activeProfileErrors,
        profileRepositories,
        profileDescriptions: profileCatalog.descriptions,
        profileSources: profileCatalog.sources,
        stats: currentTree.stats,
        filterText: activeFilterExpression,
        filterError: currentTree.filterError,
        expandedIds: Array.from(expandedIds),
        selectedId: selectedNodeId,
        running,
        runSummary: buildWebviewRunSummary(),
        viewMode: activeViewMode,
        sortMode: activeSortMode,
        sortDirection: activeSortDirection,
        treeVisibleParts,
        listVisibleParts,
        treeMetadataParts,
        listMetadataParts,
    });
    void vscode.commands.executeCommand(
        'setContext',
        'mavenTestExplorer.hasExpandedItems',
        activeViewMode === 'list'
            ? currentTree.filteredRoots.some((root) => expandedIds.has(root.id))
            : hasVisibleExpandedItems(currentTree.filteredRoots),
    );
    void vscode.commands.executeCommand('setContext', 'mavenTestExplorer.sortMode', activeSortMode);
    void vscode.commands.executeCommand(
        'setContext',
        'mavenTestExplorer.sortState',
        `${activeSortMode}${activeSortDirection === 'asc' ? 'Asc' : 'Desc'}`,
    );
    void vscode.commands.executeCommand('setContext', 'mavenTestExplorer.viewMode', activeViewMode);
    void vscode.commands.executeCommand('setContext', 'mavenTestExplorer.running', running);
    syncInlineResults();
}

function profileRepositoriesForSources(
    sources: Readonly<Record<string, { pomPath: string; line: number }>>,
): Readonly<Record<string, string>> {
    const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
    return Object.fromEntries(Object.entries(sources).flatMap(([profile, source]) => {
        const owner = workspaceFolders
            .filter((folder) => isPathInside(folder.uri.fsPath, source.pomPath))
            .sort((left, right) => right.uri.fsPath.length - left.uri.fsPath.length)[0];
        return owner ? [[profile, owner.name]] : [];
    }));
}

async function setSelectedProfiles(profiles: readonly string[]): Promise<void> {
    const normalized = Array.from(new Set(profiles.map((profile) => profile.trim()).filter(Boolean)));
    const configuration = vscode.workspace.getConfiguration('mavenTestExplorer');
    await configuration.update(
        CONFIG_DEFAULT_PROFILES,
        normalized,
        vscode.ConfigurationTarget.Workspace,
    );
    rebuildTree();
}

async function refreshEffectiveProfiles(): Promise<void> {
    const generation = ++activeProfileResolutionGeneration;
    const settings = readSettings();
    const reactorRoots = buildReactorGroups(currentModules).map((group) => group.executionModule);
    activeProfilesResolving = reactorRoots.length > 0;
    activeProfileErrors = [];
    rebuildTree();
    const results = await Promise.all(reactorRoots.map(async (module) => {
        const executable = resolveExecutable(settings, module.moduleDir);
        const result = await resolveActiveMavenProfiles(
            module.moduleDir,
            executable,
            settings.defaultProfiles,
            tokenizeArgs(settings.additionalArgs),
        );
        return { module, result };
    }));
    if (generation !== activeProfileResolutionGeneration) return;
    effectiveActiveProfiles = Array.from(new Set(results.flatMap(({ result }) => result.profiles)))
        .sort((left, right) => left.localeCompare(right));
    activeProfileErrors = results
        .filter(({ result }) => result.error)
        .map(({ module, result }) => `${module.artifactId}: ${result.error}`);
    activeProfilesResolving = false;
    for (const error of activeProfileErrors) outputChannel.warn(`[Profiles] ${error}`);
    rebuildTree();
}

async function openProfile(profile: string): Promise<void> {
    const source = buildMavenProfileCatalog(currentModules, []).sources[profile];
    if (!source) {
        vscode.window.showInformationMessage(`Maven Test Explorer: Profile '${profile}' is not declared in a workspace pom.xml.`);
        return;
    }
    const document = await vscode.workspace.openTextDocument(source.pomPath);
    const editor = await vscode.window.showTextDocument(document);
    const position = new vscode.Position(Math.max(0, source.line - 1), 0);
    editor.selection = new vscode.Selection(position, position);
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function syncInlineResults(): void {
    const results = Array.from(resultCache.values());
    const fingerprint = inlineResultsFingerprint(results);
    if (fingerprint === inlineResultFingerprint) {
        return;
    }
    inlineResultFingerprint = fingerprint;
    if (results.length > 0) {
        publishResults(inlineController, inlineTestBridge, results, outputChannel, undefined, true);
    }
}

function inlineResultsFingerprint(results: readonly SuiteResult[]): string {
    return JSON.stringify(results.map((suite) => [
        suite.xmlPath,
        suite.testCases.map((testCase) => [testCase.className, testCase.methodName, testCase.status, testCase.durationMs]),
    ]));
}

async function runInlineRequest(
    context: vscode.ExtensionContext,
    request: vscode.TestRunRequest,
): Promise<void> {
    if (request.include === undefined && (request.exclude?.length ?? 0) === 0) {
        await runAll(context, 'testing-api');
        return;
    }

    const requestedIds = inlineRequestedNodeIds(request);
    if (requestedIds.length > 0) {
        await runNodes(context, requestedIds, 'testing-api');
    } else {
        outputChannel.warn('[Runner] No Maven tests matched the requested VS Code folder/test scope.');
    }
}

function inlineRequestedNodeIds(request: vscode.TestRunRequest): string[] {
    const includedNodes = request.include === undefined
        ? currentTree.roots
        : request.include
            .map((item) => customNodeIdForInlineItem(item))
            .filter((id): id is string => Boolean(id))
            .map((id) => currentTree.nodesById.get(id))
            .filter((node): node is CustomTestNode => Boolean(node));
    const excludedIds = new Set((request.exclude ?? [])
        .map((item) => customNodeIdForInlineItem(item))
        .filter((id): id is string => Boolean(id)));

    const requestedIds = includedNodes.flatMap((node) => subtractExcludedNodes(node, excludedIds).ids);
    return Array.from(new Set(requestedIds));
}

function subtractExcludedNodes(
    node: CustomTestNode,
    excludedIds: ReadonlySet<string>,
): { ids: string[]; containsExclusion: boolean } {
    if (isNodeOrAncestorExcluded(node, excludedIds)) {
        return { ids: [], containsExclusion: true };
    }

    const childResults = node.children.map((child) => subtractExcludedNodes(child, excludedIds));
    if (!childResults.some((result) => result.containsExclusion)) {
        return { ids: [node.id], containsExclusion: false };
    }
    return {
        ids: childResults.flatMap((result) => result.ids),
        containsExclusion: true,
    };
}

function isNodeOrAncestorExcluded(node: CustomTestNode, excludedIds: ReadonlySet<string>): boolean {
    let current: CustomTestNode | undefined = node;
    while (current) {
        if (excludedIds.has(current.id)) {
            return true;
        }
        current = current.parentId ? currentTree.nodesById.get(current.parentId) : undefined;
    }
    return false;
}

function customNodeIdForInlineItem(item: vscode.TestItem): string | undefined {
    for (const node of currentTree.nodesById.values()) {
        if (inlineItemIdForNode(node) === item.id) {
            return node.id;
        }
    }
    if (item.uri && item.range) {
        const sourcePath = path.normalize(item.uri.fsPath).toLocaleLowerCase();
        const line = item.range.start.line + 1;
        for (const node of currentTree.nodesById.values()) {
            if (node.kind === 'method'
                && node.line === line
                && node.sourcePath
                && path.normalize(node.sourcePath).toLocaleLowerCase() === sourcePath) {
                return node.id;
            }
        }
    }
    return currentTree.nodesById.has(item.id) ? item.id : undefined;
}

async function revealInlineItemInCustomExplorer(
    context: vscode.ExtensionContext,
    item: vscode.TestItem | undefined,
): Promise<void> {
    if (!item) {
        return;
    }
    const id = customNodeIdForInlineItem(item);
    const node = id ? currentTree.nodesById.get(id) : undefined;
    if (!node) {
        vscode.window.showInformationMessage('Maven Test Explorer: Test is not present in the custom view.');
        return;
    }

    let parentId = node.parentId;
    while (parentId) {
        expandedIds.add(parentId);
        parentId = currentTree.nodesById.get(parentId)?.parentId;
    }
    selectedNodeId = node.id;
    if (!containsNode(currentTree.filteredRoots, node.id)) {
        activeFilterExpression = '';
    }
    await Promise.all([
        context.workspaceState.update(EXPANDED_IDS_KEY, Array.from(expandedIds)),
        context.workspaceState.update(SELECTED_ID_KEY, selectedNodeId),
        context.workspaceState.update(FILTER_KEY, activeFilterExpression),
    ]);
    rebuildTree();
    await vscode.commands.executeCommand(`${CUSTOM_VIEW_ID}.focus`);
    provider.revealNode(node.id);
}

function containsNode(nodes: readonly CustomTestNode[], id: string): boolean {
    return nodes.some((node) => node.id === id || containsNode(node.children, id));
}

function inlineItemIdForNode(node: CustomTestNode): string | undefined {
    if (node.kind === 'module') {
        return node.moduleId;
    }
    if (node.kind === 'package') {
        return `${node.moduleId}/${node.packageName ?? ''}`;
    }
    if (node.kind === 'class' && node.className !== undefined) {
        return `${node.moduleId}/${node.packageName ?? ''}/${node.className}`;
    }
    if (node.fqcn && node.className !== undefined && node.methodName !== undefined) {
        return `${node.moduleId}/${node.packageName ?? ''}/${node.className}#${node.methodName}`;
    }
    return undefined;
}

function hasVisibleExpandedItems(roots: readonly CustomTestNode[]): boolean {
    const visitNode = (node: CustomTestNode): boolean => {
        if (node.children.length > 0 && expandedIds.has(node.id)) {
            return true;
        }
        return node.children.some(visitNode);
    };
    return roots.some(visitNode);
}

async function runAll(context: vscode.ExtensionContext, source: RunSource = 'webview'): Promise<void> {
    const targets = buildReactorGroups(currentModules).map((group) => ({
        module: group.executionModule,
        scopeModules: group.scopeModules,
        mode: 'reactor' as const,
        classNames: [],
        runningNodeIds: group.scopeModules.flatMap(nodeIdsForModule),
    }));
    await runTargets(context, targets, 'Run All', { source });
}

function collectProjectTags(roots: readonly CustomTestNode[]): string[] {
    const tags = new Set<string>();
    const visitNode = (node: CustomTestNode): void => {
        for (const tag of node.tags) {
            tags.add(`${projectTagNamespace(node)}.${tag}`);
        }
        for (const child of node.children) {
            visitNode(child);
        }
    };
    for (const root of roots) {
        visitNode(root);
    }
    return Array.from(tags).sort((a, b) => a.localeCompare(b));
}

function collectProjectAnnotations(roots: readonly CustomTestNode[]): string[] {
    const annotations = new Set<string>();
    const visitNode = (node: CustomTestNode): void => {
        for (const annotation of node.sourceAnnotations) {
            annotations.add(`${projectTagNamespace(node)}.annotation.${annotation.name.toLocaleLowerCase()}`);
        }
        for (const child of node.children) {
            visitNode(child);
        }
    };
    for (const root of roots) {
        visitNode(root);
    }
    return Array.from(annotations).sort((a, b) => a.localeCompare(b));
}

function collectFilterFacets(roots: readonly CustomTestNode[]): string[][] {
    const facets: string[][] = [];
    const visitNode = (node: CustomTestNode): void => {
        const isTestCase = (node.kind === 'method' || node.kind === 'virtualMethod' || node.kind === 'lifecycle')
            && !node.hasVirtualInvocations;
        if (isTestCase) {
            const values = new Set<string>();
            if (node.counted !== false) {
                for (const facet of statusFilterFacets(node.status)) {
                    values.add(facet);
                }
            }
            for (const tag of new Set(node.tags)) {
                values.add(`@${projectTagNamespace(node)}.${tag}`);
            }
            for (const annotation of node.sourceAnnotations) {
                values.add(
                    `@${projectTagNamespace(node)}.annotation.${annotation.name.toLocaleLowerCase()}=${annotation.value}`,
                );
            }
            facets.push(Array.from(values));
        }
        for (const child of node.children) {
            visitNode(child);
        }
    };
    for (const root of roots) {
        visitNode(root);
    }
    return facets;
}

function projectTagNamespace(node: CustomTestNode): string {
    return path.basename(node.moduleDir).toLocaleLowerCase();
}

async function runNode(context: vscode.ExtensionContext, id: string): Promise<void> {
    const node = currentTree.nodesById.get(id);
    if (!node) {
        return;
    }
    const module = currentModules.find((item) => item.moduleDir === node.moduleDir);
    if (!module) {
        return;
    }
    const classNames = findRunnableClassTargets(node);
    await runTargets(context, [{
        module,
        scopeModules: [module],
        mode: 'module',
        classNames,
        runningNodeIds: collectSubtreeNodeIds(node),
    }], nodePathLabel(node));
}

async function runNodes(
    context: vscode.ExtensionContext,
    ids: readonly string[],
    source: RunSource = 'webview',
): Promise<void> {
    const selectedIds = new Set(ids.filter((id) => currentTree.nodesById.has(id)));
    const nodes = Array.from(selectedIds)
        .map((id) => currentTree.nodesById.get(id))
        .filter((node): node is CustomTestNode => Boolean(node))
        .filter((node) => {
            let parentId = node.parentId;
            while (parentId) {
                if (selectedIds.has(parentId)) {
                    return false;
                }
                parentId = currentTree.nodesById.get(parentId)?.parentId;
            }
            return true;
        });
    if (nodes.length === 0) {
        return;
    }
    const grouped = new Map<string, { module: MavenModule; classNames: string[]; runningNodeIds: string[] }>();
    for (const node of nodes) {
        const module = currentModules.find((item) => item.moduleDir === node.moduleDir);
        if (!module) {
            continue;
        }
        const target = grouped.get(module.moduleDir) ?? { module, classNames: [], runningNodeIds: [] };
        target.classNames.push(...findRunnableClassTargets(node));
        target.runningNodeIds.push(...collectSubtreeNodeIds(node));
        grouped.set(module.moduleDir, target);
    }
    if (grouped.size > 0) {
        const targets = Array.from(grouped.values()).map((target) => ({
            ...target,
            scopeModules: [target.module],
            mode: 'module' as const,
            classNames: Array.from(new Set(target.classNames)),
            runningNodeIds: Array.from(new Set(target.runningNodeIds)),
        }));
        await runTargets(context, targets, `Run ${ids.length} Tests`, { source });
    }
}

async function rerunFailed(context: vscode.ExtensionContext): Promise<void> {
    if (lastFailedClassTargets.size === 0) {
        vscode.window.showInformationMessage('Maven Test Explorer: No failed tests to re-run.');
        return;
    }
    const moduleTargets = new Map<string, { module: MavenModule; classNames: string[]; runningNodeIds: string[] }>();
    for (const failedTarget of lastFailedClassTargets.values()) {
        const module = currentModules.find((candidate) => candidate.key === failedTarget.moduleKey);
        if (!module) {
            outputChannel.warn(`[Runner] Failed test module is no longer available: ${failedTarget.moduleKey}`);
            continue;
        }
        const entry = moduleTargets.get(module.moduleDir) ?? { module, classNames: [], runningNodeIds: [] };
        entry.classNames.push(simpleClassTarget(failedTarget.fqcn));
        entry.runningNodeIds.push(...nodeIdsForFqcn(module.key, failedTarget.fqcn));
        moduleTargets.set(module.moduleDir, entry);
    }
    await runTargets(context, Array.from(moduleTargets.values()).map((target) => ({
        ...target,
        scopeModules: [target.module],
        mode: 'module' as const,
    })), 'Re-run Failed');
}

async function runTargets(
    context: vscode.ExtensionContext,
    targets: readonly RunTarget[],
    historyLabel: string,
    invocation: RunInvocationOptions = {},
): Promise<void> {
    if (running || targets.length === 0) {
        return;
    }
    const executionTargets = targets.map((target) => ({
        ...target,
        expectedTestCount: target.expectedTestCount ?? expectedTestCount(target.runningNodeIds ?? []),
    }));
    const baseSettings = readSettings();
    const defaultCommand = invocation.source === 'agent'
        ? baseSettings.agentDefaultCommand
        : baseSettings.defaultCommand;
    const settings = {
        ...baseSettings,
        defaultProfiles: invocation.profiles ?? baseSettings.defaultProfiles,
        defaultCommand: invocation.goals?.join(' ') ?? defaultCommand,
    };
    const cleanReports = invocation.cleanReports
        ?? (invocation.source === 'agent'
            ? settings.agentClearReportsBeforeRun
            : settings.clearReportsBeforeRun);
    if (settings.showOutputChannel) {
        outputChannel.show(true);
    }
    outputChannel.appendLine(
        `[Runner] Scope: ${executionTargets.length} Maven execution(s), ${currentModules.length} discovered module(s), ${executionTargets.reduce((sum, target) => sum + target.expectedTestCount, 0)} test(s): ${executionTargets.map((target) => target.module.moduleDir).join(', ')}`,
    );
    runCoordinator.start(
        invocation.source ?? 'webview',
        historyLabel,
        expectedClassCount(new Set(executionTargets.flatMap((target) => target.runningNodeIds ?? []))),
    );
    running = true;
    activeHistoryEntryDuringRun = undefined;
    runtimeRunningNodeIds = new Set(executionTargets.flatMap((target) => target.runningNodeIds ?? []));
    runtimeResultByXmlPath = new Map();
    runStartedAt = Date.now();
    lastRunDurationMs = undefined;
    lastRunResults = [];
    lastRunCancelled = false;
    lastRunFailed = false;
    currentRunClasses.clear();
    completedRunClasses.clear();
    totalRunClasses = expectedClassCount(runtimeRunningNodeIds);
    rebuildTree();

    const cancellationSource = new vscode.CancellationTokenSource();
    activeCancellationSource = cancellationSource;
    let cancelled = false;
    const executions: MavenExecutionRecord[] = [];
    const allResults: SuiteResult[] = [];
    const fullRunModuleDirs = new Set<string>();
    const inlineItems = inlineItemsForTargets(executionTargets);
    const inlineRun = inlineController.createTestRun(
        new vscode.TestRunRequest(inlineItems.length > 0 ? inlineItems : undefined),
        historyLabel,
        true,
    );
    const inlinePublishedResultFingerprints = new Map<string, string>();
    for (const item of inlineItems) {
        inlineRun.enqueued(item);
        inlineRun.started(item);
    }

    startRunProgressIndicators();
    try {
        for (const target of executionTargets) {
            if (cleanReports) {
                for (const scopeModule of target.scopeModules) {
                    clearReportDirectories(scopeModule.moduleDir, settings.reportGlobs);
                    outputChannel.debug(`[Runner] Cleared reports in: ${scopeModule.moduleDir}`);
                }
            }

            let args: string[];
            if (target.classNames.length === 0) {
                for (const scopeModule of target.scopeModules) {
                    fullRunModuleDirs.add(scopeModule.moduleDir);
                }
                args = buildRunAllArgs(
                    { ...settings, mavenExecutable: resolveExecutable(settings, target.module.moduleDir) },
                );
            } else if (historyLabel === 'Re-run Failed') {
                args = buildRerunFailedArgs(
                    { ...settings, mavenExecutable: resolveExecutable(settings, target.module.moduleDir) },
                    target.classNames,
                );
            } else {
                args = buildRunClassArgs(
                    { ...settings, mavenExecutable: resolveExecutable(settings, target.module.moduleDir) },
                    normalizeClassTargets(target.classNames).join(','),
                );
            }
            const scoped = target.mode === 'module';
            args = invocation.source === 'agent'
                ? buildAgentRunArgs(args, invocation.extraArgs ?? [], scoped && (invocation.nonRecursive ?? settings.agentNonRecursive))
                : ensureNonRecursiveArgs(args, scoped);
            runCoordinator.setExecution(args, target.module.moduleDir);
            runCoordinator.appendOutput(`[Maven] Running in: ${target.module.moduleDir}\n[Maven] Command: ${args.join(' ')}\n`);
            provider?.updateRunSummary(buildWebviewRunSummary());

            const poller = startRuntimeReportPolling(
                target.scopeModules.map((module) => module.moduleDir),
                settings.reportGlobs,
                (runtimeResults) => {
                    updateCoordinatorResults(mergeSuiteResults(allResults, runtimeResults));
                    publishResults(
                        undefined,
                        inlineTestBridge,
                        runtimeResults,
                        outputChannel,
                        undefined,
                        false,
                        inlineRun,
                        new Map<string, number>(),
                        inlinePublishedResultFingerprints,
                        false,
                    );
                },
            );
            try {
                const result = await runMaven(
                    target.module.moduleDir,
                    args,
                    outputChannel,
                    cancellationSource.token,
                    target.expectedTestCount,
                    {
                        onProcessStarted: (pid) => {
                            runCoordinator.setPid(pid);
                            provider?.updateRunSummary(buildWebviewRunSummary());
                        },
                        onOutput: (text) => runCoordinator.appendOutput(text),
                        onClassStarted: (className) => {
                            currentRunClasses.add(className);
                            runCoordinator.classStarted(className);
                            scheduleRunProgressUpdate();
                        },
                        onClassCompleted: (className) => {
                            currentRunClasses.delete(className);
                            completedRunClasses.add(className);
                            runCoordinator.classCompleted(className);
                            scheduleRunProgressUpdate();
                        },
                    },
                );
                poller.flush();
                executions.push({
                    moduleKey: target.module.key,
                    moduleDir: target.module.moduleDir,
                    exitCode: result.exitCode,
                });
                cancelled = cancelled || result.cancelled;
                const reportedResults = poller.results();
                const suiteResults = result.cancelled
                    ? reportedResults
                    : addSkippedResultsForLifecycleFailures(reportedResults, target.runningNodeIds ?? []);
                allResults.push(...suiteResults);
                updateCoordinatorResults(allResults);
                if (!result.cancelled && result.exitCode !== 0 && reportedResults.length === 0) {
                    markTargetInfrastructureFailure(inlineRun, target, result.exitCode);
                }
                if (result.cancelled) {
                    break;
                }
            } finally {
                poller.dispose();
            }
        }
    } finally {
        try {
            updateResultCache(allResults, fullRunModuleDirs);
            updateFailedClasses(Array.from(resultCache.values()));
            await saveResultCache(context);
            if (settings.runHistoryEnabled) {
                saveRunToHistory(
                    context,
                    allResults,
                    historyLabel,
                    determineRunOutcome(cancelled, executions),
                    executions,
                    {
                        managedSource: invocation.source ?? 'webview',
                        command: runCoordinator.getStatus().run?.command,
                    },
                );
            }
            const failedWithoutReports = !cancelled
                && allResults.length === 0
                && executions.some((execution) => execution.exitCode !== 0);
            if (failedWithoutReports) {
                const exitCodes = executions
                    .filter((execution) => execution.exitCode !== 0)
                    .map((execution) => execution.exitCode)
                    .join(', ');
                void vscode.window.showErrorMessage(
                    `Maven Test Explorer: Maven exited with code ${exitCodes} without producing test reports.`,
                    'Show Output',
                ).then((selection) => {
                    if (selection === 'Show Output') {
                        outputChannel.show(true);
                    }
                });
            }
            if (allResults.length > 0) {
                publishResults(
                    undefined,
                    inlineTestBridge,
                    allResults,
                    outputChannel,
                    undefined,
                    false,
                    inlineRun,
                    new Map<string, number>(),
                    inlinePublishedResultFingerprints,
                    false,
                );
                inlineResultFingerprint = inlineResultsFingerprint(Array.from(resultCache.values()));
            }
        } finally {
            inlineRun.end();
            lastRunDurationMs = runStartedAt === undefined ? undefined : Date.now() - runStartedAt;
            lastRunResults = [...allResults];
            lastRunCancelled = cancelled;
            const outcome = determineRunOutcome(cancelled, executions);
            lastRunFailed = outcome === 'failed';
            outputChannel.appendLine(formatRunSummary(
                outcome,
                summarizeAgentRun(allResults).stats,
                lastRunDurationMs ?? 0,
            ));
            updateCoordinatorResults(allResults);
            runCoordinator.finish(outcome);
            activeHistoryEntryDuringRun = undefined;
            running = false;
            runStartedAt = undefined;
            currentRunClasses.clear();
            runtimeRunningNodeIds = new Set();
            runtimeResultByXmlPath = new Map();
            activeCancellationSource?.dispose();
            activeCancellationSource = undefined;
            stopRunProgressIndicators();
            rebuildTree();
        }
    }
}

function startRunProgressIndicators(): void {
    const completion = new Promise<void>((resolve) => {
        resolveViewProgress = resolve;
    });
    void vscode.window.withProgress(
        {
            location: { viewId: CUSTOM_VIEW_ID },
            title: 'Running Maven tests',
        },
        async (progress) => {
            activeViewProgress = progress;
            updateRunProgressIndicators();
            await completion;
            if (activeViewProgress === progress) {
                activeViewProgress = undefined;
            }
        },
    );
    updateRunProgressIndicators();
}

function scheduleRunProgressUpdate(): void {
    if (progressUpdateTimer) return;
    progressUpdateTimer = setTimeout(() => {
        progressUpdateTimer = undefined;
        updateRunProgressIndicators();
        provider?.updateRunSummary(buildWebviewRunSummary());
    }, 150);
}

function updateRunProgressIndicators(): void {
    if (!running || !runStatusBarItem) {
        return;
    }
    const labels = buildRunProgressLabels(completedRunClasses.size, totalRunClasses);
    runStatusBarItem.text = labels.statusBarText;
    runStatusBarItem.tooltip = labels.tooltip;
    runStatusBarItem.show();
    activeViewProgress?.report({ message: labels.viewMessage });
}

function stopRunProgressIndicators(): void {
    clearTimeout(progressUpdateTimer);
    progressUpdateTimer = undefined;
    runStatusBarItem?.hide();
    const resolve = resolveViewProgress;
    resolveViewProgress = undefined;
    resolve?.();
}

function stopRun(): void {
    if (!running || !activeCancellationSource) {
        return;
    }
    outputChannel.appendLine('[Runner] Stop requested by user.');
    activeCancellationSource.cancel();
}

function expectedTestCount(runningNodeIds: readonly string[]): number {
    const selectedIds = new Set(runningNodeIds);
    let total = 0;
    for (const node of currentTree.nodesById.values()) {
        if (!selectedIds.has(node.id)) {
            continue;
        }
        if (node.counted === false) {
            continue;
        }
        if (node.kind === 'virtualMethod') {
            total++;
        } else if (node.kind === 'method' && !node.hasVirtualInvocations) {
            total++;
        }
    }
    return total;
}

function expectedClassCount(runningNodeIds: ReadonlySet<string>): number {
    const classNames = new Set<string>();
    for (const id of runningNodeIds) {
        const node = currentTree.nodesById.get(id);
        if (node?.fqcn && (node.kind === 'class'
            || node.kind === 'method'
            || node.kind === 'virtualMethod'
            || node.kind === 'lifecycle')) {
            classNames.add(node.fqcn);
        }
    }
    return classNames.size;
}

function buildWebviewRunSummary(): WebviewRunSummary {
    const suiteResults = running
        ? Array.from(runtimeResultByXmlPath.values())
        : (lastRunResults.length > 0 || lastRunCancelled || lastRunFailed
            ? lastRunResults
            : Array.from(resultCache.values()));
    const timing = calculateSuiteTiming(suiteResults);
    const fallbackRunDuration = timing.suiteDurationMs;
    const managedRun = runCoordinator.getStatus().run;
    return {
        currentClasses: Array.from(currentRunClasses).sort((left, right) => left.localeCompare(right)),
        completedClasses: completedRunClasses.size,
        totalClasses: totalRunClasses,
        startedAt: runStartedAt,
        runDurationMs: running ? undefined : (lastRunDurationMs ?? fallbackRunDuration),
        testDurationMs: timing.testDurationMs,
        fixtureDurationMs: timing.fixtureDurationMs,
        cancelled: !running && lastRunCancelled,
        failed: !running && lastRunFailed,
        source: managedRun?.source,
        command: managedRun?.command,
        pid: managedRun?.pid,
    };
}

function provisionAgentClients(context: vscode.ExtensionContext): { cli: string; mcp: string } | undefined {
    try {
        const packageJson = JSON.parse(fs.readFileSync(path.join(context.extensionUri.fsPath, 'package.json'), 'utf8')) as { version: string };
        const baseDir = path.join(context.globalStorageUri.fsPath, 'agent-bridge');
        const versionDir = path.join(baseDir, packageJson.version);
        const clientNames = ['cli.js', 'mcp-server.js'];
        const sources = clientNames.map((name) => path.join(context.extensionUri.fsPath, 'dist', name));
        if (sources.some((source) => !fs.existsSync(source))) return undefined;
        fs.mkdirSync(versionDir, { recursive: true });
        for (let index = 0; index < clientNames.length; index += 1) {
            fs.copyFileSync(sources[index], path.join(versionDir, clientNames[index]));
        }
        fs.writeFileSync(path.join(baseDir, 'current.json'), JSON.stringify({ version: packageJson.version }));
        const cli = path.join(baseDir, 'mteb-cli.cjs');
        const mcp = path.join(baseDir, 'mteb-mcp.cjs');
        writeLauncher(cli, 'cli.js');
        writeLauncher(mcp, 'mcp-server.js');
        try {
            const pruned = pruneAgentClientCache(baseDir, packageJson.version);
            if (pruned.removedVersions.length > 0) {
                outputChannel.debug(`[Agent Bridge] Removed cached client versions: ${pruned.removedVersions.join(', ')}`);
            }
            for (const failure of pruned.failedVersions) {
                outputChannel.warn(`[Agent Bridge] Could not remove cached client version ${failure.version}: ${String(failure.error)}`);
            }
        } catch (error) {
            outputChannel.warn(`[Agent Bridge] Could not prune cached client versions: ${String(error)}`);
        }
        return { cli, mcp };
    } catch (error) {
        outputChannel?.appendLine(`[Agent Bridge] Could not provision clients: ${String(error)}`);
        return undefined;
    }
}

function writeLauncher(file: string, entryPoint: string): void {
    if (fs.existsSync(file)) return;
    const source = [
        "const fs = require('fs');",
        "const path = require('path');",
        "const base = __dirname;",
        "const current = JSON.parse(fs.readFileSync(path.join(base, 'current.json'), 'utf8'));",
        `require(path.join(base, current.version, ${JSON.stringify(entryPoint)}));`,
        '',
    ].join('\n');
    const temporary = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(temporary, source, 'utf8');
    fs.renameSync(temporary, file);
}

async function copyAgentSetup(): Promise<void> {
    if (!agentClientLaunchers) {
        vscode.window.showErrorMessage('Maven Test Explorer: Agent Bridge clients are not available in this build.');
        return;
    }
    const workspace = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspace) return;
    const packet = buildAgentSetupPacket({
        cliPath: agentClientLaunchers.cli,
        mcpPath: agentClientLaunchers.mcp,
        workspace,
    });
    await vscode.env.clipboard.writeText(packet);
    vscode.window.showInformationMessage('Maven Test Explorer: AI Agent setup packet copied. Paste it into Codex or Claude Code.');
}

function calculateSuiteTiming(suiteResults: readonly SuiteResult[]): {
    testDurationMs?: number;
    fixtureDurationMs?: number;
    suiteDurationMs?: number;
} {
    if (suiteResults.length === 0) {
        return {};
    }
    let testDurationMs = 0;
    let fixtureDurationMs = 0;
    let suitesWithDuration = 0;
    for (const suite of suiteResults) {
        // Surefire can emit empty parent-container reports whose time already
        // includes nested suites. Counting them would duplicate both fixture
        // and fallback run duration.
        if (suite.testCases.length === 0) {
            continue;
        }
        const ordinaryTestDuration = suite.testCases
            .filter((testCase) => !testCase.synthetic && !testCase.methodName.startsWith('@'))
            .reduce((sum, testCase) => sum + testCase.durationMs, 0);
        testDurationMs += ordinaryTestDuration;
        if (typeof suite.durationMs === 'number') {
            suitesWithDuration++;
            fixtureDurationMs += Math.max(0, suite.durationMs - ordinaryTestDuration);
        }
    }
    return {
        testDurationMs,
        fixtureDurationMs: suitesWithDuration > 0 ? fixtureDurationMs : undefined,
        suiteDurationMs: suitesWithDuration > 0 ? testDurationMs + fixtureDurationMs : testDurationMs,
    };
}

function updateCoordinatorResults(suiteResults: readonly SuiteResult[]): void {
    const summary = summarizeAgentRun(suiteResults);
    runCoordinator.setResults(summary.stats, summary.failures);
}

function mergeSuiteResults(
    completed: readonly SuiteResult[],
    runtime: readonly SuiteResult[],
): SuiteResult[] {
    const byPath = new Map(completed.map((suite) => [suite.xmlPath, suite]));
    for (const suite of runtime) byPath.set(suite.xmlPath, suite);
    return Array.from(byPath.values());
}

async function handleAgentRequest(context: vscode.ExtensionContext, request: AgentRequest): Promise<unknown> {
    switch (request.operation) {
        case 'get_status':
            return runCoordinator.getStatus();
        case 'get_configuration':
            return agentConfiguration();
        case 'set_profiles': {
            const params = asRecord(request.params);
            if (!Array.isArray(params.profiles)
                || !params.profiles.every((profile) => typeof profile === 'string'
                    && profile.trim().length > 0
                    && !/[\0\r\n,]/.test(profile))) {
                throw bridgeError('INVALID_REQUEST', 'profiles must be an array of non-empty strings.');
            }
            const requested = Array.from(new Set((params.profiles as string[]).map((profile) => profile.trim())));
            await setSelectedProfiles(requested);
            await refreshEffectiveProfiles();
            return agentConfiguration();
        }
        case 'get_output': {
            const params = asRecord(request.params);
            const tailLines = typeof params.tailLines === 'number' ? params.tailLines : 200;
            return runCoordinator.getOutput(typeof params.runId === 'string' ? params.runId : undefined, tailLines);
        }
        case 'wait_for_run': {
            const params = asRecord(request.params);
            if (typeof params.runId !== 'string' || params.runId.trim().length === 0) {
                throw bridgeError('INVALID_REQUEST', 'runId is required.');
            }
            if (typeof params.timeoutSeconds !== 'number'
                || !Number.isInteger(params.timeoutSeconds)
                || params.timeoutSeconds < 1) {
                throw bridgeError('INVALID_REQUEST', 'timeoutSeconds must be a positive integer.');
            }
            return runCoordinator.waitForRun(params.runId, params.timeoutSeconds * 1000);
        }
        case 'stop_run': {
            const params = asRecord(request.params);
            if (typeof params.runId !== 'string') throw bridgeError('INVALID_REQUEST', 'runId is required.');
            runCoordinator.assertActiveRun(params.runId);
            stopRun();
            return runCoordinator.getStatus();
        }
        case 'start_run': {
            if (running || runCoordinator.getStatus().active) {
                throw bridgeError('RUN_ALREADY_ACTIVE', 'A Maven test run is already active.', runCoordinator.getStatus());
            }
            let startRequest: AgentStartRunRequest;
            try {
                startRequest = validateStartRunRequest(request.params ?? {});
            } catch (error) {
                throw bridgeError('INVALID_REQUEST', error instanceof Error ? error.message : String(error));
            }
            const targets = agentTargets(startRequest);
            if (targets.length === 0) {
                throw bridgeError('NO_MAVEN_MODULES', 'No Maven modules are available in the active workspace.');
            }
            const extraArgs = [
                ...Object.entries(startRequest.properties ?? {}).map(([key, value]) => `-D${key}=${String(value)}`),
                ...(startRequest.additionalArgs ?? []),
            ];
            const label = startRequest.label?.trim() || 'Agent Run';
            void runTargets(context, targets, label, {
                source: 'agent',
                goals: startRequest.goals,
                profiles: startRequest.profiles,
                extraArgs,
                nonRecursive: startRequest.nonRecursive,
                cleanReports: startRequest.cleanReports,
            }).catch((error: unknown) => {
                outputChannel.error(`[Agent Bridge] Run failed: ${String(error)}`);
            });
            return runCoordinator.getStatus();
        }
    }
    throw bridgeError('INVALID_REQUEST', `Unknown Agent Bridge operation: ${String(request.operation)}`);
}

function agentConfiguration(): AgentConfigurationSnapshot {
    const settings = readSettings();
    const profileCatalog = buildMavenProfileCatalog(currentModules, [
        ...settings.defaultProfiles,
        ...effectiveActiveProfiles,
    ]);
    return {
        workspaceFolders: vscode.workspace.workspaceFolders?.map((folder) => folder.uri.fsPath) ?? [],
        modules: currentModules.map((module) => ({
            key: module.key,
            artifactId: module.artifactId,
            moduleDir: module.moduleDir,
        })),
        defaults: {
            goals: settings.agentDefaultCommand.split(/\s+/).filter(Boolean),
            profiles: [...settings.defaultProfiles],
            additionalArgs: settings.additionalArgs,
            nonRecursive: settings.agentNonRecursive,
            cleanReports: settings.agentClearReportsBeforeRun,
        },
        mavenProfiles: {
            available: profileCatalog.profiles,
            selected: [...settings.defaultProfiles],
            active: [...effectiveActiveProfiles],
            resolving: activeProfilesResolving,
            errors: [...activeProfileErrors],
        },
    };
}

function agentTargets(request: AgentStartRunRequest): RunTarget[] {
    if (!request.scope || request.scope.kind === 'all') {
        return buildReactorGroups(currentModules).map((group) => ({
            module: group.executionModule,
            scopeModules: group.scopeModules,
            mode: 'reactor' as const,
            classNames: [],
            runningNodeIds: group.scopeModules.flatMap(nodeIdsForModule),
        }));
    }
    const selectedIds: string[] = [];
    for (const selector of request.scope.selectors) {
        const matches = matchingNodes(selector, request.scope.moduleKey);
        if (matches.length === 0) {
            throw bridgeError('TEST_NOT_FOUND', `No test matches selector: ${selector}`);
        }
        if (matches.length > 1) {
            throw bridgeError('AMBIGUOUS_TEST_SELECTOR', `Selector matches multiple tests: ${selector}`, {
                candidates: matches.map((node) => ({ id: node.id, fqcn: node.fqcn, methodName: node.methodName, moduleDir: node.moduleDir })),
            });
        }
        selectedIds.push(matches[0].id);
    }
    const grouped = new Map<string, { module: MavenModule; classNames: string[]; runningNodeIds: string[] }>();
    for (const id of selectedIds) {
        const node = currentTree.nodesById.get(id)!;
        const module = currentModules.find((candidate) => candidate.moduleDir === node.moduleDir)!;
        const target = grouped.get(module.moduleDir) ?? { module, classNames: [], runningNodeIds: [] };
        target.classNames.push(...findRunnableClassTargets(node));
        target.runningNodeIds.push(...collectSubtreeNodeIds(node));
        grouped.set(module.moduleDir, target);
    }
    return Array.from(grouped.values()).map((target) => ({
        ...target,
        scopeModules: [target.module],
        mode: 'module' as const,
        classNames: Array.from(new Set(target.classNames)),
        runningNodeIds: Array.from(new Set(target.runningNodeIds)),
    }));
}

function matchingNodes(selector: string, moduleKey?: string): CustomTestNode[] {
    const normalized = selector.trim();
    return Array.from(currentTree.nodesById.values()).filter((node) => {
        if (node.kind !== 'class' && node.kind !== 'method') return false;
        const module = currentModules.find((candidate) => candidate.moduleDir === node.moduleDir);
        if (!module || (moduleKey && module.key !== moduleKey)) return false;
        const candidates = node.kind === 'class'
            ? [node.fqcn, node.className]
            : [
                node.fqcn && node.methodName ? `${node.fqcn}#${node.methodName}` : undefined,
                node.className && node.methodName ? `${node.className}#${node.methodName}` : undefined,
            ];
        return candidates.includes(normalized);
    });
}

function asRecord(value: unknown): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw bridgeError('INVALID_REQUEST', 'Operation parameters must be an object.');
    }
    return value as Record<string, unknown>;
}

function addSkippedResultsForLifecycleFailures(
    suiteResults: readonly SuiteResult[],
    runningNodeIds: readonly string[],
): SuiteResult[] {
    const lifecycleFailureClasses = new Set<string>();
    const reportedMethods = new Set<string>();
    for (const suite of suiteResults) {
        for (const testCase of suite.testCases) {
            const module = findModuleForResult(suite, testCase.className);
            if (!module) {
                continue;
            }
            reportedMethods.add(moduleMethodResultKey(module.key, testCase.className, testCase.methodName));
            if (testCase.methodName.startsWith('@')
                && (testCase.status === 'failed' || testCase.status === 'error')) {
                lifecycleFailureClasses.add(moduleClassResultKey(module.key, testCase.className));
            }
        }
    }
    if (lifecycleFailureClasses.size === 0) {
        return [...suiteResults];
    }

    const skippedByClass = new Map<string, TestCaseResult[]>();
    for (const id of runningNodeIds) {
        const node = currentTree.nodesById.get(id);
        if (node?.kind !== 'method' || !node.fqcn || !node.methodName) {
            continue;
        }
        const module = currentModules.find((candidate) => candidate.moduleDir === node.moduleDir);
        if (!module) {
            continue;
        }
        const classKey = moduleClassResultKey(module.key, node.fqcn);
        const methodKey = moduleMethodResultKey(module.key, node.fqcn, node.methodName);
        if (!lifecycleFailureClasses.has(classKey) || reportedMethods.has(methodKey)) {
            continue;
        }
        const skipped = skippedByClass.get(classKey) ?? [];
        skipped.push({
            className: node.fqcn,
            methodName: node.methodName,
            status: 'skipped',
            durationMs: 0,
            failureMessage: undefined,
            failureType: undefined,
            stackTrace: undefined,
            systemOut: undefined,
            systemErr: undefined,
            synthetic: true,
        });
        skippedByClass.set(classKey, skipped);
        reportedMethods.add(methodKey);
    }

    return suiteResults.map((suite) => {
        const className = suite.testCases[0]?.className ?? suite.suiteName;
        const module = findModuleForResult(suite, className);
        const classKey = module ? moduleClassResultKey(module.key, className) : undefined;
        const skipped = classKey ? skippedByClass.get(classKey) : undefined;
        if (classKey) {
            skippedByClass.delete(classKey);
        }
        return skipped?.length
            ? { ...suite, testCases: [...suite.testCases, ...skipped] }
            : suite;
    });
}

function inlineItemsForTargets(targets: readonly RunTarget[]): vscode.TestItem[] {
    const items = new Map<string, vscode.TestItem>();
    for (const target of targets) {
        for (const item of inlineItemsForTarget(target)) {
            items.set(item.id, item);
        }
    }
    return Array.from(items.values());
}

function inlineItemsForTarget(target: RunTarget): vscode.TestItem[] {
    const items = new Map<string, vscode.TestItem>();
    for (const id of target.runningNodeIds ?? []) {
        const node = currentTree.nodesById.get(id);
        if (node?.kind !== 'method' || !node.fqcn || !node.methodName) {
            continue;
        }
        const module = currentModules.find((candidate) => candidate.moduleDir === node.moduleDir);
        const item = module
            ? inlineTestBridge.findMethodItem(module.key, node.fqcn, node.methodName)
            : undefined;
        if (item) {
            items.set(item.id, item);
        }
    }
    return Array.from(items.values());
}

function markTargetInfrastructureFailure(
    run: vscode.TestRun,
    target: RunTarget,
    exitCode: number,
): void {
    const message = new vscode.TestMessage(
        `Maven exited with code ${exitCode} before producing test reports. See the Maven Test Explorer output channel.`,
    );
    for (const item of inlineItemsForTarget(target)) {
        run.errored(item, message);
    }
}

function nodeIdsForModule(module: MavenModule): string[] {
    const root = currentTree.roots.find((node) => node.moduleDir === module.moduleDir);
    return root ? collectSubtreeNodeIds(root) : [];
}

function nodeIdsForFqcn(moduleKey: string, fqcn: string): string[] {
    const module = currentModules.find((candidate) => candidate.key === moduleKey);
    if (!module) {
        return [];
    }
    for (const node of currentTree.nodesById.values()) {
        if (node.kind === 'class' && node.moduleDir === module.moduleDir && node.fqcn === fqcn) {
            return collectSubtreeNodeIds(node);
        }
    }
    return [];
}

function collectSubtreeNodeIds(node: CustomTestNode): string[] {
    const ids: string[] = [];
    const visitNode = (current: CustomTestNode) => {
        ids.push(current.id);
        for (const child of current.children) {
            visitNode(child);
        }
    };
    visitNode(node);
    return ids;
}

function startRuntimeReportPolling(
    moduleDirs: readonly string[],
    reportGlobs: readonly string[],
    onResultsChanged?: (suiteResults: readonly SuiteResult[]) => void,
): { flush(): void; results(): SuiteResult[]; dispose(): void } {
    const changedResults = new Map<string, SuiteResult>();
    const initialPaths = moduleDirs.flatMap((moduleDir) => listReportFiles(moduleDir, reportGlobs));
    const tracker = new ReportChangeTracker(initialPaths);

    const scan = () => {
        let changed = false;
        const reportPaths = moduleDirs.flatMap((moduleDir) => listReportFiles(moduleDir, reportGlobs));
        for (const xmlPath of tracker.changedFiles(reportPaths)) {
            const result = parseReportFile(xmlPath);
            if (!result) {
                continue;
            }
            tracker.markSeen(xmlPath);
            changedResults.set(result.xmlPath, result);
            runtimeResultByXmlPath.set(result.xmlPath, result);
            changed = true;
        }
        if (changed) {
            rebuildTree();
            onResultsChanged?.(Array.from(runtimeResultByXmlPath.values()));
        }
    };

    // Batch bursts of Surefire reports. The caller flushes immediately on Maven exit.
    const timer = setInterval(scan, 1000);
    return {
        flush: scan,
        results: () => Array.from(changedResults.values()),
        dispose: () => clearInterval(timer),
    };
}

function listReportFiles(moduleDir: string, reportGlobs: readonly string[]): string[] {
    const files: string[] = [];
    for (const dir of resolveReportDirs(moduleDir, reportGlobs)) {
        let entries: string[];
        try {
            entries = fs.readdirSync(dir);
        } catch {
            continue;
        }
        for (const entry of entries) {
            if (entry.startsWith('TEST-') && entry.endsWith('.xml')) {
                files.push(path.join(dir, entry));
            }
        }
    }
    return files.sort((a, b) => a.localeCompare(b));
}

function registerCommands(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.commands.registerCommand(CMD_REFRESH_TESTS, () => refresh(context, true)),
        vscode.commands.registerCommand(CMD_RUN_ALL_TESTS, () => runAll(context)),
        vscode.commands.registerCommand(CMD_STOP_RUN, () => stopRun()),
        vscode.commands.registerCommand(CMD_EXPAND_ALL, () => setAllExpanded(context, true)),
        vscode.commands.registerCommand(CMD_COLLAPSE_ALL, () => setAllExpanded(context, false)),
        vscode.commands.registerCommand(CMD_SORT_BY_LOCATION, () => setSortMode(context, 'location')),
        vscode.commands.registerCommand(CMD_SORT_BY_LOCATION_ASC, () => setSortMode(context, 'location')),
        vscode.commands.registerCommand(CMD_SORT_BY_LOCATION_DESC, () => setSortMode(context, 'location')),
        vscode.commands.registerCommand(CMD_SORT_BY_NAME, () => setSortMode(context, 'name')),
        vscode.commands.registerCommand(CMD_SORT_BY_NAME_ASC, () => setSortMode(context, 'name')),
        vscode.commands.registerCommand(CMD_SORT_BY_NAME_DESC, () => setSortMode(context, 'name')),
        vscode.commands.registerCommand(CMD_SORT_BY_STATUS, () => setSortMode(context, 'status')),
        vscode.commands.registerCommand(CMD_SORT_BY_STATUS_ASC, () => setSortMode(context, 'status')),
        vscode.commands.registerCommand(CMD_SORT_BY_STATUS_DESC, () => setSortMode(context, 'status')),
        vscode.commands.registerCommand(CMD_SORT_BY_DURATION, () => setSortMode(context, 'duration')),
        vscode.commands.registerCommand(CMD_SORT_BY_DURATION_ASC, () => setSortMode(context, 'duration')),
        vscode.commands.registerCommand(CMD_SORT_BY_DURATION_DESC, () => setSortMode(context, 'duration')),
        vscode.commands.registerCommand(CMD_SHOW_TREE_VIEW, () => setViewMode(context, 'tree')),
        vscode.commands.registerCommand(CMD_SHOW_LIST_VIEW, () => setViewMode(context, 'list')),
        vscode.commands.registerCommand(CMD_CONFIGURE_TREE_PARTS, () => configureVisibleParts('tree')),
        vscode.commands.registerCommand(CMD_CONFIGURE_LIST_PARTS, () => configureVisibleParts('list')),
        vscode.commands.registerCommand(CMD_RERUN_FAILED, () => rerunFailed(context)),
        vscode.commands.registerCommand(CMD_CLEAN_REPORTS, async () => {
            const reportGlobs = readSettings().reportGlobs;
            for (const module of currentModules) {
                clearReportDirectories(module.moduleDir, reportGlobs);
            }
            vscode.window.showInformationMessage('Maven Test Explorer: Report XML files cleaned.');
        }),
        vscode.commands.registerCommand(CMD_CLEAR_RESULTS, () => clearResults(context, false)),
        vscode.commands.registerCommand(CMD_CLEAR_RESULTS_AND_HISTORY, () => clearResults(context, true)),
        vscode.commands.registerCommand(CMD_SHOW_HISTORY, () => showHistory(context)),
        vscode.commands.registerCommand(CMD_COPY_AGENT_SETUP, () => copyAgentSetup()),
        vscode.commands.registerCommand(
            CMD_REVEAL_IN_CUSTOM_EXPLORER,
            (item: vscode.TestItem) => revealInlineItemInCustomExplorer(context, item),
        ),
    );
}

async function configureVisibleParts(
    view: 'tree' | 'list',
): Promise<void> {
    interface LayoutQuickPickItem extends vscode.QuickPickItem {
        readonly part?: TestRowPart;
        readonly metadataPart?: TestMetadataPart;
    }

    const selectedParts = new Set(view === 'tree' ? treeVisibleParts : listVisibleParts);
    const selectedMetadata = new Set(view === 'tree' ? treeMetadataParts : listMetadataParts);
    const picker = vscode.window.createQuickPick<LayoutQuickPickItem>();
    picker.canSelectMany = true;
    picker.title = `Configure ${view === 'tree' ? 'Tree' : 'List'} Visible Parts`;
    picker.placeholder = 'Select the parts rendered in each test row';
    picker.matchOnDescription = true;
    let metadataExpanded = false;
    let rebuilding = false;

    const refreshItems = (): void => {
        const items: LayoutQuickPickItem[] = [{
            label: 'Always visible: Expander',
            kind: vscode.QuickPickItemKind.Separator,
        }];
        for (const part of CONFIGURABLE_TEST_ROW_PARTS) {
            items.push({
                label: TEST_ROW_PART_LABELS[part],
                description: rowPartDescription(part),
                part,
                buttons: part === 'metadata'
                    ? [{
                        iconPath: new vscode.ThemeIcon(metadataExpanded ? 'chevron-down' : 'chevron-right'),
                        tooltip: metadataExpanded ? 'Hide metadata options' : 'Configure metadata options',
                    }]
                    : undefined,
            });
            if (part === 'metadata' && metadataExpanded) {
                for (const metadataPart of TEST_METADATA_PARTS) {
                    items.push({
                        label: `\u00a0\u00a0\u00a0${TEST_METADATA_PART_LABELS[metadataPart]}`,
                        description: metadataPartDescription(metadataPart),
                        metadataPart,
                    });
                }
            }
        }
        rebuilding = true;
        picker.items = items;
        picker.selectedItems = items.filter((item) => (
            item.part ? selectedParts.has(item.part) : Boolean(item.metadataPart && selectedMetadata.has(item.metadataPart))
        ));
        rebuilding = false;
    };

    const accepted = await new Promise<boolean>((resolve) => {
        const disposables = [
            picker.onDidChangeSelection((selection) => {
                if (rebuilding) {
                    return;
                }
                const selectedRowParts = new Set(selection.flatMap((item) => item.part ? [item.part] : []));
                for (const part of CONFIGURABLE_TEST_ROW_PARTS) {
                    if (selectedRowParts.has(part)) selectedParts.add(part);
                    else selectedParts.delete(part);
                }
                if (metadataExpanded) {
                    const selectedMetadataParts = new Set(selection.flatMap(
                        (item) => item.metadataPart ? [item.metadataPart] : [],
                    ));
                    for (const part of TEST_METADATA_PARTS) {
                        if (selectedMetadataParts.has(part)) selectedMetadata.add(part);
                        else selectedMetadata.delete(part);
                    }
                }
            }),
            picker.onDidTriggerItemButton((event) => {
                if (event.item.part === 'metadata') {
                    metadataExpanded = !metadataExpanded;
                    refreshItems();
                }
            }),
            picker.onDidAccept(() => {
                resolve(true);
                picker.hide();
            }),
            picker.onDidHide(() => resolve(false)),
        ];
        picker.onDidHide(() => {
            for (const disposable of disposables) disposable.dispose();
            picker.dispose();
        });
        refreshItems();
        picker.show();
    });
    if (!accepted) {
        return;
    }
    const configuration = vscode.workspace.getConfiguration('mavenTestExplorer');
    const currentLayout = configuration.get<RowLayoutConfiguration>('rowLayout', {});
    await configuration.update('rowLayout', {
        ...currentLayout,
        [view]: CONFIGURABLE_TEST_ROW_PARTS.filter((part) => selectedParts.has(part)),
        [`${view}Metadata`]: TEST_METADATA_PARTS.filter((part) => selectedMetadata.has(part)),
    }, vscode.ConfigurationTarget.Global);
    loadRowVisibility();
    rebuildTree();
}

function loadRowVisibility(): void {
    const layout = vscode.workspace.getConfiguration('mavenTestExplorer')
        .get<RowLayoutConfiguration>('rowLayout', {});
    treeVisibleParts = normalizeTestRowParts(layout.tree);
    listVisibleParts = normalizeTestRowParts(layout.list);
    treeMetadataParts = normalizeTestMetadataParts(layout.treeMetadata);
    listMetadataParts = normalizeTestMetadataParts(layout.listMetadata);
}

interface RowLayoutConfiguration {
    readonly tree?: readonly string[];
    readonly list?: readonly string[];
    readonly treeMetadata?: readonly string[];
    readonly listMetadata?: readonly string[];
}

function rowPartDescription(part: TestRowPart): string {
    switch (part) {
        case 'expander': return 'Expand and collapse chevron';
        case 'status': return 'Passed, failed, skipped, or running status';
        case 'kindIcon': return 'Project, package, class, or method icon';
        case 'name': return 'Project folder, package, class, or test method name';
        case 'metadata': return 'Tags, inheritance, descriptions, and virtual-test hints';
        case 'duration': return 'Execution duration';
        case 'stats': return 'Aggregate passed, failed, skipped, and total counts';
    }
}

function metadataPartDescription(part: TestMetadataPart): string {
    switch (part) {
        case 'description': return 'Java name shown when @DisplayName replaces it';
        case 'tags': return 'JUnit tags';
        case 'inheritance': return 'Interface or superclass declaring the inherited test';
        case 'classContext': return 'Owning class shown beside flat-list methods';
        case 'virtualHint': return 'Virtual invocation and parent-navigation hint';
    }
}

async function clearResults(context: vscode.ExtensionContext, withHistory: boolean): Promise<void> {
    activeHistoryEntryDuringRun = undefined;
    resultCache.clear();
    lastFailedClassTargets.clear();
    lastRunResults = [];
    lastRunDurationMs = undefined;
    lastRunCancelled = false;
    lastRunFailed = false;
    totalRunClasses = 0;
    completedRunClasses.clear();
    await context.workspaceState.update(RESULT_CACHE_KEY, undefined);
    if (withHistory) {
        clearHistory(context);
    }
    inlineTestBridge.buildTree(modulesWithClasses);
    inlineResultFingerprint = '';
    rebuildTree();
    vscode.window.showInformationMessage(withHistory
        ? 'Maven Test Explorer: Results and history cleared.'
        : 'Maven Test Explorer: Results cleared.');
}

async function showHistory(context: vscode.ExtensionContext): Promise<void> {
    let history = loadHistory(context);
    if (history.length === 0 && !running) {
        vscode.window.showInformationMessage('Maven Test Explorer: No run history yet.');
        return;
    }
    interface HistoryQuickPickItem extends vscode.QuickPickItem {
        readonly currentRun?: boolean;
        readonly entry?: RunHistoryEntry;
    }
    const currentRunIconPath = {
        light: vscode.Uri.joinPath(context.extensionUri, 'media', 'current-run-sync-light.svg'),
        dark: vscode.Uri.joinPath(context.extensionUri, 'media', 'current-run-sync-dark.svg'),
    };
    const buildItems = (): HistoryQuickPickItem[] => {
        const items: HistoryQuickPickItem[] = [];
        if (running) {
            items.push({
                label: 'Current run',
                description: 'Live test results',
                iconPath: currentRunIconPath,
                alwaysShow: true,
                currentRun: true,
            });
            if (history.length > 0) {
                items.push({
                    label: 'Run history',
                    kind: vscode.QuickPickItemKind.Separator,
                });
            }
        }
        items.push(...history.map((entry) => ({
            label: entry.label,
            description: entry.executions?.some((execution) => execution.exitCode !== 0)
                ? `${entry.source} · Maven exit ${entry.executions.filter((execution) => execution.exitCode !== 0).map((execution) => execution.exitCode).join(', ')}`
                : entry.source,
            entry,
        })));
        return items;
    };
    const picker = vscode.window.createQuickPick<HistoryQuickPickItem>();
    picker.title = 'Maven Test Run History';
    picker.placeholder = 'Select a run to restore its results';
    picker.items = buildItems();
    const selected = await new Promise<HistoryQuickPickItem | undefined>((resolve) => {
        let timer: ReturnType<typeof setInterval> | undefined;
        const refreshItems = () => {
            if (running) {
                return;
            }
            const active = picker.activeItems[0];
            const activeKey = active?.currentRun ? 'current' : active?.entry?.id;
            history = loadHistory(context);
            const items = buildItems();
            picker.items = items;
            const nextActive = items.find((item) => (
                activeKey === 'current' ? item.currentRun : item.entry?.id === activeKey
            ));
            if (nextActive) {
                picker.activeItems = [nextActive];
            }
            if (timer) {
                clearInterval(timer);
                timer = undefined;
            }
        };
        timer = running
            ? setInterval(refreshItems, 350)
            : undefined;
        const disposables = [
            picker.onDidAccept(() => {
                resolve(picker.selectedItems[0] ?? picker.activeItems[0]);
                picker.hide();
            }),
            picker.onDidHide(() => resolve(undefined)),
        ];
        picker.onDidHide(() => {
            if (timer) {
                clearInterval(timer);
            }
            for (const disposable of disposables) disposable.dispose();
            picker.dispose();
        });
        picker.show();
    });
    if (!selected) {
        return;
    }
    if (selected.currentRun) {
        activeHistoryEntryDuringRun = undefined;
        rebuildTree();
        return;
    }
    if (!selected.entry) {
        return;
    }
    if (running) {
        activeHistoryEntryDuringRun = selected.entry;
        rebuildTree();
        return;
    }
    resultCache.clear();
    updateResultCache(selected.entry.suiteResults, new Set());
    lastRunResults = [...selected.entry.suiteResults];
    lastRunDurationMs = undefined;
    lastRunCancelled = selected.entry.outcome === 'cancelled';
    lastRunFailed = selected.entry.outcome === 'failed';
    totalRunClasses = new Set(selected.entry.suiteResults.map((suite) => suite.suiteName)).size;
    completedRunClasses.clear();
    updateFailedClasses(selected.entry.suiteResults);
    await saveResultCache(context);
    rebuildTree();
}

async function applyFilter(context: vscode.ExtensionContext, value: string): Promise<void> {
    activeFilterExpression = value.trim();
    await context.workspaceState.update(FILTER_KEY, activeFilterExpression);
    rebuildTree();
}

async function openNode(id: string, target: 'test' | 'class' = 'test'): Promise<void> {
    const requested = currentTree.nodesById.get(id);
    if (!requested) {
        return;
    }
    let anchor = requested.isVirtual && requested.virtualParentId
        ? currentTree.nodesById.get(requested.virtualParentId) ?? requested
        : requested;
    if (target === 'class') {
        let classAnchor: CustomTestNode | undefined = requested;
        while (classAnchor && classAnchor.kind !== 'class') {
            classAnchor = classAnchor.parentId
                ? currentTree.nodesById.get(classAnchor.parentId)
                : undefined;
        }
        anchor = classAnchor ?? anchor;
    }
    if (requested.isVirtual) {
        vscode.window.showInformationMessage('Maven Test Explorer: Virtual test, opened parent method.');
    }
    if (!anchor.sourcePath) {
        return;
    }
    const line = Math.max((anchor.line ?? 1) - 1, 0);
    const uri = vscode.Uri.file(anchor.sourcePath);
    const range = new vscode.Range(new vscode.Position(line, 0), new vscode.Position(line, 0));
    const editor = await vscode.window.showTextDocument(uri, {
        selection: range,
        preserveFocus: false,
        preview: true,
    });
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
}

function selectNode(context: vscode.ExtensionContext, id: string): void {
    selectedNodeId = id;
    if (selectedNodePersistTimer) {
        clearTimeout(selectedNodePersistTimer);
    }
    selectedNodePersistTimer = setTimeout(() => {
        selectedNodePersistTimer = undefined;
        void context.workspaceState.update(SELECTED_ID_KEY, selectedNodeId);
    }, 150);
}

async function setExpanded(context: vscode.ExtensionContext, id: string, expanded: boolean): Promise<void> {
    if (expanded) {
        expandedIds.add(id);
    } else {
        expandedIds.delete(id);
    }
    await context.workspaceState.update(EXPANDED_IDS_KEY, Array.from(expandedIds));
    void vscode.commands.executeCommand(
        'setContext',
        'mavenTestExplorer.hasExpandedItems',
        activeViewMode === 'list'
            ? currentTree.filteredRoots.some((root) => expandedIds.has(root.id))
            : hasVisibleExpandedItems(currentTree.filteredRoots),
    );
}

async function setAllExpanded(context: vscode.ExtensionContext, expanded: boolean): Promise<void> {
    if (activeViewMode === 'list') {
        for (const root of currentTree.filteredRoots) {
            if (expanded) {
                expandedIds.add(root.id);
            } else {
                expandedIds.delete(root.id);
            }
        }
        await context.workspaceState.update(EXPANDED_IDS_KEY, Array.from(expandedIds));
        rebuildTree();
        return;
    }
    if (expanded) {
        const visitNode = (node: CustomTestNode): void => {
            if (node.children.length > 0) {
                expandedIds.add(node.id);
            }
            for (const child of node.children) {
                visitNode(child);
            }
        };
        for (const root of currentTree.filteredRoots) {
            visitNode(root);
        }
    } else {
        expandedIds.clear();
    }
    await context.workspaceState.update(EXPANDED_IDS_KEY, Array.from(expandedIds));
    rebuildTree();
}

async function setSortMode(context: vscode.ExtensionContext, sortMode: CustomSortMode): Promise<void> {
    if (activeSortMode === sortMode) {
        activeSortDirection = activeSortDirection === 'asc' ? 'desc' : 'asc';
    } else {
        activeSortMode = sortMode;
        activeSortDirection = sortMode === 'status' || sortMode === 'duration' ? 'desc' : 'asc';
    }
    await Promise.all([
        context.workspaceState.update(SORT_MODE_KEY, activeSortMode),
        context.workspaceState.update(SORT_DIRECTION_KEY, activeSortDirection),
    ]);
    rebuildTree();
}

async function setViewMode(
    context: vscode.ExtensionContext,
    viewMode: 'tree' | 'list',
): Promise<void> {
    activeViewMode = viewMode;
    await context.workspaceState.update(VIEW_MODE_KEY, viewMode);
    rebuildTree();
}

async function copyNode(kind: string, id = selectedNodeId): Promise<void> {
    const node = id ? currentTree.nodesById.get(id) : undefined;
    if (!node) {
        vscode.window.showInformationMessage('Maven Test Explorer: Select a test node first.');
        return;
    }
    const text = await copyTextForNode(kind, node);
    if (!text) {
        return;
    }
    await vscode.env.clipboard.writeText(text);
    vscode.window.showInformationMessage(`Copied: ${text}`);
}

async function copyTextForNode(kind: string, node: CustomTestNode): Promise<string | undefined> {
    switch (kind) {
        case 'maven':
            return mavenCommandForNode(node);
        case 'class':
            return node.fqcn;
        case 'method':
            return node.methodName;
        case 'package':
            return node.packageName;
        case 'file':
            return fullPathForNode(node);
        case 'path':
        default:
            return nodePathLabel(node);
    }
}

async function mavenCommandForNode(node: CustomTestNode): Promise<string | undefined> {
    const module = currentModules.find((item) => item.moduleDir === node.moduleDir);
    if (!module) {
        return undefined;
    }
    const settings = readSettings();
    const executableSettings = { ...settings, mavenExecutable: resolveExecutable(settings, module.moduleDir) };
    const targets = findRunnableClassTargets(node);
    const args = targets.length === 0
        ? buildRunAllArgs(executableSettings, true)
        : buildRunClassArgs(executableSettings, normalizeClassTargets(targets).join(','), true);
    return args.join(' ');
}

function registerJavaAutoRefresh(context: vscode.ExtensionContext): void {
    let refreshDebounce: NodeJS.Timeout | undefined;
    let watchers: vscode.FileSystemWatcher[] = [];
    // A create/delete pair from an atomic save must still reconcile final membership.
    const pending = new Map<string, boolean>();
    const flush = async () => {
        const changes = new Map(pending);
        pending.clear();
        const nextModules = [...modulesWithClasses];
        const byDepth = [...currentModules].sort((a, b) => b.moduleDir.length - a.moduleDir.length);
        const byModule = new Map<string, Map<string, boolean>>();
        for (const [file, membershipChanged] of changes) {
            const owner = byDepth.find(module => isPathInside(module.moduleDir, file));
            if (!owner) continue;
            const batch = byModule.get(owner.key) ?? new Map<string, boolean>();
            batch.set(file, membershipChanged);
            byModule.set(owner.key, batch);
        }
        let changed = false;
        for (const [position, entry] of nextModules.entries()) {
            const batch = byModule.get(entry.module.key);
            if (!batch) continue;
            const index = sourceIndexes.get(entry.module.key)!;
            const paths = new Set(batch.keys());
            const classes = [...batch.values()].includes(true)
                ? index.scan(await moduleSourceFiles(entry.module, readSettings().testSourceGlobs), paths)
                : index.rescanChanged(paths);
            if (classes !== entry.classes) {
                nextModules[position] = { ...entry, classes };
                changed = true;
            }
        }
        if (changed) publishDiscovery(nextModules);
    };
    const schedule = (uri: vscode.Uri, membershipChanged: boolean) => {
        const settings = readSettings();
        if (!settings.autoRefreshOnSave) {
            return;
        }
        const file = sourcePathKey(uri.fsPath);
        pending.set(file, membershipChanged || pending.get(file) === true);
        if (refreshDebounce) {
            clearTimeout(refreshDebounce);
        }
        refreshDebounce = setTimeout(() => {
            refreshDebounce = undefined;
            void queueDiscovery(flush);
        }, settings.autoRefreshDebounceMs);
    };
    const rebuildWatchers = (): void => {
        clearTimeout(refreshDebounce);
        pending.clear();
        for (const watcher of watchers) watcher.dispose();
        watchers = [];
        const settings = readSettings();
        if (!settings.autoRefreshOnSave) {
            return;
        }
        for (const glob of new Set(settings.testSourceGlobs)) {
            const watcher = vscode.workspace.createFileSystemWatcher(glob);
            watcher.onDidCreate(uri => schedule(uri, true));
            watcher.onDidChange(uri => schedule(uri, false));
            watcher.onDidDelete(uri => schedule(uri, true));
            watchers.push(watcher);
        }
    };
    rebuildWatchers();
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('mavenTestExplorer.autoRefreshOnSave')
                || event.affectsConfiguration('mavenTestExplorer.testSourceGlobs')) {
                rebuildWatchers();
            }
            if (event.affectsConfiguration('mavenTestExplorer.testSourceGlobs')
                || (event.affectsConfiguration('mavenTestExplorer.autoRefreshOnSave') && readSettings().autoRefreshOnSave)) {
                void refresh(context, false);
            }
        }),
        new vscode.Disposable(() => {
            if (refreshDebounce) clearTimeout(refreshDebounce);
            for (const watcher of watchers) watcher.dispose();
        }),
    );
}

function registerMavenProfileWatcher(context: vscode.ExtensionContext): void {
    const watcher = vscode.workspace.createFileSystemWatcher(POM_GLOB);
    const pendingPomPaths = new Set<string>();
    let refreshDebounce: NodeJS.Timeout | undefined;
    let requiresFullRefresh = false;

    const schedule = (uri: vscode.Uri, fullRefresh: boolean): void => {
        pendingPomPaths.add(normalizedPath(uri.fsPath));
        requiresFullRefresh = requiresFullRefresh || fullRefresh;
        if (refreshDebounce) {
            clearTimeout(refreshDebounce);
        }
        refreshDebounce = setTimeout(() => {
            refreshDebounce = undefined;
            const paths = new Set(pendingPomPaths);
            const refreshAll = requiresFullRefresh;
            pendingPomPaths.clear();
            requiresFullRefresh = false;
            if (refreshAll) {
                outputChannel.debug('[Extension] Maven project structure changed, refreshing test discovery...');
                void refresh(context, false);
                return;
            }
            refreshMavenProfileMetadata(paths);
        }, 750);
    };

    watcher.onDidChange((uri) => schedule(uri, false));
    watcher.onDidCreate((uri) => schedule(uri, true));
    watcher.onDidDelete((uri) => schedule(uri, true));
    context.subscriptions.push(
        watcher,
        new vscode.Disposable(() => {
            if (refreshDebounce) clearTimeout(refreshDebounce);
        }),
    );
}

function refreshMavenProfileMetadata(changedPomPaths: ReadonlySet<string>): void {
    let changed = false;
    currentModules = currentModules.map((module) => {
        if (!changedPomPaths.has(normalizedPath(module.pomPath))) {
            return module;
        }
        try {
            const descriptor = parseMavenPom(fs.readFileSync(module.pomPath, 'utf8'));
            const profilesChanged = JSON.stringify(module.availableProfiles) !== JSON.stringify(descriptor.profiles)
                || JSON.stringify(module.profileDescriptions) !== JSON.stringify(descriptor.profileDescriptions)
                || JSON.stringify(module.profileSourceLines) !== JSON.stringify(descriptor.profileSourceLines);
            if (!profilesChanged) {
                return module;
            }
            changed = true;
            return {
                ...module,
                availableProfiles: descriptor.profiles,
                profileDescriptions: descriptor.profileDescriptions,
                profileSourceLines: descriptor.profileSourceLines,
            };
        } catch (error) {
            outputChannel.warn(`[Extension] Unable to refresh Maven profiles from ${module.pomPath}: ${String(error)}`);
            return module;
        }
    });
    if (changed) {
        outputChannel.debug('[Extension] Maven profiles changed, updating profile picker...');
        rebuildTree();
        void refreshEffectiveProfiles();
    }
}

function normalizedPath(filePath: string): string {
    const normalized = path.normalize(filePath);
    return process.platform === 'win32' ? normalized.toLocaleLowerCase() : normalized;
}

function registerReportWatcher(context: vscode.ExtensionContext): void {
    let timer: NodeJS.Timeout | undefined;
    let watchers: vscode.FileSystemWatcher[] = [];
    const pendingModuleDirs = new Set<string>();
    const schedule = (uri: vscode.Uri) => {
        if (running) {
            return;
        }
        const module = currentModules
            .filter((candidate) => isPathInside(candidate.moduleDir, uri.fsPath))
            .sort((left, right) => right.moduleDir.length - left.moduleDir.length)[0];
        if (!module) {
            return;
        }
        pendingModuleDirs.add(module.moduleDir);
        if (timer) {
            clearTimeout(timer);
        }
        timer = setTimeout(async () => {
            if (running) {
                return;
            }
            const changedModuleDirs = new Set(pendingModuleDirs);
            pendingModuleDirs.clear();
            outputChannel.debug(
                `[Watcher] Report XML changed in ${changedModuleDirs.size} module(s), refreshing only those results...`,
            );
            const reportGlobs = readSettings().reportGlobs;
            const changedResults = currentModules
                .filter((module) => changedModuleDirs.has(module.moduleDir))
                .flatMap((module) => readAllReports(module.moduleDir, reportGlobs));
            const previousResultsForChangedModules = lastRunResults.filter((suite) =>
                Array.from(changedModuleDirs).some((moduleDir) => isPathInside(moduleDir, suite.xmlPath)),
            );
            const reportsMatchLastRun = reportsStillMatchLastRun(
                changedResults,
                previousResultsForChangedModules,
            );
            updateResultCache(changedResults, changedModuleDirs);
            if (!running && !reportsMatchLastRun) {
                lastRunResults = [];
                lastRunDurationMs = undefined;
                lastRunCancelled = false;
                lastRunFailed = false;
            }
            updateFailedClasses(Array.from(resultCache.values()));
            await saveResultCache(context);
            rebuildTree();
        }, 500);
    };
    const rebuildWatchers = (): void => {
        for (const watcher of watchers) watcher.dispose();
        watchers = [];
        if (timer) {
            clearTimeout(timer);
            timer = undefined;
        }
        pendingModuleDirs.clear();
        const settings = readSettings();
        if (!settings.watchReports) {
            return;
        }
        for (const glob of new Set(settings.reportGlobs)) {
            const watcher = vscode.workspace.createFileSystemWatcher(glob);
            watcher.onDidCreate(schedule);
            watcher.onDidChange(schedule);
            watcher.onDidDelete(schedule);
            watchers.push(watcher);
        }
    };
    rebuildWatchers();
    context.subscriptions.push(
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('mavenTestExplorer.watchReports')
                || event.affectsConfiguration('mavenTestExplorer.reportGlobs')) {
                rebuildWatchers();
            }
            if (event.affectsConfiguration('mavenTestExplorer.reportGlobs')) {
                void reloadConfiguredReports(context);
            }
        }),
        new vscode.Disposable(() => {
            if (timer) clearTimeout(timer);
            for (const watcher of watchers) watcher.dispose();
        }),
    );
}

async function reloadConfiguredReports(context: vscode.ExtensionContext): Promise<void> {
    const reportGlobs = readSettings().reportGlobs;
    const results = currentModules.flatMap((module) => readAllReports(module.moduleDir, reportGlobs));
    resultCache.clear();
    updateResultCache(results, new Set());
    lastRunResults = [];
    lastRunDurationMs = undefined;
    lastRunCancelled = false;
    lastRunFailed = false;
    updateFailedClasses(results);
    await saveResultCache(context);
    rebuildTree();
}

async function discoverModules(): Promise<MavenModule[]> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const modules: MavenModule[] = [];
    for (const folder of folders) {
        modules.push(...await findMavenModules(folder));
    }
    const uniqueModules = dedupeMavenModules(modules);
    const knownDirs = new Set(uniqueModules.map((module) => module.key));
    for (const module of uniqueModules) {
        for (const declaredDir of module.declaredModuleDirs) {
            if (!knownDirs.has(moduleKeyForDir(declaredDir))) {
                outputChannel.warn(
                    `[Discovery] ${module.artifactId}: declared module is outside the discovered workspace: ${declaredDir}`,
                );
            }
        }
    }
    outputChannel.debug(`[Discovery] Found ${uniqueModules.length} unique Maven module(s)`);
    return uniqueModules;
}

async function migrateLegacyTreeState(context: vscode.ExtensionContext): Promise<void> {
    const byArtifact = new Map<string, MavenModule[]>();
    for (const module of currentModules) {
        const matches = byArtifact.get(module.artifactId) ?? [];
        matches.push(module);
        byArtifact.set(module.artifactId, matches);
    }
    const migrateId = (id: string | undefined): string | undefined => {
        if (!id) {
            return undefined;
        }
        for (const [artifactId, modules] of byArtifact) {
            const legacyPrefix = `module:${artifactId}`;
            if (id === legacyPrefix || id.startsWith(`${legacyPrefix}/`)) {
                return modules.length === 1
                    ? `${moduleItemId(modules[0])}${id.substring(legacyPrefix.length)}`
                    : undefined;
            }
        }
        return id;
    };
    const migratedExpanded = new Set(Array.from(expandedIds, migrateId).filter((id): id is string => Boolean(id)));
    const migratedSelected = migrateId(selectedNodeId);
    const expandedChanged = migratedExpanded.size !== expandedIds.size
        || Array.from(migratedExpanded).some((id) => !expandedIds.has(id));
    const selectedChanged = migratedSelected !== selectedNodeId;
    if (!expandedChanged && !selectedChanged) {
        return;
    }
    expandedIds.clear();
    for (const id of migratedExpanded) {
        expandedIds.add(id);
    }
    selectedNodeId = migratedSelected;
    await Promise.all([
        context.workspaceState.update(EXPANDED_IDS_KEY, Array.from(expandedIds)),
        context.workspaceState.update(SELECTED_ID_KEY, selectedNodeId),
    ]);
}

function readAllReports(moduleDir: string, reportGlobs: readonly string[]): SuiteResult[] {
    const results: SuiteResult[] = [];
    for (const dir of resolveReportDirs(moduleDir, reportGlobs)) {
        let files: string[];
        try {
            files = fs.readdirSync(dir);
        } catch {
            continue;
        }
        for (const file of files) {
            if (!file.startsWith('TEST-') || !file.endsWith('.xml')) {
                continue;
            }
            const result = parseReportFile(path.join(dir, file));
            if (result) {
                results.push(result);
            }
        }
    }
    outputChannel.debug(`[Runner] Parsed ${results.length} XML report file(s)`);
    return results;
}

function resolveReportDirs(moduleDir: string, reportGlobs: readonly string[]): Set<string> {
    const dirs = new Set<string>();
    for (const glob of reportGlobs) {
        const stripped = glob.replace(/^\*+\//, '');
        const dir = stripped.includes('/') ? stripped.substring(0, stripped.lastIndexOf('/')) : stripped;
        dirs.add(path.join(moduleDir, dir));
    }
    return dirs;
}

function updateResultCache(newResults: readonly SuiteResult[], fullRunModuleDirs: ReadonlySet<string>): void {
    if (fullRunModuleDirs.size > 0) {
        for (const [cacheKey, suite] of resultCache) {
            if ([...fullRunModuleDirs].some((dir) => isPathInside(dir, suite.xmlPath))) {
                resultCache.delete(cacheKey);
            }
        }
    }
    for (const suite of newResults) {
        const cacheKey = resultCacheKey(suite);
        const existing = resultCache.get(cacheKey);
        if (!existing) {
            resultCache.set(cacheKey, suite);
            continue;
        }
        const cases = new Map(indexTestCases(existing.testCases));
        for (const [testCaseKey, tc] of indexTestCases(suite.testCases)) {
            cases.set(testCaseKey, tc);
        }
        resultCache.set(cacheKey, { ...suite, testCases: Array.from(cases.values()) });
    }
}

function indexTestCases(testCases: readonly TestCaseResult[]): Array<[string, TestCaseResult]> {
    const occurrences = new Map<string, number>();
    return testCases.map((tc) => {
        const baseKey = `${tc.className}#${tc.methodName}`;
        const occurrence = (occurrences.get(baseKey) ?? 0) + 1;
        occurrences.set(baseKey, occurrence);
        return [`${baseKey}#${occurrence}`, tc];
    });
}

function pruneResultCacheForModules(modules: readonly MavenModule[]): number {
    let removed = 0;
    for (const [cacheKey, suite] of resultCache) {
        if (modules.some((module) => isPathInside(module.moduleDir, suite.xmlPath))) {
            continue;
        }
        resultCache.delete(cacheKey);
        removed++;
    }
    if (removed > 0) {
        updateFailedClasses(Array.from(resultCache.values()));
        outputChannel.debug(`[Cache] Removed ${removed} result(s) outside the current workspace modules`);
    }
    return removed;
}

function resultCacheKey(suite: SuiteResult): string {
    return path.normalize(suite.xmlPath).toLocaleLowerCase();
}

function updateFailedClasses(suiteResults: readonly SuiteResult[]): void {
    lastFailedClassTargets.clear();
    for (const suite of suiteResults) {
        for (const tc of suite.testCases) {
            if (tc.status === 'failed' || tc.status === 'error') {
                const module = findModuleForResult(suite, tc.className);
                if (!module) {
                    outputChannel.warn(
                        `[Results] Cannot assign failed class to a unique module: ${tc.className} (${suite.xmlPath})`,
                    );
                    continue;
                }
                const target = { moduleKey: module.key, fqcn: tc.className };
                lastFailedClassTargets.set(`${module.key}\0${tc.className}`, target);
            }
        }
    }
}

async function saveResultCache(context: vscode.ExtensionContext): Promise<void> {
    const plain: Record<string, SuiteResult> = {};
    for (const [key, value] of resultCache) {
        plain[key] = value;
    }
    await context.workspaceState.update(RESULT_CACHE_KEY, plain);
    outputChannel.debug(`[Cache] Saved ${resultCache.size} result(s) to workspaceState`);
}

function restoreResultCacheIfNeeded(context: vscode.ExtensionContext): void {
    if (resultCache.size > 0) {
        return;
    }
    const plain = context.workspaceState.get<Record<string, SuiteResult>>(RESULT_CACHE_KEY);
    if (plain) {
        for (const value of Object.values(plain)) {
            const migrated = markLegacyLifecyclePlaceholders(value);
            resultCache.set(resultCacheKey(migrated), migrated);
        }
        updateFailedClasses(Array.from(resultCache.values()));
        outputChannel.debug(`[Cache] Restored ${resultCache.size} result(s) from workspaceState`);
    }
}

function markLegacyLifecyclePlaceholders(suite: SuiteResult): SuiteResult {
    const lifecycleFailureClasses = new Set(suite.testCases
        .filter((tc) => tc.methodName.startsWith('@') && (tc.status === 'failed' || tc.status === 'error'))
        .map((tc) => tc.className));
    if (lifecycleFailureClasses.size === 0) {
        return suite;
    }
    return {
        ...suite,
        testCases: suite.testCases.map((tc) => (
            lifecycleFailureClasses.has(tc.className)
            && !tc.methodName.startsWith('@')
            && tc.status === 'skipped'
                ? { ...tc, synthetic: true }
                : tc
        )),
    };
}

function findModuleForResult(suite: SuiteResult, fqcn: string): MavenModule | undefined {
    const matches = modulesWithClasses.filter(({ classes }) =>
        classes.some((cls) => toFqcn(cls) === fqcn),
    );
    return resolveModuleForResult(
        currentModules,
        suite.xmlPath,
        matches.map(({ module }) => module.key),
    );
}

function moduleClassResultKey(moduleKey: string, fqcn: string): string {
    return `${moduleKey}\0${fqcn}`;
}

function moduleMethodResultKey(moduleKey: string, fqcn: string, methodName: string): string {
    return `${moduleClassResultKey(moduleKey, fqcn)}#${methodName}`;
}

function toFqcn(cls: TestClassInfo): string {
    return cls.packageName ? `${cls.packageName}.${cls.className}` : cls.className;
}

function simpleClassTarget(fqcn: string): string {
    return fqcn.substring(fqcn.lastIndexOf('.') + 1);
}

function normalizeClassTargets(targets: readonly string[]): string[] {
    const grouped = new Map<string, string[]>();
    for (const target of targets) {
        if (!target.includes('#')) {
            grouped.set(target, grouped.get(target) ?? []);
            continue;
        }
        const [className, methodName] = target.split('#', 2);
        const methods = grouped.get(className) ?? [];
        methods.push(methodName);
        grouped.set(className, methods);
    }
    return Array.from(grouped.entries()).map(([className, methods]) => (
        methods.length > 0 ? `${className}#${methods.join('+')}` : className
    ));
}

function emptyTree(): CustomTreeSnapshot {
    return {
        roots: [],
        filteredRoots: [],
        nodesById: new Map(),
        stats: { passed: 0, failed: 0, error: 0, skipped: 0, total: 0 },
    };
}

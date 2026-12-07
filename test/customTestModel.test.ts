import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCustomTree } from '../src/customTestModel';
import { buildTestPlan } from '../src/runPlanning';
import type { TestClassInfo } from '../src/javaTestScanner';
import type { MavenModule } from '../src/mavenModule';
import type { SuiteResult, TestCaseResult } from '../src/surefireParser';

const moduleInfo: MavenModule = {
    key: 'C:/workspace',
    pomPath: 'C:/workspace/pom.xml',
    moduleDir: 'C:/workspace',
    artifactId: 'example',
    declaredModuleDirs: [],
    availableProfiles: [],
    profileDescriptions: {},
    profileSourceLines: {},
};

const testClass: TestClassInfo = {
    filePath: 'C:/workspace/src/test/java/com/example/ParameterizedExampleTest.java',
    packageName: 'com.example',
    className: 'ParameterizedExampleTest',
    line: 10,
    isInterface: false,
    isAbstract: false,
    extendedTypes: [],
    implementedTypes: [],
    displayName: undefined,
    tags: [],
    annotations: [],
    methods: [{
        name: 'acceptsValue',
        displayName: undefined,
        line: 20,
        tags: [],
        annotations: [],
    }],
};

const result = (methodName: string, status: TestCaseResult['status'], durationMs: number): TestCaseResult => ({
    className: 'com.example.ParameterizedExampleTest',
    methodName,
    status,
    durationMs,
    failureMessage: undefined,
    failureType: undefined,
    stackTrace: undefined,
    systemOut: undefined,
    systemErr: undefined,
});

test('nests parameterized invocations under their source method', () => {
    const suite: SuiteResult = {
        suiteName: 'com.example.ParameterizedExampleTest',
        xmlPath: 'C:/workspace/target/surefire-reports/TEST-com.example.ParameterizedExampleTest.xml',
        testCases: [
            result('acceptsValue(String)[1]', 'passed', 18),
            result('acceptsValue(String)[2]', 'failed', 1),
            result('acceptsValue(String)[3]', 'passed', 1),
        ],
    };

    const dynamicClass = { ...testClass, methods: testClass.methods.map(m => ({ ...m, dynamicInvocations: true })) };
    const discovery = [{ module: moduleInfo, classes: [dynamicClass] }];
    const fresh = buildCustomTree(discovery, [], undefined);
    const estimate = buildTestPlan(fresh.nodesById, [...fresh.nodesById.keys()]);
    assert.equal(estimate.total, 1);
    assert.equal(estimate.approximate, true);

    const tree = buildCustomTree(discovery, [suite], undefined);
    const known = buildTestPlan(tree.nodesById, [...tree.nodesById.keys()]);
    assert.equal(known.total, 3);
    assert.equal(known.approximate, false);
    const classNode = tree.roots[0]?.children[0]?.children[0];
    const methodNode = classNode?.children.find((node) => node.methodName === 'acceptsValue');

    assert.ok(methodNode);
    assert.equal(methodNode.hasVirtualInvocations, true);
    assert.deepEqual(methodNode.children.map((node) => node.methodName), [
        'acceptsValue(String)[1]',
        'acceptsValue(String)[2]',
        'acceptsValue(String)[3]',
    ]);
    assert.ok(methodNode.children.every((node) => node.parentId === methodNode.id));
    assert.equal(classNode?.children.length, 1);
    assert.deepEqual(methodNode.stats, { passed: 2, failed: 1, error: 0, skipped: 0, total: 3 });
    assert.equal(methodNode.status, 'failed');
});

test('plans selected methods after a cached lifecycle failure without counting synthetic results in stats', () => {
    const classes = [['ATest', 'a1', 'a2', 'a3'], ['BTest', 'b1', 'b2']].map(([className, ...methods]) => ({
        ...testClass, className, methods: methods.map(name => ({ ...testClass.methods[0], name })),
    }));
    const reports = classes.map(cls => {
        const className = 'com.example.' + cls.className;
        const failed = cls.className === 'ATest';
        const testCases = cls.methods.map(m => ({
            ...result(m.name, failed ? 'skipped' : 'passed', 0), className, synthetic: failed,
        }));
        if (failed) testCases.push({ ...result('@BeforeAll', 'error', 0), className, synthetic: false });
        return { suiteName: className, xmlPath: moduleInfo.moduleDir + '/target/surefire-reports/TEST-' + className + '.xml', testCases };
    });
    for (const cached of [reports, JSON.parse(JSON.stringify(reports))]) {
        const tree = buildCustomTree([{ module: moduleInfo, classes }], cached, undefined);
        assert.equal(tree.stats.total, 3);
        const selected = [...tree.nodesById.keys()];
        const plan = buildTestPlan(tree.nodesById, [...selected, ...selected]);
        assert.equal(plan.total, 5);
        assert.equal(plan.approximate, false);
        assert.equal(plan.testsByClass.get('com.example.ATest'), 3);
    }
});

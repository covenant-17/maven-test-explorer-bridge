import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test, { TestContext } from 'node:test';
import { buildCustomTree } from '../src/customTestModel';
import { ModuleTestIndex, scanJavaTestFiles, sourcePathKey } from '../src/javaTestScanner';

function scan(t: TestContext, source: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'maven-test-discovery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'BraceInStringTest.java');
    writeFileSync(file, source);
    return scanJavaTestFiles([file]);
}

test('discovers adjacent inline methods and identifies methods with dynamic invocations', t => {
    const [cls] = scan(t, `class ATest {
    @BeforeAll static void boom() {}
    @Test void a1() {} @Test void a2() {} @Test void a3() {}
    @RepeatedTest(2) void repeated() {}
    @ParameterizedTest
    void parameterized(int n) {}
    @TestFactory Stream<DynamicTest> generated() {}
}`);
    assert.deepEqual(cls.methods.map(m => [m.name, m.line, m.dynamicInvocations]), [
        ['a1', 3, false], ['a2', 3, false], ['a3', 3, false],
        ['repeated', 4, true], ['parameterized', 6, true], ['generated', 7, true],
    ]);
});

test('incremental discovery skips body edits and resolves changes to inherited methods and file membership', t => {
    const dir = mkdtempSync(path.join(tmpdir(), 'mteb-contract-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const contract = path.join(dir, 'Contract.java');
    const consumer = path.join(dir, 'Consumer.java');
    const renamed = path.join(dir, 'Renamed.java');
    const contractCode = (method: string, body: string) =>
        `interface Contract {\n@Test\ndefault void ${method}() { ${body} }\n}`;
    writeFileSync(contract, contractCode('first', ''));
    writeFileSync(consumer, 'class Consumer implements Contract {\n}');
    const index = new ModuleTestIndex();
    const initial = index.scan([contract, consumer]);
    assert.equal(initial[0].methods[0].name, 'first');
    writeFileSync(contract, contractCode('first', 'int updated = 1;'));
    const dirty = new Set([sourcePathKey(contract)]);
    assert.equal(index.rescanChanged(dirty), initial);
    writeFileSync(contract, contractCode('second', ''));
    assert.equal(index.rescanChanged(dirty)[0].methods[0].name, 'second');
    renameSync(consumer, renamed);
    writeFileSync(renamed, 'class Renamed implements Contract {\n}');
    const renamedClasses = index.scan([contract, renamed], new Set([sourcePathKey(renamed)]));
    assert.deepEqual(renamedClasses.map(c => [c.className, c.methods[0].sourcePath]), [['Renamed', contract]]);
    rmSync(contract);
    assert.deepEqual(index.scan([renamed], dirty), []);
});

test('a regex with unmatched braces preserves the method in the project tag filter', (t) => {
    const classes = scan(t, String.raw`package demo;
class BraceInStringTest {
    private static final Pattern RAW_KEY = Pattern.compile("\\{\\{[^}]*}}");
    @Tag("myTag")
    @Test
    void shouldBeDiscovered() {}
    @Test
    void untagged() {}
}`);
    assert.deepEqual(classes[0]?.methods.map(m => [m.name, m.line, m.tags]), [
        ['shouldBeDiscovered', 6, ['myTag']],
        ['untagged', 8, []],
    ]);
    const module = {
        moduleDir: 'workspace', key: 'workspace', artifactId: 'demo', pomPath: 'workspace/pom.xml',
        declaredModuleDirs: [], availableProfiles: [], profileDescriptions: {}, profileSourceLines: {},
    };
    const tree = buildCustomTree([{ module, classes }], [], '@workspace.myTag');
    const classNode = tree.filteredRoots[0]?.children[0]?.children[0];
    assert.equal(classNode?.fqcn, 'demo.BraceInStringTest');
    assert.deepEqual(classNode.children.map(m => m.methodName), ['shouldBeDiscovered']);
});

test('literal and comment contents cannot declare tests or change nested and sibling ownership', (t) => {
    const classes = scan(t, String.raw`class Outer {
    char brace = '{', quote = '\'';
    String escaped = "quote: \" // /* {";
    String block = """
        \""" }}} // still in the text block
        @Nested class Phantom {
        @Test
        void phantom() {}
        """;
    /* @Nested class Comment {
       @Test void other() {} }} */
    @Nested
    class Inner { // }
        @ParameterizedTest
        @DisplayName("} // inner")
        @Labels({
            "}", "/*"
        })
        void inside() {}
    /* { */ } // close Inner
    @Test
    void outside() {}
}
class Sibling {
    @Test
    void sibling() {}
}`);
    assert.deepEqual(classes.map(c => [c.className, c.methods.map(m => m.name)]), [
        ['Outer$Inner', ['inside']], ['Outer', ['outside']], ['Sibling', ['sibling']],
    ]);
    const method = classes[0].methods[0];
    assert.equal(method.displayName, '} // inner');
    assert.deepEqual(method.annotations, [{ name: 'Labels', value: '}' }, { name: 'Labels', value: '/*' }]);
});

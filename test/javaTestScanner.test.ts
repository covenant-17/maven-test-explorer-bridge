import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test, { TestContext } from 'node:test';
import { buildCustomTree } from '../src/customTestModel';
import { scanJavaTestFiles } from '../src/javaTestScanner';

function scan(t: TestContext, source: string) {
    const dir = mkdtempSync(path.join(tmpdir(), 'maven-test-discovery-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'BraceInStringTest.java');
    writeFileSync(file, source);
    return scanJavaTestFiles([file]);
}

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

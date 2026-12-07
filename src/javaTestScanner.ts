import * as fs from 'fs';
import { isDeepStrictEqual } from 'node:util';

export interface SourceAnnotation {
    readonly name: string;
    readonly value: string;
}

export interface MethodInfo {
    readonly name: string;
    readonly dynamicInvocations?: boolean;
    readonly displayName: string | undefined;
    readonly line: number;
    readonly sourcePath?: string;
    readonly inheritedFrom?: string;
    readonly tags: readonly string[];
    readonly annotations: readonly SourceAnnotation[];
}

export interface TestClassInfo {
    readonly filePath: string;
    readonly packageName: string;
    /**
     * Simple or nested class name using $ notation matching Surefire output.
     * Examples: "AppTest", "AppTest$WhenNameIsSimple", "AppTest$WhenCheckingFormat$AndCasing"
     */
    readonly className: string;
    readonly line: number;
    readonly isInterface: boolean;
    readonly isAbstract: boolean;
    readonly extendedTypes: readonly string[];
    readonly implementedTypes: readonly string[];
    readonly displayName: string | undefined;
    readonly tags: readonly string[];
    readonly annotations: readonly SourceAnnotation[];
    readonly methods: readonly MethodInfo[];
}

/** Internal state per class scope while parsing. */
interface ClassFrame {
    simpleName: string;
    fullName: string;
    line: number;
    isInterface: boolean;
    isAbstract: boolean;
    extendedTypes: string[];
    implementedTypes: string[];
    openDepth: number;
    displayName: string | undefined;
    tags: string[];
    annotations: SourceAnnotation[];
    methods: MethodInfo[];
    seen: Set<string>;
}

const PACKAGE_PATTERN = /^\s*package\s+([\w.]+)\s*;/m;
const DISPLAY_NAME_PATTERN = /@DisplayName\s*\(\s*"(\d+)"\s*\)/;
const TEST_ANNOTATION_PATTERN = /@(Test|ParameterizedTest|RepeatedTest|TestFactory)\b/;
const NESTED_ANNOTATION_PATTERN = /@Nested\b/;
const TAG_ANNOTATION_PATTERN = /@Tag\s*\(\s*"(\d+)"\s*\)/g;
const STRING_ANNOTATION_PATTERN = /@(\w+)\s*\(\s*(\{[^}]*\}|"\d*")\s*\)/g;
const STRING_LITERAL_PATTERN = /"(\d+)"/g;
const CLASS_DECL_PATTERN = /(?:^|\s)(class|interface)\s+(\w+)/;
const EXTENDS_PATTERN = /\bextends\s+([^\{]+?)(?=\s+implements\b|\s*\{|$)/;
const IMPLEMENTS_PATTERN = /\bimplements\s+([^\{]+)/;
// Matches @Test void method(), @TestFactory Stream<X> method(), default void method()
const METHOD_DECL_PATTERN = /^(?:@[\w.]+(?:\s*\([^()]*\))?\s*)*(?:(?:public|protected|private|default)\s+)?(?:static\s+)?(?:final\s+)?(?:void|\w[\w.<>,\s]*)\s+(\w+)\s*\(/;

// Match complete Java tokens before searching for declarations or structural braces.
// The text-block alternative consumes escapes so that \""" does not end a block.
const JAVA_NON_CODE = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""(?:\\[\s\S]|(?!""")[^\\])*(?:"""|$)|"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'/g;

function maskJavaLiteralsAndComments(source: string) {
    const strings: string[] = [];
    const code = source.replace(JAVA_NON_CODE, (token) => {
        if (token.startsWith('"') && !token.startsWith('"""') && token.length > 2) {
            // Annotations need the original string, but its contents must never be parsed as Java.
            const index = strings.push(token.slice(1, -1)) - 1;
            return '"' + index + '"';
        }
        if (token === '""') {
            return token;
        }
        return token.replace(/[^\r\n]+/g, ' ');
    });
    return { code, strings };
}

export function scanJavaTestFiles(filePaths: readonly string[]): TestClassInfo[] {
    return new ModuleTestIndex().scan(filePaths);
}

/** Keep raw declarations per file so edits to a base class also update its consumers. */
export class ModuleTestIndex {
    private declarations = new Map<string, TestClassInfo[]>();
    private classes: TestClassInfo[] = [];

    rescanChanged(changedPaths: ReadonlySet<string>): TestClassInfo[] {
        return this.scan([...this.declarations.keys()], changedPaths);
    }

    scan(filePaths: readonly string[], changedPaths?: ReadonlySet<string>): TestClassInfo[] {
        const next = new Map<string, TestClassInfo[]>();
        let changed = filePaths.length !== this.declarations.size;
        for (const filePath of filePaths) {
            const previous = this.declarations.get(filePath);
            if (previous && changedPaths && !changedPaths.has(sourcePathKey(filePath))) {
                next.set(filePath, previous);
                continue;
            }
            const parsed = parseJavaTestFile(filePath);
            next.set(filePath, parsed);
            if (!isDeepStrictEqual(previous, parsed)) changed = true;
        }
        this.declarations = next;
        if (changed) this.classes = resolveTestContracts(Array.from(next.values()).flat());
        return this.classes;
    }
}

export function sourcePathKey(filePath: string): string {
    return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

/**
 * Parses a single Java source file and returns one TestClassInfo per class scope,
 * including @Nested inner classes.  Uses brace-depth tracking to detect class boundaries.
 */
function parseJavaTestFile(filePath: string): TestClassInfo[] {
    let content: string;
    try {
        content = fs.readFileSync(filePath, 'utf8');
    } catch {
        return [];
    }
    if (!TEST_ANNOTATION_PATTERN.test(content) && !/\b(?:implements|extends)\b/.test(content)) {
        return [];
    }

    const { code, strings } = maskJavaLiteralsAndComments(content);
    const packageMatch = PACKAGE_PATTERN.exec(code);
    const packageName = packageMatch?.[1] ?? '';
    // Adjacent annotated methods can share a source line and its navigation location.
    const lines = code.split('\n').flatMap((line, index) =>
        line.split(/(?<=[{}])\s*(?=@)/).map(text => ({ text, lineNumber: index + 1 })));

    const completed: TestClassInfo[] = [];
    const classStack: ClassFrame[] = [];

    let braceDepth = 0;
    let pendingNested = false;
    let pendingDisplayName: string | undefined;
    let pendingTestAnnotation: string | undefined;
    let pendingTags: string[] = [];
    let pendingAnnotations: SourceAnnotation[] = [];
    let pendingStringAnnotation = '';

    for (let i = 0; i < lines.length; i++) {
        const { text, lineNumber } = lines[i];
        const trimmed = text.trim();

        if (!trimmed) {
            continue;
        }

        let annotationSource = trimmed;
        if (pendingStringAnnotation) {
            pendingStringAnnotation += ` ${trimmed}`;
            if (trimmed.includes(')')) {
                annotationSource = pendingStringAnnotation;
                pendingStringAnnotation = '';
            } else {
                annotationSource = '';
            }
        } else if (
            /^@(?!Test\b|ParameterizedTest\b|RepeatedTest\b|TestFactory\b|Nested\b|Tag\b|DisplayName\b)\w+\s*\(/.test(trimmed)
            && !trimmed.includes(')')
        ) {
            pendingStringAnnotation = trimmed;
            annotationSource = '';
        }

        // --- Annotation detection ---
        if (NESTED_ANNOTATION_PATTERN.test(trimmed)) {
            pendingNested = true;
        }
        const dnMatch = DISPLAY_NAME_PATTERN.exec(trimmed);
        if (dnMatch) {
            pendingDisplayName = strings[Number(dnMatch[1])];
        }
        const testAnnotation = TEST_ANNOTATION_PATTERN.exec(trimmed);
        if (testAnnotation) {
            pendingTestAnnotation = testAnnotation[1];
        }
        // Collect @Tag("...") — may appear multiple times on the same line
        TAG_ANNOTATION_PATTERN.lastIndex = 0;
        let tagMatch: RegExpExecArray | null;
        while ((tagMatch = TAG_ANNOTATION_PATTERN.exec(trimmed)) !== null) {
            pendingTags.push(strings[Number(tagMatch[1])]);
        }
        STRING_ANNOTATION_PATTERN.lastIndex = 0;
        let annotationMatch: RegExpExecArray | null;
        while ((annotationMatch = STRING_ANNOTATION_PATTERN.exec(annotationSource)) !== null) {
            if (annotationMatch[1] !== 'Tag' && annotationMatch[1] !== 'DisplayName') {
                STRING_LITERAL_PATTERN.lastIndex = 0;
                let valueMatch: RegExpExecArray | null;
                while ((valueMatch = STRING_LITERAL_PATTERN.exec(annotationMatch[2])) !== null) {
                    pendingAnnotations.push({ name: annotationMatch[1], value: strings[Number(valueMatch[1])] });
                }
            }
        }

        // --- Class declaration (outer class or @Nested) ---
        const classMatch = CLASS_DECL_PATTERN.exec(trimmed);
        if (classMatch && (classStack.length === 0 || pendingNested)) {
            const isInterface = classMatch[1] === 'interface';
            const simpleName = classMatch[2];
            const isAbstract = !isInterface
                && new RegExp(`\\babstract\\s+class\\s+${simpleName}\\b`).test(trimmed);
            const parentFull = classStack.length > 0 ? classStack[classStack.length - 1].fullName : '';
            const fullName = parentFull ? `${parentFull}$${simpleName}` : simpleName;
            const declarationSource = lines
                .slice(i, Math.min(lines.length, i + 8))
                .map(line => line.text)
                .join(' ')
                .split('{', 1)[0];

            classStack.push({
                simpleName,
                fullName,
                line: lineNumber,
                isInterface,
                isAbstract,
                extendedTypes: parseExtendedTypes(declarationSource),
                implementedTypes: parseImplementedTypes(declarationSource),
                openDepth: braceDepth,
                displayName: pendingDisplayName,
                tags: [...pendingTags],
                annotations: [...pendingAnnotations],
                methods: [],
                seen: new Set(),
            });
            pendingNested = false;
            pendingDisplayName = undefined;
            pendingTestAnnotation = undefined; // @Test before a class is irrelevant
            pendingTags = [];
            pendingAnnotations = [];
        }

        // --- Test method declaration ---
        if (pendingTestAnnotation && classStack.length > 0) {
            const methodMatch = METHOD_DECL_PATTERN.exec(trimmed);
            if (methodMatch) {
                const methodName = methodMatch[1];
                const frame = classStack[classStack.length - 1];
                if (!frame.seen.has(methodName)) {
                    frame.seen.add(methodName);
                    frame.methods.push({
                        name: methodName,
                        dynamicInvocations: pendingTestAnnotation !== 'Test',
                        displayName: pendingDisplayName,
                        line: lineNumber,
                        sourcePath: filePath,
                        tags: [...pendingTags],
                        annotations: [...pendingAnnotations],
                    });
                }
                pendingTestAnnotation = undefined;
                pendingDisplayName = undefined;
                pendingTags = [];
                pendingAnnotations = [];
            }
        }

        // --- Brace tracking (determines class scope boundaries) ---
        for (const ch of trimmed) {
            if (ch === '{') {
                braceDepth++;
            } else if (ch === '}') {
                braceDepth--;
                if (classStack.length > 0 && braceDepth === classStack[classStack.length - 1].openDepth) {
                    const frame = classStack.pop()!;
                    completed.push({
                        filePath,
                        packageName,
                        className: frame.fullName,
                        line: frame.line,
                        isInterface: frame.isInterface,
                        isAbstract: frame.isAbstract,
                        extendedTypes: frame.extendedTypes,
                        implementedTypes: frame.implementedTypes,
                        displayName: frame.displayName,
                        tags: frame.tags,
                        annotations: frame.annotations,
                        methods: frame.methods,
                    });
                }
            }
        }
    }

    // Flush any frames left unclosed (malformed Java — shouldn't happen in practice)
    while (classStack.length > 0) {
        const frame = classStack.pop()!;
        completed.push({
            filePath,
            packageName,
            className: frame.fullName,
            line: frame.line,
            isInterface: frame.isInterface,
            isAbstract: frame.isAbstract,
            extendedTypes: frame.extendedTypes,
            implementedTypes: frame.implementedTypes,
            displayName: frame.displayName,
            tags: frame.tags,
            annotations: frame.annotations,
            methods: frame.methods,
        });
    }

    return completed;
}

function parseExtendedTypes(declaration: string): string[] {
    const match = EXTENDS_PATTERN.exec(declaration);
    if (!match) {
        return [];
    }
    return parseTypeList(match[1]);
}

function parseImplementedTypes(declaration: string): string[] {
    const match = IMPLEMENTS_PATTERN.exec(declaration);
    if (!match) {
        return [];
    }
    return parseTypeList(match[1]);
}

function parseTypeList(source: string): string[] {
    return source
        .split(',')
        .map((value) => value.trim().replace(/<.*>/g, ''))
        .filter(Boolean);
}

function resolveTestContracts(declarations: readonly TestClassInfo[]): TestClassInfo[] {
    const declarationsByFqcn = new Map(declarations.map((item) => [buildFqcn(item.packageName, item.className), item]));
    const declarationsBySimpleName = new Map<string, TestClassInfo[]>();
    for (const declaration of declarations) {
        const simpleName = declaration.className.split('$').pop()!;
        const matches = declarationsBySimpleName.get(simpleName) ?? [];
        matches.push(declaration);
        declarationsBySimpleName.set(simpleName, matches);
    }

    const resolved = declarations
        .filter((item) => !isDeclarationOnly(item))
        .map((item) => inheritContractMethods(item, declarationsByFqcn, declarationsBySimpleName));
    const includedNames = new Set(resolved
        .filter((item) => item.methods.length > 0)
        .map((item) => buildFqcn(item.packageName, item.className)));

    // Keep empty outer containers when their @Nested descendants contain tests.
    for (const fqcn of includedNames) {
        const nested = fqcn.lastIndexOf('$');
        if (nested >= 0) includedNames.add(fqcn.slice(0, nested));
    }
    return resolved.filter((item) => includedNames.has(buildFqcn(item.packageName, item.className)));
}

function inheritContractMethods(
    cls: TestClassInfo,
    declarationsByFqcn: ReadonlyMap<string, TestClassInfo>,
    declarationsBySimpleName: ReadonlyMap<string, readonly TestClassInfo[]>,
): TestClassInfo {
    const methods = [...cls.methods];
    const methodNames = new Set(methods.map((method) => method.name));
    const visited = new Set<string>();

    const inheritFrom = (referencedType: string, ownerPackage: string): void => {
        const contract = resolveReferencedType(ownerPackage, referencedType, declarationsByFqcn, declarationsBySimpleName);
        if (!contract) {
            return;
        }
        const contractFqcn = buildFqcn(contract.packageName, contract.className);
        if (visited.has(contractFqcn)) {
            return;
        }
        visited.add(contractFqcn);

        for (const method of contract.methods) {
            if (methodNames.has(method.name)) {
                continue;
            }
            methodNames.add(method.name);
            methods.push({
                ...method,
                sourcePath: method.sourcePath ?? contract.filePath,
                inheritedFrom: method.inheritedFrom ?? contractFqcn,
                tags: Array.from(new Set([...contract.tags, ...method.tags])),
                annotations: uniqueAnnotations([...contract.annotations, ...method.annotations]),
            });
        }
        for (const parentType of [...contract.extendedTypes, ...contract.implementedTypes]) {
            inheritFrom(parentType, contract.packageName);
        }
    };

    for (const inheritedType of [...cls.extendedTypes, ...cls.implementedTypes]) {
        inheritFrom(inheritedType, cls.packageName);
    }
    return methods.length === cls.methods.length ? cls : { ...cls, methods };
}

function resolveReferencedType(
    packageName: string,
    referencedType: string,
    declarationsByFqcn: ReadonlyMap<string, TestClassInfo>,
    declarationsBySimpleName: ReadonlyMap<string, readonly TestClassInfo[]>,
): TestClassInfo | undefined {
    const normalizedType = referencedType.replace(/\s/g, '');
    const samePackageName = normalizedType.includes('.')
        ? normalizedType
        : (packageName ? `${packageName}.${normalizedType}` : normalizedType);
    const simpleName = normalizedType.substring(normalizedType.lastIndexOf('.') + 1);
    return declarationsByFqcn.get(samePackageName)
        ?? declarationsByFqcn.get(normalizedType)
        ?? declarationsBySimpleName.get(simpleName)?.[0];
}

function isDeclarationOnly(item: TestClassInfo): boolean {
    return item.isInterface || item.isAbstract;
}

function uniqueAnnotations(annotations: readonly SourceAnnotation[]): SourceAnnotation[] {
    const seen = new Set<string>();
    return annotations.filter((annotation) => {
        const key = `${annotation.name}\u0000${annotation.value}`;
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

/**
 * Builds the fully-qualified class name from package and class name.
 * For nested classes, className already contains $ (e.g. "AppTest$WhenNested"),
 * producing the same FQCN that Surefire reports in XML.
 */
export function buildFqcn(packageName: string, className: string): string {
    return packageName ? `${packageName}.${className}` : className;
}

import * as vscode from 'vscode';
import { JAVA_TEST_GLOB } from './constants';
import { scanJavaTestFiles, TestClassInfo } from './javaTestScanner';
import { isPathInside } from './mavenModule';

/**
 * Scans all Java test source files inside the given module directory.
 * Returns one TestClassInfo per class (including @Nested inner classes).
 */
export async function scanTestFiles(
    moduleDir: string,
    globs: readonly string[] = [JAVA_TEST_GLOB],
    excludedModuleDirs: readonly string[] = [],
): Promise<TestClassInfo[]> {
    const paths = new Set<string>();

    for (const glob of globs) {
        const pattern = new vscode.RelativePattern(moduleDir, glob);
        const found = await vscode.workspace.findFiles(pattern);
        for (const uri of found) {
            if (excludedModuleDirs.some((excludedDir) => isPathInside(excludedDir, uri.fsPath))) {
                continue;
            }
            paths.add(uri.fsPath);
        }
    }
    return scanJavaTestFiles([...paths].sort((a, b) => normalizePath(a).localeCompare(normalizePath(b))));
}

function normalizePath(filePath: string): string {
    return filePath.replace(/\\/g, '/').toLocaleLowerCase();
}

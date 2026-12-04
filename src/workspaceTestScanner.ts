import * as vscode from 'vscode';
import { JAVA_TEST_GLOB } from './constants';
import { isPathInside } from './mavenModule';

/**
 * List sources in stable order without crossing into nested Maven modules.
 */
export async function findTestFiles(
    moduleDir: string,
    globs: readonly string[] = [JAVA_TEST_GLOB],
    excludedModuleDirs: readonly string[] = [],
): Promise<string[]> {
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
    return [...paths].sort((a, b) => normalizePath(a).localeCompare(normalizePath(b)));
}

function normalizePath(filePath: string): string {
    return filePath.replace(/\\/g, '/').toLocaleLowerCase();
}

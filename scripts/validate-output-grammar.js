const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const contribution = packageJson.contributes?.grammars?.find(
    (grammar) => grammar.scopeName === 'maven-test-explorer.output.injection',
);
assert.ok(contribution, 'Output grammar contribution is missing from package.json.');
assert.deepEqual(contribution.injectTo, ['text.log']);

const grammarPath = path.resolve(rootDir, contribution.path);
const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8'));
assert.equal(grammar.scopeName, contribution.scopeName);
assert.equal(grammar.injectionSelector, 'L:text.log');

const patterns = grammar.patterns.filter((pattern) => typeof pattern.match === 'string');
for (const pattern of patterns) {
    new RegExp(pattern.match, 'u');
}

function matchingScopes(line) {
    return patterns
        .filter((pattern) => new RegExp(pattern.match, 'u').test(line))
        .map((pattern) => pattern.name)
        .filter(Boolean);
}

const passedSummary = patterns.find((pattern) => new RegExp(pattern.match, 'u').test(
    '2026-10-07 11:15:14.101 [info] [Test Progress · Summary] ✓ PASSED │ Σ 3 total │ ✓ 3 passed │ ✗ 0 failed │ ⊗ 0 errors │ ⊘ 0 skipped │ ◷ 1.2s',
));
assert.equal(passedSummary?.captures?.['2']?.name, 'markup.inserted log.info');
assert.equal(passedSummary?.captures?.['9']?.name, 'markup.inserted log.info');

const failedSummary = patterns.find((pattern) => new RegExp(pattern.match, 'u').test(
    '2026-10-07 11:15:14.101 [info] [Test Progress · Summary] ✗ FAILED │ Σ 3 total │ ✓ 2 passed │ ✗ 1 failed │ ⊗ 0 errors │ ⊘ 0 skipped │ ◷ 1.2s',
));
assert.equal(failedSummary?.captures?.['2']?.name, 'token.error-token');
assert.equal(failedSummary?.captures?.['9']?.name, 'markup.inserted log.info');
assert.equal(failedSummary?.captures?.['13']?.name, 'token.error-token');
assert.equal(failedSummary?.captures?.['17']?.name, 'token.error-token');
assert.ok(matchingScopes('2026-10-07 11:15:14.101 [info] [ERROR] Maven compilation failed')
    .includes('markup.deleted.maven-test-explorer'));

const progressPattern = patterns.find((pattern) => pattern.match.includes('Test Progress')
    && pattern.match.includes('remaining')
    && pattern.captures);
assert.ok(progressPattern, 'Detailed Test Progress grammar rule is missing.');
const progressMatch = new RegExp(progressPattern.match, 'u').exec(
    '2026-10-07 11:15:14.101 [info] [Test Progress] ✓ 471 passed │ ✗ 128 failed │ ⊘ 36 skipped │ >> 2904 remaining',
);
assert.ok(progressMatch, 'Test Progress sample does not match the output grammar.');
assert.equal(progressMatch[2], '✓');
assert.equal(progressMatch[6], '✗');
assert.equal(progressMatch[10], '⊘');
assert.equal(progressMatch[14], '>>');
assert.equal(progressMatch[15], '2904');
for (const suffix of ['~1 remaining', '+9 over plan']) {
    assert.match(progressMatch[0].replace('2904 remaining', suffix), new RegExp(progressPattern.match, 'u'));
}
assert.equal(progressPattern.captures['6'].name, 'token.error-token');
assert.equal(progressPattern.captures['14'].name, 'token.warn-token');

// Use the actual severity-first framing and the user's exact counters. Checking
// only whether a regex matches missed unstyled headings and numeric captures.
for (const [icon, outcome, iconScope] of [
    ['✓', 'PASSED', progressPattern.captures['2'].name],
    ['✗', 'FAILED', 'token.error-token'],
    ['■', 'CANCELLED', 'token.warn-token'],
]) {
    for (const duration of ['1544.8s', '500ms']) {
        const line = `[info] 2026-10-22 09:05:39.645 [Test Progress · Summary] ${icon} ${outcome} │ Σ 715 total │ ✓ 683 passed │ ✗ 0 failed │ ⊗ 0 errors │ ⊘ 32 skipped │ ◷ ${duration}`;
        const pattern = patterns.find((candidate) => new RegExp(candidate.match, 'u').test(line));
        assert.ok(pattern?.captures, `${outcome} summary needs a detailed styling rule.`);
        const match = new RegExp(pattern.match, 'u').exec(line);
        assert.equal(pattern.captures['1']?.name, progressPattern.captures['1'].name);
        assert.equal(pattern.captures['2']?.name, iconScope);
        assert.equal(pattern.captures['9']?.name, progressPattern.captures['2'].name);
        for (const [group, value] of [[6, '715'], [10, '683'], [14, '0'], [18, '0'], [22, '32'], [26, duration]]) {
            assert.equal(match[group], value);
            assert.equal(pattern.captures[group]?.name, progressPattern.captures['3'].name);
        }
        for (const group of [7, 11, 15, 19, 23]) {
            assert.equal(pattern.captures[group], undefined, 'Metric labels should keep the default text style.');
        }
    }
}

console.log('[validate-output-grammar] Contribution, regular expressions, and representative log lines are valid.');

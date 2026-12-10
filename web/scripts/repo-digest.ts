/**
 * How big the repository is: tests and lines of source, counted at build
 * time from the files Git tracks, by fixed rules that are written into the
 * digest so anyone can count again and get the same numbers.
 *
 * A test is a function a test runner collects: `#[test]` in Rust,
 * `func TestX(t *testing.T)` in Go, `test(` or `it(` in the TypeScript test
 * files, `def test_` in Python. Lines are every line of a tracked source
 * file in those languages and TLA+, except result files, the corpus of
 * downloaded code and the generated WebAssembly bindings.
 */

import type { RepoDigest } from '../src/data/replay.ts';

export type { RepoDigest };

type Language = keyof RepoDigest['lines'];

const LANGUAGES: Array<{ language: Language; ext: RegExp }> = [
  { language: 'rust', ext: /\.rs$/ },
  { language: 'go', ext: /\.go$/ },
  { language: 'typescript', ext: /\.tsx?$/ },
  { language: 'python', ext: /\.py$/ },
  { language: 'tla', ext: /\.tla$/ },
];

/** Paths whose lines are not source written for this project. */
const EXCLUDED = /^(results|corpus|runs|_handoff)\/|\/node_modules\/|^web\/src\/wasm\/|\.d\.ts$/;

const TESTS: Array<{ language: keyof RepoDigest['tests']; file: RegExp; test: RegExp }> = [
  { language: 'rust', file: /\.rs$/, test: /^\s*#\[(?:tokio::)?test\]/gm },
  { language: 'go', file: /_test\.go$/, test: /^func Test[A-Z0-9_]\w*\(\w+ \*testing\.T\)/gm },
  { language: 'typescript', file: /\.(test|spec)\.tsx?$|\.house\.ts$/, test: /^\s*(?:it|test)\(/gm },
  { language: 'python', file: /(^|\/)test_[^/]*\.py$|_test\.py$/, test: /^\s*def test_\w*\(/gm },
];

export const RULES = {
  tests: 'Rust #[test] or #[tokio::test]; Go func TestX(t *testing.T) in _test.go files; TypeScript test( or it( at the start of a line in .test.ts, .spec.ts and .house.ts files; Python def test_ in test_*.py or *_test.py files.',
  lines: 'Every line of tracked .rs, .go, .ts, .tsx, .py and .tla files, except results/, corpus/, runs/, generated WebAssembly bindings and .d.ts files.',
};

function lineCount(text: string): number {
  if (text === '') return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/** Counts tests and lines over `paths`, reading each with `read`. */
export function repoDigest(paths: string[], read: (path: string) => string | null, commit: string | null): RepoDigest {
  const tests: RepoDigest['tests'] = { rust: 0, go: 0, typescript: 0, python: 0 };
  const lines: RepoDigest['lines'] = { rust: 0, go: 0, typescript: 0, python: 0, tla: 0 };
  let files = 0;
  for (const path of [...paths].sort()) {
    if (EXCLUDED.test(path)) continue;
    const language = LANGUAGES.find((entry) => entry.ext.test(path))?.language;
    if (!language) continue;
    const text = read(path);
    if (text === null) continue;
    files += 1;
    lines[language] += lineCount(text);
    for (const rule of TESTS) {
      if (rule.file.test(path)) tests[rule.language] += text.match(rule.test)?.length ?? 0;
    }
  }
  const sum = (values: Record<string, number>) => Object.values(values).reduce((a, b) => a + b, 0);
  return {
    schema: 'dibs-web/repo-digest/v1',
    commit,
    rules: RULES,
    files,
    tests,
    tests_total: sum(tests),
    lines,
    lines_total: sum(lines),
  };
}

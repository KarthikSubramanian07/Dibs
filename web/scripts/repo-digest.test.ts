import { describe, expect, it } from 'vitest';

import { repoDigest } from './repo-digest';

const files: Record<string, string> = {
  'crates/a/src/lib.rs': 'fn a() {}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn one() {}\n    #[tokio::test]\n    async fn two() {}\n}\n',
  'simon/gate/gate_test.go': 'package gate\n\nfunc TestLand(t *testing.T) {}\nfunc TestRefuse(t *testing.T) {}\nfunc helper(t *testing.T) {}\n',
  'simon/gate/gate.go': 'package gate\n// func TestNot(t *testing.T) is only a comment here\n',
  'web/src/x.test.ts': "it('a', () => {});\n  test('b', () => {});\n// it('c')\n",
  'web/src/x.ts': "test('not a test file');\n",
  'experiments/test_run.py': 'def test_one():\n    pass\n\ndef test_two():\n    pass\n',
  'spec/tla/Dibs.tla': '---- MODULE Dibs ----\n====',
  'results/replay/git.json': '{}\n',
  'web/src/wasm/dibs_wasm/dibs_wasm.js': 'x\n',
  'web/src/wasm/dibs_wasm/dibs_wasm.d.ts': 'x\n',
  'README.md': '# dibs\n',
};

describe('repoDigest', () => {
  const digest = repoDigest(Object.keys(files), (path) => files[path] ?? null, 'abc1234');

  it('counts tests by the stated rule for each language, only in test files', () => {
    expect(digest.tests).toEqual({ rust: 2, go: 2, typescript: 2, python: 2 });
    expect(digest.tests_total).toBe(8);
  });

  it('counts lines of source and leaves out results, generated bindings and other files', () => {
    expect(digest.lines).toEqual({ rust: 8, go: 7, typescript: 4, python: 5, tla: 2 });
    expect(digest.lines_total).toBe(26);
    expect(digest.files).toBe(7);
  });

  it('carries its commit and its rules', () => {
    expect(digest.commit).toBe('abc1234');
    expect(digest.rules.tests).toContain('#[test]');
    expect(digest.schema).toBe('dibs-web/repo-digest/v1');
  });

  it('skips a file it cannot read', () => {
    expect(repoDigest(['crates/a/src/lib.rs'], () => null, null).files).toBe(0);
  });
});

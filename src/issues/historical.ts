import type { Issue } from "../github/issues.js";

// Parent of the original change for ts-extras #75. Fetch only the pre-fix modules,
// their dependencies and license. The independent test stays outside the model view.
export const historical = {
  id: "assert-message",
  title: "Historical · Optional assertion messages",
  repo: "sindresorhus/ts-extras",
  sha: "f47b09f2d3345499b75e6a15c498ac401ca61109",
};
export const historicalIssue: Issue = {
  ...historical, branch: "main", number: 75, url: "https://github.com/sindresorhus/ts-extras/issues/75",
  policy: "", template: "",
  body: "Let assertDefined, assertPresent and assertError accept an optional string to use as the error message when the assertion fails. Preserve default behavior and TypeScript narrowing.",
};

export async function historicalSource(signal: AbortSignal) {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ type: "module", scripts: { test: "node --experimental-strip-types test.mjs" } }),
    "test.mjs": `import assert from 'node:assert/strict';
import {assertDefined} from './source/assert-defined.ts';
import {assertPresent} from './source/assert-present.ts';
import {assertError} from './source/assert-error.ts';
assertDefined(null);
assertPresent(false);
assertError(new Error());
assert.throws(() => assertDefined(undefined), TypeError);
assert.throws(() => assertPresent(null), TypeError);
assert.throws(() => assertError(42), TypeError);`,
  };
  const paths = ["license", "assert-defined", "assert-present", "assert-error", "is-defined", "is-present"];
  await Promise.all(paths.map(async name => {
    const path = name === "license" ? name : "source/" + name + ".ts";
    const response = await fetch("https://raw.githubusercontent.com/" + historical.repo + "/" + historical.sha + "/" + path,
      { redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) });
    if (!response.ok) throw new Error("Could not load frozen case " + path);
    // The original package compiles with tsc. The worker runs Node's type stripper directly.
    files[path] = (await response.text()).replaceAll(/(from ['"]\.\/is-[\w-]+)\.js(['"])/g, "$1.ts$2");
  }));
  const hidden = files["test.mjs"] + `
for (const [fn, value] of [[assertDefined,undefined],[assertPresent,null],[assertPresent,undefined],[assertError,{}]]) {
  for (const message of ['missing entry', 'custom failure']) {
    assert.throws(() => fn(value, message), { name: 'TypeError', message });
  }
}`;
  return { files, hidden };
}

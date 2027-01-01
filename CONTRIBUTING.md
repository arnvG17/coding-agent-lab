# Contributing to Coding Agent Lab

## Local setup

Use Git, a current Node.js release (minimum 22.19.0) and npm. In a fresh clone run

```sh
npm ci --ignore-scripts
npm test
npm start -- --provider replay
```

The replay works offline. Tests use temporary projects, simulated provider streams and a simulated Docker client. Never use real credentials or paid requests in tests. A filesystem that disables hard links or junctions may skip those checks.

## Project layout

| Directory | Responsibility |
| --- | --- |
| `src/core` | Model loop, tool decisions, cancellation and limits |
| `src/providers` | Provider setup, model discovery, API requests and replay |
| `src/tools` | File permissions, command execution and issue workers |
| `src/tui` | Interactive terminal, key entry and approvals |
| `src/issues`, `src/github`, `src/budget` | Issue runs, reports, GitHub operations and spending limits |
| `test` | Node test runner suites against the compiled CLI modules |
| `scripts` | Clean build and tarball installation checks |

Use `npm run build` after changing TypeScript. It replaces the generated `dist/` directory. Run `node dist/cli.js --help` to inspect the command. For an isolated installation check, use `npm run test:package`. It packs the CLI, compares the manifest with the source tree, installs into a temporary npm prefix with install scripts disabled, and runs the installed command. Registry access or a populated npm cache is required.

## Pull requests

Keep changes focused. Explain the user-visible behavior, include regression tests and list the platforms you exercised. If you change a permission boundary, include refusal and cancellation cases. Review generated files and diagnostic output for private information before sharing. Use [private reporting](SECURITY.md) for security issues.

The CLI publishes `npm-shrinkwrap.json` to lock runtime dependencies. Keep it in sync using npm. Check registry URLs, integrity hashes and lifecycle scripts when updating packages. Do not commit a second `package-lock.json`, build outputs, local credentials or packaged tarballs.

## Release checklist

1. Confirm the release version, MIT license, repository links and changelog. Review the diff and ensure all required source files and tests are in Git. Use a clean checkout of the revision being released.
2. Confirm that CI passes on Windows, Linux and macOS. Run `npm ci --ignore-scripts`, `npm run check:release` and `npm audit signatures`. Investigate any failures or skipped security tests.
3. Run `npm pack --dry-run` and inspect the file list. The tarball should contain only compiled JavaScript, the manifest and shrinkwrap, README, license, security policy and changelog.
4. Run `npm publish --dry-run --access public`. Check the exact name, version and registry. Confirm access to the package name and use an npm account with two-factor authentication.
5. When authorized to release, run `npm publish --access public` from that same checkout. Publishing makes the package public. Each name and version pair can be used only once.
6. Verify the public package using `npx --yes coding-agent-lab@VERSION --version` with the released version in place of `VERSION`. Tag the corresponding commit and link the changelog.

See the [npm publish reference](https://docs.npmjs.com/cli/v11/commands/npm-publish/) and [npm security audit reference](https://docs.npmjs.com/cli/v11/commands/npm-audit/).

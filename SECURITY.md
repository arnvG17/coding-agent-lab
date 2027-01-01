# Security policy

## Reporting a vulnerability

Please use [GitHub private vulnerability reporting](https://github.com/arnvG17/coding-agent-lab/security/advisories/new) if available. If the repository does not offer it, ask the maintainer for a private contact in a public issue without posting details. Include the affected version, OS, Node.js version, impact and minimal reproduction using synthetic data. Leave out secrets, private source, raw transcripts and access tokens.

The latest release is the supported version. Review dependency alerts and update promptly.

## What to trust

- Install with a supported, patched Node.js release. Run as your usual user in a dedicated project directory. Avoid elevated privileges and folders writable by other users. Keep backups or commit work first.
- Model replies, source files, issue text and command output can contain misleading instructions. Review the full proposed action. Decline anything you cannot verify. A passing check does not establish that generated code is safe.
- Plan mode and `--print` restrict file access to explicit attachments. Build mode asks before extra reads, listings, writes and commands. Attachments and approved reads last for the task. File checks cannot protect against a malicious process changing the filesystem concurrently.
- Approved project commands can run arbitrary code, access the network, change files outside the project and read your user configuration. Timeouts and a reduced environment are best effort. Use an isolated machine or disposable environment for untrusted repositories.
- Cloud providers receive prompts, recent conversation and tool results. Common credential patterns are masked in tool output, but redaction is incomplete. Keep credentials outside prompts and projects. Terminal scrollback, command history, issue reports and patches can contain sensitive text. Review them before sharing.
- An existing Ollama server is under your control. Verify the local server and model before sending sensitive data. The agent requests local-only operation for servers it starts.
- Issue inspection contacts public services. Paid solving sends repository data and diagnostics to the selected service. The Docker worker runs project tests without networking and installs dependencies in a separate networked container. Use a patched, isolated Docker engine. Networked dependency resolution carries supply-chain and network risks.
- Publishing a GitHub contribution can create a fork, push commits and trigger CI. Use a short-lived token with minimal access. Verify the destination and its policies. Never expose secrets to untrusted workflows.

## Release checks

Maintainers should follow the [release checklist](https://github.com/arnvG17/coding-agent-lab/blob/main/CONTRIBUTING.md#release-checklist). Report a suspected compromised release privately and stop using it until investigated.

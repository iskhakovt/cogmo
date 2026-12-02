The hand-pinned dependencies move to pnpm 12.23.0, npm 12.2.3 and Claude Code 2.1.331 (the CLI's `stable` dist-tag) in the devbase image, the dev shell's nixpkgs (Node 26.14.0), and the test images Inngest v1.53.0, RustFS 1.0.6 and Gitea 28.4.0. The bundled model snapshot is refreshed to 4666 entries. semantic-release stays on 25, whose successor depends on prereleases of its analyzer and notes plugins.

With background tasks off, Claude Code 2.1.331 still exits at its `result` when a background command is left running.

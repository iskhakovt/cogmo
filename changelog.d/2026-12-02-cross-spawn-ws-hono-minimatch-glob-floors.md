**Advisory floors in `pnpm-workspace.yaml` clear every open Dependabot alert outside tar.**

- **Runtime.** `cross-spawn` 7.1.1 (GHSA-ghv9-86vm-4v8m, critical; GHSA-w3gc-668g-rf8f, high; both Windows only) via `@modelcontextprotocol/sdk`. `ws` 8.23.0 (GHSA-37g9-w4hg-h9qr, high) via `@daytona/sdk`'s socket.io client, which pins `~8.21.0`. `hono` raised to 4.13.16 (four moderate advisories, one low) via `inngest` and `@modelcontextprotocol/sdk`.
- **Dev.** `minimatch` 11.0.8 (GHSA-cf2h-pxjq-68xw, high; two moderate), for testcontainers' glob and for Stryker. testcontainers' `glob` raised to 14.0.6 (GHSA-qxr8-q827-836c, moderate).

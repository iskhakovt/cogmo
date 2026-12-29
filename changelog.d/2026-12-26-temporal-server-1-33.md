Cogmo is tested against Temporal server 1.33.0, and `deploy.md` installs it. The dev server image is `temporalio/temporal:1.11.0`, which embeds that server.

**Upgrading a 1.32 server:** stop it, run the two `update-schema` lines in `deploy.md` → Temporal with the 1.33.0 `admin-tools`, then start 1.33.0. Without that step the new server refuses to start, because its visibility schema is 1.15 and 1.32 leaves 1.14. Open workflows and Schedules survive the upgrade. An optional `temporalio/ui` container can move to 2.61.0 at the same time.

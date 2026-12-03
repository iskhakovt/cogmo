/**
 * The daemon socket dockerode dials: `DOCKER_HOST`'s, or Docker's default. A
 * proxy forwards here, so its children land on the daemon the test's own
 * client uses: a rootless daemon's socket is not `/var/run/docker.sock`.
 */
export function daemonSocketPath(): string {
  const host = process.env.DOCKER_HOST;
  if (host === undefined || host === "") return "/var/run/docker.sock";
  if (!host.startsWith("unix://")) {
    throw new Error(`a Unix-socket DOCKER_HOST is needed, not ${host}`);
  }
  return host.slice("unix://".length);
}

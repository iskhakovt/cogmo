/**
 * Volume requests exactly as the Docker CLI 29.9.3 and compose 5.6.1 send
 * them, for `docker volume create capvol-cli`, `docker volume create` with
 * no name, `docker volume rm capvol-cli`, and compose's `up` and `down -v`
 * on a project `capproj` with one volume `data`. Recorded by pointing
 * `DOCKER_HOST` at a Unix-socket server that logged each request.
 *
 * The CLI sends `Driver: "local"`, and a `Name` unless the volume is
 * anonymous; compose sends its labels and the `Name`, inspects the volume
 * by name before it creates it, reads its volumes back through a
 * label-filtered list, and removes with `force=1`.
 */

const CLI_HEADERS = { "user-agent": "Docker-Client/29.9.3 (linux)" } as const;
const COMPOSE_HEADERS = { "user-agent": "compose/5.6.1" } as const;

export const DOCKER_CLI_VOLUME_CREATE_REQUEST = {
  method: "POST",
  path: "/v1.56/volumes/create",
  headers: { ...CLI_HEADERS, "content-type": "application/json" },
  body: '{"Driver":"local","Name":"capvol-cli"}',
} as const;

/** `docker volume create` with no name: the daemon names the volume. */
export const DOCKER_CLI_ANONYMOUS_VOLUME_CREATE_REQUEST = {
  method: "POST",
  path: "/v1.56/volumes/create",
  headers: { ...CLI_HEADERS, "content-type": "application/json" },
  body: '{"Driver":"local"}',
} as const;

/** `docker volume rm capvol-cli`: the remove by name, with no inspect first. */
export const DOCKER_CLI_VOLUME_RM_REQUEST = {
  method: "DELETE",
  path: "/v1.56/volumes/capvol-cli",
  headers: CLI_HEADERS,
} as const;

/** compose's labels on `capproj_data`. */
export const COMPOSE_VOLUME_LABELS = {
  "com.docker.compose.config-hash":
    "305bb8c27719d268b52c9234ef96a97dd4b60f2e198977ef028d32252c0a33fa",
  "com.docker.compose.project": "capproj",
  "com.docker.compose.version": "5.6.1",
  "com.docker.compose.volume": "data",
} as const;

/**
 * `docker compose up`'s volume requests, in order: the project's volume
 * list, the inspect of the volume it is about to create (404 the first
 * time), and the create.
 */
export const COMPOSE_UP_VOLUME_REQUESTS = [
  {
    method: "GET",
    path: "/v1.56/volumes?filters=%7B%22label%22%3A%7B%22com.docker.compose.project%3Dcapproj%22%3Atrue%7D%7D",
    headers: COMPOSE_HEADERS,
  },
  { method: "GET", path: "/v1.56/volumes/capproj_data", headers: COMPOSE_HEADERS },
  {
    method: "POST",
    path: "/v1.56/volumes/create",
    headers: { ...COMPOSE_HEADERS, "content-type": "application/json" },
    body:
      '{"Labels":{"com.docker.compose.config-hash":"305bb8c27719d268b52c9234ef96a97dd4b60f2e19' +
      '8977ef028d32252c0a33fa","com.docker.compose.project":"capproj","com.docker.compose.versi' +
      'on":"5.6.1","com.docker.compose.volume":"data"},"Name":"capproj_data"}',
  },
] as const;

/** `docker compose down -v`'s volume requests, in order: the inspect, then the forced remove. */
export const COMPOSE_DOWN_VOLUME_REQUESTS = [
  { method: "GET", path: "/v1.56/volumes/capproj_data", headers: COMPOSE_HEADERS },
  { method: "DELETE", path: "/v1.56/volumes/capproj_data?force=1", headers: COMPOSE_HEADERS },
] as const;

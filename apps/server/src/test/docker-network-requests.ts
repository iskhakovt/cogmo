/**
 * Network requests exactly as the Docker CLI 29.9.3 and compose 5.6.1 send
 * them, for `docker network create capnet-cli`, `docker network rm
 * capnet-cli`, and compose's `up` and `down` on a project `capproj` with one
 * network `backend`. Recorded by pointing `DOCKER_HOST` at a Unix-socket
 * server that logged each request.
 *
 * The CLI sends `Driver: "bridge"`, the default `IPAM` and every other field
 * as a zero; compose sends `Driver: ""`, `IPAM: null`, `Options: null` and
 * its own labels, and reads its networks back through label-filtered lists.
 */

const CLI_HEADERS = { "user-agent": "Docker-Client/29.9.3 (linux)" } as const;
const COMPOSE_HEADERS = { "user-agent": "compose/5.6.1" } as const;

export const DOCKER_CLI_NETWORK_CREATE_REQUEST = {
  method: "POST",
  path: "/v1.56/networks/create",
  headers: { ...CLI_HEADERS, "content-type": "application/json" },
  body:
    '{"Name":"capnet-cli","Driver":"bridge","Scope":"","IPAM":{"Driver":"default","Options":{},' +
    '"Config":[]},"Internal":false,"Attachable":false,"Ingress":false,"ConfigOnly":false,"Confi' +
    'gFrom":null,"Options":{},"Labels":{}}',
} as const;

/** `docker network rm capnet-cli`: an inspect by name, then the remove by name. */
export const DOCKER_CLI_NETWORK_RM_REQUESTS = [
  { method: "GET", path: "/v1.56/networks/capnet-cli", headers: CLI_HEADERS },
  { method: "DELETE", path: "/v1.56/networks/capnet-cli", headers: CLI_HEADERS },
] as const;

/** compose's labels on `capproj_backend`. */
export const COMPOSE_NETWORK_LABELS = {
  "com.docker.compose.config-hash":
    "c19ae3e769cbbefacea3178be46e629a6630dae0e7e2e2cde02f1d64732e353c",
  "com.docker.compose.network": "backend",
  "com.docker.compose.project": "capproj",
  "com.docker.compose.version": "5.6.1",
} as const;

/**
 * `docker compose up`'s network requests, in order: the project's network
 * list, the inspect of the network it is about to create (404 the first
 * time), and the create.
 */
export const COMPOSE_UP_NETWORK_REQUESTS = [
  {
    method: "GET",
    path: "/v1.56/networks?filters=%7B%22label%22%3A%7B%22com.docker.compose.project%3Dcapproj%22%3Atrue%7D%7D",
    headers: COMPOSE_HEADERS,
  },
  { method: "GET", path: "/v1.56/networks/capproj_backend", headers: COMPOSE_HEADERS },
  {
    method: "POST",
    path: "/v1.56/networks/create",
    headers: { ...COMPOSE_HEADERS, "content-type": "application/json" },
    body:
      '{"Name":"capproj_backend","Driver":"","Scope":"","IPAM":null,"Internal":false,"Attachab' +
      'le":false,"Ingress":false,"ConfigOnly":false,"ConfigFrom":null,"Options":null,"Labels":{' +
      '"com.docker.compose.config-hash":"c19ae3e769cbbefacea3178be46e629a6630dae0e7e2e2cde02f1d' +
      '64732e353c","com.docker.compose.network":"backend","com.docker.compose.project":"capproj"' +
      ',"com.docker.compose.version":"5.6.1"}}',
  },
] as const;

/**
 * `docker compose down`'s network requests, in order: the network's
 * label-filtered list, then its inspect and remove by the full id the list
 * named, here `id`.
 */
export function composeDownNetworkRequests(id: string) {
  return [
    {
      method: "GET",
      path: "/v1.56/networks?filters=%7B%22label%22%3A%7B%22com.docker.compose.network%3Dbackend%22%3Atrue%2C%22com.docker.compose.project%3Dcapproj%22%3Atrue%7D%7D",
      headers: COMPOSE_HEADERS,
    },
    { method: "GET", path: `/v1.56/networks/${id}`, headers: COMPOSE_HEADERS },
    { method: "DELETE", path: `/v1.56/networks/${id}`, headers: COMPOSE_HEADERS },
  ] as const;
}

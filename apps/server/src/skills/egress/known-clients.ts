/**
 * The Python modules and calls a skill would lose, or have to change, with
 * the egress proxy as its one way out (design/skills.md → Egress proxy →
 * Checking the live skills). One row each: a new one is a line here.
 */

/** Why the proxy does not carry a client's traffic. */
export type ClientProblem =
  /** It speaks something other than HTTP/1.1, which has no route. */
  | "not_http1"
  /** It connects directly, whatever `HTTPS_PROXY` says. */
  | "ignores_proxy"
  /** It trusts its own CA list, which does not hold the proxy's. */
  | "own_ca_list";

interface KnownClientBase {
  /** A dotted name as imports resolve it: a module, or a callable in one. */
  target: string;
  problem: ClientProblem;
  reason: string;
}

/** Matches an import of the module, of a submodule or of a name in either. */
interface ImportedClient extends KnownClientBase {
  on: "import";
}

/** Matches a call of the target whose keyword arguments leave the problem in place. */
interface CalledClient extends KnownClientBase {
  on: "call";
  when: CallCondition;
}

export type CallCondition =
  | { kind: "always" }
  /** The keyword is there, and not a literal `None`. */
  | { kind: "keyword_given"; name: string }
  /** The keyword is a literal `False`. */
  | { kind: "keyword_false"; name: string }
  /** The keyword is absent, or anything but a literal `True`. */
  | { kind: "keyword_not_true"; name: string };

export type KnownClient = ImportedClient | CalledClient;

function notHttp(protocol: string, targets: readonly string[]): ImportedClient[] {
  return targets.map((target) => ({
    on: "import",
    target,
    problem: "not_http1",
    reason: `${protocol}, not HTTP/1.1`,
  }));
}

const HTTPX_CLIENTS = ["httpx.Client", "httpx.AsyncClient"];
const HTTPX_CALLS = "get options head post put patch delete request stream"
  .split(" ")
  .map((name) => `httpx.${name}`);

/** `SSL_CERT_FILE` does not reach it: httplib2 reads its own variable, else certifi's or its own list. */
const HTTPLIB2_NEEDS =
  "needs PySocks to use a proxy at all, and trusts its own CA list (HTTPLIB2_CA_CERTS)";

export const KNOWN_CLIENTS: readonly KnownClient[] = [
  ...notHttp("a database protocol", [
    "psycopg",
    "psycopg2",
    "asyncpg",
    "pg8000",
    "pymysql",
    "MySQLdb",
    "mysql",
    "aiomysql",
    "pymongo",
    "motor",
    "redis",
    "valkey",
    "cassandra",
    "neo4j",
    "pyodbc",
    "oracledb",
    "pymssql",
    "clickhouse_driver",
  ]),
  ...notHttp("a database protocol, but for a local SQLite file", ["sqlalchemy"]),
  ...notHttp("a mail protocol", ["smtplib", "imaplib", "poplib", "aiosmtplib", "aioimaplib"]),
  ...notHttp("SSH", ["paramiko", "asyncssh", "fabric", "pysftp"]),
  ...notHttp("FTP", ["ftplib"]),
  ...notHttp("a raw socket or a name lookup", ["socket"]),
  ...notHttp("DNS", ["dns"]),
  ...notHttp("LDAP", ["ldap3"]),
  ...notHttp("WebSocket", ["websockets", "websocket", "discord", "slack_sdk.socket_mode"]),
  ...notHttp("gRPC", [
    "grpc",
    "grpclib",
    "google.cloud.firestore",
    "google.cloud.pubsub",
    "google.cloud.pubsub_v1",
  ]),
  ...notHttp("a message broker's protocol", [
    "pika",
    "aio_pika",
    "kafka",
    "aiokafka",
    "confluent_kafka",
    "paho",
    "nats",
    "zmq",
  ]),
  {
    on: "call",
    target: "asyncio.open_connection",
    when: { kind: "always" },
    problem: "not_http1",
    reason: "a raw socket, not HTTP/1.1",
  },
  {
    on: "import",
    target: "http.client",
    problem: "ignores_proxy",
    reason: "does not read the proxy variables; only a set_tunnel call sends it through a proxy",
  },
  {
    on: "import",
    target: "httplib2",
    problem: "ignores_proxy",
    reason: HTTPLIB2_NEEDS,
  },
  {
    on: "import",
    target: "googleapiclient",
    problem: "ignores_proxy",
    reason: `sends its requests through httplib2, which ${HTTPLIB2_NEEDS}`,
  },
  {
    on: "call",
    target: "aiohttp.ClientSession",
    when: { kind: "keyword_not_true", name: "trust_env" },
    problem: "ignores_proxy",
    reason: "reads the proxy variables only with trust_env=True",
  },
  {
    on: "call",
    target: "aiohttp.request",
    when: { kind: "always" },
    problem: "ignores_proxy",
    reason: "takes no trust_env; use a ClientSession with trust_env=True",
  },
  ...[...HTTPX_CLIENTS, ...HTTPX_CALLS].map(
    (target): CalledClient => ({
      on: "call",
      target,
      when: { kind: "keyword_false", name: "trust_env" },
      problem: "ignores_proxy",
      reason: "trust_env=False turns the proxy variables off",
    }),
  ),
  ...HTTPX_CLIENTS.map(
    (target): CalledClient => ({
      on: "call",
      target,
      when: { kind: "keyword_given", name: "transport" },
      problem: "ignores_proxy",
      reason: "its own transport= replaces the one that reads the proxy variables",
    }),
  ),
  ...[
    "urllib3.PoolManager",
    "urllib3.request",
    "urllib3.HTTPConnectionPool",
    "urllib3.HTTPSConnectionPool",
  ].map(
    (target): CalledClient => ({
      on: "call",
      target,
      when: { kind: "always" },
      problem: "ignores_proxy",
      reason: "connects directly; a urllib3.ProxyManager uses the proxy",
    }),
  ),
  {
    on: "import",
    target: "stripe",
    problem: "own_ca_list",
    reason: "needs stripe.ca_bundle_path set to a bundle that holds the proxy's CA",
  },
  {
    on: "import",
    target: "certifi",
    problem: "own_ca_list",
    reason: "its bundle does not hold the proxy's CA",
  },
];

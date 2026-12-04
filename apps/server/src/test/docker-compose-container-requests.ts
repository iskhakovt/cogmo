/**
 * Container requests exactly as compose 5.6.1 sends them, for `docker
 * compose up` and `down -v` on a project `capproj` whose one service `app`
 * joins the network `backend` and mounts the volume `data`. Recorded by
 * pointing `DOCKER_HOST` at a Unix-socket server that logged each request,
 * with the project's directory in its labels replaced by `/work/capproj`;
 * the project's network and volume requests are in
 * `docker-network-requests.ts` and `docker-volume-requests.ts`.
 *
 * The create names the network by name in `NetworkMode` and as its
 * `EndpointsConfig` key, with the service's aliases, and mounts the volume
 * through `Binds` as `capproj_data:/data:rw`. The later requests name the
 * container by the full id the daemon answered, here
 * `COMPOSE_CONTAINER_ID`.
 */

const COMPOSE_HEADERS = { "user-agent": "compose/5.6.1" } as const;

/** The container's id in the recording. */
export const COMPOSE_CONTAINER_ID =
  "acbeeddea9c8f1c477598720a0a607c23f14fd4bbce79c351832ce67c8e36510";

/** The project network's id in the recording. */
export const COMPOSE_NETWORK_ID =
  "981f109ce4d0216fba4a4c7f9491fdcacb520cfe18e65f6579993448ad925112";

/** `docker compose up`'s container create. */
export const COMPOSE_CONTAINER_CREATE_REQUEST = {
  method: "POST",
  path: "/v1.56/containers/create?name=capproj-app-1",
  headers: { ...COMPOSE_HEADERS, "content-type": "application/json" },
  body:
    '{"Hostname":"","Domainname":"","User":"","AttachStdin":false,"AttachStdout":true,"Attach' +
    'Stderr":true,"Tty":false,"OpenStdin":false,"StdinOnce":false,"Env":null,"Cmd":["true"],"' +
    'Image":"busybox:latest","Volumes":null,"WorkingDir":"","Entrypoint":null,"Labels":{"com.' +
    'docker.compose.config-hash":"36418b7e5b43518bd252c28f5e4bfdd5a92e3a05aae6d64582989b8741d' +
    '2d8d3","com.docker.compose.container-number":"1","com.docker.compose.depends_on":"","com' +
    '.docker.compose.image":"sha256:f97baa533a26513c453a362be331a43eb60214302f449c16571b23cea' +
    '141dce4","com.docker.compose.oneoff":"False","com.docker.compose.project":"capproj","com' +
    '.docker.compose.project.config_files":"/work/capproj/compose.yaml","com.docker.compose.pr' +
    'oject.working_dir":"/work/capproj","com.docker.compose.service":"app","com.docker.compos' +
    'e.version":"5.6.1"},"Host' +
    'Config":{"Binds":["capproj_data:/data:rw"],"ContainerIDFile":"","LogConfig":{"Type":"","' +
    'Config":null},"NetworkMode":"capproj_backend","PortBindings":{},"RestartPolicy":{"Name":' +
    '"","MaximumRetryCount":0},"AutoRemove":false,"VolumeDriver":"","VolumesFrom":null,"Conso' +
    'leSize":[0,0],"CapAdd":null,"CapDrop":null,"CgroupnsMode":"","Dns":null,"DnsOptions":nul' +
    'l,"DnsSearch":null,"ExtraHosts":[],"GroupAdd":null,"IpcMode":"","Cgroup":"","Links":null' +
    ',"OomScoreAdj":0,"PidMode":"","Privileged":false,"PublishAllPorts":false,"ReadonlyRootfs' +
    '":false,"SecurityOpt":null,"UTSMode":"","UsernsMode":"","ShmSize":0,"Isolation":"","CpuS' +
    'hares":0,"Memory":0,"NanoCpus":0,"CgroupParent":"","BlkioWeight":0,"BlkioWeightDevice":n' +
    'ull,"BlkioDeviceReadBps":null,"BlkioDeviceWriteBps":null,"BlkioDeviceReadIOps":null,"Blk' +
    'ioDeviceWriteIOps":null,"CpuPeriod":0,"CpuQuota":0,"CpuRealtimePeriod":0,"CpuRealtimeRun' +
    'time":0,"CpusetCpus":"","CpusetMems":"","Devices":null,"DeviceCgroupRules":null,"DeviceR' +
    'equests":null,"MemoryReservation":0,"MemorySwap":0,"MemorySwappiness":null,"OomKillDisab' +
    'le":false,"PidsLimit":null,"Ulimits":null,"CpuCount":0,"CpuPercent":0,"IOMaximumIOps":0,' +
    '"IOMaximumBandwidth":0,"MaskedPaths":null,"ReadonlyPaths":null},"NetworkingConfig":{"End' +
    'pointsConfig":{"capproj_backend":{"IPAMConfig":null,"Links":null,"Aliases":["capproj-app' +
    '-1","app"],"DriverOpts":null,"GwPriority":0,"NetworkID":"","EndpointID":"","Gateway":"",' +
    '"IPAddress":"","MacAddress":"","IPPrefixLen":0,"IPv6Gateway":"","GlobalIPv6Address":"","' +
    'GlobalIPv6PrefixLen":0,"DNSNames":null}}}}',
} as const;

/** `docker compose up`'s inspect of the container it created. */
export const COMPOSE_CONTAINER_INSPECT_REQUEST = {
  method: "GET",
  path: `/v1.56/containers/${COMPOSE_CONTAINER_ID}/json`,
  headers: COMPOSE_HEADERS,
} as const;

/** `docker compose down -v`'s container requests, in order: the list, the stop and the forced remove. */
export const COMPOSE_DOWN_CONTAINER_REQUESTS = [
  {
    method: "GET",
    path: "/v1.56/containers/json?all=1&filters=%7B%22label%22%3A%7B%22com.docker.compose.config-hash%22%3Atrue%2C%22com.docker.compose.oneoff%3DFalse%22%3Atrue%2C%22com.docker.compose.project%3Dcapproj%22%3Atrue%7D%7D",
    headers: COMPOSE_HEADERS,
  },
  {
    method: "POST",
    path: `/v1.56/containers/${COMPOSE_CONTAINER_ID}/stop`,
    headers: COMPOSE_HEADERS,
  },
  {
    method: "DELETE",
    path: `/v1.56/containers/${COMPOSE_CONTAINER_ID}?force=1&v=1`,
    headers: COMPOSE_HEADERS,
  },
] as const;

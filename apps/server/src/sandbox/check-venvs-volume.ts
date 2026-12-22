import { logger } from "../logger.js";
import type { DockerFacade } from "./docker-facade.js";
import { SKILLS_VENVS_VOLUME_LABEL } from "./labels.js";
import { boundedDaemonCall } from "./reap-sandbox-object.js";

const log = logger.child({ component: "sandbox" });

/**
 * Warn when the skills venv volume exists without
 * {@link SKILLS_VENVS_VOLUME_LABEL}: Cogmo did not create it for read-only
 * mounts, so a venv on it may hold what a skill wrote there. The volume is
 * used all the same. A missing one is created, labelled, by the first session
 * that mounts it.
 */
export async function warnUnlabelledVenvsVolume(
  docker: Pick<DockerFacade, "getVolume">,
  volume: string,
): Promise<void> {
  const inspected = await boundedDaemonCall((abortSignal) =>
    docker.getVolume(volume).inspect({ abortSignal }),
  );
  inspected.match(
    ({ Labels }) => {
      if (Labels?.[SKILLS_VENVS_VOLUME_LABEL.name] === SKILLS_VENVS_VOLUME_LABEL.value) return;
      log.warn(
        { volume },
        "COGMO_SKILLS_DEPS_VOLUME names a volume Cogmo did not create for read-only mounts: a dependency environment on it may hold what a skill wrote there. Unset it, or name a volume that does not exist yet",
      );
    },
    ({ statusCode, error }) => {
      if (statusCode === 404) return;
      log.warn(
        { volume, statusCode, err: error },
        "could not read the skills venv volume's labels",
      );
    },
  );
}

import { ArtifactEndpoints } from "./artifact.js"
import { AttentionEndpoints } from "./attention.js"
import { AutoUpdateEndpoints } from "./auto-update.js"
import { BlobEndpoints } from "./blob.js"
import { BrowserTunnelEndpoint } from "./experimental/browser-tunnel.js"
import { AutomationEndpoints } from "./automation.js"
import { EnvSecretEndpoints } from "./env-secret.js"
import { JobEndpoints } from "./job.js"
import { MachineEndpoints } from "./machine.js"
import { SpaceEndpoints } from "./space.js"
import { MediaGetEndpoint } from "./media.js"
import { PacerEndpoints } from "./pacer.js"
import { PacerNoticeEndpoints } from "./pacer-notices.js"
import { PendingEndpoints } from "./pending.js"
import { PersistentPtyGroup } from "./persistent-pty.js"
import { ServiceEndpoints } from "./service.js"
import { PushEndpoints } from "./push.js"

/** `server.experimental`: routes under /api/experimental, without compatibility guarantees. */
export const ExperimentalGroup = PersistentPtyGroup.add(
  MediaGetEndpoint,
  ...BlobEndpoints,
  BrowserTunnelEndpoint,
  ...AutomationEndpoints,
  ...ArtifactEndpoints,
  ...EnvSecretEndpoints,
  ...JobEndpoints,
  ...ServiceEndpoints,
  ...AttentionEndpoints,
  ...PacerEndpoints,
  ...PacerNoticeEndpoints,
  ...PendingEndpoints,
  ...AutoUpdateEndpoints,
  ...MachineEndpoints,
  ...PushEndpoints,
  ...SpaceEndpoints,
)

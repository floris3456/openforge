import { createComputed, onCleanup } from "solid-js"
import { agentColour } from "../theme/agent"
import { projectName } from "../util/project"
import { useData } from "./data"
import { useLocation } from "./location"
import { usePacer } from "./pacer"
import { useRoute } from "./route"
import { useThemes, type ThemeSubject } from "./theme"

/**
 * openforge (spec project-themes): tells the theme what the screen shows, in the same update as the route, so the first
 * frame of a switched tab already has its project's theme. In a chat the chat itself, a subagent's too, with its root
 * chat and its project; on the home screen the project of the folder a new chat starts in. While that isn't known yet,
 * or on a plugin's screen, the theme stays.
 */
export function ThemeSubjectSync() {
  const themes = useThemes()
  const route = useRoute()
  const data = useData()
  const location = useLocation()
  const project = (id: string, directory: string) => ({
    id,
    name: projectName(data.project.get(id), directory) ?? id,
  })

  createComputed(() => {
    const subject = current()
    if (subject) themes.show(subject)
  })
  return null

  function current(): ThemeSubject | undefined {
    const shown = route.data
    if (shown.type === "session") {
      const root = data.session.root(shown.sessionID)
      const session = data.session.get(root) ?? data.session.get(shown.sessionID)
      if (!session) return
      return { chat: shown.sessionID, root, project: project(session.projectID, session.location.directory) }
    }
    if (shown.type !== "home") return
    const info = location.current
    if (!info) return
    return { project: project(info.project.id, info.project.canonical) }
  }
}

/**
 * openforge (the workspace's spec docs/specs/agent-badges.md, sections 2.3 and 3.3): the agent theme takes a chat's
 * colour from its agent's badge, the source of its title's colour too: its scheme's hue, and its shade, which tells a
 * subagent's chat from its parent's. Mounted inside the pacer's context, which the theme sits outside of.
 */
export function ThemeHueSync() {
  const themes = useThemes()
  const pacer = usePacer()
  themes.colours((chat) => {
    const badge = pacer?.badge(chat)
    return badge ? agentColour(badge) : undefined
  })
  onCleanup(() => themes.colours(undefined))
  return null
}

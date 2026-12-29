import { Button } from "@opencode/ui/button"
import { DockPrompt } from "./dock-prompt"

export default {
  title: "OpenCode/Requests/Prompt frame",
  id: "components-dock-prompt",
  component: DockPrompt,
  parameters: {
    docs: {
      description: {
        component:
          "The shared production frame for forms and permission requests. Complete interactive examples live under Session/Complete workspace.",
      },
    },
  },
}

export const Form = {
  args: { title: "release is requesting input", message: "Publish v2.4.0 to the selected channel?" },
  render: (args: { title: string; message: string }) => (
    <DockPrompt
      kind="form"
      header={
        <>
          <div data-slot="form-header-top">
            <div data-slot="form-header-title">{args.title}</div>
          </div>
          <div data-slot="form-details">
            <div data-slot="form-text">{args.message}</div>
          </div>
        </>
      }
      footer={
        <>
          <Button size="large" variant="ghost">
            Dismiss
          </Button>
          <Button size="large" variant="submit">
            Submit
          </Button>
        </>
      }
    >
      <div />
    </DockPrompt>
  ),
}

export const Permission = {
  args: { command: "npm publish --tag canary" },
  render: (args: { command: string }) => (
    <DockPrompt
      kind="permission"
      header={<div class="text-13-medium text-text-strong">Permission required</div>}
      footer={
        <>
          <Button size="normal" variant="ghost">
            Deny
          </Button>
          <Button size="normal" variant="contrast">
            Allow once
          </Button>
        </>
      }
    >
      <code class="text-12-regular text-text-base">{args.command}</code>
    </DockPrompt>
  ),
}

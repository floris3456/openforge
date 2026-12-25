import { onCleanup } from "solid-js"
import { formatConfigToast, useConfig } from "../config"
import { useToast } from "../ui/toast"

export function ConfigProblemToast() {
  const config = useConfig()
  const toast = useToast()

  onCleanup(
    config.onProblem((problems) => {
      const notice = formatConfigToast(problems)
      if (!notice) return
      toast.show(notice)
    }),
  )

  return null
}

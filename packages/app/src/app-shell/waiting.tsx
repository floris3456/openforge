import { Loader } from "@opencode/ui/loader"
import { useLanguage } from "@/runtime/i18n/language"

/** While a chat or its messages are on their way; it shows itself only once that takes a moment. */
export function AppChatWaiting() {
  const language = useLanguage()

  return (
    <div data-slot="app-chat-waiting" role="status" aria-label={language.t("common.loading")}>
      <Loader width={24} height={24} />
    </div>
  )
}

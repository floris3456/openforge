import { RGBA } from "@opentui/core"
import { Show } from "solid-js"
import { useTheme } from "../context/theme"
import { Spinner } from "./spinner"

/** `failure` is why no service could be found or started; it takes the place of the usual words. */
export function Reconnecting(props: { managed?: boolean; failure?: string }) {
  const theme = useTheme()
  const failure = () =>
    props.failure
      ?.split("\n")
      .filter((line) => !/^\s+at /.test(line))
      .join("\n")

  return (
    <box
      position="absolute"
      zIndex={10_000}
      top={0}
      right={0}
      bottom={0}
      left={0}
      backgroundColor={RGBA.fromInts(0, 0, 0, 150)}
      alignItems="center"
      justifyContent="center"
    >
      <box
        width={failure() ? 100 : 48}
        maxWidth={failure() ? "100%" : "90%"}
        maxHeight="100%"
        flexDirection="column"
        backgroundColor={theme.background.raised.base}
        paddingTop={1}
        paddingBottom={1}
        paddingLeft={2}
        paddingRight={2}
        gap={1}
      >
        <Show
          when={failure()}
          fallback={
            <>
              <Spinner color={theme.text.base}>{props.managed ? "Restarting service…" : "Connection lost…"}</Spinner>
              <text fg={theme.text.muted}>
                {props.managed
                  ? "Your session will resume automatically."
                  : "Reconnecting to the server automatically."}
              </text>
            </>
          }
        >
          <box flexShrink={0}>
            <Spinner color={theme.text.muted}>No service runs. This screen comes back by itself once one does.</Spinner>
          </box>
          <text fg={theme.text.base} wrapMode="word">
            {failure()}
          </text>
        </Show>
      </box>
    </box>
  )
}

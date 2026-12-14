import { Option } from "effect"

// `openforge cpp dataset` (workspace spec docs/specs/cpp-cli.md, the Jobs family): the filters `show` and `export` share,
// as CLIProxyPacer's fields.
export function filters(input: {
  readonly part: Option.Option<string>
  readonly label: Option.Option<string>
  readonly tag: Option.Option<string>
  readonly version: Option.Option<number>
}) {
  return {
    part: Option.getOrUndefined(input.part),
    label: Option.getOrUndefined(input.label),
    tag: Option.getOrUndefined(input.tag),
    version: Option.getOrUndefined(input.version),
  }
}

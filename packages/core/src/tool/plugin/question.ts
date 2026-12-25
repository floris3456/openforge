export * as QuestionTool from "./question.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { CodeModeTool } from "../../codemode/tool.js"
import { Config } from "../../config.js"
import { Form } from "../../form.js"
import { MemoryQuestionCheck } from "../../memory/question-check.js"
import { PacerModels } from "../../pacer/models.js"
import { Permission } from "../../permission.js"
import { SessionOpenQuestions } from "../../session/open-questions.js"
import { Question } from "@opencode/schema/question"
import type { Tool } from "@opencode/schema/tool"
import type { Document } from "@opencode/schema/config"

export const name = "question"

export const description = `Use this tool when you need to ask the user questions during execution. This allows you to:
1. Gather user preferences or requirements
2. Clarify ambiguous instructions
3. Get decisions on implementation choices as you work
4. Offer choices to the user about what direction to take.

Usage notes:
- A "Type your own answer" option is added automatically; don't include a separate option for free form answers
- Set \`multiple: true\` to allow selecting more than one option
- If you recommend a specific option, make that the first option in the list and add "(Recommended)" at the end of the label`

export const Input = Schema.Struct({
  questions: Schema.Array(Question.Prompt).check(Schema.isNonEmpty()).annotate({ description: "Questions to ask" }),
})

export const Output = Schema.Struct({
  answers: Schema.Array(Question.Answer),
})
export type Output = typeof Output.Type

export class CancelledError extends Schema.TaggedError<CancelledError>()("QuestionTool.CancelledError", {}) {
  override get message() {
    return "The user dismissed this question"
  }
}

export const toModelContent = (questions: ReadonlyArray<Question.Prompt>, answers: ReadonlyArray<Question.Answer>) => {
  const formatted = questions
    .map(
      (question, index) =>
        `"${question.question}"="${answers[index]?.length ? answers[index].join(", ") : "Unanswered"}"`,
    )
    .join(", ")
  return `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`
}

export const Plugin = {
  id: "opencode.tool.question",
  effect: Effect.fn("QuestionTool.Plugin")(function* (ctx: Context) {
    const forms = yield* Form.Service
    const permission = yield* Permission.Service
    const config = yield* Config.Service
    const open = yield* SessionOpenQuestions.Service
    const catalogs = yield* PacerModels.Service
    const checks = yield* MemoryQuestionCheck.Service

    // openforge: with `question.wait: background` (the default), the question stops holding the chat when one of its
    // subagents or background commands ends; it stays open, and its answer reaches the chat as a message. A new
    // question withdraws the chat's open one (the workspace's spec docs/specs/questions-dont-block.md). While
    // CLIProxyPacer says that chats keep going (docs/specs/keep-going.md), it never holds the chat, and an open one
    // stays beside a new one: the person finds every question a chat asked while they were away.
    const ask = (
      context: Tool.Context,
      parent: string | undefined,
      fields: Form.Fields,
    ): Effect.Effect<
      Form.TerminalState | Form.Open<ReadonlyArray<string>>,
      Form.AlreadyExistsError | Form.InvalidFormError
    > =>
      Effect.gen(function* () {
        const request: Form.CreateInput = {
          sessionID: context.sessionID,
          title: "Questions",
          metadata: { kind: "question", tool: { messageID: context.messageID, id: parent ?? context.id } },
          fields,
        }
        // The document that sets it last wins, as for the other settings.
        const wait = (yield* config.entries()).findLast(
          (entry): entry is Document => entry.type === "document" && entry.info.question?.wait !== undefined,
        )?.info.question?.wait
        if (wait !== "always" && (yield* catalogs.get())?.pacer?.memory?.keepGoing === true)
          return yield* forms.askUntil(request, Effect.succeed([]), (state) => open.follow(forms, state))
        yield* open.withdraw(context.sessionID)
        if (wait === "always") return yield* forms.ask(request)
        return yield* forms.askUntil(request, open.arrived(context.sessionID), (state) => open.follow(forms, state))
      })

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            permission
              .assert({
                action: "question",
                resources: ["*"],
                ...Permission.invocation(context),
              })
              .pipe(
                Effect.mapError((error) => new ToolFailure({ message: "Permission denied: question", error })),
                Effect.andThen(CodeModeTool.Parent),
                Effect.andThen((parent) =>
                  Effect.gen(function* () {
                    // openforge: before `ask`, which withdraws the chat's open question: that one stays when this one
                    // is given back.
                    const text = yield* checks.check(context.sessionID, input.questions)
                    // A script reads only a call's output, so there it comes as the call's error.
                    if (text !== undefined && parent !== undefined) return yield* new ToolFailure({ message: text })
                    if (text !== undefined) return { status: "returned" as const, text }
                    return yield* ask(context, parent, [
                      toField(input.questions[0], 0),
                      ...input.questions.slice(1).map((question, index) => toField(question, index + 1)),
                    ]).pipe(Effect.orDie)
                  }),
                ),
                Effect.flatMap((state): Effect.Effect<Tool.Result<typeof Output>, ToolFailure> => {
                  if (state.status === "returned")
                    return Effect.succeed({
                      output: { answers: [] },
                      content: state.text,
                      metadata: { returned: true },
                    })
                  if (state.status === "open")
                    return Effect.succeed({
                      output: { answers: [] },
                      content: SessionOpenQuestions.waiting(state.value),
                      metadata: { open: true },
                    })
                  // Deliberate defect tunnel (see Permission.assert): a dismissal must dodge
                  // leaf `mapError` blankets so it never becomes model-facing tool output; it
                  // resurfaces as a typed failure at SessionModelRequest.executeTool.
                  // A dismissal with a message (e.g. from a non-interactive client) is ordinary
                  // model-facing feedback: the model continues instead of the step ending.
                  if (state.status === "cancelled" && state.message !== undefined)
                    return Effect.fail(new ToolFailure({ message: state.message }))
                  if (state.status === "cancelled") return Effect.die(new CancelledError())
                  const output = {
                    answers: input.questions.map((_, index): Question.Answer => {
                      const value = state.answer[`q${index}`]
                      if (value === undefined) return []
                      if (Array.isArray(value)) return Array.from(value)
                      return [String(value)]
                    }),
                  }
                  return Effect.succeed({
                    output,
                    content: toModelContent(input.questions, output.answers),
                    metadata: { answers: output.answers },
                  })
                }),
              ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}

function toField(question: Question.Prompt, index: number): Form.Field {
  return {
    key: `q${index}`,
    title: question.header,
    description: question.question,
    type: question.multiple === true ? "multiselect" : "string",
    options: question.options.map((option) => ({
      value: option.label,
      label: option.label,
      description: option.description,
    })),
    custom: true,
  }
}

export * as SessionContext from "./context.js"

import type { Message } from "@opencode/ai/effect"
import { App } from "../app.js"
import { Model } from "../model.js"
import { Permission } from "../permission.js"
import { Context, Effect, Layer, Option } from "effect"
import { Agent } from "../agent.js"
import { Config } from "../config.js"
import { ConfigAgentSources } from "../config/agent-sources.js"
import { ConfigGlobal } from "../config/global.js"
import { SessionContinuity } from "../continuity.js"
import { ImageBank } from "../image/bank.js"
import type { ImageFit } from "../image/fit.js"
import type { CodeModeCatalog } from "../codemode/catalog.js"
import type { SessionRequestKind } from "@opencode/plugin/effect/session"
import { CodeModeAgents } from "../codemode/agents.js"
import { CodeModeApi } from "../codemode/api.js"
import { CodeModeInstructions } from "../codemode/instructions.js"
import { CodeModePins } from "../codemode/pins.js"
import { CodeModeRepl } from "../codemode/repl.js"
import { CodeModeTool } from "../codemode/tool.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { FileMutation } from "../file-mutation.js"
import { FileWrite } from "../file-write.js"
import { Flag } from "../flag.js"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Instructions } from "../instructions/index.js"
import { AgentInstructions } from "../instructions/agent.js"
import { InstructionBuiltIns } from "../instructions/builtins.js"
import { Location } from "../location.js"
import { MachineInstructions } from "../machine/instructions.js"
import { Environments } from "../environments.js"
import { McpInstructions } from "../mcp/instructions.js"
import { McpTool } from "../tool/mcp.js"
import { PacerCompactAt } from "../pacer/compact-at.js"
import { PacerEndpoint } from "../pacer/endpoint.js"
import { PacerLeads } from "../pacer/leads.js"
import { PacerInstructions } from "../pacer/instructions.js"
import { PacerOffer } from "../pacer/offer.js"
import { PacerPins } from "../pacer/pins.js"
import { PacerProject } from "../pacer/project.js"
import { PacerTools } from "../pacer/tools.js"
import { ReferenceInstructions } from "../reference/instructions.js"
import { SkillInstructions } from "../skill/instructions.js"
import { Tool } from "../tool.js"
import { ImageTool } from "../tool/plugin/image.js"
import { modelTools } from "../tool/model-policy.js"
import { WebSearch } from "../websearch.js"
import { SessionPlace } from "./place.js"
import { SessionPlaceInstructions } from "./place-instructions.js"

import { AgentNotFoundError } from "./error.js"
import { SessionHistory } from "./history.js"
import { PersonReplies } from "./execution/person-replies.js"
import { InstructionEntry } from "./instruction-entry.js"
import { InstructionState } from "./instruction-state.js"
import { SessionMessage } from "./message.js"
import { SessionModelRequest } from "./model-request.js"
import { PersonHeaders } from "./person-headers.js"
import { SessionPromptStart } from "./prompt-start.js"
import { SessionRunnerModel } from "./runner/model.js"
import { SessionSchema } from "./schema.js"
import { SessionStore } from "./store.js"
import { LeftQuestions } from "./left-questions.js"
import { SubagentHeaders } from "./subagent-headers.js"
import { ThinkingSignature } from "./thinking-signature.js"
import { SubagentDepth } from "./subagent-depth.js"

export interface Selection {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  readonly instructions: Instructions.List
  readonly tools: Tool.Snapshot
  /** openforge: the Code Mode pins the agent's file or the config sets, as CPP's list reads tell them. */
  readonly pins?: PacerPins.Pins
  readonly replModeKey?: string
}

export interface Loaded {
  readonly session: SessionSchema.Info
  readonly agent: Agent.Selection & { readonly info: Agent.Info }
  readonly model: SessionRunnerModel.Resolved
  readonly initial: ReadonlyArray<Instructions.Rendered>
  readonly messages: ReadonlyArray<SessionMessage.Info>
  readonly tools: Tool.Snapshot
  /** openforge: the selection's {@link Selection.pins}. */
  readonly pins?: PacerPins.Pins
  /** openforge: the model's entry when the chat gets optimized images (`ImageBank.applies`). */
  readonly images?: ImageFit.Model
  /** openforge: the chat's requests carry the reasoning of other models of the maker (`SessionPromptStart.Point`). */
  readonly shares?: boolean
}

/**
 * Resolves model-request state in two phases: `select` fixes the Session,
 * agent, instruction sources, and tool snapshot; `load` adds the model and
 * active history for that selection. Auxiliary operations resolve only the
 * capabilities they need; request preparation stays separate from selection.
 */
export interface Interface {
  /** Selects the Session, agent, instructions, and tools used by subsequent work. */
  readonly select: (sessionID: SessionSchema.ID) => Effect.Effect<Selection, AgentNotFoundError>
  /** Replay a primary checkpoint without tool or instruction preflight. A skipped native checkpoint returns undefined. */
  readonly replay: (
    sessionID: SessionSchema.ID,
    checkpoint: SessionMessage.ID,
  ) => Effect.Effect<ReadonlyArray<Message> | undefined, AgentNotFoundError | SessionRunnerModel.Error>
  /** Resolves the model and active history for that selection. */
  readonly load: (selection: Selection) => Effect.Effect<Loaded, SessionRunnerModel.Error>
  /**
   * openforge: whether the selection's step is at a cold point, where its start is recorded anew
   * (`SessionPromptStart.Point`), so that its instructions take their current values (`InstructionState.rebase`).
   * Decided as it was selected, which read the chat's tool list again there (`PacerTools.cold`).
   */
  readonly cold: (selection: Selection) => Effect.Effect<boolean>
  readonly resolveModel: (
    session: SessionSchema.Info,
    request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
  ) => Effect.Effect<SessionRunnerModel.Resolved, SessionRunnerModel.Error>
  /** openforge: the model's entry when a chat on `model` gets optimized images (`ImageBank.applies`). */
  readonly images: (model: SessionRunnerModel.Resolved) => Effect.Effect<ImageFit.Model | undefined>
  /** Selects auxiliary title capabilities without instruction or tool preflight. */
  readonly selectTitle: (session: SessionSchema.Info) => Effect.Effect<
    | {
        readonly agent: Agent.Info
        readonly primary: SessionRunnerModel.Resolved | undefined
        readonly selected: SessionRunnerModel.Resolved
      }
    | undefined
  >
  readonly request: SessionModelRequest.Interface
}

/** Location-scoped model-context loader for durable Session Steps. */
export class Service extends Context.Service<Service, Interface>()("@opencode/SessionContext") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    const builtins = yield* InstructionBuiltIns.Service
    const model = yield* Model.Service
    const db = (yield* Database.Service).db
    const discovery = yield* InstructionDiscovery.Service
    const entries = yield* InstructionEntry.Service
    const flags = yield* Flag.Service
    const config = yield* Config.Service
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    const sessionCwd = yield* SessionPlace.make
    const cwdInstructions = yield* SessionPlaceInstructions.Service
    const machineInstructions = yield* MachineInstructions.Service
    const mcpInstructions = yield* McpInstructions.Service
    const mcpTools = yield* McpTool.Service
    const models = yield* SessionRunnerModel.Service
    const request = yield* SessionModelRequest.Service
    const referenceInstructions = yield* ReferenceInstructions.Service
    const skillInstructions = yield* SkillInstructions.Service
    const store = yield* SessionStore.Service
    const registry = yield* Tool.Service
    const agentSources = yield* ConfigAgentSources.Service
    const pacerTools = yield* PacerTools.Service
    const leads = yield* Effect.serviceOption(PacerLeads.Service)
    const pacerProject = yield* PacerProject.Service
    const starts = yield* Effect.serviceOption(SessionPromptStart.Service)
    const repliesToPerson = yield* PersonReplies.enabled
    const continuity = yield* SessionContinuity.Service
    const images = (model: SessionRunnerModel.Resolved) => ImageBank.applies(Option.some(config), model)
    const services = yield* CodeModeTool.services
    const api = yield* CodeModeApi.Service
    const agentRunner = yield* CodeModeAgents.Service
    const websearch = yield* WebSearch.Service
    const signatures = yield* ThinkingSignature.Service

    const resolveModel = (
      session: SessionSchema.Info,
      request: { readonly kind: SessionRequestKind; readonly agent: Agent.ID },
    ) => models.resolve(session, model.available, request).pipe(Effect.map(signatures.apply))

    // CLIProxyPacer's provider id, which a chat's model names when its list applies.
    const PACER: string = PacerEndpoint.id

    /**
     * openforge: reads the chat's list before its instructions are built, for a chat on CLIProxyPacer that holds none
     * or is at a cold point. The list carries the text CPP writes for agents, and an agent makes its first task in its
     * first request, so the read must come first for the text to be part of that request's baseline. The request's own
     * read then finds the list held (`SessionModelRequest`); a warm chat that holds one, or one on another provider,
     * costs nothing here. The chat's model ref is taken as `SessionRunnerModel.resolve` picks it, without resolving it.
     */
    const primeList = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      agent: Agent.Info,
      permissions: Permission.Ruleset,
      cold: boolean,
      pins: PacerPins.Pins,
    ) {
      // A switch of agent, a cold point, reads the new agent's list, so its instructions are that list's; so does an
      // enter or a leave that changes the chat's project (workspace spec `docs/specs/enter-remote-folder.md`, section 5).
      const project = (yield* pacerProject.session(session)).headers
      if (!cold && pacerTools.held(session.id, agent.id, project) !== undefined) return
      // openforge: the model the chat names, as the run takes it (`SessionRunnerModel.named`: a subagent's is the one
      // its parent names), else the default.
      const ref =
        (yield* SessionRunnerModel.named({ ...session, agent: agent.id }).pipe(
          Effect.provideService(Agent.Service, agents),
          Effect.provideService(SessionStore.Service, store),
        )) ?? (yield* model.default())
      if (ref === undefined || ref.providerID !== PACER) return
      yield* pacerTools.list(
        PacerTools.listInput({
          session,
          project,
          model: String(ref.id),
          agent: agent.id,
          pins,
          codemode: PacerOffer.executesUnder(permissions),
          step: true,
          continues: yield* SessionHistory.answered(db, session.id),
        }),
      )
    })

    const selectTitle = Effect.fn("SessionContext.selectTitle")(function* (session: SessionSchema.Info) {
      const agent = yield* agents.get(Agent.ID.make("title"))
      if (!agent) return
      // Never use persistent reasoning just to generate a session title.
      const titleSession =
        session.model?.variant === "persistent"
          ? { ...session, model: Model.Ref.make({ id: session.model.id, providerID: session.model.providerID }) }
          : session
      const primary = yield* resolveModel(titleSession, { kind: "title", agent: agent.id }).pipe(
        Effect.orElseSucceed(() => undefined),
      )
      const candidate = yield* Effect.gen(function* () {
        // openforge: a configured title model missing from the catalog chooses as no configured one, never the
        // chat's model at its selected variant.
        if (agent.model) {
          const info = yield* model.get(agent.model.providerID, agent.model.id)
          if (info) return { info, variant: agent.model.variant ?? minimalVariant(info) }
        }
        if (!primary) return
        const small = yield* model.small(primary.ref.providerID)
        if (small) return { info: small, variant: minimalVariant(small) }
        // Without a lower variant, the primary model at its selected variant is already the fallback.
        const info = yield* model.get(primary.ref.providerID, primary.ref.id)
        const variant = info && lowerVariant(info, primary.ref.variant)
        return variant && { info, variant }
      })
      const preferred =
        candidate &&
        (yield* resolveModel(
          {
            ...session,
            model: Model.Ref.make({
              providerID: candidate.info.providerID,
              id: candidate.info.id,
              ...(candidate.variant ? { variant: candidate.variant } : {}),
            }),
          },
          { kind: "title", agent: agent.id },
        ).pipe(Effect.orElseSucceed(() => undefined)))
      const selected = preferred ?? primary
      if (!selected) return
      return { agent, primary, selected }
    })

    /**
     * openforge: Code Mode's catalog as the chat's step gets it. A tool CPP placed in Code Mode that the chat's list
     * leaves out (the memory tools of a chat in no project) is not in it. One CPP moved into Code Mode that the chat's
     * recorded start still holds as a direct tool stays out of it while that record holds, and comes with the next cold
     * point. `resolved` is the step's model as `select` resolved it for its cold point, which is not resolved again.
     */
    const catalogOf = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      agent: Agent.ID,
      catalog: CodeModeCatalog.Inventory,
      resolved: SessionRunnerModel.Resolved | undefined,
    ) {
      const known = yield* pacerTools.known()
      const moved = PacerOffer.codemode(known)
      if (moved.size === 0) return catalog
      const hidden = PacerOffer.unlisted(known, pacerTools.held(session.id))
      if (Option.isNone(starts) || resolved === undefined) return PacerOffer.catalog(catalog, hidden)
      const recorded = yield* starts.value.recorded(SessionPromptStart.chat(session.id, agent, resolved))
      for (const tool of recorded ?? []) if (moved.has(tool.name)) hidden.add(tool.name)
      return PacerOffer.catalog(catalog, hidden)
    })

    /** openforge: what each chat was told of its reply's headers, as last read, so not every step reads it. */
    const toldHeaders = new Map<SessionSchema.ID, string | undefined>()
    const wasTold = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, key: Instructions.Key, text: string) {
      if (toldHeaders.has(sessionID)) return toldHeaders.get(sessionID)
      const told = yield* InstructionState.told(db, sessionID, key)
      const value = told === "removed" ? text : typeof told === "string" ? told : undefined
      toldHeaders.set(sessionID, value)
      return value
    })
    const startHolds = (session: SessionSchema.Info, agent: Agent.ID, resolved?: SessionRunnerModel.Resolved) =>
      Option.isSome(starts) && resolved !== undefined
        ? Effect.map(
            starts.value.recorded(SessionPromptStart.chat(session.id, agent, resolved)),
            (recorded) => recorded !== undefined,
          )
        : Effect.succeed(false)

    /** openforge: a subagent in a project is told of its reply's headers; one told in other words keeps those as well. */
    const subagentHeaders = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      agent: Agent.ID,
      resolved: SessionRunnerModel.Resolved | undefined,
    ) {
      if (session.parentID === undefined) return Instructions.empty
      const told = yield* wasTold(session.id, SubagentHeaders.key, SubagentHeaders.text)
      if (told !== undefined && told !== SubagentHeaders.text && (yield* startHolds(session, agent, resolved)))
        return SubagentHeaders.instructions(told)
      if (told !== undefined) toldHeaders.set(session.id, SubagentHeaders.text)
      if (pacerTools.holds(session.id, "task") !== true) return Instructions.empty
      if (told === undefined) toldHeaders.delete(session.id)
      return SubagentHeaders.instructions()
    })

    /**
     * openforge: what the chat is told of headers for the person. A chat that wasn't told, or in other words, and whose
     * recorded start still holds hears of them at its next cold point.
     */
    const personHeaders = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      agent: Agent.ID,
      resolved: SessionRunnerModel.Resolved | undefined,
    ) {
      if (session.parentID !== undefined) return Instructions.empty
      const project = pacerTools.holds(session.id, "task")
      if (project === false || !(yield* repliesToPerson)) {
        toldHeaders.delete(session.id)
        return PersonHeaders.instructions(false)
      }
      const told = yield* wasTold(session.id, PersonHeaders.key, PersonHeaders.text)
      if (told === PersonHeaders.text) return PersonHeaders.instructions(true)
      if (told === undefined && project === undefined) return Instructions.empty
      if (yield* startHolds(session, agent, resolved))
        return told === undefined ? Instructions.empty : PersonHeaders.instructions(true, told)
      toldHeaders.delete(session.id)
      return PersonHeaders.instructions(true)
    })

    // openforge: a selection's model, and whether its step is at a cold point, worked out once in `select` for its list
    // read there, its step's `cold` and its `load`.
    const resolvedFor = new WeakMap<Selection, SessionRunnerModel.Resolved>()
    const coldFor = new WeakMap<Selection, SessionPromptStart.Point>()
    const NONE: SessionPromptStart.Point = { cold: false, returned: false, shares: false }

    /** openforge: the step's model, and where the step stands (`SessionPromptStart.Point`). */
    const coldPoint = Effect.fnUntraced(function* (session: SessionSchema.Info, agent: Agent.ID) {
      if (Option.isNone(starts)) return { point: NONE }
      const resolved = yield* resolveModel(session, { kind: "primary", agent }).pipe(Effect.option)
      if (Option.isNone(resolved)) return { point: NONE }
      return {
        resolved: resolved.value,
        point: yield* starts.value.point(SessionPromptStart.chat(session.id, agent, resolved.value)),
      }
    })

    const selectSession = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const session = yield* store.get(sessionID)
      if (!session) return yield* Effect.die(new Error(`Session not found: ${sessionID}`))
      const here = Location.ref(location)
      if (session.location.directory !== here.directory || session.location.workspaceID !== here.workspaceID)
        return yield* Effect.interrupt
      return session
    })

    const selectAgent = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      const own = yield* agents.select(session.agent)
      // openforge: a subagent inside a folder runs as the folder's agent of its name, as it was started (spec
      // `docs/specs/enter-remote-folder.md`, section 4); a primary agent stays the home's.
      const folderAgent =
        session.inside && (own.info === undefined || own.info.mode === "subagent")
          ? yield* cwdInstructions.agent(session.inside, own.id)
          : undefined
      const agent = folderAgent ? { id: own.id, info: folderAgent } : own
      if (!agent.info) return yield* new AgentNotFoundError({ sessionID: session.id, agent: session.agent ?? agent.id })
      return { ...agent, info: agent.info }
    })

    const select = Effect.fn("SessionContext.select")(function* (sessionID: SessionSchema.ID) {
      const session = yield* selectSession(sessionID)
      yield* mcpTools.flush
      const agent = yield* selectAgent(session)
      // Session permissions narrow discovery the same way they narrow the tool snapshot.
      const permissions = [...agent.info.permissions, ...(session.permissions ?? [])]
      const policy = Permission.Policy.fromRules(agent.info.permissions, session.permissions ?? [])
      // openforge: where the chat's start is recorded anew, its list is read again, so the start holds what CPP offers
      // now; and before the instructions, so they hold the text CPP writes for that list. So it is where the cache went
      // cold and the start stays: what CPP offers now then comes at the end.
      // openforge: a subagent whose agent is a lead by its definition is one to CPP from its first request
      // (`PacerLeads`), its list read, its calls and its start block's among them.
      if (Option.isSome(leads)) yield* leads.value.set(session.id, PacerLeads.of(session, agent.info))
      const { point, resolved } = yield* coldPoint(session, agent.info.id)
      const reread = point.cold || point.returned
      if (reread) pacerTools.cold(session.id)
      const configured = yield* config.entries()
      const reported = PacerPins.of(CodeModePins.sourced(configured, agent.info, agentSources.documents()), {
        project: location.project.directory,
        home: Global.Path.home,
      })
      yield* primeList(session, agent.info, permissions, reread, reported)
      // The person's and the project's Code Mode pins, every config document's merged, with the agent's over them.
      const pins = CodeModePins.forAgent(configured, agent.info)
      // openforge: how this chat asks the person, for a call of the question tool older releases offered.
      const header: LeftQuestions.Header =
        pacerTools.holds(session.id, "task") !== true
          ? undefined
          : session.parentID !== undefined
            ? "parent"
            : (yield* repliesToPerson)
              ? "person"
              : undefined
      // openforge: the tools with the chat's model's own texts (spec image-zoom), from its image entry.
      const chatModel =
        resolved ??
        Option.getOrUndefined(
          yield* resolveModel(session, { kind: "primary", agent: agent.info.id }).pipe(Effect.option),
        )
      const variant = chatModel === undefined ? undefined : ImageTool.variant(yield* images(chatModel))
      const [selected, hasWebSearch, fullCodeMode, replFlag, opencodeApi, agentsFlag, agentsImplementation] =
        yield* Effect.all(
          [
            models.select(session, model.available).pipe(Effect.orElseSucceed(() => undefined)),
            websearch.available(),
            flags.enabled("full_codemode"),
            flags.enabled("codemode_repl"),
            flags.enabled("opencode_api"),
            flags.enabled("codemode_agents"),
            agentRunner.current,
          ],
          { concurrency: "unbounded" },
        )
      // The flag alone isn't enough: the plugin that runs agent() and llm() registers only if it was on at startup.
      const codeModeAgents = agentsFlag && agentsImplementation !== undefined
      const fallbackRef = session.model ?? agent.info.model
      const policyModel = selected?.info ?? (fallbackRef && Model.Info.default(fallbackRef.providerID, fallbackRef.id))
      const full = fullCodeMode && Tool.codeModeAvailable(policy)
      const mode = {
        full,
        agents: codeModeAgents,
        ...(full && replFlag ? { repl: true, ...(session.parentID !== undefined ? { subagent: true } : {}) } : {}),
      }
      const available = modelTools({ model: policyModel, websearch: hasWebSearch, fullCodeMode: mode.full })
      const allowed = !Permission.Policy.isActionDenied(policy, "subagent")
      const delegate = allowed && (yield* SubagentDepth.reached(session, store, config, agents)) === undefined
      // openforge: a follow-up adds no level, so a chat at its limit keeps the tool for the subagents it has; a new one is
      // refused there (`tool/plugin/subagent.ts`).
      const follows = allowed && !delegate && (yield* store.list({ parentID: session.id, limit: 1 })).length > 0
      if (!delegate && !follows) available.hidden.add("subagent")
      const tools = yield* registry
        .snapshot(policy, {
          mode,
          services,
          // `opencode://` reaches this server's own API, which a confined workspace environment must not.
          api: Context.make(
            CodeModeApi.Service,
            environment.id === Environment.localID
              ? opencodeApi
                ? api
                : CodeModeApi.disabled
              : CodeModeApi.unavailable,
          ).pipe(Context.add(Location.Service, location)),
          agents: agentRunner,
          // An agent that can't run `execute` keeps every tool direct, so give it the flag-off policy.
          tools: available,
          pins,
          ...(variant === undefined ? {} : { variant }),
        })
        .pipe(Effect.map((tools) => LeftQuestions.tools(tools, header, continuity.requests)))
      const cwd = yield* sessionCwd.current(session.id)
      const loaded = yield* Effect.all(
        {
          builtins: builtins.load({ cwd: cwd && SessionPlace.describe(cwd, environment.id) }),
          cwd: cwdInstructions.load(session.inside, session.id),
          discovery: discovery.load(),
          skills: skillInstructions.load(policy),
          references: referenceInstructions.load(),
          mcp: mcpInstructions.load(tools),
          machines: machineInstructions.load(),
          entries: entries.load(sessionID),
        },
        { concurrency: "unbounded" },
      )
      const selection: Selection = {
        session,
        agent,
        // Ordered from most to least shared across sessions so the baseline stays a reusable
        // prompt-cache prefix: user-level catalog and guidance, then project instructions, then
        // the date and environment, which vary by day and directory.
        instructions: Instructions.combine([
          CodeModeInstructions.make(
            tools.codeModeCatalog && (yield* catalogOf(session, agent.id, tools.codeModeCatalog, resolved)),
          ),
          CodeModeAgents.instructions(codeModeAgents && tools.codeModeCatalog !== undefined, delegate),
          // CLIProxyPacer's, as the chat's list holds them: one text for every chat of one server, near the top.
          PacerInstructions.make(pacerTools.held(session.id)),
          loaded.mcp,
          loaded.references,
          loaded.skills,
          loaded.machines,
          loaded.discovery,
          loaded.builtins,
          yield* subagentHeaders(session, agent.info.id, resolved),
          yield* personHeaders(session, agent.info.id, resolved),
          loaded.cwd,
          loaded.entries,
          // Last: it changes whenever the user switches agents, so the sources above stay cached.
          AgentInstructions.make(agent.info),
        ]),
        tools,
        pins: reported,
        ...(mode.repl === true ? { replModeKey: CodeModeRepl.modeKey(mode.agents) } : {}),
      }
      coldFor.set(selection, point)
      if (resolved) resolvedFor.set(selection, resolved)
      return selection
    })

    const cold = Effect.fn("SessionContext.cold")(function* (selection: Selection) {
      const known = coldFor.get(selection)
      if (known !== undefined) return known.cold
      const { point, resolved } = yield* coldPoint(selection.session, selection.agent.id)
      if (resolved) resolvedFor.set(selection, resolved)
      return point.cold
    })

    const primary = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      agent: Selection["agent"],
      instructions?: Instructions.List,
      resolved?: SessionRunnerModel.Resolved,
    ) {
      const model = resolved ?? (yield* resolveModel(session, { kind: "primary", agent: agent.id }))
      const history = yield* SessionHistory.entriesForRunner(db, session.id, instructions, model)
      return {
        model: PacerCompactAt.apply(session.id, model),
        initial: history.initial,
        messages: history.entries.map((entry) => entry.message),
      }
    })

    const replay = Effect.fn("SessionContext.replay")(function* (
      sessionID: SessionSchema.ID,
      checkpoint: SessionMessage.ID,
    ) {
      const session = yield* selectSession(sessionID)
      const agent = yield* selectAgent(session)
      const loaded = yield* primary(session, agent)
      if (loaded.messages[0]?.id !== checkpoint) return
      return SessionModelRequest.replay(loaded).messages
    })

    const load = Effect.fn("SessionContext.load")(function* (selection: Selection) {
      const loaded = yield* primary(
        selection.session,
        selection.agent,
        selection.instructions,
        resolvedFor.get(selection),
      )
      return {
        session: selection.session,
        agent: selection.agent,
        tools: selection.tools,
        ...loaded,
        ...(selection.pins === undefined ? {} : { pins: selection.pins }),
        images: yield* images(loaded.model),
        ...(coldFor.get(selection)?.shares ? { shares: true } : {}),
      }
    })

    return Service.of({ select, load, replay, cold, resolveModel, images, selectTitle, request })
  }),
)

/** Variant IDs that minimize reasoning output, in preference order. */
const MINIMAL_REASONING_VARIANTS = ["none", "minimal", "low"].map((id) => Model.VariantID.make(id))

const minimalVariant = (info: Model.Info) =>
  MINIMAL_REASONING_VARIANTS.find((id) => info.variants.some((item) => item.id === id))

/**
 * `none` and `minimal` always reduce reasoning. `low` can enable reasoning on a model whose default
 * does not reason, so it is only used when it ranks below the variant the session selected.
 */
const lowerVariant = (info: Model.Info, selected: Model.VariantID | undefined) => {
  const rank = (id: Model.VariantID | undefined) => info.variants.findIndex((item) => item.id === id)
  return MINIMAL_REASONING_VARIANTS.find((id) => rank(id) !== -1 && (id !== "low" || rank(id) < rank(selected)))
}

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [
    Agent.node,
    App.node,
    ConfigAgentSources.node,
    ConfigGlobal.node,
    CodeModeAgents.node,
    CodeModeApi.node,
    Config.node,
    Model.node,
    Database.node,
    Environment.node,
    FileAccess.node,
    FileMutation.node,
    FileWrite.node,
    Flag.node,
    InstructionBuiltIns.node,
    InstructionDiscovery.node,
    InstructionEntry.node,
    Location.node,
    MachineInstructions.node,
    Environments.node,
    McpInstructions.node,
    McpTool.node,
    PacerLeads.node,
    PacerProject.node,
    PacerTools.node,
    ReferenceInstructions.node,
    SessionPlaceInstructions.node,
    SessionContinuity.node,
    SessionRunnerModel.node,
    SessionModelRequest.node,
    SessionPromptStart.node,
    SessionStore.node,
    SkillInstructions.node,
    ThinkingSignature.node,
    Tool.node,
    WebSearch.node,
  ],
})

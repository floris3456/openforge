import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { ManualClock } from "@opentui/core/testing"
import { DialogIntegration } from "../../src/component/dialog-integration"
import { DialogModel, openAfterSignIn } from "../../src/component/dialog-model"
import { model, renderLocal } from "../fixture/local"
import { directory, json } from "../fixture/tui-client"
import { until } from "../fixture/turn"

test("lists models of a provider declared only in config", async () => {
  await using setup = await renderLocal({
    config: { experimental: { "new-designs": true } },
    models: [
      {
        ...model("free"),
        providerID: "opencode",
        name: "Free Model",
        cost: [freeCost],
      },
      { ...model("local"), providerID: "ollama", name: "Local Model" },
    ],
    fetch: (url) => {
      if (url.pathname === "/api/integration")
        return json({
          location: { directory },
          data: [
            {
              id: "ollama",
              name: "Ollama",
              methods: [{ type: "key" }],
              connections: [],
            },
          ],
        })
      if (url.pathname === "/api/provider")
        return json({
          location: { directory },
          data: [
            {
              id: "opencode",
              name: "OpenCode",
              activation: "auto",
              package: "opencode",
            },
            {
              id: "ollama",
              name: "Ollama",
              activation: "enabled",
              package: "openai-compatible",
            },
          ],
        })
    },
  })
  setup.dialog.replace(() => <DialogModel />)
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).not.toContain("Free models")
  expect(frame).toContain("Local Model")
})

test("opens the free models list without a connection or a configured provider", async () => {
  await using setup = await renderLocal({
    config: { experimental: { "new-designs": true } },
    models: [
      {
        ...model("free"),
        providerID: "opencode",
        name: "Free Model",
        cost: [freeCost],
      },
    ],
    fetch: (url) => {
      if (url.pathname === "/api/provider")
        return json({
          location: { directory },
          data: [
            {
              id: "opencode",
              name: "OpenCode",
              activation: "auto",
              package: "opencode",
            },
          ],
        })
    },
  })
  setup.dialog.replace(() => <DialogModel />)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("Free models")
})

test("checks the connection in the session location instead of the launch directory", async () => {
  const sessionDirectory = `${directory}/session`
  await using setup = await renderLocal({
    config: { experimental: { "new-designs": true } },
    fetch: (url) => {
      const location = { directory: url.searchParams.get("location[directory]") ?? directory }
      const inSession = location.directory === sessionDirectory
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { ...model("free"), providerID: "opencode", name: "Free Model", cost: [freeCost] },
            ...(inSession ? [{ ...model("paid"), providerID: "deepseek", name: "Paid Model" }] : []),
          ],
        })
      if (url.pathname === "/api/integration")
        return json({
          location,
          data: inSession
            ? [
                {
                  id: "deepseek",
                  name: "DeepSeek",
                  methods: [{ type: "key" }],
                  connections: [{ type: "credential", id: "cred_1", label: "Key", active: true }],
                },
              ]
            : [],
        })
      if (url.pathname === "/api/provider")
        return json({
          location,
          data: [
            { id: "opencode", name: "OpenCode", activation: "auto", package: "opencode" },
            ...(inSession
              ? [
                  {
                    id: "deepseek",
                    name: "DeepSeek",
                    integrationID: "deepseek",
                    activation: "enabled",
                    package: "deepseek",
                  },
                ]
              : []),
          ],
        })
    },
  })
  setup.location.set({ directory: sessionDirectory })
  await setup.data.location.sync({ directory: sessionDirectory })
  setup.dialog.replace(() => <DialogModel />)
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).not.toContain("Free models")
  expect(frame).toContain("Paid Model")
})

test("lists every provider of the integration just connected", async () => {
  await using setup = await renderLocal({
    config: { experimental: { "new-designs": true } },
    models: [
      { ...model("zen"), providerID: "opencode", name: "Zen Model" },
      { ...model("go"), providerID: "opencode-go", name: "Go Model" },
      { ...model("local"), providerID: "ollama", name: "Local Model" },
    ],
    fetch: (url) => {
      if (url.pathname === "/api/integration")
        return json({
          location: { directory },
          data: [
            {
              id: "opencode",
              name: "OpenCode",
              methods: [{ type: "oauth", label: "OpenCode account" }],
              connections: [{ type: "credential", id: "cred_1", label: "Personal", active: true }],
            },
          ],
        })
      if (url.pathname === "/api/provider")
        return json({
          location: { directory },
          data: [
            {
              id: "opencode",
              name: "Personal / OpenCode",
              integrationID: "opencode",
              activation: "enabled",
              package: "opencode",
            },
            {
              id: "opencode-go",
              name: "OpenCode Go",
              integrationID: "opencode",
              activation: "enabled",
              package: "opencode",
            },
            { id: "ollama", name: "Ollama", activation: "enabled", package: "openai-compatible" },
          ],
        })
    },
  })
  setup.dialog.replace(() => <DialogModel integrationID="opencode" />)
  await setup.renderOnce()
  const frame = setup.captureCharFrame()
  expect(frame).toContain("Zen Model")
  expect(frame).toContain("Go Model")
  expect(frame).not.toContain("Local Model")
})

test.each([true, false])(
  "says the models are loading right after a sign-in until the provider discovers them (new designs: %p)",
  async (newDesigns) => {
    const discovered = { value: false }
    await using setup = await renderLocal({
      config: { experimental: { "new-designs": newDesigns } },
      fetch: (url) => {
        if (url.pathname === "/api/model")
          return json({
            location: { directory },
            data: discovered.value ? [{ ...model("proxy-model"), providerID: "litellm", name: "Proxy Model" }] : [],
          })
        if (url.pathname === "/api/integration") return json({ location: { directory }, data: [litellm] })
        if (url.pathname === "/api/provider") return json({ location: { directory }, data: [litellmProvider] })
      },
    })
    setup.dialog.replace(() => <DialogModel integrationID="litellm" />)
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain("Loading models…")
    expect(setup.captureCharFrame()).not.toContain("No items available")

    discovered.value = true
    setup.events.emit({ id: "evt_model", created: 0, type: "model.updated", data: {}, location: { directory } })
    await until(async () => {
      await setup.renderOnce()
      return setup.captureCharFrame().includes("Proxy Model")
    })
    expect(setup.captureCharFrame()).not.toContain("Loading models…")
  },
)

test("says the list is empty when the provider discovers no models in time", async () => {
  const clock = new ManualClock()
  await using setup = await renderLocal({
    clock,
    models: [],
    fetch: (url) => {
      if (url.pathname === "/api/integration") return json({ location: { directory }, data: [litellm] })
      if (url.pathname === "/api/provider") return json({ location: { directory }, data: [litellmProvider] })
    },
  })
  setup.dialog.replace(() => <DialogModel integrationID="litellm" />)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("Loading models…")
  clock.advance(10_000)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).not.toContain("Loading models…")
  expect(setup.captureCharFrame()).toContain("No items available")
})

test.each([true, false])(
  "lists only a gateway's models after its first connection, while it is still discovering them (new designs: %p)",
  async (newDesigns) => {
    const state = { connected: false, discovered: false }
    const ollama = { id: "ollama", name: "Ollama", activation: "enabled", package: "openai-compatible" }
    // The discovery window only ends when the test advances this clock.
    const clock = new ManualClock()
    await using setup = await renderLocal({
      clock,
      config: { experimental: { "new-designs": newDesigns } },
      fetch: async (url, request) => {
        if (request.method === "POST" && url.pathname === "/api/integration/litellm/connect/key") {
          state.connected = true
          return new Response(null, { status: 204 })
        }
        if (url.pathname === "/api/integration")
          return json({
            location: { directory },
            data: [
              {
                ...litellm,
                methods: [{ type: "key", label: "LiteLLM API key" }],
                connections: state.connected ? litellm.connections : [],
              },
            ],
          })
        // LiteLLM adds its provider only once it has discovered the proxy's models.
        if (url.pathname === "/api/provider")
          return json({ location: { directory }, data: state.discovered ? [ollama, litellmProvider] : [ollama] })
        if (url.pathname === "/api/model")
          return json({
            location: { directory },
            data: [
              { ...model("local"), providerID: "ollama", name: "Local Model" },
              ...(state.discovered ? [{ ...model("proxy-model"), providerID: "litellm", name: "Proxy Model" }] : []),
            ],
          })
      },
    })
    await setup.data.location.integration.sync()
    setup.dialog.replace(() => (
      <DialogIntegration
        integrationID="litellm"
        autoConnect
        onConnected={(integrationID) => openAfterSignIn(setup.local, setup.dialog, integrationID)}
      />
    ))
    await renderUntil(setup, () => setup.renderer.currentFocusedEditor instanceof TextareaRenderable)
    await setup.mockInput.typeText("sk-proxy")
    setup.mockInput.pressEnter()
    // The model picker's footer offers favorites.
    await renderUntil(setup, () => /favorite/i.test(setup.captureCharFrame()))
    expect(setup.captureCharFrame()).toContain("Loading models…")
    expect(setup.captureCharFrame()).not.toContain("Local Model")
    if (!newDesigns) expect(setup.captureCharFrame()).toContain("LiteLLM")

    state.discovered = true
    setup.events.emit({ id: "evt_provider", created: 0, type: "provider.updated", data: {}, location: { directory } })
    setup.events.emit({ id: "evt_model", created: 0, type: "model.updated", data: {}, location: { directory } })
    await renderUntil(setup, () => setup.captureCharFrame().includes("Proxy Model"))
    expect(setup.captureCharFrame()).not.toContain("Local Model")
    expect(setup.captureCharFrame()).not.toContain("Loading models…")
  },
)

test("lists every model once an integration that serves none has had time to discover them", async () => {
  const clock = new ManualClock()
  await using setup = await renderLocal({
    clock,
    config: { experimental: { "new-designs": false } },
    models: [{ ...model("local"), providerID: "ollama", name: "Local Model" }],
    fetch: (url) => {
      if (url.pathname === "/api/integration")
        return json({
          location: { directory },
          data: [{ id: "exa", name: "Exa", methods: [{ type: "key" }], connections: litellm.connections }],
        })
      if (url.pathname === "/api/provider")
        return json({
          location: { directory },
          data: [{ id: "ollama", name: "Ollama", activation: "enabled", package: "openai-compatible" }],
        })
    },
  })
  setup.dialog.replace(() => <DialogModel integrationID="exa" />)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("Loading models…")
  clock.advance(10_000)
  await setup.renderOnce()
  expect(setup.captureCharFrame()).toContain("Local Model")
  expect(setup.captureCharFrame()).toContain("Select model")
})

// The renderer isn't started, so each check draws a frame. The polling lets real timers outside the renderer's clock
// run, such as the filter's focus and the data refreshes.
async function renderUntil(setup: Awaited<ReturnType<typeof renderLocal>>, matches: () => boolean) {
  const deadline = Date.now() + 5_000
  while (true) {
    await setup.renderOnce()
    if (matches()) return
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the frame:\n${setup.captureCharFrame()}`)
    await Bun.sleep(10)
  }
}

const litellm = {
  id: "litellm",
  name: "LiteLLM",
  methods: [{ type: "oauth", label: "Sign in" }],
  connections: [{ type: "credential", id: "cred_1", label: "LiteLLM", active: true }],
}

const litellmProvider = {
  id: "litellm",
  name: "LiteLLM",
  integrationID: "litellm",
  activation: "enabled",
  package: "openai-compatible",
}

const freeCost = {
  input: 0,
  output: 0,
  cache: { read: 0, write: 0 },
}

test("selects Gemini Helium at high right after a Google AI plan sign-in", async () => {
  await using setup = await renderLocal({
    models: [
      { ...model("gemini-4-neon", ["low", "high"]), providerID: "google-ai-plan" },
      { ...model("gemini-4-hydrogen", ["low", "high"]), providerID: "google-ai-plan" },
      { ...model("gemini-helium", ["low", "high"]), providerID: "google-ai-plan" },
    ],
  })
  openAfterSignIn(setup.local, setup.dialog, "google-ai-plan")
  expect(setup.local.model.current()).toEqual({ providerID: "google-ai-plan", modelID: "gemini-helium" })
  expect(setup.local.model.variant.current()).toBe("high")
  expect(setup.dialog.stack).toHaveLength(0)
})

const gateway = (models: ReturnType<typeof model>[], newDesigns: boolean, preferences = {}) =>
  renderLocal({
    config: { experimental: { "new-designs": newDesigns } },
    models,
    preferences,
    fetch: (url) => {
      if (url.pathname === "/api/provider")
        return json({
          location: { directory },
          data: [
            { id: "gate-1", name: "Gateway", activation: "enabled", package: "openai-compatible" },
            { id: "gate-2", name: "Gateway", activation: "enabled", package: "openai-compatible" },
            { id: "other", name: "Other", activation: "enabled", package: "openai-compatible" },
          ],
        })
    },
  })

async function search(setup: Awaited<ReturnType<typeof renderLocal>>, needle: string) {
  setup.dialog.replace(() => <DialogModel />)
  await renderUntil(setup, () => setup.renderer.currentFocusedRenderable instanceof InputRenderable)
  await setup.mockInput.typeText(needle)
  await renderUntil(setup, () => setup.captureCharFrame().includes(needle))
  return setup.captureCharFrame()
}

// The frame's lines without their marks and blanks.
const rows = (frame: string) =>
  frame
    .split("\n")
    .map((line) =>
      line
        .replace(/[┃●▪*]/g, " ")
        .trim()
        .replace(/ {2,}/g, " | "),
    )
    .filter(Boolean)

test.each([true, false])("finds a model by its ID, after every match by name (new designs: %p)", async (newDesigns) => {
  await using setup = await gateway(
    [
      { ...model("maker/comet-7-swift"), providerID: "gate-1", name: "Comet", cost: [freeCost] },
      { ...model("m-1"), providerID: "gate-1", name: "Swift Large" },
      { ...model("m-2"), providerID: "other", name: "Swift Small" },
    ],
    newDesigns,
    { favorite: [{ providerID: "gate-1", modelID: "maker/comet-7-swift" }] },
  )
  for (const needle of ["maker/comet-7-swift", "comet-7", "gate-1/maker/comet-7-swift", "MAKER/Comet-7"]) {
    const frame = await search(setup, needle)
    expect(rows(frame).filter((row) => row.startsWith("Comet"))).toHaveLength(1)
    expect(frame).not.toContain("Swift Large")
    expect(frame).not.toContain("Swift Small")
  }
  // A favorite and free model that only its ID finds stays behind the names.
  const found = rows(await search(setup, "swift")).filter((row) => /^(Comet|Swift )/.test(row))
  expect(found.map((row) => row.match(/^(Comet|Swift Large|Swift Small)/)?.[0])).toEqual([
    "Swift Small",
    "Swift Large",
    "Comet",
  ])
})

test.each([true, false])(
  "shows the ID of models that share a name, wherever listed (new designs: %p)",
  async (newDesigns) => {
    await using setup = await gateway(
      [
        { ...model("twin-a"), providerID: "gate-1", name: "Twin" },
        { ...model("twin-b"), providerID: "gate-1", name: "Twin" },
        { ...model("twin-c"), providerID: "gate-1", name: "Twin" },
        { ...model("twin-c"), providerID: "gate-2", name: "Twin" },
        { ...model("twin-other"), providerID: "other", name: "Twin" },
        { ...model("lone-id"), providerID: "gate-1", name: "Lone" },
        { ...model("lone-old"), providerID: "gate-1", name: "Lone", status: "deprecated" },
      ],
      newDesigns,
      {
        favorite: [{ providerID: "gate-1", modelID: "twin-a" }],
        recent: [{ providerID: "gate-1", modelID: "twin-b" }],
      },
    )
    setup.resize(100, 80)
    setup.dialog.replace(() => <DialogModel />)
    await renderUntil(setup, () => setup.captureCharFrame().includes("Favorites"))
    const listed = rows(setup.captureCharFrame())
    const under = (id: string) => listed[listed.indexOf(id) - 1]
    expect(listed[listed.indexOf("Favorites") + 2]).toBe("twin-a")
    expect(listed[listed.indexOf("Recent") + 2]).toBe("twin-b")
    for (const id of ["twin-a", "twin-b", "gate-1/twin-c", "gate-2/twin-c"]) expect(under(id)).toStartWith("Twin")
    // The same name at another provider, or on a model that isn't listed, needs no ID.
    expect(listed.join("\n")).not.toContain("twin-other")
    expect(listed.join("\n")).not.toContain("lone-")

    const found = rows(await search(setup, "Twin"))
    for (const id of ["twin-a", "twin-b", "gate-1/twin-c", "gate-2/twin-c"])
      expect(found[found.indexOf(id) - 1]).toStartWith("Twin")
    expect(found.join("\n")).not.toContain("twin-other")
  },
)

test.each([true, false])(
  "finds IDs and tells shared names apart without a connection (new designs: %p)",
  async (newDesigns) => {
    await using setup = await renderLocal({
      config: { experimental: { "new-designs": newDesigns } },
      models: [
        { ...model("twin-a"), providerID: "opencode", name: "Twin", cost: [freeCost] },
        { ...model("twin-b"), providerID: "opencode", name: "Twin", cost: [freeCost] },
        { ...model("lone-id"), providerID: "opencode", name: "Lone", cost: [freeCost] },
      ],
      fetch: (url) => {
        if (url.pathname === "/api/provider")
          return json({
            location: { directory },
            data: [{ id: "opencode", name: "OpenCode", activation: "auto", package: "opencode" }],
          })
      },
    })
    setup.dialog.replace(() => <DialogModel />)
    await setup.renderOnce()
    const listed = rows(setup.captureCharFrame())
    expect(listed[listed.indexOf("twin-a") - 1]).toStartWith("Twin")
    expect(listed[listed.indexOf("twin-b") - 1]).toStartWith("Twin")
    expect(listed).not.toContain("lone-id")

    const found = await search(setup, "opencode/lone-id")
    expect(rows(found).some((row) => row.startsWith("Lone"))).toBe(true)
    expect(found).not.toContain("Twin")
  },
)

// Makes an importable copy of an exported chat (`openforge session export`): its first `fraction` of messages, cut
// after the next idle message, with every model reference pointed at the fake model, so a new prompt in the copy
// streams from fake-model.ts.
// Usage: bun prep.ts <export.json> <fraction 0..1> <out.json>
const [source, fraction, out] = process.argv.slice(2)
const exported = await Bun.file(source!).json()
const data = exported.data ?? exported
const messages: { type: string; model?: unknown }[] = data.messages
const wanted = Math.max(1, Math.floor(messages.length * Number(fraction)))
const idle = messages.findIndex((message, index) => index >= wanted - 1 && message.type === "idle")
const kept = messages.slice(0, idle === -1 ? messages.length : idle + 1)
const fake = { id: "slow", providerID: "fake" }
const result = {
  ...data,
  info: { ...data.info, model: fake },
  messages: kept.map((message) => ("model" in message ? { ...message, model: fake } : message)),
}
await Bun.write(out!, JSON.stringify(result))
const parts = kept.reduce(
  (sum, message) =>
    sum +
    (Array.isArray((message as { content?: unknown[] }).content)
      ? (message as { content: unknown[] }).content.length
      : 0),
  0,
)
console.log(JSON.stringify({ messages: kept.length, of: messages.length, parts, bytes: Bun.file(out!).size }))

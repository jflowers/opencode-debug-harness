// OpenCode v1 (`@opencode-ai/plugin`) entrypoint and the package's default export.
import type { Hooks, Plugin as V1Plugin, PluginInput, PluginModule } from "@opencode-ai/plugin"
import { tool } from "@opencode-ai/plugin"
import * as Plugin from "@opencode/plugin/promise/plugin"
import { registerAssets } from "./assets"
import { loadConfig } from "./config"
import type { Logger } from "./errors"
import { worktreeRoot } from "./git"
import { DebugHarness } from "./harness"
import { registerLoad, releaseLoad } from "./shared-state"
import { addNote, type ToolOutput } from "./tool-output"
import { parseArgs } from "./args"
import { setup } from "./v2"
import { compactionText, debugCommandText, errorText, failOpen, gateToolCall, guarded, headerText, SessionFilter, type ToolSpec, toolSpecs } from "./tools"

export { DebugHarness } from "./harness"
export { Rejection } from "./errors"

const SERVICE = "debug-harness"
export const PLUGIN_ID = "debug-harness"

function makeLogger(client: PluginInput["client"] | undefined): Logger {
  const send = (level: "warn" | "error", message: string) => {
    try {
      void client?.app?.log?.({ body: { service: SERVICE, level, message } })?.catch?.(() => {})
    } catch {}
  }
  return { warn: (m) => send("warn", m), error: (m) => send("error", m) }
}

type ToolContext = Parameters<Parameters<typeof tool>[0]["execute"]>[1]

/** A shared tool spec as a v1 `tool()`, with schema validation (see parseArgs). */
function def(spec: ToolSpec) {
  return tool({
    description: spec.description,
    args: spec.args,
    execute: (raw, ctx: ToolContext) => guarded(() => spec.run(parseArgs(spec.args, raw), ctx)),
  })
}

function sessionIdOf(messages: { info?: { sessionID?: unknown } }[]): string | undefined {
  for (const m of messages) if (typeof m?.info?.sessionID === "string") return m.info.sessionID
  return undefined
}

let injectSeq = 0

/** Builds the hooks for one work tree. Exported for tests. */
export function createHarness(h: DebugHarness): Hooks {
  const { log } = h
  const sessions = new SessionFilter(h)
  const pendingNotes = new Map<string, string>()
  const isIgnored = (sessionID: string) => sessions.isIgnored(sessionID)

  return {
    config: async (opencodeConfig) => registerAssets(opencodeConfig),
    tool: Object.fromEntries(Object.entries(toolSpecs(h)).map(([name, spec]) => [name, def(spec)])),

    event: async ({ event }) => {
      await failOpen(log, "event", () => {
        const e = event as { type: string; properties?: { info?: { id?: string; parentID?: string; title?: string } } }
        if (e.type === "session.created") sessions.created(e.properties?.info)
      })
    },

    "command.execute.before": async (input, output) => {
      await failOpen(log, "command.execute.before", () => {
        if (input.command !== "debug" || isIgnored(input.sessionID)) return
        const text = debugCommandText(h, input.sessionID, input.arguments)
        const parts = output.parts as { type: string; text?: string }[]
        const first = parts.find((p) => p.type === "text")
        if (first) {
          first.text = text
          output.parts = [first as (typeof output.parts)[number]]
        } else {
          output.parts.push({ type: "text", text } as unknown as (typeof output.parts)[number])
        }
      })
    },

    "tool.execute.before": async (input, output) => {
      await failOpen(log, "tool.execute.before", () => {
        if (isIgnored(input.sessionID)) return
        const args = (output.args ?? {}) as Record<string, unknown>
        const note = gateToolCall(h, input.sessionID, input.tool, args)
        if (note) pendingNotes.set(input.callID, note)
      })
    },

    "tool.execute.after": async (input, output) => {
      await failOpen(log, "tool.execute.after", () => {
        const note = pendingNotes.get(input.callID)
        if (!note) return
        pendingNotes.delete(input.callID)
        addNote(output as unknown as ToolOutput, note, "end")
      })
    },

    "shell.env": async (input, output) => {
      await failOpen(log, "shell.env", () => {
        if (!input.sessionID) return
        const inv = h.active(input.sessionID)
        if (!inv) return
        output.env.DEBUG_HARNESS_INVESTIGATION = inv.id
        if (inv.openExperiment) output.env.DEBUG_HARNESS_EXPERIMENT = inv.openExperiment
      })
    },

    "experimental.session.compacting": async (input, output) => {
      await failOpen(log, "experimental.session.compacting", () => {
        const text = compactionText(h, input.sessionID)
        if (text) output.context.push(text)
      })
    },

    // OpenCode 1.19.0 discards system-transform mutations; deliver per turn here.
    "experimental.chat.messages.transform": async (_input, output) => {
      await failOpen(log, "experimental.chat.messages.transform", () => {
        const msgs = Array.isArray(output?.messages) ? output.messages : undefined
        if (!msgs?.length) return
        const sessionID = sessionIdOf(msgs as { info?: { sessionID?: unknown } }[])
        if (!sessionID || isIgnored(sessionID)) return
        const text = headerText(h, sessionID)
        if (!text) return
        msgs.push({
          info: { id: `debug-harness-status-${++injectSeq}`, sessionID, role: "user", time: { created: Date.now() } },
          parts: [{ type: "text", text }],
        } as unknown as (typeof msgs)[number])
      })
    },

    dispose: async () => {
      try {
        h.db.close()
      } catch {}
    },
  }
}

const server: V1Plugin = async (input, options) => {
  const log = makeLogger(input.client)
  try {
    const worktree = worktreeRoot(input.directory) ?? input.worktree ?? input.directory
    const config = loadConfig(worktree, options)
    const others = registerLoad(input.directory, import.meta.url)
    if (others.length) {
      log.warn(
        `opencode-debug-harness is loaded more than once for ${input.directory} (already running from ${others.join(", ")}; skipping ${import.meta.url}). Remove the duplicate plugin entry.`,
      )
      return {}
    }
    const hooks = createHarness(new DebugHarness(worktree, input.directory, config, log))
    const dispose = hooks.dispose
    hooks.dispose = async () => {
      await dispose?.()
      releaseLoad(input.directory, import.meta.url)
    }
    return hooks
  } catch (err) {
    log.error(`plugin start failed, harness disabled: ${errorText(err)}`)
    return {}
  }
}

/**
 * One package for OpenCode v1 and v2. v1 (1.18.29 or newer) calls `server()`;
 * v2 reads `id` and calls `setup()` (./v2.ts). `define` comes from the SDK's
 * plugin module alone: the package root would load v2's whole schema layer on v1.
 */
export default { ...Plugin.define({ id: PLUGIN_ID, setup }), server } satisfies PluginModule

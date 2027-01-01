// OpenCode v2 (`@opencode/plugin`) entrypoint: v2 calls `setup(ctx)`.
//
// The same harness as v1 (./index.ts), mapped onto v2's domains:
// - the debug_* tools: `ctx.tool.transform`, JSON Schema input from the
//   shared zod args (which also validate each call, see parseArgs);
// - the edit and shell gate: `ctx.tool.hook("execute.before")`, which blocks
//   a call by throwing, and `execute.after` for the notes;
// - v1's `shell.env`: `ctx.shell.hook("create.before")`;
// - v1's messages transform and compaction context: `ctx.session.hook`
//   ("context", "compaction");
// - v1's `session.created` event: `ctx.event.subscribe`;
// - v1's config hook (agent, command, skills.paths): `ctx.agent`,
//   `ctx.command` and `ctx.skill` transforms.
//
// Until `debug_open`, every hook returns without changing anything.
import type { Plugin } from "@opencode/plugin"
import { tool } from "@opencode-ai/plugin"
import { parseArgs } from "./args"
import { bundledAgents, bundledCommands, bundledSkills } from "./assets"
import { loadConfig } from "./config"
import type { Logger } from "./errors"
import { isAbsolute, relative, resolve } from "node:path"
import { worktreeRoot } from "./git"
import { DebugHarness } from "./harness"
import { registerLoad, releaseLoad } from "./shared-state"
import { compactionText, debugCommandText, errorText, failOpen, gateToolCall, guarded, headerText, SessionFilter, type ToolSpec, toolSpecs } from "./tools"

type Context = Plugin.Context
type Registration = { dispose: () => Promise<void> }
type ToolEditor = Parameters<Parameters<Context["tool"]["transform"]>[0]>[0]
type ToolResult = { content?: string | ReadonlyArray<{ type: string; text?: string }>; [k: string]: unknown }

/** v2 gives plugins no log client; warnings and errors go to the server's stderr. */
export const consoleLogger: Logger = {
  warn: (m) => console.warn(`[debug-harness] ${m}`),
  error: (m) => console.error(`[debug-harness] ${m}`),
}

/** The JSON Schema v2 shows the model for a tool's arguments. */
export function inputSchema(args: ToolSpec["args"]): Record<string, unknown> {
  const { $schema: _, ...schema } = tool.schema.toJSONSchema(tool.schema.object(args)) as Record<string, unknown>
  return schema
}

/** A shared tool spec as a v2 tool: what `ctx.tool.transform`'s editor adds. */
export function v2Tool(name: string, spec: ToolSpec) {
  return {
    name,
    description: spec.description,
    input: inputSchema(spec.args),
    // Direct tools, as on v1, not v2's Code Mode catalog: the skill names them.
    options: { codemode: false },
    execute: async (input: unknown, context: { sessionID: string }) => ({
      content: await guarded(() => spec.run(parseArgs(spec.args, input), { sessionID: context.sessionID })),
    }),
  }
}

/** True when `cwd` (relative to `directory`) is the work tree or inside it. */
export function insideWorktree(worktree: string, directory: string, cwd: string | undefined): boolean {
  const rel = relative(worktree, resolve(directory, cwd || "."))
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/** Adds `note` after a completed tool result's text. */
export function appendNote(result: ToolResult, note: string): ToolResult {
  const content = result.content
  if (Array.isArray(content)) return { ...result, content: [...content, { type: "text", text: note }] }
  const text = typeof content === "string" ? content : ""
  return { ...result, content: text ? `${text}\n\n${note}` : note }
}

export async function setup(ctx: Context): Promise<Plugin.Cleanup | void> {
  const log = consoleLogger
  const directory = ctx.location.directory
  let h: DebugHarness
  try {
    const worktree = worktreeRoot(directory) ?? directory
    const config = loadConfig(worktree, ctx.options)
    const others = registerLoad(directory, import.meta.url)
    if (others.length) {
      log.warn(
        `opencode-debug-harness is loaded more than once for ${directory} (already running from ${others.join(", ")}; skipping ${import.meta.url}). Remove the duplicate plugin entry.`,
      )
      return
    }
    h = new DebugHarness(worktree, directory, config, log)
  } catch (err) {
    releaseLoad(directory, import.meta.url)
    log.error(`plugin start failed, harness disabled: ${errorText(err)}`)
    return
  }

  const sessions = new SessionFilter(h)
  const pendingNotes = new Map<string, string>()
  const abort = new AbortController()
  const registrations: Registration[] = []
  const cleanup = async () => {
    abort.abort()
    await Promise.allSettled(registrations.map((r) => r.dispose()))
    try {
      h.db.close()
    } catch {}
    releaseLoad(directory, import.meta.url)
  }

  try {
    const specs = toolSpecs(h)
    registrations.push(
      await ctx.tool.transform((editor) => {
        for (const [name, spec] of Object.entries(specs)) {
          if (!editor.get(name)) editor.add(v2Tool(name, spec) as Parameters<ToolEditor["add"]>[0])
        }
      }),
    )

    // Agents, commands and skills the package ships. A user's own `debugger`
    // agent wins field by field, as on v1.
    const agents = bundledAgents()
    registrations.push(
      await ctx.agent.transform((editor) => {
        for (const a of agents) {
          const existed = editor.get(a.name) !== undefined
          // update() creates an agent that isn't there yet.
          editor.update(a.name, (agent) => {
            if (!agent.system) agent.system = a.body
            if (typeof a.meta.description === "string" && !agent.description) agent.description = a.meta.description
            if (!existed && (a.meta.mode === "primary" || a.meta.mode === "subagent" || a.meta.mode === "all")) agent.mode = a.meta.mode
          })
        }
      }),
    )

    const commands = bundledCommands()
    registrations.push(
      await ctx.command.transform((editor) => {
        for (const c of commands) {
          if (c.name !== "debug") continue
          // The command editor can't look up or layer a user's own /debug; if
          // adding ours fails, the tools and gate still work.
          try {
            editor.add({
              name: c.name,
              ...(typeof c.meta.description === "string" ? { description: c.meta.description } : {}),
              execute: async (invocation) => {
                if (sessions.isIgnored(invocation.sessionID)) return
                await ctx.session.prompt({
                  sessionID: invocation.sessionID,
                  text: debugCommandText(h, invocation.sessionID, invocation.prompt.text),
                  delivery: invocation.delivery,
                })
              },
            })
          } catch (err) {
            log.warn(`/${c.name} not registered: ${errorText(err)}`)
          }
        }
      }),
    )

    const skills = bundledSkills()
    registrations.push(
      await ctx.skill.transform((editor) => {
        for (const s of skills) {
          if (editor.get(s.name)) continue
          editor.add({
            id: s.name,
            name: s.name,
            ...(typeof s.meta.description === "string" ? { description: s.meta.description } : {}),
            path: s.path,
            content: s.body,
          } as unknown as Parameters<typeof editor.add>[0])
        }
      }),
    )

    registrations.push(
      await ctx.tool.hook("execute.before", async (event) => {
        await failOpen(log, "tool execute.before", () => {
          if (sessions.isIgnored(event.sessionID)) return
          const args = (event.input && typeof event.input === "object" ? event.input : {}) as Record<string, unknown>
          const note = gateToolCall(h, event.sessionID, event.tool, args)
          if (note) pendingNotes.set(event.id, note)
        })
      }),
    )

    registrations.push(
      await ctx.tool.hook("execute.after", async (event) => {
        await failOpen(log, "tool execute.after", () => {
          const note = pendingNotes.get(event.id)
          if (!note) return
          pendingNotes.delete(event.id)
          if (event.status === "completed") event.result = appendNote(event.result as ToolResult, note) as typeof event.result
        })
      }),
    )

    // v2's shell hook carries no session, so the variables go to shells in
    // this work tree while an investigation is open here.
    registrations.push(
      await ctx.shell.hook("create.before", async (event) => {
        await failOpen(log, "shell create.before", () => {
          const inv = h.db.openFor(h.worktree)
          if (!inv || !insideWorktree(h.worktree, directory, event.cwd)) return
          event.env.DEBUG_HARNESS_INVESTIGATION = inv.id
          if (inv.openExperiment) event.env.DEBUG_HARNESS_EXPERIMENT = inv.openExperiment
        })
      }),
    )

    // v1 pushes the header as a message each turn; v2's context hook is the
    // per-request equivalent.
    registrations.push(
      await ctx.session.hook("context", async (event) => {
        await failOpen(log, "session context", () => {
          if (sessions.isIgnored(event.sessionID)) return
          const text = headerText(h, event.sessionID)
          if (text) event.messages.push({ role: "user", content: [{ type: "text", text }] } as unknown as (typeof event.messages)[number])
        })
      }),
    )

    registrations.push(
      await ctx.session.hook("compaction", async (event) => {
        await failOpen(log, "session compaction", () => {
          const text = compactionText(h, event.sessionID)
          if (text) event.messages.push({ role: "user", content: [{ type: "text", text }] } as unknown as (typeof event.messages)[number])
        })
      }),
    )
  } catch (err) {
    log.error(`plugin start failed, harness disabled: ${errorText(err)}`)
    await cleanup()
    return
  }

  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
        const e = event as { type: string; data?: { sessionID?: string; parentID?: string; title?: string } }
        if (e.type !== "session.created" || !e.data) continue
        await failOpen(log, "session.created", () => sessions.created({ id: e.data!.sessionID, parentID: e.data!.parentID, title: e.data!.title }))
      }
    } catch (err) {
      if (!abort.signal.aborted) log.error(`event subscription ended: ${errorText(err)}`)
    }
  })()

  return cleanup
}

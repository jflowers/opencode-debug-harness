import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { join } from "node:path"
import plugin from "../src/index"
import { harnessSharedState } from "../src/shared-state"
import { appendNote, insideWorktree, setup } from "../src/v2"
import { makeRepo, REPRO } from "./fixture"

setDefaultTimeout(60_000)
const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c()
})

type Hook = (event: any) => Promise<void> | void

/** A stand-in for v2's plugin context: records what setup registers. */
function fakeContext(directory: string, options: Record<string, unknown>, existing: { agents?: Record<string, any> } = {}) {
  const tools = new Map<string, any>()
  const agents = new Map<string, any>(Object.entries(existing.agents ?? {}))
  const commands = new Map<string, any>()
  const skills = new Map<string, any>()
  const hooks = new Map<string, Hook>()
  const prompts: any[] = []
  const events: any[] = []
  let wake: (() => void) | undefined
  let disposed = 0
  const registration = { dispose: async () => void disposed++ }
  const ctx = {
    location: { directory },
    options,
    tool: {
      transform: async (cb: any) => (cb({ get: (n: string) => tools.get(n), add: (t: any) => tools.set(t.name, t) }), registration),
      hook: async (name: string, cb: Hook) => (hooks.set(`tool.${name}`, cb), registration),
    },
    agent: {
      transform: async (cb: any) => (
        cb({
          get: (id: string) => agents.get(id),
          update: (id: string, fn: (a: any) => void) => {
            const a = agents.get(id) ?? { id, name: id, mode: "primary", hidden: false, permissions: [] }
            fn(a)
            agents.set(id, a)
          },
        }),
        registration
      ),
    },
    command: { transform: async (cb: any) => (cb({ add: (c: any) => commands.set(c.name, c) }), registration) },
    skill: { transform: async (cb: any) => (cb({ get: (id: string) => skills.get(id), add: (s: any) => skills.set(s.id, s) }), registration) },
    shell: { hook: async (name: string, cb: Hook) => (hooks.set(`shell.${name}`, cb), registration) },
    session: {
      hook: async (name: string, cb: Hook) => (hooks.set(`session.${name}`, cb), registration),
      prompt: async (input: any) => void prompts.push(input),
    },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          while (!signal.aborted) {
            if (events.length) yield events.shift()
            else await new Promise<void>((r) => (wake = r))
          }
        },
      }),
    },
  }
  return {
    ctx: ctx as never,
    tools,
    agents,
    commands,
    skills,
    prompts,
    hook: (name: string) => hooks.get(name)!,
    emit: async (event: unknown) => {
      events.push(event)
      wake?.()
      await Bun.sleep(10)
    },
    disposed: () => disposed,
  }
}

const call = { codemode: false, agent: "build", messageID: "m" }

test("the default export is one package for both versions: v1's server(), v2's id and setup()", () => {
  expect(plugin.id).toBe("debug-harness")
  expect(typeof plugin.server).toBe("function")
  expect((plugin as { setup?: unknown }).setup).toBe(setup)
})

test("v2: registers the tools, agent, command and skill, and stays inert until debug_open", async () => {
  const repo = makeRepo()
  cleanups.push(() => repo.cleanup())
  const f = fakeContext(repo.dir, { stateDir: repo.state, baselineRuns: 1 }, { agents: { debugger: { id: "debugger", name: "debugger", mode: "subagent", description: "mine", hidden: false, permissions: [] } } })
  const cleanup = (await setup(f.ctx))!
  let cleaned = false
  cleanups.push(async () => void (cleaned || (await cleanup())))

  expect([...f.tools.keys()].filter((n) => n.startsWith("debug_"))).toHaveLength(14)
  expect(f.tools.get("debug_open").input).toMatchObject({ type: "object", required: expect.arrayContaining(["symptom", "repro"]) })
  expect(f.tools.get("debug_open").options).toEqual({ codemode: false })
  // The user's own debugger entry wins field by field; the bundled prompt fills the gap.
  const dbg = f.agents.get("debugger")
  expect(dbg.system).toContain("You are a debugger.")
  expect(dbg.description).toBe("mine")
  expect(dbg.mode).toBe("subagent")
  expect(f.commands.has("debug")).toBe(true)
  expect(f.skills.get("debug-loop")).toMatchObject({ id: "debug-loop", name: "debug-loop" })
  expect(f.skills.get("debug-loop").content).toContain("# Debug loop")

  const total = join(repo.dir, "src/total.ts")
  const before = (tool: string, input: unknown, sessionID = "s1", id = `c-${Math.random()}`) => f.hook("tool.execute.before")({ ...call, tool, input, sessionID, id })
  const context = async (sessionID: string) => {
    const event = { sessionID, agent: "build", system: [], messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: {}, options: {} }
    await f.hook("session.context")(event)
    return event.messages
  }
  const shellEnv = async (cwd = repo.dir) => {
    const event = { command: "ls", cwd, timeout: 1, shell: "bash", env: {} as Record<string, string | undefined> }
    await f.hook("shell.create.before")(event)
    return event.env
  }

  // Inert: nothing is blocked, injected or exported.
  await before("write", { path: total, content: "x" })
  await before("shell", { command: "git reset --hard" })
  expect(await context("s1")).toHaveLength(1)
  expect(await shellEnv()).toEqual({})

  const execute = (name: string, input: unknown, sessionID = "s1") => f.tools.get(name).execute(input, { ...call, sessionID, id: "t" })
  expect((await execute("debug_open", { symptom: "total() drops the first item", repro: REPRO })).content).toContain("Opened")

  await expect(before("write", { path: total, content: "x" })).rejects.toThrow(/Edits are blocked/)
  await expect(before("shell", { command: "git reset --hard" })).rejects.toThrow(/git history/)
  await before("shell", { command: "cat src/total.ts" })
  expect(JSON.stringify(await context("s1"))).toContain("[debug-harness] Investigation")
  expect(await context("s-unrelated")).toHaveLength(1)
  expect((await shellEnv()).DEBUG_HARNESS_INVESTIGATION).toBeString()
  expect(await shellEnv("/")).toEqual({})

  // Another session's edit goes through with a note on its result.
  await before("write", { path: total, content: "x" }, "s-unrelated", "c-foreign")
  const after = { ...call, tool: "write", input: {}, sessionID: "s-unrelated", id: "c-foreign", status: "completed", result: { content: "Wrote file" } }
  await f.hook("tool.execute.after")(after)
  expect(after.result.content).toContain("Wrote file\n\n[debug-harness] Note: investigation")

  // Subagents inherit, supervisor side sessions don't.
  await f.emit({ type: "session.created", data: { sessionID: "child", parentID: "s1", title: "sub" } })
  await f.emit({ type: "session.created", data: { sessionID: "audit", parentID: "s1", title: "supervisor-audit @ x" } })
  await expect(before("write", { path: total, content: "x" }, "child")).rejects.toThrow(/Edits are blocked/)
  await before("write", { path: total, content: "x" }, "audit")

  // /debug continues the open investigation.
  await f.commands.get("debug").execute({ sessionID: "s1", prompt: { text: "it broke" }, delivery: "queue" })
  expect(f.prompts.at(-1)).toMatchObject({ sessionID: "s1", delivery: "queue" })
  expect(f.prompts.at(-1).text).toContain("An investigation is already open")
  await f.commands.get("debug").execute({ sessionID: "s-new", prompt: { text: "it broke" }, delivery: "queue" })
  expect(f.prompts.at(-1).text).toContain("Start a debugging investigation for: it broke")

  // Compaction keeps the state.
  const compaction = { sessionID: "s1", messages: [] as unknown[], system: [] }
  await f.hook("session.compaction")(compaction)
  expect(JSON.stringify(compaction.messages)).toContain("Debug investigation state")

  await cleanup()
  cleaned = true
  expect(f.disposed()).toBe(9) // 4 transforms, 2 tool hooks, the shell hook, 2 session hooks
  expect(harnessSharedState().loadsByDirectory.get(repo.dir)?.size ?? 0).toBe(0)
})

test("v2: a second copy for the same directory registers nothing", async () => {
  const repo = makeRepo()
  cleanups.push(() => repo.cleanup())
  harnessSharedState().loadsByDirectory.set(repo.dir, new Set(["file:///other/copy/v2.ts"]))
  cleanups.push(() => harnessSharedState().loadsByDirectory.delete(repo.dir))
  const f = fakeContext(repo.dir, { stateDir: repo.state })
  expect(await setup(f.ctx)).toBeUndefined()
  expect(f.tools.size).toBe(0)
})

test("v2 helpers: notes go after either result shape; shells outside the work tree are left alone", () => {
  expect(appendNote({ content: "out" }, "n").content).toBe("out\n\nn")
  expect(appendNote({ content: [{ type: "text", text: "out" }] }, "n").content).toEqual([
    { type: "text", text: "out" },
    { type: "text", text: "n" },
  ])
  expect(appendNote({}, "n").content).toBe("n")
  expect(insideWorktree("/r", "/r", undefined)).toBe(true)
  expect(insideWorktree("/r", "/r/sub", "..")).toBe(true)
  expect(insideWorktree("/r", "/r", "/r/a/b")).toBe(true)
  expect(insideWorktree("/r", "/r", "/tmp")).toBe(false)
  expect(insideWorktree("/r", "/r", "../r2")).toBe(false)
})

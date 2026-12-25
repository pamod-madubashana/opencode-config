
// Model router: picks the best currently-available model per agent tier at
// startup, so subagents never pin a model ID that the free catalog has dropped.
// Tiers: heavy (planners/reviewers), code (pro/refactor agents), fast (explore/research).
// Ranking: tool-call support required; deprecated excluded; free-only when any free
// model qualifies (falls back to the full pool otherwise). Tiers get distinct picks
// when enough models qualify, so agents don't all collapse onto one model.
//
// Catalog sources, in order:
//   1. ~/.cache/opencode/models.json — synchronous, so it works inside the config hook.
//   2. https://opencode.ai/inference/go/v1/models — limited-time unlimited free models
//      (cost 0 + go.monthly_usage null), excluding go.limited_regions models.
//   3. client.provider.list(...) — background refinement. The config hook runs during
//      init, when the server call can time out, so it must never gate startup.
//
// The cache holds every provider on models.dev (200+) and lists models that are no
// longer actually served (e.g. beam-free), so ranking is scoped both to providers
// the config references and to the last live-verified availability set persisted by
// a successful client.provider.list(...) call. That prevents pinning a cache-only
// model before the live refresh completes, and filters out region-restricted models
// that the Go endpoint advertises but this install cannot call.
//
// Progress is appended to <data>/opencode/log/model-router.log, which remains
// the source of truth. Console output is suppressed by default to avoid a TUI
// startup glitch; set OPENCODE_MODEL_ROUTER_VERBOSE=1 to mirror to stderr.

import { readFileSync, statSync, appendFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { homedir } from "node:os"

const AGENT_TIER = {
  plan: "heavy",
  coordinator: "heavy",
  reviewer: "heavy",
  "python-reviewer": "heavy",
  "ops-reviewer": "heavy",
  "swarm-planner": "heavy",
  "python-pro": "code",
  "rust-pro": "code",
  "go-pro": "code",
  "kotlin-pro": "code",
  "typescript-pro": "code",
  refactorer: "code",
  "ops-specialist": "code",
  explore: "fast",
  archaeologist: "fast",
  "swarm-researcher": "fast",
  "swarm-worker": "fast",
  "readme-maintainer": "fast",
  "wiki-curator": "fast",
}

const DEFAULT_TIER = "code"
const CATALOG_TIMEOUT_MS = 5_000
const VERIFIED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000
const GO_MODELS_URL = "https://opencode.ai/inference/go/v1/models"

const cachePath = () =>
  process.env.XDG_CACHE_HOME
    ? `${process.env.XDG_CACHE_HOME}/opencode/models.json`
    : `${homedir()}/.cache/opencode/models.json`

const verifiedPath = () =>
  process.env.XDG_CACHE_HOME
    ? `${process.env.XDG_CACHE_HOME}/opencode/model-router-verified.json`
    : `${homedir()}/.cache/opencode/model-router-verified.json`

const goFreePath = () =>
  process.env.XDG_CACHE_HOME
    ? `${process.env.XDG_CACHE_HOME}/opencode/model-router-go-free.json`
    : `${homedir()}/.cache/opencode/model-router-go-free.json`

const logPath = () =>
  process.env.XDG_DATA_HOME
    ? `${process.env.XDG_DATA_HOME}/opencode/log/model-router.log`
    : `${homedir()}/.local/share/opencode/log/model-router.log`

const log = (msg) => {
  const verbose = process.env.OPENCODE_MODEL_ROUTER_VERBOSE
  if (verbose && !["0", "false", "no", "off"].includes(verbose.toLowerCase())) {
    console.warn(`[model-router] ${msg}`)
  }
  try {
    appendFileSync(logPath(), `[${new Date().toISOString()}] ${msg}\n`)
  } catch {
    // logging must never break plugin load
  }
}

const writeState = (path, data) => {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ updatedAt: new Date().toISOString(), ...data }))
  } catch (e) {
    log(`state write failed (${path}): ${e}`)
  }
}

const readState = (path) => {
  try {
    const json = JSON.parse(readFileSync(path, "utf8"))
    if (Date.now() - Date.parse(json.updatedAt ?? 0) > VERIFIED_MAX_AGE_MS) return null
    return json
  } catch {
    return null
  }
}

const isFree = (m) => (m.cost?.input ?? 1) === 0 && (m.cost?.output ?? 1) === 0

const modelRef = (value) => {
  if (typeof value === "string") return value
  if (value && typeof value === "object" && value.providerID && value.model) {
    return `${value.providerID}/${value.model}`
  }
  return undefined
}

const modelKey = (value) => {
  const ref = modelRef(value)
  if (!ref) return undefined
  const i = ref.search(/[#~]/)
  return i >= 0 ? ref.slice(0, i) : ref
}

const withTimeout = (promise) => {
  let timeout
  const timedOut = new Promise((_, reject) => {
    timeout = setTimeout(
      () => reject(new Error(`catalog request timed out after ${CATALOG_TIMEOUT_MS}ms`)),
      CATALOG_TIMEOUT_MS,
    )
  })

  return Promise.race([promise, timedOut]).finally(() => clearTimeout(timeout))
}

const score = (m, tier) => {
  const ctx = Math.min(m.limit?.context ?? 0, 400_000) / 400_000
  const out = Math.min(m.limit?.output ?? 0, 32_000) / 32_000
  const free = isFree(m) ? 1 : 0
  const reason = m.reasoning ? 1 : 0
  const flashish = /flash|lightning|mini|small|nano/i.test(m.id) ? 1 : 0

  if (tier === "heavy") return reason * 40 + ctx * 30 + out * 25 + free * 5 - flashish * 15
  if (tier === "code") return ctx * 35 + out * 25 + reason * 15 + free * 20 - flashish * 5
  return flashish * 35 + free * 30 + ctx * 10 + out * 5 + reason * 5
}

const rank = (models, preferredProvider, tier) => {
  const eligible = models.filter((m) => m.tool_call !== false && m.status !== "deprecated")
  const free = eligible.filter(isFree)
  const pool = free.length ? free : eligible

  return pool
    .map((m) => ({
      ref: `${m.providerID}/${m.id}`,
      score: score(m, tier) + (m.providerID === preferredProvider ? 5 : 0),
    }))
    .sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref))
}

const pickTiers = (models, preferredProvider) => {
  const used = new Set()
  const picks = {}
  for (const tier of ["heavy", "code", "fast"]) {
    const candidate = rank(models, preferredProvider, tier).find((r) => !used.has(r.ref))
    if (candidate) {
      picks[tier] = candidate.ref
      used.add(candidate.ref)
    }
  }
  return picks
}

const toCatalog = (providers, verified, goFree) => {
  const models = []
  const available = new Set()

  for (const p of providers) {
    for (const [id, m] of Object.entries(p.models ?? {})) {
      const ref = `${p.id}/${id}`
      if (m.tool_call === false || m.status === "deprecated") continue
      if (verified && !verified.has(ref)) continue
      models.push({ ...m, id, providerID: p.id })
      available.add(ref)
    }
  }

  for (const m of goFree ?? []) {
    const ref = `${m.providerID}/${m.id}`
    if (verified && !verified.has(ref)) continue
    if (models.some((x) => `${x.providerID}/${x.id}` === ref)) continue
    models.push(m)
    available.add(ref)
  }

  const preferred = providers.find((p) => p.id === "opencode")?.id ?? providers[0]?.id
  return {
    available,
    count: models.length,
    picks: pickTiers(models, preferred),
  }
}

const describe = (p) => `heavy=${p.heavy} code=${p.code} fast=${p.fast}`

const goFreeModels = (json) => {
  const data = Array.isArray(json) ? json : json?.data
  if (!Array.isArray(data)) throw new Error("Go models response missing data array")

  const models = []
  const skipped = []
  for (const m of data) {
    const price = m.cost?.text
    const unlimited =
      (price?.input?.price ?? 1) === 0 &&
      (price?.output?.price ?? 1) === 0 &&
      m.go?.monthly_usage === null
    if (
      m.type !== "chat" ||
      m.status === "deprecated" ||
      m.capabilities?.tools?.supported !== true ||
      !unlimited
    ) {
      continue
    }
    if (m.go?.limited_regions === true) {
      skipped.push(`${m.id}(region-limited)`)
      continue
    }
    models.push({
      id: m.id,
      providerID: "opencode",
      name: m.name,
      tool_call: true,
      reasoning: m.capabilities?.reasoning?.supported === true,
      limit: { context: m.limit?.context ?? 0, output: m.limit?.output ?? 0 },
      cost: { input: 0, output: 0 },
    })
  }
  if (skipped.length) log(`go-free skipped: ${skipped.join(", ")}`)
  return models
}

export default async ({ client, directory }) => {
  let picks = { heavy: undefined, code: undefined, fast: undefined }
  let available = new Set()
  let usable = null
  let verified = readState(verifiedPath())?.available
  verified = Array.isArray(verified) && verified.length ? new Set(verified) : null
  let goFree = readState(goFreePath())?.models ?? []

  // Providers this install can actually call: those already referenced by the
  // config (agent models, model/small_model) plus explicit `provider:` entries.
  const referencedProviders = (cfg) => {
    const set = new Set()
    const add = (ref) => {
      const key = modelKey(ref)
      if (key) {
        const i = key.indexOf("/")
        if (i > 0) set.add(key.slice(0, i))
      }
    }

    add(cfg?.model)
    add(cfg?.small_model)
    for (const map of [cfg?.agent, cfg?.agents]) {
      for (const entry of Object.values(map ?? {})) {
        if (entry && typeof entry === "object") add(entry.model)
      }
    }
    for (const key of Object.keys(cfg?.provider ?? {})) set.add(key)
    for (const key of Object.keys(cfg?.providers ?? {})) set.add(key)

    if (!set.size) set.add("opencode") // built-in free provider needs no credentials
    return set
  }

  const apply = (cfg, providers, source) => {
    if (!usable) usable = referencedProviders(cfg)

    const inScope = providers.filter((p) => usable.has(p.id))
    if (!inScope.length) {
      log(
        `${source}: none of the ${providers.length} catalog providers are usable (scope=[${[...usable].join(",")}]) — leaving models untouched`,
      )
      return
    }

    const next = toCatalog(inScope, verified, goFree)
    picks = next.picks
    available = next.available

    let changed = 0
    for (const map of [cfg?.agent, cfg?.agents]) {
      if (!map || typeof map !== "object") continue
      for (const [name, entry] of Object.entries(map)) {
        if (!entry || typeof entry !== "object") continue
        const tier = AGENT_TIER[name] ?? DEFAULT_TIER
        const ref = picks[tier]
        if (!ref || entry.model === ref) continue
        entry.model = ref
        changed++
        log(`${name} -> ${ref} (tier=${tier})`)
      }
    }

    if (!changed) {
      log(`${source}: no cfg.agent/agents map to route`)
    }

    if (typeof cfg?.small_model === "string" && !available.has(modelKey(cfg.small_model)) && picks.fast) {
      log(`small_model ${cfg.small_model} missing/deprecated -> ${picks.fast}`)
      cfg.small_model = picks.fast
    }

    const rootKey = modelKey(cfg?.model)
    if (rootKey && !available.has(rootKey) && picks.code) {
      log(`model ${cfg.model} missing/deprecated -> ${picks.code}`)
      cfg.model = picks.code
    }

    log(
      `${source}: catalog=${next.count} providers=${inScope.length}/${providers.length} scope=[${[...usable].join(",")}] verified=${verified ? verified.size : "none"} go_free=${goFree.length} ${describe(picks)} agents_changed=${changed}`,
    )
  }

  const cacheProviders = () => {
    const path = cachePath()
    const json = JSON.parse(readFileSync(path, "utf8"))
    const providers = Object.entries(json).map(([id, p]) => ({ id, models: p?.models ?? {} }))
    if (!providers.length) throw new Error("cache catalog empty")

    let mtime = "unknown"
    try {
      mtime = statSync(path).mtime.toISOString()
    } catch {
      // stat is informational only
    }
    return { providers, mtime }
  }

  const liveProviders = async () => {
    const res = await withTimeout(client.provider.list({ query: { directory } }))
    const payload = res?.data ?? res
    const providers = payload?.all ?? []
    if (!providers.length) throw new Error("provider list returned no providers")
    return providers
  }

  const fetchGoFree = async () => {
    const res = await withTimeout(fetch(GO_MODELS_URL))
    if (!res.ok) throw new Error(`Go models HTTP ${res.status}`)
    return goFreeModels(await res.json())
  }

  return {
    config: async (cfg) => {
      try {
        const { providers, mtime } = cacheProviders()
        apply(cfg, providers, `cache(${mtime})`)
      } catch (e) {
        log(`cache read failed: ${e}`)
      }

      // Best-effort background refinement. Never awaited: the config hook runs
      // during startup and a pending server call here blocks (or times out) init.
      liveProviders()
        .then((providers) => {
          const next = new Set()
          for (const p of providers) {
            for (const [id, m] of Object.entries(p.models ?? {})) {
              if (m.tool_call !== false && m.status !== "deprecated") next.add(`${p.id}/${id}`)
            }
          }
          verified = next
          writeState(verifiedPath(), { available: [...next] })
          apply(cfg, providers, "live")
        })
        .catch((e) => log(`live refresh failed: ${e}`))

      fetchGoFree()
        .then((models) => {
          goFree = models
          writeState(goFreePath(), { models })
          log(`go-free discovered: ${models.map((m) => m.id).join(", ") || "none"}`)
          const liveFree = verified
            ? models.filter((m) => verified.has(`${m.providerID}/${m.id}`))
            : []
          if (liveFree.length) {
            log(`go-free live-available: ${liveFree.map((m) => m.id).join(", ")}`)
            apply(cfg, [{ id: "opencode", models: {} }], "go-free")
          } else {
            log("go-free: none of the unlimited free models are live-available in this region")
          }
        })
        .catch((e) => log(`go-free refresh failed: ${e}`))
    },
  }
}

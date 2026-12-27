import { accessSync, constants as fsConstants } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join } from "node:path"
import type { AgyPluginOptions } from "../constants.ts"

export interface ResolvedBinary {
  readonly path: string
  readonly source: "option" | "env" | "path" | "standard" | "fallback"
}

function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function resolveAgyBinary(
  options: AgyPluginOptions = {},
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): ResolvedBinary | undefined {
  if (options.agyPath && isExecutable(options.agyPath)) {
    return { path: options.agyPath, source: "option" }
  }

  for (const key of ["OPENCODE_AGY_PATH", "AGY_PATH"]) {
    const value = env[key]?.trim()
    if (value && isExecutable(value)) {
      return { path: value, source: "env" }
    }
  }

  const pathEntries = (env.PATH ?? "").split(delimiter).filter(Boolean)
  for (const dir of pathEntries) {
    const candidate = join(dir, "agy")
    if (isExecutable(candidate)) {
      return { path: candidate, source: "path" }
    }
  }

  const standardCandidates = [
    join(home, ".local", "bin", "agy"),
    join(home, ".antigravity", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ]
  for (const candidate of standardCandidates) {
    if (isExecutable(candidate)) {
      return { path: candidate, source: "standard" }
    }
  }

  const migrationFallback = join(
    home,
    "Library",
    "Application Support",
    "Antigravity Picker 2.6.6",
    "bridge",
    "cli-check",
    "agy",
  )
  if (isExecutable(migrationFallback)) {
    return { path: migrationFallback, source: "fallback" }
  }

  return undefined
}

export function buildAgyEnv(
  options: AgyPluginOptions = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  const customHome = options.agyHome ?? baseEnv.OPENCODE_AGY_HOME
  if (customHome) {
    env.HOME = customHome
    env.TMPDIR = customHome
  }
  return env
}

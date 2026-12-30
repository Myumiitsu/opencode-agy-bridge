import { AcpSessionManager, type SessionHost } from "../acp/sessions.ts"
import type { AgyPluginOptions } from "../constants.ts"
import { createAgyAgent, type AgyAgent } from "./agent.ts"
import type { CatalogModel } from "./catalog.ts"

export type { SessionHost, SessionRunRequest, StepEvent } from "../acp/sessions.ts"

export class AgySessionManager extends AcpSessionManager {
  declare readonly agent: AgyAgent

  constructor(cwd: string, options: AgyPluginOptions, host: SessionHost = {}) {
    super(createAgyAgent(options), cwd, options, host)
  }

  setCatalog(models: readonly CatalogModel[], binaryPath?: string): void {
    this.agent.catalog = models
    if (binaryPath) this.agent.binaryPath = binaryPath
  }
}

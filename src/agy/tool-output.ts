import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * `agy` shows the model nothing from an MCP result above roughly 10,000 characters: it saves the
 * output to its own private folder and returns only a path. Stay below that limit.
 */
export const MAX_INLINE_RESULT_BYTES = 9_500
const PREVIEW_HEAD_BYTES = 6_000
const PREVIEW_TAIL_BYTES = 2_000

/** Keeps full copies of oversized tool results for as long as one `agy` worker lives. */
export class ToolOutputStore {
  private dir: string | undefined
  private count = 0

  /** Returns small results unchanged, and larger ones as a preview that points to a full copy. */
  fit(text: string): string {
    const bytes = Buffer.from(text, "utf8")
    if (bytes.byteLength <= MAX_INLINE_RESULT_BYTES) return text

    const head = headSlice(bytes)
    const tail = tailSlice(bytes)
    const omittedFrom = head.split("\n").length + (head.endsWith("\n") ? 0 : 1)
    const path = this.save(text)
    const rest = path
      ? `Full output: ${path} (omitted part starts near line ${omittedFrom}). If you need it, grep that file or read it with offset and limit, about 100 lines at a time.`
      : "If you need the omitted part, request a smaller range or a narrower query."
    return `${head}\n\n[... middle of a ${bytes.byteLength}-byte result omitted. ${rest} ...]\n\n${tail}`
  }

  clear(): void {
    if (!this.dir) return
    rmSync(this.dir, { recursive: true, force: true })
    this.dir = undefined
  }

  private save(text: string): string | undefined {
    try {
      if (!this.dir) {
        const parent = join(realpathSync(tmpdir()), "opencode")
        mkdirSync(parent, { recursive: true })
        this.dir = mkdtempSync(join(parent, "agy-bridge-"))
      }
      const path = join(this.dir, `result-${++this.count}.txt`)
      writeFileSync(path, text, { mode: 0o600 })
      return path
    } catch {
      return undefined
    }
  }
}

function headSlice(bytes: Buffer): string {
  // Dropping replacement characters at the cut avoids showing half of a multi-byte character.
  const text = bytes.subarray(0, PREVIEW_HEAD_BYTES).toString("utf8").replace(/\uFFFD+$/, "")
  const lineEnd = text.lastIndexOf("\n")
  return lineEnd > text.length / 2 ? text.slice(0, lineEnd + 1) : text
}

function tailSlice(bytes: Buffer): string {
  const text = bytes.subarray(bytes.byteLength - PREVIEW_TAIL_BYTES).toString("utf8").replace(/^\uFFFD+/, "")
  const lineStart = text.indexOf("\n")
  return lineStart !== -1 && lineStart < text.length / 2 ? text.slice(lineStart + 1) : text
}

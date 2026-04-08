import type { SoulDocument } from '@soulid/core'
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'fs'
import { join, basename } from 'path'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ClaudeCodeAdapterOptions {
  /** Project root (where CLAUDE.md lives). Defaults to process.cwd() */
  projectPath?: string
  /** Namespace for soul_id generation. Defaults to 'soulid' */
  namespace?: string
  /** Fields to override after parsing */
  overrides?: Partial<SoulDocument>
}

export interface ClaudeCodeWorkspace {
  /** CLAUDE.md — primary entry point (soul entry) */
  claudeMd?: string
  /** .memory/*.md — topic files loaded on demand */
  topicFiles: Record<string, string>  // filename → content
  /** CLAUDE.local.md — machine-local overrides (not committed) */
  claudeLocalMd?: string
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/**
 * Read raw files from a Claude Code project.
 *
 * Architecture based on RFC-SOULID-0003 Claude Code adapter:
 *   CLAUDE.md          → soul entry point (identity + instructions)
 *   .memory/*.md       → topic files (on-demand context, pointer-index)
 *   CLAUDE.local.md    → local overrides (gitignored)
 */
export function readWorkspace(opts: ClaudeCodeAdapterOptions = {}): ClaudeCodeWorkspace {
  const base = opts.projectPath ?? process.cwd()

  const read = (file: string): string | undefined => {
    const p = join(base, file)
    return existsSync(p) ? readFileSync(p, 'utf8') : undefined
  }

  // Read .memory/ topic files
  const topicFiles: Record<string, string> = {}
  const memoryDir = join(base, '.memory')
  if (existsSync(memoryDir)) {
    for (const f of readdirSync(memoryDir)) {
      if (f.endsWith('.md') || f.endsWith('.json')) {
        const content = readFileSync(join(memoryDir, f), 'utf8')
        topicFiles[f] = content
      }
    }
  }

  return {
    claudeMd:      read('CLAUDE.md'),
    topicFiles,
    claudeLocalMd: read('CLAUDE.local.md'),
  }
}

// ---------------------------------------------------------------------------
// Parse helpers
// ---------------------------------------------------------------------------

function extractHeadingSection(md: string, heading: string): string {
  const re = new RegExp(`## ${heading}[\\s\\S]*?(?=\\n## |$)`, 'i')
  return md.match(re)?.[0] ?? ''
}

function extractBullets(text: string): string[] {
  return [...text.matchAll(/^\s*[-*]\s+(.+)/gm)]
    .map(m => m[1].replace(/\*\*/g, '').trim())
    .filter(Boolean)
}

function slugify(s: string): string {
  return s.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')  // strip accents
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
}

function firstSentence(md: string): string {
  return md
    .replace(/^#.*$/mg, '')
    .replace(/\[.*?\]\(.*?\)/g, '')
    .replace(/`[^`]+`/g, '')
    .replace(/\n+/g, ' ')
    .match(/[A-Z][^.!?]{10,}[.!?]/)?.[0]
    ?.trim() ?? ''
}

// ---------------------------------------------------------------------------
// Capability inference from Claude Code project context
// ---------------------------------------------------------------------------

const CAP_KEYWORDS: Record<string, string[]> = {
  web_search:      ['websearch', 'web_search', 'brave', 'tavily', 'search'],
  browser:         ['browser', 'playwright', 'puppeteer', 'selenium', 'cdp'],
  code:            ['bash', 'exec', 'shell', 'run_command', 'code_execution'],
  memory:          ['.memory', 'memory/', 'pointer-index', 'MEMORY.md'],
  github:          ['github', 'gh cli', 'pull request', 'issue'],
  docker:          ['docker', 'container', 'compose'],
  kubernetes:      ['kubernetes', 'kubectl', 'k8s', 'helm'],
  terraform:       ['terraform', 'infra', 'iac'],
  database:        ['postgres', 'mysql', 'sqlite', 'database', 'sql'],
  api:             ['rest api', 'graphql', 'openapi', 'swagger'],
  testing:         ['jest', 'pytest', 'vitest', 'test suite', 'unit test'],
  typescript:      ['typescript', '.ts', 'tsconfig'],
  python:          ['python', '.py', 'pip', 'pyproject'],
  mcp:             ['mcp', 'model context protocol', 'mcp server'],
}

function inferCapabilities(workspace: ClaudeCodeWorkspace): string[] {
  const fullText = [
    workspace.claudeMd,
    workspace.claudeLocalMd,
    ...Object.values(workspace.topicFiles),
  ].join('\n').toLowerCase()

  return Object.entries(CAP_KEYWORDS)
    .filter(([, kws]) => kws.some(k => fullText.includes(k.toLowerCase())))
    .map(([cap]) => cap)
}

// ---------------------------------------------------------------------------
// fromWorkspace — parse Claude Code project → SoulDocument
// ---------------------------------------------------------------------------

/**
 * Parse a Claude Code project into a partial Soul Document.
 *
 * File mapping (SOUL ID v0.3 spec — Claude Code adapter):
 *   CLAUDE.md          → soul entry (name, purpose, values, capabilities)
 *   .memory/*.md       → lineage.topics (pointer-index)
 *   CLAUDE.local.md    → local context (not included in soul doc)
 *
 * @example
 * const doc = fromWorkspace({ projectPath: '/path/to/project' })
 */
export function fromWorkspace(opts: ClaudeCodeAdapterOptions = {}): Partial<SoulDocument> {
  const base    = opts.projectPath ?? process.cwd()
  const ns      = opts.namespace ?? 'soulid'
  const ws      = readWorkspace(opts)

  // --- Defaults ---
  let name       = basename(base)         // fallback: directory name
  let archetype  = 'assistant'
  let purpose    = ''
  let values: string[]       = ['helpfulness', 'precision', 'safety']
  let capabilities: string[] = []

  // --- Parse CLAUDE.md ---
  if (ws.claudeMd) {
    // Name: first H1 or "You are X" pattern
    const h1 = ws.claudeMd.match(/^#\s+(.+)/m)?.[1]?.trim()
    const youAre = ws.claudeMd.match(/you\s+are\s+(?:a\s+)?([A-Z][a-zA-Z\s-]{2,30})/i)?.[1]?.trim()
    if (h1)     name = h1
    else if (youAre) name = youAre

    // Purpose: first meaningful sentence
    purpose = firstSentence(ws.claudeMd)

    // Values: bullets under ## Values, ## Principles, ## Core
    const valSection =
      extractHeadingSection(ws.claudeMd, 'Values') ||
      extractHeadingSection(ws.claudeMd, 'Principles') ||
      extractHeadingSection(ws.claudeMd, 'Core')
    const parsedValues = extractBullets(valSection)
      .map(v => slugify(v.split('.')[0].split(' ').slice(0, 3).join(' ')))
      .filter(Boolean)
    if (parsedValues.length) values = parsedValues

    // Capabilities from CLAUDE.md keywords
    capabilities = inferCapabilities(ws)
  }

  // --- Memory: pointer-index over .memory/ topic files ---
  const topicPaths = Object.keys(ws.topicFiles)
  const memory = {
    type: 'persistent' as const,
    backend: 'file' as const,
    strategy: 'pointer-index',
    index_file: 'CLAUDE.md',
    topic_dir: '.memory',
    topics: topicPaths,
  }

  // --- Lineage ---
  const lineage = {
    origin: `${ns}:${slugify(name)}:v1`,
    created_at: new Date().toISOString().split('T')[0],
    source: base,
    topic_count: topicPaths.length,
  }

  // --- Runtime hints (Claude Code adapter, per RFC-0003) ---
  const runtime_hints = {
    preferred_runtime: 'claude-code',
    soul_file: 'CLAUDE.md',
    identity_file: 'CLAUDE.md',
    memory_index: 'CLAUDE.md',
    memory_strategy: 'pointer-index',
    topic_dir: '.memory',
    capabilities_source: 'CLAUDE.md',
    lifecycle_hooks: {
      on_session_start: 'read CLAUDE.md, lazy-load .memory/<topic>.md on demand',
      on_session_end:   'grep transcripts for identifiers, write .memory/<topic>.md',
      on_migration:     'export soul.json, import via soulid CLI',
    },
    strict_write_discipline: true,   // never rewrite full history
    grep_over_reload: true,          // grep transcripts, never full reload
  }

  const doc: Partial<SoulDocument> = {
    soul_id:       `${ns}:${slugify(name)}:v1:001` as any,
    name,
    archetype:     slugify(archetype),
    purpose:       purpose || `${name} — Claude Code AI agent`,
    values,
    capabilities,
    memory:        memory as any,
    lineage:       lineage as any,
    runtime_hints: runtime_hints as any,
    ...opts.overrides,
  }

  return doc
}

// ---------------------------------------------------------------------------
// toWorkspace — write Soul Document back into CLAUDE.md identity header
// ---------------------------------------------------------------------------

/**
 * Inject a Soul Document identity block at the top of CLAUDE.md.
 * Adds a <!-- soul_id: xxx --> comment + identity section.
 * Safe: only prepends, never overwrites existing content below the block.
 */
export function toWorkspace(
  doc: Partial<SoulDocument>,
  opts: ClaudeCodeAdapterOptions = {}
): void {
  const base       = opts.projectPath ?? process.cwd()
  const claudePath = join(base, 'CLAUDE.md')

  const existing = existsSync(claudePath)
    ? readFileSync(claudePath, 'utf8')
    : ''

  // Strip any previous soul block
  const stripped = existing
    .replace(/<!-- soul:start -->[\s\S]*?<!-- soul:end -->\n*/m, '')
    .trimStart()

  const block = [
    '<!-- soul:start -->',
    `<!-- soul_id: ${doc.soul_id ?? ''} -->`,
    `<!-- adapter: claude-code | soulid.io -->`,
    '',
    '## Soul Identity',
    '',
    `- **Name:** ${doc.name ?? 'unknown'}`,
    `- **Soul ID:** \`${doc.soul_id ?? ''}\``,
    `- **Archetype:** ${doc.archetype ?? 'assistant'}`,
    `- **Purpose:** ${doc.purpose ?? ''}`,
    `- **Values:** ${(doc.values as string[] | undefined)?.join(', ') ?? ''}`,
    '',
    '<!-- soul:end -->',
    '',
  ].join('\n')

  writeFileSync(claudePath, block + stripped)
}

// ---------------------------------------------------------------------------
// initMemoryDir — scaffold .memory/ topic files
// ---------------------------------------------------------------------------

/**
 * Create a .memory/ directory with starter topic files if it doesn't exist.
 * Based on the Claude Code architecture revealed in the 2026-03-31 leak.
 */
export function initMemoryDir(
  opts: ClaudeCodeAdapterOptions & { topics?: string[] } = {}
): void {
  const base      = opts.projectPath ?? process.cwd()
  const memDir    = join(base, '.memory')
  const topics    = opts.topics ?? ['identity', 'decisions', 'context', 'todos']

  if (!existsSync(memDir)) mkdirSync(memDir, { recursive: true })

  for (const topic of topics) {
    const path = join(memDir, `${topic}.md`)
    if (!existsSync(path)) {
      writeFileSync(path, `# ${topic.charAt(0).toUpperCase() + topic.slice(1)}\n\n_Topic file — loaded on demand._\n`)
    }
  }

  // Add .gitignore for local overrides
  const giPath = join(base, '.gitignore')
  const giContent = existsSync(giPath) ? readFileSync(giPath, 'utf8') : ''
  if (!giContent.includes('CLAUDE.local.md')) {
    writeFileSync(giPath, giContent + '\nCLAUDE.local.md\n')
  }
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

export { type SoulDocument } from '@soulid/core'

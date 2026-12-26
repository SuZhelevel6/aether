import { z } from 'zod'

export const VaultConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  root_path: z.string().min(1),
  include_dirs: z.array(z.string()).default([]),
  exclude_patterns: z.array(z.string()).default(['.git/**', '.obsidian/**']),
})

export const RunnerTemplateSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
})

export const PermissionsSchema = z.object({
  check_roots: z.array(z.string().min(1)).default([]),
  check_commands: z.record(z.string(), z.object({
    program: z.string().min(1), args: z.array(z.string()).default([]), cwd: z.string().min(1),
  })).default({}),
  allow_headless: z.boolean().default(false),
  max_concurrent: z.number().int().min(1).max(16).default(2),
  max_daily: z.number().int().min(1).max(1000).default(12),
})

export const AetherConfigSchema = z.object({
  permissions: PermissionsSchema.default(PermissionsSchema.parse({})),
  server: z
    .object({
      host: z.string().default('127.0.0.1'),
      port: z.number().int().min(1024).max(65535).default(7520),
    })
    .default({ host: '127.0.0.1', port: 7520 }),
  vaults: z.array(VaultConfigSchema).default([]),
  writeback_mode: z.enum(['reviewed', 'preview_only']).default('reviewed'),
  session_archives: z.array(z.object({
    host: z.enum(['cursor', 'claude', 'dsh']),
    dir: z.string().trim().min(1),
  })).default([]),
  headless_runners: z
    .object({
      default: z.string().default('claude'),
      runners: z.record(z.string(), RunnerTemplateSchema).default({}),
    })
    .default({ default: 'claude', runners: {} }),
})

export const ArtifactCheckSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['file_exists', 'json_fields', 'markdown_headings', 'command_exit_zero']),
  path: z.string().optional(),
  non_empty_paths: z.array(z.string()).optional(),
  required_headings: z.array(z.string()).optional(),
  command: z.string().optional(),
  cwd: z.string().optional(),
  timeout_sec: z.number().positive().max(300).optional(),
})

export const KnowledgeLinkSchema = z
  .object({
    ref: z.string().optional(),
    tag: z.string().optional(),
  })
  .refine((v) => Boolean(v.ref || v.tag), {
    message: 'Knowledge link must specify at least ref or tag',
  })

export const FanoutSchema = z.object({
  enabled: z.boolean().default(false),
  items_from: z.string().optional(),
  item_var: z.string().default('item'),
  require_all_items: z.boolean().default(true),
  allow_partial_fail: z.boolean().default(false),
})

export const NodeGuardSchema = z
  .object({
    checkpoint: z.enum(['auto', 'human']).default('auto'),
    max_visits: z.number().int().min(1).max(20).optional(),
    constraints: z.array(z.string()).default([]),
    checks: z.array(ArtifactCheckSchema).default([]),
  })
  .default({ checkpoint: 'auto', constraints: [], checks: [] })

export const WorkflowNodeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  permission: z.enum(['readonly', 'mutating']).default('readonly'),
  action: z.string().min(1),
  fanout: FanoutSchema.optional(),
  baseline_keys: z.array(z.string()).default([]),
  knowledge: z.array(KnowledgeLinkSchema).default([]),
  outputs: z.array(z.string()).default([]),
  guard: NodeGuardSchema,
})

export const WorkflowEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  when: z.string().optional(),
  default: z.boolean().optional(),
  backtrack: z.boolean().optional(),
  max_triggers: z.number().int().min(1).max(10).optional(),
  label: z.string().optional(),
})

export const WorkflowSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  summary: z.string().default(''),
  entry_node: z.string().min(1),
  limits: z
    .object({
      max_node_visits: z.number().int().min(1).max(20).default(3),
      max_backtracks_per_edge: z.number().int().min(1).max(10).default(2),
    })
    .default({ max_node_visits: 3, max_backtracks_per_edge: 2 }),
  inputs: z
    .array(
      z.object({
        key: z.string().min(1),
        required: z.boolean().optional(),
        default: z.string().optional(),
        description: z.string().optional(),
      }),
    )
    .default([]),
  global_constraints: z.array(z.string()).default([]),
  nodes: z.array(WorkflowNodeSchema).min(1),
  edges: z.array(WorkflowEdgeSchema).default([]),
})

export const BaselineAssetRepoSchema = z.object({
  id: z.string().min(1),
  path: z.string().min(1),
})

export const BaselineSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().default(''),
  labels: z.record(z.string(), z.string()).default({}),
  paths: z.record(z.string(), z.string()).default({}),
  assets: z
    .object({
      git_repos: z.array(BaselineAssetRepoSchema).default([]),
      log_archives: z.array(BaselineAssetRepoSchema).default([]),
    })
    .default({ git_repos: [], log_archives: [] }),
  modules: z.record(z.string(), z.string()).default({}),
  conventions: z.record(z.string(), z.string()).default({}),
  vars: z.record(z.string(), z.unknown()).default({}),
  secrets: z.record(z.string(), z.string()).optional(),
})

export const RejectionItemSchema = z.object({
  id: z.string().min(1),
  scope: z.enum(['global', 'baseline', 'workflow_node']).default('workflow_node'),
  workflow_id: z.string().optional(),
  node_id: z.string().optional(),
  baseline_id: z.string().optional(),
  title: z.string().min(1),
  reason: z.string().min(1),
  source_proposal_id: z.string().optional(),
  created_at: z.string(),
  active: z.boolean().default(true),
})

export const RejectionsFileSchema = z.object({
  rejections: z.array(RejectionItemSchema).default([]),
})

export const SubItemResultSchema = z.object({
  item_id: z.string().min(1),
  status: z.enum(['done', 'skipped', 'failed']),
  finding: z.string().default(''),
  reason: z.string().optional(),
})

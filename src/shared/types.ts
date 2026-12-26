export interface VaultConfig {
  id: string
  name: string
  root_path: string
  include_dirs: string[]
  exclude_patterns: string[]
}

export interface RunnerTemplate {
  command: string
  args: string[]
  env?: Record<string, string>
}

export interface SessionArchive {
  host: AssetSessionRecord['host_type']
  dir: string
}

export interface Permissions {
  check_roots: string[]
  check_commands: Record<string, { program: string; args: string[]; cwd: string }>
  allow_headless: boolean
  max_concurrent: number
  max_daily: number
}

export interface AetherConfig {
  permissions: Permissions
  server: {
    host: string
    port: number
  }
  vaults: VaultConfig[]
  session_archives: SessionArchive[]
  writeback_mode: 'reviewed' | 'preview_only'
  headless_runners: {
    default: string
    runners: Record<string, RunnerTemplate>
  }
}

export interface WorkflowInputDef {
  key: string
  required?: boolean
  default?: string
  description?: string
}

export type ArtifactCheckKind = 'file_exists' | 'json_fields' | 'markdown_headings' | 'command_exit_zero'

export interface ArtifactCheckDef {
  id: string
  kind: ArtifactCheckKind
  path?: string
  non_empty_paths?: string[]
  required_headings?: string[]
  command?: string
  cwd?: string
  timeout_sec?: number
}

export interface KnowledgeLinkDef {
  ref?: string
  tag?: string
}

export interface FanoutDef {
  enabled: boolean
  items_from?: string
  item_var?: string
  require_all_items?: boolean
  allow_partial_fail?: boolean
}

export interface NodeGuardDef {
  checkpoint: 'auto' | 'human'
  max_visits?: number
  constraints?: string[]
  checks: ArtifactCheckDef[]
}

export interface WorkflowNodeDef {
  id: string
  name: string
  permission: 'readonly' | 'mutating'
  action: string
  fanout?: FanoutDef
  baseline_keys: string[]
  knowledge: KnowledgeLinkDef[]
  outputs: string[]
  guard: NodeGuardDef
}

export interface WorkflowEdgeDef {
  from: string
  to: string
  when?: string
  default?: boolean
  backtrack?: boolean
  max_triggers?: number
  label?: string
}

export interface WorkflowLimitsDef {
  max_node_visits: number
  max_backtracks_per_edge: number
}

export interface WorkflowDef {
  id: string
  name: string
  summary: string
  entry_node: string
  limits: WorkflowLimitsDef
  inputs: WorkflowInputDef[]
  global_constraints: string[]
  nodes: WorkflowNodeDef[]
  edges: WorkflowEdgeDef[]
}

export interface WorkflowRecord {
  id: string
  name: string
  summary: string
  file_path: string
  file_hash: string
  raw_yaml: string
  parsed: WorkflowDef
  updated_at: string
  layout?: Record<string, { x: number; y: number }>
}

export interface BaselineAssetRepo {
  id: string
  path: string
}

export interface BaselineDef {
  id: string
  name: string
  description?: string
  labels?: Record<string, string>
  paths?: Record<string, string>
  assets?: {
    git_repos?: BaselineAssetRepo[]
    log_archives?: BaselineAssetRepo[]
  }
  modules?: Record<string, string>
  conventions?: Record<string, string>
  vars?: Record<string, unknown>
  secrets?: Record<string, string>
}

export interface BaselineRecord {
  id: string
  name: string
  description: string
  file_path: string
  file_hash: string
  raw_yaml: string
  merged: BaselineDef
  updated_at: string
}

export type RejectionScope = 'global' | 'baseline' | 'workflow_node'

export interface RejectionItem {
  id: string
  scope: RejectionScope
  workflow_id?: string
  node_id?: string
  baseline_id?: string
  title: string
  reason: string
  source_proposal_id?: string
  created_at: string
  active: boolean
}

export interface KbDocumentRecord {
  doc_id: string
  vault_id: string
  rel_path: string
  abs_path: string
  title: string
  tags: string[]
  file_hash: string
  mtime_ms: number
  line_count: number
  synced_at: string
}

export interface KbChunkRecord {
  chunk_id: string
  short_id: string
  doc_id: string
  vault_id?: string
  rel_path?: string
  level: number
  heading: string
  trigger_text: string
  content: string
  start_line: number
  end_line: number
  content_fingerprint: string
  score?: number
}

export type TaskStatus = 'ready' | 'running' | 'needs_you' | 'blocked' | 'completed' | 'cancelled'
export type TaskPolicy = 'interactive' | 'non_destructive'
export type CheckStatus = 'pass' | 'fail' | 'not_run'

export interface SubItemResult {
  item_id: string
  status: 'done' | 'skipped' | 'failed'
  finding: string
  reason?: string
}

export interface VisitCounts {
  nodes: Record<string, number>
  edges: Record<string, number>
  extra_node_quota?: Record<string, number>
}

export interface DecisionTicket {
  request_id: string
  expected_revision: number
}

export interface StepBinding extends DecisionTicket {
  node_id: string | null
  attempt: number
}

// Only a checkpoint or loop decision may carry an unaccepted submission.
export type PendingDecision =
  | { kind: 'checkpoint' | 'loop'; target: string | null; outcome?: string;
      draft: Record<string, unknown>; summary: string; workflow_hash: string; baseline_hash: string | null }
  | { kind: 'write'; workflow_hash: string; baseline_hash: string | null }
  | { kind: 'retry' | 'unblock' | 'interrupted' | 'legacy' }

export interface TaskRecord {
  id: string
  revision: number
  attempt: number
  pending: PendingDecision | null
  title: string
  mode: 'workflow' | 'freeform'
  workflow_id: string | null
  baseline_id: string | null
  status: TaskStatus
  wait_reason: string | null
  policy: TaskPolicy
  current_node_id: string | null
  inputs: Record<string, string>
  outputs: Record<string, Record<string, unknown>>
  visit_counts: VisitCounts
  depends_on: string[]
  source: string
  created_at: string
  updated_at: string
}

export interface TaskEventRecord {
  seq: number
  task_id: string
  node_id: string | null
  event_type: string
  payload: Record<string, unknown>
  actor: 'agent' | 'human_web' | 'human_cli' | 'system'
  created_at: string
}

export interface TaskCheckResultRecord {
  id: number
  attempt: number
  task_id: string
  node_id: string
  check_id: string
  status: CheckStatus
  detail: string
  checked_at: string
}

export interface GitSnapshotRecord {
  id: string
  task_id: string
  node_id: string
  phase: 'before' | 'after'
  repo_path: string
  ref_name: string
  commit_sha: string
  dirty_files_count: number
  created_at: string
}

export type ProposalActionType = 'append_section' | 'replace_section' | 'new_doc'

export interface MemoryProposalRecord {
  id: string
  task_id: string | null
  workflow_id: string | null
  node_id: string | null
  baseline_id: string | null
  title: string
  action_type: ProposalActionType
  vault_id: string
  target_rel_path: string
  target_heading: string | null
  proposed_markdown: string
  trigger_text: string | null
  evidence_summary: string
  base_file_hash: string | null
  status: 'pending' | 'approved' | 'rejected'
  created_at: string
  reviewed_at: string | null
}

export interface AssetLogRecord {
  id: string
  archive_id: string
  dir_name: string
  abs_path: string
  mtime_ms: number
  has_summary: boolean
  has_clusters: boolean
  has_report: boolean
  app_version: string | null
  sdk_version: string | null
  summary_excerpt: string
  indexed_at: string
}

export interface AssetSessionRecord {
  id: string
  host_type: 'cursor' | 'claude' | 'dsh'
  session_path: string
  title: string
  mtime_ms: number
  excerpt: string
  indexed_at: string
}

export interface GitCommitSummary {
  sha: string
  short_sha: string
  author: string
  date: string
  subject: string
  files: string[]
}

export interface AutomationRecord {
  id: string
  name: string
  cron_expr: string | null
  enabled: boolean
  allow_overlap: boolean
  timeout_sec: number
  workflow_id: string
  baseline_id: string | null
  runner_id: string
  inputs: Record<string, string>
  prompt_override: string
  policy: TaskPolicy
  last_run_at: string | null
  next_run_at: string | null
  created_at: string
}

export type AutomationRunStatus =
  | 'running'
  | 'paused_needs_you'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'interrupted'
  | 'skipped_overlap'
  | 'incomplete'
  | 'unverified'
  | 'stopped'
  | 'skipped_limit'

export interface AutomationRunRecord {
  task_status?: TaskStatus
  process_status?: 'running' | 'exited' | 'failed' | 'skipped' | 'interrupted'
  verification?: 'pending' | 'checked' | 'human' | 'reported'
  id: string
  automation_id: string
  task_id: string | null
  status: AutomationRunStatus
  pid: number | null
  exit_code: number | null
  log_path: string
  started_at: string
  finished_at: string | null
}

export interface SynthesizedBrief {
  blocked?: boolean
  omitted?: number
  evidence_refs?: string[]
  markdown: string
  estimated_tokens: number
  matched_kb_items: Array<{
    short_id: string
    chunk_id: string
    heading: string
    trigger_text: string
    rel_path: string
  }>
  matched_rejections: RejectionItem[]
  resolved_fanout_items: string[]
}

export interface SseEnvelope {
  stream_id: string
  seq: number
  type:
    | 'connected'
    | 'sync:resync_required'
    | 'task:updated'
    | 'proposal:updated'
    | 'vault:synced'
    | 'graph:updated'
    | 'automation:updated'
    | 'automation:log'
  payload: Record<string, unknown>
  timestamp: string
}

export interface OverviewResponse {
  status: 'ok'
  version: string
  uptime_sec: number
  event_seq: number
  aether_home: string
  counts: {
    needs_you_tasks: number
    ready_tasks: number
    running_tasks: number
    blocked_tasks: number
    completed_tasks: number
    pending_proposals: number
    workflows: number
    baselines: number
    kb_documents: number
    kb_chunks: number
    active_rejections: number
    asset_logs: number
    asset_sessions: number
    automations: number
  }
  vaults: Array<{
    id: string
    name: string
    root_path: string
    exists: boolean
    doc_count: number
    chunk_count: number
    last_synced_at: string | null
  }>
}

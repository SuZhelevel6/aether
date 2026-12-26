import { admin, mcp } from './local-client.js'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { resolveAetherPaths } from '../src/server/config.js'
import { startAetherDaemon } from '../src/server/daemon.js'
import { ensureDaemonRunningWithLock } from '../src/server/mcp/stdio-proxy.js'

test('HTTP and MCP only expose opted-in sessions and ignore previous on-disk indexes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-session-'))
  const paths = resolveAetherPaths(tmp)
  const archives = join(tmp, 'archives')
  let daemon: RunningDaemonType | undefined
  try {
    const old = new DatabaseSync(paths.dbPath)
    old.exec(`
      CREATE TABLE asset_sessions (title TEXT);
      INSERT INTO asset_sessions VALUES ('previous session');
      CREATE TABLE asset_logs (dir_name TEXT);
      INSERT INTO asset_logs VALUES ('previous logs');
    `)
    old.close()
    mkdirSync(archives)
    writeFileSync(join(archives, 'example.jsonl'), JSON.stringify({ message: 'Example session '.repeat(6) }))

    const aetherHome = tmp
    for (const enabled of [false, true, false]) {
      const session_archives = enabled ? [{ host: 'claude', dir: archives }] : []
      writeFileSync(paths.configPath, JSON.stringify({ session_archives }))
      daemon = await startAetherDaemon({ aetherHome: tmp, portOverride: 0, enableCron: false, enableWatchers: false })
      const scan = await fetch(`${daemon.baseUrl}/api/assets/scan`, { method: 'POST', headers: { ...admin(aetherHome) } })
      assert.deepEqual(await scan.json(), { logs_indexed: 0, sessions_indexed: Number(enabled) })
      const api = await fetch(`${daemon.baseUrl}/api/assets/sessions`, { headers: admin(aetherHome) })
      const sessions = (await api.json() as { items: unknown[] }).items
      assert.equal(sessions.length, Number(enabled))
      assert.deepEqual(daemon.store.queryAssetLogs(), [])

      const client = new Client({ name: 'session-test', version: '1.0.0' })
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon.baseUrl}/mcp`), mcp(aetherHome)))
        const result = await client.callTool({
          name: 'aether_asset_query',
          arguments: { asset_type: 'session_archive', refresh: true },
        })
        const payload = JSON.parse((result.content as Array<{ text: string }>)[0].text)
        assert.equal(payload.count, Number(enabled))
        if (enabled) assert.match(payload.items[0].title, /Example session/)
      } finally {
        await client.close()
      }
      await daemon.shutdown()
      daemon = undefined
    }

    const check = new DatabaseSync(paths.dbPath, { readOnly: true })
    assert.equal(check.prepare('SELECT title FROM asset_sessions').get()?.title, 'previous session')
    assert.equal(check.prepare('SELECT dir_name FROM asset_logs').get()?.dir_name, 'previous logs')
    check.close()
  } finally {
    await daemon?.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Module 5: aetherd HTTP/SSE, MCP Streamable HTTP full workflow, human security guard & cold-start lock', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aether-m5-'))
  let daemon: Awaited<ReturnType<typeof startAetherDaemon>> | null = null

  try {
    const vaultDir = join(tmp, 'Vault')
    mkdirSync(join(vaultDir, '示例', '文档'), { recursive: true })
    writeFileSync(
      join(vaultDir, '示例', '文档', '缓存问题清单.md'),
      '# 缓存问题清单\n\n## ①已解：清空缓存失败\n\n**现象：** 出现错误 E101。\n',
      'utf8',
    )

    const aetherHome = join(tmp, 'home')
    daemon = await startAetherDaemon({
      aetherHome,
      portOverride: 0,
      vaultOverride: vaultDir,
      enableWatchers: false,
      enableCron: false,
      enableInitialAssetScan: false,
    })

    // 1. Verify /api/overview
    const ovRes = await fetch(`${daemon.baseUrl}/api/overview`, { headers: admin(aetherHome) })
    assert.equal(ovRes.status, 200)
    const ov = (await ovRes.json()) as { counts: Record<string, number> }
    assert.equal(ov.counts.workflows, 2)
    assert.equal(ov.counts.kb_documents, 1)

    // 2. Verify unauthenticated curl POST without x-aether-web / x-aether-cli is rejected with 403 HUMAN_ONLY
    const unauthPost = await fetch(`${daemon.baseUrl}/api/vault/reindex`, { method: 'POST' })
    assert.equal(unauthPost.status, 403)

    // 3. Connect real MCP SDK Client over Streamable HTTP (/mcp)
    const mcpClient = new Client({ name: 'test-host', version: '1.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(`${daemon.baseUrl}/mcp`), mcp(aetherHome))
    await mcpClient.connect(transport)

    const toolsList = await mcpClient.listTools()
    const toolNames = toolsList.tools.map((t) => t.name)
    assert.ok(toolNames.includes('aether_ready'))
    assert.ok(toolNames.includes('aether_start'))
    assert.ok(toolNames.includes('aether_kb_search'))
    assert.ok(toolNames.includes('aether_kb_read'))
    assert.ok(toolNames.includes('aether_propose_memory'))
    assert.ok(!toolNames.includes('aether_approve'), 'MCP must NOT expose human approval write tool')

    // Call aether_kb_search & aether_kb_read
    const searchRes = await mcpClient.callTool({
      name: 'aether_kb_search',
      arguments: { query: '清空缓存' },
    })
    const searchText = (searchRes.content as Array<{ text: string }>)[0].text
    const searchJson = JSON.parse(searchText) as { items: Array<{ id: string; trigger_text: string }> }
    assert.ok(searchJson.items.length >= 1)
    assert.ok(searchJson.items[0].trigger_text.includes('E101'))

    const readRes = await mcpClient.callTool({
      name: 'aether_kb_read',
      arguments: { id: searchJson.items[0].id },
    })
    assert.ok((readRes.content as Array<{ text: string }>)[0].text.includes('## ①已解'))

    // Call aether_start on wf_summary -> n_list -> n_summary (human checkpoint)
    const startRes = await mcpClient.callTool({
      name: 'aether_start',
      arguments: {
        title: 'Test Digest Run',
        workflow_id: 'wf_summary',
      },
    })
    const startMeta = JSON.parse((startRes.content as Array<{ text: string }>)[0].text.split('\n\n---\n\n')[0]) as {
      task_id: string; node_id: string; attempt: number; expected_revision: number
    }
    assert.ok(startMeta.task_id.startsWith('tsk_'))

    // Advance step 1 -> step 2
    const step1Res = await mcpClient.callTool({
      name: 'aether_step_done',
      arguments: {
        task_id: startMeta.task_id,
        request_id: 'collect', node_id: startMeta.node_id, attempt: startMeta.attempt, expected_revision: startMeta.expected_revision,
        summary: 'Collected 2 tasks',
        outputs: { titles: ['topic1'] },
      },
    })

    // Propose memory into Staging
    const propRes = await mcpClient.callTool({
      name: 'aether_propose_memory',
      arguments: {
        task_id: startMeta.task_id,
        title: '②已解：缓存重试规则',
        action_type: 'append_section',
        target_rel_path: '示例/文档/缓存问题清单.md',
        proposed_markdown: '**现象：** 新案例总结。',
        evidence_summary: 'Verified in test',
      },
    })
    const propJson = JSON.parse((propRes.content as Array<{ text: string }>)[0].text) as { proposal_id: string }
    assert.ok(propJson.proposal_id.startsWith('prop_'))

    // Complete step 2 -> hits checkpoint: human -> enters needs_you
    const step1 = JSON.parse((step1Res.content as Array<{ text: string }>)[0].text.split('\n\n---\n\n')[0])
    const step2Res = await mcpClient.callTool({
      name: 'aether_step_done',
      arguments: {
        task_id: startMeta.task_id,
        request_id: 'summary', node_id: step1.node_id, attempt: step1.attempt, expected_revision: step1.expected_revision,
        summary: 'Proposed 1 memory',
        outputs: { summary: 'done' },
      },
    })
    const step2Json = JSON.parse((step2Res.content as Array<{ text: string }>)[0].text) as { result: string }
    assert.equal(step2Json.result, 'needs_you')

    const detail = await fetch(daemon.baseUrl + '/api/tasks/' + startMeta.task_id, { headers: { ...admin(aetherHome) } })
    const { decision } = await detail.json() as { decision: Record<string, unknown> }
    const approveHttp = await fetch(`${daemon.baseUrl}/api/tasks/${startMeta.task_id}/approve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admin(aetherHome) },
      body: JSON.stringify({ ...decision, note: 'Approved from web test' }),
    })
    assert.equal(approveHttp.status, 200)
    const approvedData = (await approveHttp.json()) as { completed: boolean }
    assert.equal(approvedData.completed, true)

    await mcpClient.close()

    // 3b. Verify visual Constellation structured baseline update (no hand-edited YAML) & Chinese brief rendering
    const smartParsed = (await import('../src/shared/baseline-labels.js')).parseSmartEntryInput(
      '提交检查：提交时需要检查代码设计是否满足高内聚/低耦合/易扩展的架构要求',
      '',
    )
    assert.equal(smartParsed.label, '提交检查')
    assert.ok(smartParsed.value.includes('高内聚/低耦合'))

    const blListRes = await (await fetch(`${daemon.baseUrl}/api/baselines`, { headers: admin(aetherHome) })).json()
    const demoBl = blListRes.baselines.find((b: { id: string }) => b.id === 'demo')
    const putBlRes = await fetch(`${daemon.baseUrl}/api/baselines/demo`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...admin(aetherHome) },
      body: JSON.stringify({
        parsed: {
          ...demoBl.merged,
          labels: { ...(demoBl.merged.labels ?? {}), 'conventions.submit_check': smartParsed.label },
          conventions: { ...(demoBl.merged.conventions ?? {}), submit_check: smartParsed.value },
        },
      }),
    })
    assert.equal(putBlRes.status, 200)
    const updatedBl = ((await putBlRes.json()) as { baseline: { raw_yaml: string } }).baseline
    assert.ok(updatedBl.raw_yaml.includes('提交检查'))

    const previewNodeRes = await fetch(`${daemon.baseUrl}/api/workflows/wf_review/preview-node`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...admin(aetherHome) },
      body: JSON.stringify({ node_id: 'n_check', baseline_id: 'demo' }),
    })
    const previewBrief = ((await previewNodeRes.json()) as { brief: { markdown: string } }).brief
    assert.ok(previewBrief.markdown.includes('**代码根目录**'), 'Brief must display human-readable Chinese label')

    // 4. Test concurrent cold-start lock coordination (5 callers -> spawnFn invoked at most once!)
    const lockPaths = resolveAetherPaths(join(tmp, 'lock-test'))
    let spawnCount = 0
    await daemon.shutdown()
    let delayedDaemon: Awaited<ReturnType<typeof startAetherDaemon>> | null = null

    try {
      // Reserve an ephemeral port by starting daemon inside the single winning lock callback
      let sharedBaseUrl = ''
      daemon = await startAetherDaemon({
        aetherHome: join(tmp, 'port-probe'),
        portOverride: 0,
        vaultOverride: vaultDir,
        enableWatchers: false,
        enableCron: false,
        enableInitialAssetScan: false,
      })
      const targetPort = daemon.port
      sharedBaseUrl = `http://127.0.0.1:${targetPort}`
      await daemon.shutdown()
      daemon = null

      await Promise.all(
        Array.from({ length: 5 }, () =>
          ensureDaemonRunningWithLock({
            paths: lockPaths,
            baseUrl: sharedBaseUrl,
            spawnDaemonFn: () => {
              spawnCount++
              void startAetherDaemon({
                aetherHome: lockPaths.homeDir,
                portOverride: targetPort,
                vaultOverride: vaultDir,
                enableWatchers: false,
                enableCron: false,
                enableInitialAssetScan: false,
              }).then((d) => {
                delayedDaemon = d
              })
            },
          }),
        ),
      )
      assert.equal(spawnCount, 1, 'Exclusive O_CREAT|O_EXCL lock must ensure only 1 process spawns aetherd')
    } finally {
      if (delayedDaemon) await (delayedDaemon as RunningDaemonType).shutdown()
    }
  } finally {
    if (daemon) await daemon.shutdown()
    rmSync(tmp, { recursive: true, force: true })
  }
})

type RunningDaemonType = Awaited<ReturnType<typeof startAetherDaemon>>

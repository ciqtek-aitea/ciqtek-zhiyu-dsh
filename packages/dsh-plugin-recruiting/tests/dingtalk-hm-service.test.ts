import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin
} from '../src/host/index.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { DingTalkHmService } from '../src/host/services/dingtalk-hm-service.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-dingtalk-hm-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('DingTalkHmService & Calibration Studio Sync (D03 / D04)', () => {
  it('D03: previews with 0 network calls, sends DM/group proactive asks, enforces cooldown & allowlist, and persists ask tracking', async () => {
    const dir = await makeTempDir()
    const envPath = path.join(dir, 'dingtalk-bridge.env')
    await fs.writeFile(
      envPath,
      [
        'DINGTALK_CLIENT_ID=ding_test_client_01',
        'DINGTALK_CLIENT_SECRET=ding_test_secret_xyz987',
        'DINGTALK_ROBOT_CODE=ding_test_client_01',
        'DINGTALK_ALLOWED_STAFF_IDS=staff-zp-1,staff-hm-2'
      ].join('\n'),
      { mode: 0o600 }
    )

    const sentPayloads: Array<{ url: string; body: Record<string, unknown> }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      if (url.endsWith('/v1.0/oauth2/accessToken')) {
        return new Response(JSON.stringify({ accessToken: 'dt_tok_123456', expireIn: 7200 }), {
          status: 200
        })
      }
      sentPayloads.push({ url, body })
      return new Response(JSON.stringify({ processQueryKey: 'pqk-001' }), { status: 200 })
    })

    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const service = new DingTalkHmService({
      configStore,
      envFilePath: envPath,
      dbPath: path.join(dir, 'dingtalk-bridge.sqlite'),
      envOverride: {},
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch,
      cooldownMs: 60_000
    })

    const status = await service.getStatus()
    expect(status.configured).toBe(true)
    expect(status.allowedStaffCount).toBe(2)
    expect(status.openAskCount).toBe(0)

    // 1. Allowlist blocks unauthorized staffId with 0 network calls
    const blockedAllow = await service.askHiringManager({
      targetType: 'dm',
      staffIds: ['staff-outside'],
      jobTitle: '硬件工程师（电镜研发）',
      questions: ['是否接受半导体检测设备背景？'],
      execute: true
    })
    expect(blockedAllow.ok).toBe(false)
    expect(blockedAllow.mode).toBe('allowlist_blocked')
    expect(fetchMock).not.toHaveBeenCalled()

    // 2. Default execute=false returns clean Markdown preview with 0 network calls
    const preview = await service.askHiringManager({
      targetType: 'dm',
      staffIds: ['staff-zp-1'],
      jobTitle: '硬件工程师（电镜研发）',
      questions: ['电镜研发经验是否可放宽至高端科学仪器？', '薪资范围与到岗急迫度？'],
      contextSummary: '校准台首轮出现多位 985 硬件候选人但缺电镜背景',
      execute: false
    })
    expect(preview.ok).toBe(true)
    expect(preview.mode).toBe('preview')
    expect(preview.markdown).toContain('硬件工程师（电镜研发）')
    expect(fetchMock).not.toHaveBeenCalled()

    // 3. execute=true sends DM via oToMessages/batchSend & persists open ask
    const sent = await service.askHiringManager({
      targetType: 'dm',
      staffIds: ['staff-zp-1'],
      jobTitle: '硬件工程师（电镜研发）',
      questions: ['电镜研发经验是否可放宽至高端科学仪器？'],
      topicRootId: 'root-topic-88',
      execute: true
    })
    expect(sent.ok).toBe(true)
    expect(sent.mode).toBe('sent')
    expect(sent.processQueryKeys).toEqual(['pqk-001'])
    expect(sentPayloads).toHaveLength(1)
    expect(sentPayloads[0]!.url).toContain('/v1.0/robot/oToMessages/batchSend')

    const statusAfter = await service.getStatus()
    expect(statusAfter.openAskCount).toBe(1)

    // 4. Immediate repeat ask on same target+job is blocked by anti-spam cooldown unless force=true
    const cooled = await service.askHiringManager({
      targetType: 'dm',
      staffIds: ['staff-zp-1'],
      jobTitle: '硬件工程师（电镜研发）',
      questions: ['再次追问'],
      execute: true
    })
    expect(cooled.ok).toBe(false)
    expect(cooled.mode).toBe('cooldown_blocked')
    expect(cooled.cooldownRemainingSec).toBeGreaterThan(0)

    // 5. Group send works cleanly via groupMessages/send
    const groupSent = await service.askHiringManager({
      targetType: 'group',
      openConversationId: 'cid-group-recruiting-1',
      jobTitle: '软件架构师',
      questions: ['是否接受远程面试？'],
      execute: true
    })
    expect(groupSent.ok).toBe(true)
    expect(groupSent.mode).toBe('sent')
    expect(sentPayloads[1]!.url).toContain('/v1.0/robot/groupMessages/send')
  })

  it('D04: exposes recruit_dingtalk_ask_hm, recruit_job_prompt_save (versioned + rollback), and GET /api/recruiting/dingtalk/status', async () => {
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'workbench')
    })
    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      const askTool = specs.find((s) => s.name === 'recruit_dingtalk_ask_hm')!
      const savePromptTool = specs.find((s) => s.name === 'recruit_job_prompt_save')!
      expect(askTool).toBeDefined()
      expect(savePromptTool).toBeDefined()

      // Preview via native tool
      const askOut = (await askTool.execute(
        {
          targetType: 'dm',
          staffIds: ['staff-1'],
          jobTitle: '嵌入式软件工程师',
          questions: ['是否要求 RTOS 量产经验？'],
          execute: false
        },
        {} as never
      )) as Record<string, unknown>
      expect(askOut.ok).toBe(true)
      expect(askOut.mode).toBe('preview')

      // Save v1 & v2 via recruit_job_prompt_save -> verify version increments & history preserved
      const v1 = (await savePromptTool.execute(
        {
          jobTitle: '嵌入式软件工程师',
          prompt: '硬门槛：985/211 本硕，3年以上嵌入式 C/C++ 经验。',
          platformKeywords: { zhilian: ['嵌入式', 'RTOS'], boss: ['嵌入式', 'STM32'] },
          calibrationStatus: 'calibrating',
          revisionSummary: '钉钉 HM 初版需求确认'
        },
        {} as never
      )) as Record<string, unknown>
      expect(v1.ok).toBe(true)
      expect(v1.version).toBe(1)

      const v2 = (await savePromptTool.execute(
        {
          jobKey: String(v1.jobKey),
          jobTitle: '嵌入式软件工程师',
          prompt: '硬门槛：985/211 本硕，3年以上嵌入式 C/C++ + FPGA 联动经验，排除纯应用层。',
          platformKeywords: { zhilian: ['嵌入式', 'FPGA'], liepin: ['嵌入式开发', '科学仪器'] },
          calibrationStatus: 'calibrated',
          revisionSummary: '钉钉 HM 二轮追问确认终稿'
        },
        {} as never
      )) as Record<string, unknown>
      expect(v2.ok).toBe(true)
      expect(v2.version).toBe(2)
      expect(v2.calibrationStatus).toBe('calibrated')

      // Confirm rollback to v1 works cleanly
      const rolled = await host.jobPromptStore.rollback(String(v1.jobKey), 1)
      expect(rolled.prompt).toContain('3年以上嵌入式 C/C++ 经验')

      // Verify GET /api/recruiting/dingtalk/status
      const statusRes = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/dingtalk/status'
      })
      expect(statusRes.status).toBe(200)
      const body = statusRes.body as { ok: boolean; data: { apiBase: string } }
      expect(body.ok).toBe(true)
      expect(body.data.apiBase).toBe('https://api.dingtalk.com')
    } finally {
      host.dispose()
    }
  })
})

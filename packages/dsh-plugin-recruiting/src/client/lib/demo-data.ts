import type {
  CaptureBatchView,
  DiagnosticReport,
  ReviewRoundFile,
  RoundSummary,
  ZhiyuReviewer
} from '../../shared/types.js'

export const DEMO_ROUND_ID = 'demo-lp-20261206-01'

export function isDemoRoundId(roundId: string | null | undefined): boolean {
  return Boolean(roundId && roundId.startsWith('demo-'))
}

export const DEMO_REVIEWERS: ZhiyuReviewer[] = [
  {
    userId: '8c12a09e-4b21-4e7a-91d2-001122334455',
    name: '张伟',
    department: '电镜研发一部',
    title: '高级软件经理',
    employeeNo: 'DJ0142',
    status: 'active'
  },
  {
    userId: '3f77d41b-8c10-4c92-a3e1-667788990011',
    name: '张伟',
    department: '供应链管理部',
    title: '采购主管',
    employeeNo: 'GY0891',
    status: 'active'
  },
  {
    userId: 'bf92b635-e859-4c52-9c9a-3822880901f8',
    name: '陈帆',
    department: '数字化转型部',
    title: '部门负责人',
    employeeNo: 'GYLZ0009',
    status: 'active'
  },
  {
    userId: '4a1e0f40-d08c-43d5-9093-a4245450c891',
    name: '景子君（工程师1）',
    department: '电镜光学研发部',
    title: '主任工程师',
    employeeNo: 'XN006',
    status: 'active'
  }
]

/**
 * Purely in-memory local demo round for UI/Visual QA rehearsal.
 * Strictly isolated from production Zhiyu writes.
 */
export function createDemoRound(): ReviewRoundFile {
  return {
    schemaVersion: 1,
    platform: 'liepin',
    roundId: DEMO_ROUND_ID,
    jobContext: {
      key: 'demo-job-industrial-sw',
      title: '高级工业软件工程师（演示样例）',
      requirements: '本科及以上（211/985优先），5年以上 C++/Qt 工业设备或科学仪器上位机开发经验',
      recruitmentType: 'social'
    },
    updatedAt: '2026-12-06T18:00:00+08:00',
    candidates: [
      {
        uid: 'demo-lp-01',
        name: '周明远',
        currentTitle: '高级上位机架构师',
        company: '苏州精测科学仪器',
        experienceYears: '7年',
        education: '本科 · 哈工大（985）',
        city: '合肥/苏州',
        salary: '28-34K',
        decision: 'recommend',
        score: 93,
        summary: '7年精密仪器 C++/Qt 上位机与实时图像采集架构经验，主导过扫描成像控制系统重构。',
        evidence: [
          {
            claim: '5年以上工业精密仪器 C++/Qt 上位机主程',
            sourceQuote:
              '2020.03-至今 苏州精测科学仪器：主导 SEM 配套实时成像与运动控制上位机（C++17 / Qt6 / gRPC），单帧采集延迟降至 12ms。'
          },
          {
            claim: '具备底层 FPGA/高速采集卡协议联调经验',
            sourceQuote:
              '独立设计 PCIe 采集卡 DMA 环形缓冲模块，解决高通量数据丢帧问题，稳定支持 7×24 连续产线运行。'
          }
        ],
        gaps: [],
        draftReason:
          '候选人本科 985，具备 7 年精密科学仪器上位机与实时控制开发经验，技术栈高度契合电镜控制软件场景，建议优先推进一面。',
        attachment: {
          kind: 'original_attachment',
          verified: true,
          localPath: null,
          sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          filename: '猎聘-周明远-高级工业软件工程师.pdf',
          sizeLabel: '418 KB',
          sourceUrl: 'tdoss.liepin.com/o/demo_zmy.pdf'
        },
        pushState: { status: 'not_pushed', requestId: null, batchId: null },
        resumeBlocks: [
          {
            period: '2020.03 - 至今',
            org: '苏州精测科学仪器有限公司 · 高级上位机架构师',
            detail:
              '负责电子束检测设备上位机系统架构设计与性能优化，带领 4 人小组完成 Qt5→Qt6 迁移及高帧率图像渲染管线升级。'
          }
        ]
      },
      {
        uid: 'demo-lp-03',
        name: '陈思源',
        currentTitle: 'C++ 高级工程师',
        company: '某医疗影像科技',
        experienceYears: '8年',
        education: '本科 · 东南大学（985）',
        city: '南京/合肥',
        salary: '30-35K',
        decision: 'recommend',
        score: 87,
        summary: '8年医疗影像设备重建与 C++/CUDA 加速经验，但目前仅有猎聘在线简历，缺本人 PDF 原件。',
        evidence: [
          {
            claim: '高性能成像渲染与 CUDA/OpenGL 加速',
            sourceQuote: '负责大型影像设备实时三维重建与低延迟显示界面开发，支持 4K 图像 60fps 渲染。'
          }
        ],
        gaps: ['缺少本人附件原件（仅在线简历），按策略 2 暂不可推送知遇，需人工索要本人 PDF 原件'],
        draftReason: '影像渲染经验突出，但因缺少本人附件原件已被系统锁定推送，建议先人工索要原件。',
        attachment: {
          kind: 'none',
          verified: false,
          localPath: null,
          sha256: null,
          filename: null,
          reason: '仅有猎聘在线简历，未上传本人 PDF 附件原件'
        },
        pushState: { status: 'not_pushed', requestId: null, batchId: null }
      },
      {
        uid: 'demo-lp-05',
        name: '王凯文',
        currentTitle: '资深客户端开发',
        company: '合肥某项目交付团队',
        experienceYears: '6年',
        education: '本科（院校未标注）',
        city: '合肥',
        salary: '22-26K',
        decision: 'review',
        score: 74,
        summary: '6年 Qt/C++ 桌面应用经验，简历未标注本科毕业院校；上次推送超时已进入未知态锁死。',
        evidence: [
          {
            claim: '具备 Qt 桌面界面与串口通信开发经验',
            sourceQuote: '2022-2025 参与工业监测桌面终端开发，熟悉 Qt Widgets、QML 与 SQLite 本地存储。'
          }
        ],
        gaps: ['简历未明确标注本科毕业院校，待人工核实'],
        draftReason: '具备 Qt 基础，当前推送事务处于未知态，请先只读对账确认远端状态。',
        attachment: {
          kind: 'original_attachment',
          verified: true,
          localPath: null,
          sha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          filename: '猎聘-王凯文-高级工业软件工程师.pdf',
          sizeLabel: '310 KB',
          sourceUrl: 'tdoss.liepin.com/o/demo_wkw.pdf'
        },
        pushState: {
          status: 'unknown',
          requestId: 'req_demo_20261206_8f3a',
          batchId: null,
          lastError: '知遇提交超时（退出码 4），状态未知已锁定原请求 ID'
        }
      }
    ]
  }
}

export function createDemoRoundSummary(round: ReviewRoundFile): RoundSummary {
  return {
    roundId: round.roundId,
    platform: round.platform,
    jobTitle: round.jobContext.title,
    jobKey: round.jobContext.key,
    updatedAt: round.updatedAt,
    candidateCount: round.candidates.length,
    recommendCount: round.candidates.filter((c) => c.decision === 'recommend').length,
    verifiedAttachmentCount: round.candidates.filter(
      (c) => c.attachment.kind === 'original_attachment' && c.attachment.verified
    ).length,
    pushedCount: round.candidates.filter((c) => c.pushState.status === 'succeeded').length,
    unknownCount: round.candidates.filter((c) => c.pushState.status === 'unknown').length
  }
}

/**
 * Purely in-memory 2-batch timeline rehearsal data (newest-first) exercising
 * collapsible timeline grouping + repeat-candidate historical snapshots.
 */
export function createDemoBatches(nowMs = Date.now()): CaptureBatchView[] {
  const demoRound = createDemoRound()
  const zhou = demoRound.candidates[0]!
  const chen = demoRound.candidates[1]!
  const wang = demoRound.candidates[2]!

  const batch2Time = new Date(nowMs - 18 * 60 * 1000).toISOString()
  const batch1Time = new Date(nowMs - 26 * 60 * 60 * 1000).toISOString()

  const batch2Id = 'demo-batch-02'
  const batch1Id = 'demo-batch-01'

  const batch2: CaptureBatchView = {
    batchId: batch2Id,
    batchNumber: 2,
    platform: 'liepin',
    jobTitle: demoRound.jobContext.title,
    roundId: demoRound.roundId,
    source: 'ai_turn',
    createdAt: batch2Time,
    updatedAt: batch2Time,
    candidateCount: 2,
    isLatest: true,
    candidates: [
      {
        ...zhou,
        roundId: demoRound.roundId,
        jobKey: demoRound.jobContext.key,
        jobTitle: demoRound.jobContext.title,
        platform: 'liepin',
        evaluationCount: 2,
        batchId: batch2Id,
        batchNumber: 2,
        capturedAt: batch2Time,
        occurrenceCount: 2,
        occurrenceIndex: 2
      },
      {
        ...chen,
        roundId: demoRound.roundId,
        jobKey: demoRound.jobContext.key,
        jobTitle: demoRound.jobContext.title,
        platform: 'liepin',
        evaluationCount: 1,
        batchId: batch2Id,
        batchNumber: 2,
        capturedAt: batch2Time,
        occurrenceCount: 1,
        occurrenceIndex: 1
      }
    ]
  }

  const batch1: CaptureBatchView = {
    batchId: batch1Id,
    batchNumber: 1,
    platform: 'liepin',
    jobTitle: demoRound.jobContext.title,
    roundId: demoRound.roundId,
    source: 'ai_turn',
    createdAt: batch1Time,
    updatedAt: batch1Time,
    candidateCount: 2,
    isLatest: false,
    candidates: [
      {
        ...zhou,
        decision: 'review',
        score: 86,
        summary: '首轮初筛历史快照：具备 7 年精密仪器上位机开发经验，复筛前待补充核验高速采集卡 DMA 联调细节。',
        evidence: [zhou.evidence[0]!],
        gaps: ['待补充核验 PCIe 采集卡底层联调经验（已在第 2 批复核通过）'],
        draftReason: '首轮初筛表现扎实，建议下一批复核高速采集与实时成像性能指标。',
        roundId: demoRound.roundId,
        jobKey: demoRound.jobContext.key,
        jobTitle: demoRound.jobContext.title,
        platform: 'liepin',
        evaluationCount: 2,
        batchId: batch1Id,
        batchNumber: 1,
        capturedAt: batch1Time,
        occurrenceCount: 2,
        occurrenceIndex: 1
      },
      {
        ...wang,
        roundId: demoRound.roundId,
        jobKey: demoRound.jobContext.key,
        jobTitle: demoRound.jobContext.title,
        platform: 'liepin',
        evaluationCount: 1,
        batchId: batch1Id,
        batchNumber: 1,
        capturedAt: batch1Time,
        occurrenceCount: 1,
        occurrenceIndex: 1
      }
    ]
  }

  return [batch2, batch1]
}

export function createDemoDiagnostics(): DiagnosticReport {
  return {
    checkedAt: '2026-12-06T20:00:00+08:00',
    allPassed: false,
    items: [
      {
        id: 'node',
        label: 'Node 24+ 运行时',
        status: 'pass',
        summary: '预览样例：Node v25.8.2 就绪（支持 node:sqlite）'
      },
      {
        id: 'liepin_cli',
        label: 'recruit-liepin 协议 CLI',
        status: 'pass',
        summary: '预览样例：已检测到 packages/liepin/bin/recruit-liepin.mjs'
      },
      {
        id: 'zhiyu',
        label: '知遇设备码授权',
        status: 'warn',
        summary: '预览样例：未发起真实设备码授权',
        remediation: '请在「知遇平台」Tab 登录 OneID 后点击「设备码授权」。'
      },
      {
        id: 'liepin',
        label: '猎聘会话与互斥通道',
        status: 'warn',
        summary: '预览样例：需在「猎聘」Tab 扫码登录后单向同步（绝不反向写 Cookie）',
        remediation: '请在「招聘渠道浏览器」猎聘 Tab 完成扫码并点击「单向同步登录态」。'
      }
    ]
  }
}

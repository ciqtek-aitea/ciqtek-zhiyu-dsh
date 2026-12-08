# 商店文案

App Store Connect 和 Google Play 上填的文字。主语言是简体中文，英文是第二语言。截图由 `integration_test/demo_tour_test.dart` 在演示电脑上截（见 `mobile/README.md`）。

## 简体中文

**名称**：DSH Bots

**副标题**（30 字以内）：在手机上带你的 AI 团队

**推广文本**（170 字以内）：
电脑上的 Bots 团队在做什么、在等你回答什么，手机上随时看、随时回。没有电脑也能先看演示。

**描述**：
DSH Bots 是 DeepSeek Harness 上 Bots 插件的手机客户端。手机经 SSH 或 Tailscale 连上装了 Bots 的电脑，面板上能做的事，手机上都能做：

- 聊天：和每个 bot 说话，发图片和文件，在讨论串里接着聊。
- 待处理：回答 bot 的提问，批准它要用的工具。
- 看板：卡片、项目和任务，开始、完成、停止、重试。
- 团队：雇用模板团队，新建 bot，改资料、技能、应用和定时任务。
- 记忆和用量：共享笔记、每个 bot 的记忆，各个 bot 用了多少。
- 通知：有提问、要审批、任务出错时推到手机。通知内容在电脑上加密，只有你的手机能解开。

没有电脑也可以先试：首屏点「先看看演示」，看一个虚构的团队怎么干活。

要连自己的电脑，电脑上需要装 DeepSeek Harness 和 Bots 插件 0.24 或更新的版本。App 不需要注册账号，也不收集你的数据。

**关键词**（100 字符以内，逗号分隔）：
AI,智能体,机器人,团队,看板,任务,助手,自动化,SSH,Tailscale,Bots,远程

**类别**：效率（第二类别：开发者工具）

## English

**Name**: DSH Bots

**Subtitle** (30 characters): Your AI team, in your pocket

**Promotional text** (170 characters):
See what your Bots team is doing and what it is waiting on you for, and answer from anywhere. No computer yet? Try the demo.

**Description**:
DSH Bots is the phone app for the Bots plugin of DeepSeek Harness. Connect your phone to the computer running Bots, over SSH or Tailscale, and do on the phone what the panel does:

- Chat: talk to each bot, send pictures and files, carry on in threads.
- Waiting: answer the bots' questions and approve the tools they want to use.
- Board: cards, projects and tasks; start, finish, stop, retry.
- Teams: hire a team from a template, add bots, edit profiles, skills, apps and scheduled tasks.
- Memory and usage: shared notes, each bot's memory, what each bot used.
- Notifications: questions, approvals and failed tasks reach your phone. They are encrypted on your computer, and only your phone can read them.

No computer at hand? Tap "Try the demo" on the first screen to watch a made-up team at work.

To connect your own computer, it needs DeepSeek Harness with the Bots plugin 0.24 or later. No account to sign up for; the app collects no data.

**Keywords** (100 characters):
AI,agent,bots,team,board,tasks,assistant,automation,SSH,Tailscale,remote

## 给审核的说明（App Review notes）

The app is a client for a program the user runs on their own computer (the Bots plugin of DeepSeek Harness). There is no account and no sign-in.

To review without a computer: on the first screen, tap "Try the demo" (先看看演示 in Chinese). It adds a "Demo computer" whose data the phone makes up itself, so every screen can be tried: Chats, Waiting (answer a question, approve a tool), Board, and More (teams, bot profiles, schedules, memory, usage, apps, settings). Nothing changed there is saved, and nothing is sent anywhere.

Notifications go through our relay (dshbots.cclsp.top) end-to-end encrypted: the computer encrypts each one for the phone, and the relay passes on only ciphertext to APNs.

## 隐私

- 隐私政策：https://dshbots.cclsp.top/privacy
- App Privacy 问卷：不收集数据（Data Not Collected）。推送令牌只用来送通知，交给用户自己的电脑和推送中转，中转不保存通知内容，也看不到内容。

## 已在 App Store Connect 里定下的（2026-12-07）

- 价格免费；上架 173 个国家和地区，不上中国大陆（要 AI 生成内容声明、安全评估和 ICP 备案）和法国（要交加密申报）。
- 年龄分级 4+；内容版权：不含第三方内容；App Privacy：不收集数据（已发布）。
- 出口合规：只用标准加密算法、不在法国上架，所以不用交文件；`Info.plist` 里写了 `ITSAppUsesNonExemptEncryption = NO`。
- 只上 iPhone，手动发布（审核通过后要自己点发布）。

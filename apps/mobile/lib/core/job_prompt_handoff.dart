import 'job_prompt_models.dart';
import 'recruiting_models.dart';

/// Builds a strictly tenant-neutral prefill command for Tab 0 `@zp` chat (NEVER auto-sent).
/// Respects `enabledPlatforms` so disabled platforms (e.g. Group B) are never hardcoded.
String buildNeutralBotHandoffCommand({
  required MobileJobPromptEntry entry,
  required List<String> enabledPlatforms,
  bool zh = true,
}) {
  final title = entry.jobTitle.trim().isEmpty ? (zh ? '当前岗位' : 'current job') : entry.jobTitle.trim();
  final verTag = entry.version > 0 ? 'v${entry.version}' : (zh ? '最新版' : 'latest');

  final activePlatforms = entry.isScopedAccount && entry.platform != 'all'
      ? [entry.platform]
      : (entry.platforms.isNotEmpty ? entry.platforms : enabledPlatforms);
  final platformNames = [
    for (final p in activePlatforms) platformDisplayLabel(p, zh: zh),
  ];
  final platformScopeText = zh
      ? (platformNames.isEmpty ? '各开放招聘平台' : platformNames.join('、'))
      : (platformNames.isEmpty ? 'enabled recruiting platforms' : platformNames.join(', '));

  final accountScopeText = entry.isScopedAccount && (entry.accountDisplayName ?? '').trim().isNotEmpty
      ? (zh ? '（账号：${entry.accountDisplayName!.trim()}）' : ' (account: ${entry.accountDisplayName!.trim()})')
      : '';

  final autoCfg = entry.autoPushReadOnly;
  final autoNote = autoCfg != null && autoCfg.enabled
      ? (zh
          ? '本岗位已在电脑端开启自动推知遇（${autoCfg.reviewerCount} 位面试官），请按既定规则执行，无需重复推知遇。'
          : 'Auto-push to Zhiyu is enabled on desktop (${autoCfg.reviewerCount} reviewers); follow existing push rules without duplicating.')
      : '';

  if (!zh) {
    return '@zp The screening criteria for "$title"$accountScopeText have been finalized ($verTag). '
        '${autoNote.isEmpty ? '' : '$autoNote '}'
        'Please call recruit_job_prompt_get to read the latest finalized standard and platform search keywords, '
        'then coordinate sourcing on $platformScopeText and report high-match candidates with clear reasons.';
  }

  return '@zp 岗位「$title」$accountScopeText 的筛选条件已完成校准定稿（$verTag）。$autoNote'
      '请先调用 recruit_job_prompt_get 读取该岗位最新定稿标准与各开放平台补充检索词，随后在$platformScopeText按定稿口径开展常态寻聘，优先筛选高匹配候选人并把汇总与推荐理由发给我。';
}

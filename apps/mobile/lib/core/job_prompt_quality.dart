import 'job_prompt_models.dart';

/// 1:1 Dart mirror of `packages/dsh-plugin-recruiting/src/host/services/calibration-truth-gate.ts`
/// for 0ms real-time UI self-check while editing (server remains the authoritative gate on write).
const int kMinCompleteJobPromptChars = 200;
const double kShortOverwriteMaxRatio = 0.35;
const int kMaxJobPromptChars = 20000;
const int kMaxExcludedCompanies = 50;

final RegExp _coreRequirementMarkerRe = RegExp(
  r'(?:核心要求|岗位要求|任职要求|任职资格|硬门槛|必须具备|硬性条件|硬性要求|能力要求|经验要求|学历要求|核心技能|工作经验|岗位职责|核心方向|目标画像|技能要求|专业要求|要求[：:]|熟悉|精通|熟练|具备|掌握|主导|负责|研发|设计|开发|工艺|工程|测试|销售|市场|硕士|博士|本科|大专|经验|经历|require|experience|must\s+have)',
  caseSensitive: false,
);

final RegExp _exclusionCriteriaMarkerRe = RegExp(
  r'(?:排除|不招|不考虑|不看|不要|严禁|禁止|淘汰|一票否决|慎选|避开|不推荐|红线|禁区|黑名单|不接受|不予考虑|拒绝|不打招呼|一律不打|不挖|屏蔽|限\s*(?:20)?2\d\s*届|仅招|只招|仅限|exclude|reject|avoid|blacklist)',
  caseSensitive: false,
);

int countEffectivePromptChars(String? promptText) =>
    (promptText ?? '').replaceAll(RegExp(r'\s+'), '').length;

List<String> normalizeExcludedCompanies(Iterable<String>? raw) {
  if (raw == null) return const [];
  final out = <String>[];
  final seen = <String>{};
  for (final entry in raw) {
    final cleaned = entry.replaceAll(RegExp(r'[\r\n\t]+'), ' ').trim();
    final clipped = cleaned.length > 60 ? cleaned.substring(0, 60) : cleaned;
    if (clipped.length < 2) continue;
    final key = clipped.toLowerCase();
    if (!seen.add(key)) continue;
    out.add(clipped);
    if (out.length >= kMaxExcludedCompanies) break;
  }
  return out;
}

JobPromptQualityAssessment assessJobPromptQuality(
  String? promptText, {
  List<String>? excludedCompanies,
  bool zh = true,
}) {
  final cleanText = (promptText ?? '').trim();
  final effectiveCharCount = countEffectivePromptChars(cleanText);
  final hasCoreRequirements = _coreRequirementMarkerRe.hasMatch(cleanText);
  final hasStructuredExclusions =
      excludedCompanies != null && excludedCompanies.any((c) => c.trim().length >= 2);
  final hasExclusionCriteria = hasStructuredExclusions || _exclusionCriteriaMarkerRe.hasMatch(cleanText);

  final missingReasons = <String>[];
  if (effectiveCharCount < kMinCompleteJobPromptChars) {
    missingReasons.add(
      zh
          ? '有效字数仅 $effectiveCharCount 字（完整标准须不少于 $kMinCompleteJobPromptChars 字）'
          : 'Only $effectiveCharCount effective chars (minimum $kMinCompleteJobPromptChars required)',
    );
  }
  if (!hasCoreRequirements) {
    missingReasons.add(
      zh ? '缺少核心岗位要求/硬门槛说明' : 'Missing core job requirements / hard thresholds',
    );
  }
  if (!hasExclusionCriteria) {
    missingReasons.add(
      zh
          ? '缺少明确的排除项或硬红线（如排除方向/排除公司/在职或学历门槛）'
          : 'Missing explicit exclusion criteria or hard redlines',
    );
  }

  return JobPromptQualityAssessment(
    isComplete: missingReasons.isEmpty,
    effectiveCharCount: effectiveCharCount,
    hasCoreRequirements: hasCoreRequirements,
    hasExclusionCriteria: hasExclusionCriteria,
    missingReasons: missingReasons,
  );
}

class ShortOverwriteCheckResult {
  const ShortOverwriteCheckResult({
    required this.blocked,
    required this.existingEffectiveChars,
    required this.incomingEffectiveChars,
  });

  final bool blocked;
  final int existingEffectiveChars;
  final int incomingEffectiveChars;
}

ShortOverwriteCheckResult checkShortOverwriteOfCompletePrompt({
  String? existingPrompt,
  List<String>? existingExcludedCompanies,
  String? incomingPrompt,
  List<String>? incomingExcludedCompanies,
  bool confirmShrink = false,
}) {
  final existingQ = assessJobPromptQuality(
    existingPrompt,
    excludedCompanies: existingExcludedCompanies,
  );
  final incomingQ = assessJobPromptQuality(
    incomingPrompt,
    excludedCompanies: incomingExcludedCompanies,
  );

  if (confirmShrink || existingQ.effectiveCharCount < kMinCompleteJobPromptChars) {
    return ShortOverwriteCheckResult(
      blocked: false,
      existingEffectiveChars: existingQ.effectiveCharCount,
      incomingEffectiveChars: incomingQ.effectiveCharCount,
    );
  }

  final droppedBelowMin = incomingQ.effectiveCharCount < kMinCompleteJobPromptChars;
  final drasticShrinkLosingStructure =
      incomingQ.effectiveCharCount < existingQ.effectiveCharCount * kShortOverwriteMaxRatio &&
      ((existingQ.hasExclusionCriteria && !incomingQ.hasExclusionCriteria) ||
          (existingQ.hasCoreRequirements && !incomingQ.hasCoreRequirements));

  return ShortOverwriteCheckResult(
    blocked: droppedBelowMin || drasticShrinkLosingStructure,
    existingEffectiveChars: existingQ.effectiveCharCount,
    incomingEffectiveChars: incomingQ.effectiveCharCount,
  );
}

/// 1:1 Dart mirror of `packages/dsh-plugin-recruiting/src/shared/zhilian-keywords.ts`
/// for real-time Zhilian single-short-keyword lint and 1-tap cleanup in mobile editing.
const int kMaxKeywordsPerPlatform = 30;
const int kMaxKeywordChars = 60;

const Set<String> kZhilianKeywordMetaNoise = {
  '硕士',
  '博士',
  '本科',
  '大专',
  '专科',
  '研究生',
  '硕博',
  '硕士研究生',
  '博士研究生',
  '校招',
  '社招',
  '校园招聘',
  '社会招聘',
  '应届',
  '应届生',
  '毕业生',
  '25届',
  '26届',
  '27届',
  '28届',
  '29届',
  '2025届',
  '2026届',
  '2027届',
  '2028届',
  '2029届',
  '25届硕士',
  '26届硕士',
  '27届硕士',
  '28届硕士',
  '2025届硕士',
  '2026届硕士',
  '2027届硕士',
  '2028届硕士',
  '25届博士',
  '26届博士',
  '27届博士',
  '28届博士',
  '985',
  '211',
  '双一流',
  '985硕士',
  '211硕士',
  '统招',
  '全日制',
  '合肥',
  '北京',
  '上海',
  '深圳',
  '广州',
  '杭州',
  '南京',
  '苏州',
  '武汉',
  '成都',
  '西安',
};

const Set<String> kZhilianKeywordGenericRoleFillers = {
  '工程师',
  '研发',
  '开发',
  '方向',
  '岗位',
  '职位',
  '人员',
  '人才',
  '经验',
  '相关',
  '专业',
  '系统',
};

enum ZhilianKeywordIssueReason {
  multiWordSpace,
  multiWordSlash,
  metaNoise,
  genericFiller,
}

class ZhilianKeywordIssue {
  const ZhilianKeywordIssue({
    required this.original,
    required this.reasons,
    required this.suggestedTokens,
    required this.strippedMetaTokens,
  });

  final String original;
  final List<ZhilianKeywordIssueReason> reasons;
  final List<String> suggestedTokens;
  final List<String> strippedMetaTokens;
}

class ZhilianKeywordAuditResult {
  const ZhilianKeywordAuditResult({
    required this.hasIssues,
    required this.issues,
    required this.cleanedKeywords,
  });

  final bool hasIssues;
  final List<ZhilianKeywordIssue> issues;
  final List<String> cleanedKeywords;
}

final RegExp _asciiCompoundSlashRe = RegExp(r'^[A-Za-z0-9+#.-]{1,6}/[A-Za-z0-9+#.-]{1,6}$');
final RegExp _graduationCohortNoiseRe = RegExp(r'^(?:20)?2[4-9]届(?:硕|博|本|硕士|博士|本科|应届|应届生)?$');
final RegExp _keywordSeparatorRe = RegExp(r'[,，、\n;；]+');
final RegExp _zhilianPrimarySplitRe = RegExp(r'(?:[\s、，,；;|]+|\s+\+\s+)+');
final RegExp _slashRe = RegExp(r'[/／]');
final RegExp _slashSplitRe = RegExp(r'[/／]+');

/// Returns true for intact technical slash tokens like `C/C++`, `CP/MAS`, `UI/UX`,
/// `AC/DC`, `I/O`, `TCP/IP` that must NEVER be split on `/`.
bool isZhilianCompoundSlashToken(String token) => _asciiCompoundSlashRe.hasMatch(token.trim());

bool _isZhilianMetaNoiseToken(String token) {
  final clean = token.trim();
  if (clean.isEmpty) return true;
  final lower = clean.toLowerCase();
  return kZhilianKeywordMetaNoise.contains(clean) ||
      kZhilianKeywordMetaNoise.contains(lower) ||
      _graduationCohortNoiseRe.hasMatch(clean);
}

({List<String> parts, bool splitBySlash}) _splitNonWhitespaceSlashParts(String token) {
  final clean = token.trim();
  if (clean.isEmpty) return (parts: const [], splitBySlash: false);
  if (!_slashRe.hasMatch(clean) || isZhilianCompoundSlashToken(clean)) {
    return (parts: [clean], splitBySlash: false);
  }
  final parts = clean.split(_slashSplitRe).map((p) => p.trim()).where((p) => p.isNotEmpty).toList();
  if (parts.length <= 1) {
    return (parts: parts.length == 1 ? parts : [clean], splitBySlash: false);
  }
  return (parts: parts, splitBySlash: true);
}

({List<String> tokens, List<String> strippedMetaTokens, List<ZhilianKeywordIssueReason> reasons})
    inspectSingleZhilianKeywordEntry(String rawEntry) {
  final original = rawEntry.trim();
  if (original.isEmpty) {
    return (tokens: const [], strippedMetaTokens: const [], reasons: const []);
  }

  final reasons = <ZhilianKeywordIssueReason>{};
  final primaryParts = original
      .split(_zhilianPrimarySplitRe)
      .map((p) => p.trim())
      .where((p) => p.isNotEmpty)
      .toList();

  if (primaryParts.length > 1) {
    reasons.add(ZhilianKeywordIssueReason.multiWordSpace);
  }

  final expandedParts = <String>[];
  for (final part in primaryParts) {
    final split = _splitNonWhitespaceSlashParts(part);
    if (split.splitBySlash) {
      reasons.add(ZhilianKeywordIssueReason.multiWordSlash);
    }
    expandedParts.addAll(split.parts);
  }

  if (expandedParts.length == 1) {
    final only = expandedParts.first;
    if (_isZhilianMetaNoiseToken(only)) {
      reasons.add(ZhilianKeywordIssueReason.metaNoise);
      return (tokens: const [], strippedMetaTokens: [only], reasons: reasons.toList());
    }
    if (kZhilianKeywordGenericRoleFillers.contains(only)) {
      reasons.add(ZhilianKeywordIssueReason.genericFiller);
      return (tokens: [only], strippedMetaTokens: const [], reasons: reasons.toList());
    }
    return (tokens: [only], strippedMetaTokens: const [], reasons: reasons.toList());
  }

  final strippedMetaTokens = <String>[];
  final cleanedTokens = <String>[];
  for (final token in expandedParts) {
    if (_isZhilianMetaNoiseToken(token)) {
      reasons.add(ZhilianKeywordIssueReason.metaNoise);
      strippedMetaTokens.add(token);
      continue;
    }
    final normalized = token.length >= 4 && token.endsWith('方向')
        ? token.substring(0, token.length - 2)
        : token;
    if (normalized != token) {
      reasons.add(ZhilianKeywordIssueReason.genericFiller);
      strippedMetaTokens.add('方向');
    }
    if (normalized.isNotEmpty) cleanedTokens.add(normalized);
  }

  final concreteTokens = <String>[];
  for (final token in cleanedTokens) {
    if (cleanedTokens.length > 1 && kZhilianKeywordGenericRoleFillers.contains(token)) {
      reasons.add(ZhilianKeywordIssueReason.genericFiller);
      strippedMetaTokens.add(token);
    } else {
      concreteTokens.add(token);
    }
  }

  final finalTokens = concreteTokens.isNotEmpty ? concreteTokens : cleanedTokens;
  final deduped = <String>[];
  final seen = <String>{};
  for (final t in finalTokens) {
    final key = t.toLowerCase();
    if (!seen.add(key)) continue;
    deduped.add(t.length > kMaxKeywordChars ? t.substring(0, kMaxKeywordChars) : t);
  }

  return (
    tokens: deduped,
    strippedMetaTokens: strippedMetaTokens.toSet().toList(),
    reasons: reasons.toList(),
  );
}

ZhilianKeywordAuditResult inspectZhilianKeywords(List<String> keywords) {
  final issues = <ZhilianKeywordIssue>[];
  final cleanedKeywords = <String>[];
  final seen = <String>{};

  for (final raw in keywords) {
    final original = raw.trim();
    if (original.isEmpty) continue;
    final inspected = inspectSingleZhilianKeywordEntry(original);
    if (inspected.reasons.isNotEmpty) {
      issues.add(
        ZhilianKeywordIssue(
          original: original,
          reasons: inspected.reasons,
          suggestedTokens: inspected.tokens,
          strippedMetaTokens: inspected.strippedMetaTokens,
        ),
      );
    }
    for (final token in inspected.tokens) {
      final key = token.toLowerCase();
      if (!seen.add(key)) continue;
      cleanedKeywords.add(token);
      if (cleanedKeywords.length >= kMaxKeywordsPerPlatform) break;
    }
  }

  return ZhilianKeywordAuditResult(
    hasIssues: issues.isNotEmpty,
    issues: issues,
    cleanedKeywords: cleanedKeywords.take(kMaxKeywordsPerPlatform).toList(),
  );
}

/// Parses comma / Chinese comma / semicolon / newline delimited keyword strings.
List<String> parseKeywordsInput(String raw) {
  final seen = <String>{};
  final out = <String>[];
  for (final part in raw.split(_keywordSeparatorRe)) {
    final clean = part.trim();
    if (clean.isEmpty) continue;
    final key = clean.toLowerCase();
    if (!seen.add(key)) continue;
    out.add(clean.length > kMaxKeywordChars ? clean.substring(0, kMaxKeywordChars) : clean);
    if (out.length >= kMaxKeywordsPerPlatform) break;
  }
  return out;
}

Map<String, List<String>> mergePlatformKeywords(
  Map<String, List<String>> base,
  Map<String, List<String>> suggested, {
  required List<String> enabledPlatforms,
}) {
  final out = <String, List<String>>{};
  for (final plat in enabledPlatforms) {
    final merged = parseKeywordsInput(
      [...(base[plat] ?? const <String>[]), ...(suggested[plat] ?? const <String>[])].join(','),
    );
    if (merged.isNotEmpty) out[plat] = merged;
  }
  return out;
}

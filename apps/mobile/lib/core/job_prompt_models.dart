import 'json.dart';
import 'recruiting_models.dart';

/// Tenant neutrality flags projected from desktop `GET /recruiting-mobile/health`.
class RecruitingTenantInfo {
  const RecruitingTenantInfo({
    this.isExternalTenant = false,
    this.brandName = '知遇 AI 招聘',
    this.enableBeisen = true,
  });

  final bool isExternalTenant;
  final String brandName;
  final bool enableBeisen;

  static RecruitingTenantInfo parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return const RecruitingTenantInfo();
    final brand = jStr(m['brandName']).trim();
    return RecruitingTenantInfo(
      isExternalTenant: jTrue(m['isExternalTenant']),
      brandName: brand.isEmpty ? '知遇 AI 招聘' : brand,
      enableBeisen: m.containsKey('enableBeisen') ? jTrue(m['enableBeisen']) : !jTrue(m['isExternalTenant']),
    );
  }
}

/// Capabilities & policy snapshot from `GET /__dsh_bots/recruiting/health`.
class RecruitingHealthCapabilities {
  const RecruitingHealthCapabilities({
    this.bridgeVersion = 1,
    this.features = const [],
    this.disabledPlatforms = const [],
    this.enabledPlatforms = kRecruitingPlatforms,
    this.tenant = const RecruitingTenantInfo(),
  });

  final int bridgeVersion;
  final List<String> features;
  final List<String> disabledPlatforms;
  final List<String> enabledPlatforms;
  final RecruitingTenantInfo tenant;

  bool get supportsJobPrompts => features.contains('job_prompts');

  static RecruitingHealthCapabilities parse(Object? raw) {
    final m = jMap(raw);
    final feats = [
      for (final f in jList(m['features']))
        if (f is String && f.trim().isNotEmpty) f.trim(),
    ];
    final disabled = [
      for (final p in jList(m['disabledPlatforms']))
        if (p is String && p.trim().isNotEmpty) p.trim().toLowerCase(),
    ];
    final enabledRaw = [
      for (final p in jList(m['enabledPlatforms']))
        if (p is String && p.trim().isNotEmpty) p.trim().toLowerCase(),
    ];
    final enabled = enabledRaw.isNotEmpty
        ? enabledRaw
        : kRecruitingPlatforms.where((p) => !disabled.contains(p)).toList(growable: false);
    final bv = m['bridgeVersion'];
    return RecruitingHealthCapabilities(
      bridgeVersion: bv is num ? bv.toInt() : 1,
      features: feats,
      disabledPlatforms: disabled,
      enabledPlatforms: enabled,
      tenant: RecruitingTenantInfo.parse(m['tenant']),
    );
  }
}

/// Deterministic Item #803 prompt completeness assessment.
class JobPromptQualityAssessment {
  const JobPromptQualityAssessment({
    required this.isComplete,
    required this.effectiveCharCount,
    required this.hasCoreRequirements,
    required this.hasExclusionCriteria,
    this.missingReasons = const [],
  });

  final bool isComplete;
  final int effectiveCharCount;
  final bool hasCoreRequirements;
  final bool hasExclusionCriteria;
  final List<String> missingReasons;

  static JobPromptQualityAssessment parse(Object? raw) {
    final m = jMap(raw);
    final chars = m['effectiveCharCount'];
    return JobPromptQualityAssessment(
      isComplete: jTrue(m['isComplete']),
      effectiveCharCount: chars is num ? chars.toInt() : 0,
      hasCoreRequirements: jTrue(m['hasCoreRequirements']),
      hasExclusionCriteria: jTrue(m['hasExclusionCriteria']),
      missingReasons: [
        for (final r in jList(m['missingReasons']))
          if (r is String && r.trim().isNotEmpty) r.trim(),
      ],
    );
  }
}

class JobPromptDuplicateInfo {
  const JobPromptDuplicateInfo({
    this.hasDuplicates = false,
    this.hasBlockingConflict = false,
    this.warningMessage,
  });

  final bool hasDuplicates;
  final bool hasBlockingConflict;
  final String? warningMessage;

  static JobPromptDuplicateInfo parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return const JobPromptDuplicateInfo();
    final msg = jStr(m['warningMessage']).trim();
    return JobPromptDuplicateInfo(
      hasDuplicates: jTrue(m['hasDuplicates']),
      hasBlockingConflict: jTrue(m['hasBlockingConflict']),
      warningMessage: msg.isEmpty ? null : msg,
    );
  }
}

/// Strictly read-only summary of desktop auto-push-to-Zhiyu status.
class JobPromptAutoPushReadOnly {
  const JobPromptAutoPushReadOnly({
    required this.enabled,
    required this.reviewerCount,
    this.recommendedJobTitle,
  });

  final bool enabled;
  final int reviewerCount;
  final String? recommendedJobTitle;

  static JobPromptAutoPushReadOnly? parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty || !jTrue(m['enabled'])) return null;
    final count = m['reviewerCount'];
    final title = jStr(m['recommendedJobTitle']).trim();
    return JobPromptAutoPushReadOnly(
      enabled: true,
      reviewerCount: count is num ? count.toInt() : 0,
      recommendedJobTitle: title.isEmpty ? null : title,
    );
  }
}

Map<String, List<String>> parsePlatformKeywordsMap(Object? raw) {
  final m = jMap(raw);
  if (m.isEmpty) return const {};
  final out = <String, List<String>>{};
  for (final entry in m.entries) {
    final p = entry.key.trim().toLowerCase();
    if (p.isEmpty) continue;
    final list = [
      for (final item in jList(entry.value))
        if (item is String && item.trim().isNotEmpty) item.trim(),
    ];
    if (list.isNotEmpty) out[p] = list;
  }
  return out;
}

class JobPromptRevisionItem {
  const JobPromptRevisionItem({
    required this.version,
    required this.prompt,
    this.platformKeywords = const {},
    required this.summary,
    this.feedbackCount = 0,
    required this.createdAt,
  });

  final int version;
  final String prompt;
  final Map<String, List<String>> platformKeywords;
  final String summary;
  final int feedbackCount;
  final String createdAt;

  static JobPromptRevisionItem? parse(Object? raw) {
    final m = jMap(raw);
    final v = m['version'];
    if (v is! num) return null;
    final fb = m['feedbackCount'];
    return JobPromptRevisionItem(
      version: v.toInt(),
      prompt: jStr(m['prompt']),
      platformKeywords: parsePlatformKeywordsMap(m['platformKeywords']),
      summary: jStr(m['summary']).trim(),
      feedbackCount: fb is num ? fb.toInt() : 0,
      createdAt: jStr(m['createdAt']).trim(),
    );
  }
}

class JobPromptFeedbackBreakdown {
  const JobPromptFeedbackBreakdown({
    this.zhiyuReject = 0,
    this.falsePositive = 0,
    this.falseNegative = 0,
    this.aligned = 0,
  });

  final int zhiyuReject;
  final int falsePositive;
  final int falseNegative;
  final int aligned;

  int get total => zhiyuReject + falsePositive + falseNegative + aligned;
  int get disagreements => zhiyuReject + falsePositive + falseNegative;

  static JobPromptFeedbackBreakdown parse(Object? raw) {
    final m = jMap(raw);
    int n(String k) => m[k] is num ? (m[k] as num).toInt() : 0;
    return JobPromptFeedbackBreakdown(
      zhiyuReject: n('zhiyuReject'),
      falsePositive: n('falsePositive'),
      falseNegative: n('falseNegative'),
      aligned: n('aligned'),
    );
  }
}

class JobPromptFeedbackItem {
  const JobPromptFeedbackItem({
    required this.uid,
    this.name,
    this.jobTitle,
    this.jobKey,
    this.platform,
    this.accountId,
    this.currentTitle,
    this.company,
    this.experienceYears,
    required this.aiDecision,
    required this.humanVerdict,
    this.calibrationNote = '',
    this.noteOrigin,
    this.summarySnippet,
    this.aiReason,
    this.source = 'hr_calibration',
    this.reviewerName,
    this.zhiyuBatchId,
  });

  final String uid;
  final String? name;
  final String? jobTitle;
  final String? jobKey;
  final String? platform;
  final String? accountId;
  final String? currentTitle;
  final String? company;
  final String? experienceYears;
  final String aiDecision;
  final String humanVerdict;
  final String calibrationNote;
  final String? noteOrigin;
  final String? summarySnippet;
  final String? aiReason;
  final String source;
  final String? reviewerName;
  final String? zhiyuBatchId;

  bool get isZhiyuBusinessReject => source == 'zhiyu_business_reject';

  Map<String, Object?> toJson() => {
        'uid': uid,
        if (name != null && name!.isNotEmpty) 'name': name,
        if (jobTitle != null && jobTitle!.isNotEmpty) 'jobTitle': jobTitle,
        if (jobKey != null && jobKey!.isNotEmpty) 'jobKey': jobKey,
        if (platform != null && platform!.isNotEmpty) 'platform': platform,
        if (accountId != null && accountId!.isNotEmpty) 'accountId': accountId,
        if (currentTitle != null && currentTitle!.isNotEmpty) 'currentTitle': currentTitle,
        if (company != null && company!.isNotEmpty) 'company': company,
        if (experienceYears != null && experienceYears!.isNotEmpty) 'experienceYears': experienceYears,
        'aiDecision': aiDecision,
        'humanVerdict': humanVerdict,
        'calibrationNote': calibrationNote,
        if (noteOrigin != null && noteOrigin!.isNotEmpty) 'noteOrigin': noteOrigin,
        if (summarySnippet != null && summarySnippet!.isNotEmpty) 'summarySnippet': summarySnippet,
        if (aiReason != null && aiReason!.isNotEmpty) 'aiReason': aiReason,
        'source': source,
        if (reviewerName != null && reviewerName!.isNotEmpty) 'reviewerName': reviewerName,
        if (zhiyuBatchId != null && zhiyuBatchId!.isNotEmpty) 'zhiyuBatchId': zhiyuBatchId,
      };

  static JobPromptFeedbackItem? parse(Object? raw) {
    final m = jMap(raw);
    final uid = jStr(m['uid']).trim();
    if (uid.isEmpty) return null;
    String? opt(String k) {
      final v = jStr(m[k]).trim();
      return v.isEmpty ? null : v;
    }

    return JobPromptFeedbackItem(
      uid: uid,
      name: opt('name'),
      jobTitle: opt('jobTitle'),
      jobKey: opt('jobKey'),
      platform: opt('platform')?.toLowerCase(),
      accountId: opt('accountId'),
      currentTitle: opt('currentTitle'),
      company: opt('company'),
      experienceYears: opt('experienceYears'),
      aiDecision: opt('aiDecision') ?? 'review',
      humanVerdict: opt('humanVerdict') ?? 'false_positive',
      calibrationNote: jStr(m['calibrationNote']),
      noteOrigin: opt('noteOrigin'),
      summarySnippet: opt('summarySnippet'),
      aiReason: opt('aiReason'),
      source: opt('source') ?? 'hr_calibration',
      reviewerName: opt('reviewerName'),
      zhiyuBatchId: opt('zhiyuBatchId'),
    );
  }
}

class JobPromptFeedbackSummary {
  const JobPromptFeedbackSummary({
    this.totalCount = 0,
    this.selectedCount = 0,
    this.truncated = false,
    this.breakdown = const JobPromptFeedbackBreakdown(),
    this.fullBreakdown = const JobPromptFeedbackBreakdown(),
    this.excludedUnattributedCount = 0,
    this.ambiguousMultiAccountBlocked = false,
    this.items = const [],
  });

  final int totalCount;
  final int selectedCount;
  final bool truncated;
  final JobPromptFeedbackBreakdown breakdown;
  final JobPromptFeedbackBreakdown fullBreakdown;
  final int excludedUnattributedCount;
  final bool ambiguousMultiAccountBlocked;
  final List<JobPromptFeedbackItem> items;

  static JobPromptFeedbackSummary parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return const JobPromptFeedbackSummary();
    int n(String k) => m[k] is num ? (m[k] as num).toInt() : 0;
    return JobPromptFeedbackSummary(
      totalCount: n('totalCount'),
      selectedCount: n('selectedCount'),
      truncated: jTrue(m['truncated']),
      breakdown: JobPromptFeedbackBreakdown.parse(m['breakdown']),
      fullBreakdown: JobPromptFeedbackBreakdown.parse(m['fullBreakdown']),
      excludedUnattributedCount: n('excludedUnattributedCount'),
      ambiguousMultiAccountBlocked: jTrue(m['ambiguousMultiAccountBlocked']),
      items: [
        for (final it in jList(m['items'])) ?JobPromptFeedbackItem.parse(it),
      ],
    );
  }
}

/// Snapshot locking target identity & base version across async AI calibrate / save calls.
class MobileJobPromptTargetSnapshot {
  const MobileJobPromptTargetSnapshot({
    required this.entryKey,
    required this.jobKey,
    required this.normalizedTitle,
    required this.platform,
    required this.accountId,
    required this.baseVersion,
  });

  final String entryKey;
  final String jobKey;
  final String normalizedTitle;
  final String platform;
  final String? accountId;
  final int baseVersion;

  bool matches(MobileJobPromptTargetSnapshot? other) {
    if (other == null) return false;
    return entryKey == other.entryKey &&
        jobKey == other.jobKey &&
        normalizedTitle == other.normalizedTitle &&
        platform == other.platform &&
        (accountId ?? '') == (other.accountId ?? '') &&
        baseVersion == other.baseVersion;
  }

  bool isCompatibleWithCalibrateResponse(MobileJobPromptCalibrateResponse res) {
    final resTitle = _normalizeTitle(res.jobTitle);
    if (resTitle.isNotEmpty && resTitle != normalizedTitle) return false;
    final resKey = (res.jobKey ?? '').trim();
    if (resKey.isNotEmpty && resKey != jobKey) return false;
    return true;
  }
}

String _normalizeTitle(String? raw) => (raw ?? '').trim().replaceAll(RegExp(r'\s+'), ' ').toLowerCase();

/// Projected mobile job prompt entry from `GET /__dsh_bots/recruiting/job-prompts`.
class MobileJobPromptEntry {
  const MobileJobPromptEntry({
    required this.entryKey,
    required this.jobKey,
    required this.jobTitle,
    required this.platform,
    this.isScopedAccount = false,
    this.accountId,
    this.accountLabel,
    this.accountName,
    this.accountDisplayName,
    this.jobId,
    this.platforms = const [],
    this.platformStatus = const {},
    this.jobStatus = 'unknown',
    this.hasPrompt = false,
    this.calibrationStatus = 'draft',
    this.version = 0,
    this.updatedAt,
    this.prompt = '',
    this.platformKeywords = const {},
    this.excludedCompanies = const [],
    this.revisions = const [],
    this.autoPushReadOnly,
    required this.quality,
    this.duplicateConflict = const JobPromptDuplicateInfo(),
    this.feedbackSummary = const JobPromptFeedbackSummary(),
    this.isSummaryOnly = false,
  });

  final String entryKey;
  final String jobKey;
  final String jobTitle;
  final String platform;
  final bool isScopedAccount;
  final String? accountId;
  final String? accountLabel;
  final String? accountName;
  final String? accountDisplayName;
  final String? jobId;
  final List<String> platforms;
  final Map<String, String> platformStatus;
  final String jobStatus;
  final bool hasPrompt;
  final String calibrationStatus;
  final int version;
  final String? updatedAt;
  final String prompt;
  final Map<String, List<String>> platformKeywords;
  final List<String> excludedCompanies;
  final List<JobPromptRevisionItem> revisions;
  final JobPromptAutoPushReadOnly? autoPushReadOnly;
  final JobPromptQualityAssessment quality;
  final JobPromptDuplicateInfo duplicateConflict;
  final JobPromptFeedbackSummary feedbackSummary;
  final bool isSummaryOnly;

  bool get isOffline => jobStatus == 'offline';
  bool get isCalibrated => hasPrompt && calibrationStatus == 'calibrated';
  bool get isMissingPrompt => isSummaryOnly ? !hasPrompt : (!hasPrompt || prompt.trim().isEmpty);
  bool get needsAttention => !isOffline && (isMissingPrompt || !quality.isComplete || duplicateConflict.hasBlockingConflict);

  String get shortJobIdSuffix {
    final clean = (jobId ?? '').trim();
    if (clean.isEmpty || clean.startsWith('title:')) return '';
    return clean.length > 8 ? '…${clean.substring(clean.length - 6)}' : clean;
  }

  MobileJobPromptTargetSnapshot toTargetSnapshot() => MobileJobPromptTargetSnapshot(
        entryKey: entryKey,
        jobKey: jobKey,
        normalizedTitle: _normalizeTitle(jobTitle),
        platform: platform,
        accountId: isScopedAccount ? normalizeRecruitingAccountId(accountId) : null,
        baseVersion: version,
      );

  static MobileJobPromptEntry? parse(Object? raw) {
    final m = jMap(raw);
    final entryKey = jStr(m['entryKey']).trim();
    final jobKey = jStr(m['jobKey']).trim();
    final jobTitle = jStr(m['jobTitle']).trim();
    if (entryKey.isEmpty || jobKey.isEmpty || jobTitle.isEmpty) return null;

    String? opt(String k) {
      final v = jStr(m[k]).trim();
      return v.isEmpty ? null : v;
    }

    final platStatusRaw = jMap(m['platformStatus']);
    final platStatus = <String, String>{};
    for (final e in platStatusRaw.entries) {
      final v = jStr(e.value).trim();
      if (v.isNotEmpty) platStatus[e.key.trim().toLowerCase()] = v;
    }

    final verRaw = m['version'];
    return MobileJobPromptEntry(
      entryKey: entryKey,
      jobKey: jobKey,
      jobTitle: jobTitle,
      platform: (opt('platform') ?? 'all').toLowerCase(),
      isScopedAccount: jTrue(m['isScopedAccount']),
      accountId: opt('accountId'),
      accountLabel: opt('accountLabel'),
      accountName: opt('accountName'),
      accountDisplayName: opt('accountDisplayName'),
      jobId: opt('jobId'),
      platforms: [
        for (final p in jList(m['platforms']))
          if (p is String && p.trim().isNotEmpty) p.trim().toLowerCase(),
      ],
      platformStatus: platStatus,
      jobStatus: opt('jobStatus') ?? 'unknown',
      hasPrompt: jTrue(m['hasPrompt']),
      calibrationStatus: opt('calibrationStatus') ?? 'draft',
      version: verRaw is num ? verRaw.toInt() : 0,
      updatedAt: opt('updatedAt'),
      prompt: jStr(m['prompt']),
      platformKeywords: parsePlatformKeywordsMap(m['platformKeywords']),
      excludedCompanies: [
        for (final c in jList(m['excludedCompanies']))
          if (c is String && c.trim().isNotEmpty) c.trim(),
      ],
      revisions: [
        for (final r in jList(m['revisions'])) ?JobPromptRevisionItem.parse(r),
      ],
      autoPushReadOnly: JobPromptAutoPushReadOnly.parse(m['autoPushReadOnly']),
      quality: JobPromptQualityAssessment.parse(m['quality']),
      duplicateConflict: JobPromptDuplicateInfo.parse(m['duplicateConflict']),
      feedbackSummary: JobPromptFeedbackSummary.parse(m['feedbackSummary']),
      isSummaryOnly: jTrue(m['summaryOnly']),
    );
  }
}

class MobileJobPromptListSummary {
  const MobileJobPromptListSummary({
    this.totalCount = 0,
    this.activeCount = 0,
    this.needsAttentionCount = 0,
    this.missingCount = 0,
    this.incompleteCount = 0,
    this.conflictCount = 0,
  });

  final int totalCount;
  final int activeCount;
  final int needsAttentionCount;
  final int missingCount;
  final int incompleteCount;
  final int conflictCount;

  static MobileJobPromptListSummary parse(Object? raw) {
    final m = jMap(raw);
    int n(String k) => m[k] is num ? (m[k] as num).toInt() : 0;
    return MobileJobPromptListSummary(
      totalCount: n('totalCount'),
      activeCount: n('activeCount'),
      needsAttentionCount: n('needsAttentionCount'),
      missingCount: n('missingCount'),
      incompleteCount: n('incompleteCount'),
      conflictCount: n('conflictCount'),
    );
  }
}

class MobileJobPromptsResponse {
  const MobileJobPromptsResponse({
    this.syncedAt,
    this.disabledPlatforms = const [],
    this.enabledPlatforms = kRecruitingPlatforms,
    this.tenant = const RecruitingTenantInfo(),
    this.configuredAccounts = const {},
    this.summary = const MobileJobPromptListSummary(),
    this.entries = const [],
    this.isSummaryMode = false,
  });

  final String? syncedAt;
  final List<String> disabledPlatforms;
  final List<String> enabledPlatforms;
  final RecruitingTenantInfo tenant;
  final Map<String, List<ConfiguredAccountProjection>> configuredAccounts;
  final MobileJobPromptListSummary summary;
  final List<MobileJobPromptEntry> entries;
  final bool isSummaryMode;

  static MobileJobPromptsResponse parse(Object? raw) {
    final root = jMap(raw);
    final data = root['data'] is Map ? jMap(root['data']) : root;
    final disabled = [
      for (final p in jList(data['disabledPlatforms']))
        if (p is String && p.trim().isNotEmpty) p.trim().toLowerCase(),
    ];
    final enabledRaw = [
      for (final p in jList(data['enabledPlatforms']))
        if (p is String && p.trim().isNotEmpty) p.trim().toLowerCase(),
    ];
    final enabled = enabledRaw.isNotEmpty
        ? enabledRaw
        : kRecruitingPlatforms.where((p) => !disabled.contains(p)).toList(growable: false);
    final synced = jStr(data['syncedAt']).trim();
    final entries = [
      for (final e in jList(data['entries'])) ?MobileJobPromptEntry.parse(e),
    ];
    final isSummaryMode =
        jStr(data['mode']).trim().toLowerCase() == 'summary' ||
        entries.any((e) => e.isSummaryOnly);
    return MobileJobPromptsResponse(
      syncedAt: synced.isEmpty ? null : synced,
      disabledPlatforms: disabled,
      enabledPlatforms: enabled,
      tenant: RecruitingTenantInfo.parse(data['tenant']),
      configuredAccounts: parseConfiguredAccountsMap(data['configuredAccounts']),
      summary: MobileJobPromptListSummary.parse(data['summary']),
      entries: entries,
      isSummaryMode: isSummaryMode,
    );
  }
}

class MobileJobPromptSaveRequest {
  const MobileJobPromptSaveRequest({
    required this.platform,
    required this.jobTitle,
    required this.prompt,
    this.accountId,
    this.accountLabel,
    this.accountName,
    this.jobId,
    this.platformKeywords,
    this.excludedCompanies,
    this.calibrationStatus,
    this.revisionSummary,
    this.feedbackCount,
    this.expectedVersion,
    this.confirmShrink,
  });

  final String platform;
  final String jobTitle;
  final String prompt;
  final String? accountId;
  final String? accountLabel;
  final String? accountName;
  final String? jobId;
  final Map<String, List<String>>? platformKeywords;
  final List<String>? excludedCompanies;
  final String? calibrationStatus;
  final String? revisionSummary;
  final int? feedbackCount;
  final int? expectedVersion;
  final bool? confirmShrink;

  /// Strictly omits `autoPushConfig` & `handedOverAt` per mobile boundary contract.
  Map<String, Object?> toJson() => {
        'platform': platform,
        'jobTitle': jobTitle,
        'prompt': prompt,
        if (accountId != null && accountId!.trim().isNotEmpty) 'accountId': accountId!.trim(),
        if (accountLabel != null && accountLabel!.trim().isNotEmpty) 'accountLabel': accountLabel!.trim(),
        if (accountName != null && accountName!.trim().isNotEmpty) 'accountName': accountName!.trim(),
        if (jobId != null && jobId!.trim().isNotEmpty) 'jobId': jobId!.trim(),
        if (platformKeywords != null) 'platformKeywords': platformKeywords,
        if (excludedCompanies != null) 'excludedCompanies': excludedCompanies,
        if (calibrationStatus != null && calibrationStatus!.isNotEmpty) 'calibrationStatus': calibrationStatus,
        if (revisionSummary != null && revisionSummary!.trim().isNotEmpty) 'revisionSummary': revisionSummary!.trim(),
        if (feedbackCount != null) 'feedbackCount': feedbackCount,
        if (expectedVersion != null) 'expectedVersion': expectedVersion,
        if (confirmShrink == true) 'confirmShrink': true,
      };
}

class MobileJobPromptSaveResult {
  const MobileJobPromptSaveResult({
    this.entry,
    required this.version,
    required this.calibrationStatus,
    required this.quality,
    this.autoPushReadOnly,
  });

  final MobileJobPromptEntry? entry;
  final int version;
  final String calibrationStatus;
  final JobPromptQualityAssessment quality;
  final JobPromptAutoPushReadOnly? autoPushReadOnly;

  static MobileJobPromptSaveResult parse(Object? raw) {
    final root = jMap(raw);
    final data = root['data'] is Map ? jMap(root['data']) : root;
    final entry = MobileJobPromptEntry.parse(data['entry']);
    final item = jMap(data['item']);
    final verRaw = item['version'] ?? entry?.version;
    return MobileJobPromptSaveResult(
      entry: entry,
      version: verRaw is num ? verRaw.toInt() : 1,
      calibrationStatus: jStr(item['calibrationStatus']).trim().isNotEmpty
          ? jStr(item['calibrationStatus']).trim()
          : (entry?.calibrationStatus ?? 'calibrating'),
      quality: JobPromptQualityAssessment.parse(data['quality']),
      autoPushReadOnly: JobPromptAutoPushReadOnly.parse(data['autoPushReadOnly']),
    );
  }
}

class MobileJobPromptCalibrateRequest {
  const MobileJobPromptCalibrateRequest({
    this.jobKey,
    required this.jobTitle,
    this.platform,
    this.accountId,
    required this.currentPrompt,
    this.currentPlatformKeywords,
    required this.feedbackItems,
    this.extraHint,
  });

  final String? jobKey;
  final String jobTitle;
  final String? platform;
  final String? accountId;
  final String currentPrompt;
  final Map<String, List<String>>? currentPlatformKeywords;
  final List<JobPromptFeedbackItem> feedbackItems;
  final String? extraHint;

  Map<String, Object?> toJson() => {
        if (jobKey != null && jobKey!.trim().isNotEmpty) 'jobKey': jobKey!.trim(),
        'jobTitle': jobTitle,
        if (platform != null && platform!.trim().isNotEmpty) 'platform': platform!.trim(),
        if (accountId != null && accountId!.trim().isNotEmpty) 'accountId': accountId!.trim(),
        'currentPrompt': currentPrompt,
        if (currentPlatformKeywords != null && currentPlatformKeywords!.isNotEmpty)
          'currentPlatformKeywords': currentPlatformKeywords,
        'feedbackItems': [for (final f in feedbackItems) f.toJson()],
        if (extraHint != null && extraHint!.trim().isNotEmpty) 'extraHint': extraHint!.trim(),
      };
}

class MobileJobPromptCalibrateResponse {
  const MobileJobPromptCalibrateResponse({
    required this.revisedPrompt,
    this.changeSummary = const [],
    this.suggestedPlatformKeywords = const {},
    this.usedFeedbackCount = 0,
    this.provider = '',
    this.model = '',
    this.jobKey,
    this.jobTitle,
    this.revisedQuality,
  });

  final String revisedPrompt;
  final List<String> changeSummary;
  final Map<String, List<String>> suggestedPlatformKeywords;
  final int usedFeedbackCount;
  final String provider;
  final String model;
  final String? jobKey;
  final String? jobTitle;
  final JobPromptQualityAssessment? revisedQuality;

  static MobileJobPromptCalibrateResponse? parse(Object? raw) {
    final root = jMap(raw);
    final data = root['data'] is Map ? jMap(root['data']) : root;
    final revised = jStr(data['revisedPrompt']);
    if (revised.trim().isEmpty) return null;
    final used = data['usedFeedbackCount'];
    final key = jStr(data['jobKey']).trim();
    final title = jStr(data['jobTitle']).trim();
    return MobileJobPromptCalibrateResponse(
      revisedPrompt: revised,
      changeSummary: [
        for (final s in jList(data['changeSummary']))
          if (s is String && s.trim().isNotEmpty) s.trim(),
      ],
      suggestedPlatformKeywords: parsePlatformKeywordsMap(data['suggestedPlatformKeywords']),
      usedFeedbackCount: used is num ? used.toInt() : 0,
      provider: jStr(data['provider']).trim(),
      model: jStr(data['model']).trim(),
      jobKey: key.isEmpty ? null : key,
      jobTitle: title.isEmpty ? null : title,
      revisedQuality: data['revisedQuality'] is Map
          ? JobPromptQualityAssessment.parse(data['revisedQuality'])
          : null,
    );
  }
}

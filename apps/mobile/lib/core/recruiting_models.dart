import 'json.dart';

/// Supported recruiting platforms.
const List<String> kRecruitingPlatforms = ['liepin', 'zhilian', 'boss', '51job'];

/// Supported sourcing channels.
const List<String> kSourcingChannels = ['recommend', 'search', 'im'];

String platformDisplayLabel(String platform, {bool zh = true}) => switch (platform.toLowerCase()) {
      'liepin' => zh ? '猎聘' : 'Liepin',
      'zhilian' => zh ? '智联' : 'Zhilian',
      'boss' => 'BOSS',
      '51job' => '51job',
      _ => platform.isEmpty ? (zh ? '未知渠道' : 'Unknown') : platform,
    };

/// Default account slot ID when `accountId` is omitted or legacy single-account.
const String kDefaultRecruitingAccountId = 'default';

String normalizeRecruitingAccountId(String? accountId) {
  final trimmed = (accountId ?? '').trim();
  return trimmed.isEmpty ? kDefaultRecruitingAccountId : trimmed;
}

bool isDefaultRecruitingAccountId(String? accountId) =>
    normalizeRecruitingAccountId(accountId) == kDefaultRecruitingAccountId;

/// Strict cross-account candidate identity key (`platform:accountId:uid`).
String recruitingCandidateAccountKey(String platform, String uid, [String? accountId]) {
  final plat = platform.trim().toLowerCase();
  final acc = normalizeRecruitingAccountId(accountId);
  return '$plat:$acc:${uid.trim()}';
}

final RegExp _genericAccountPlaceholderRe = RegExp(
  r'^(?:boss直聘|boss|智联招聘|智联|猎聘|前程无忧|51job)账号(?:\s*\([^)]*\))?$',
  caseSensitive: false,
);

bool isGenericRecruitingAccountNamePlaceholder(String? raw) {
  final trimmed = (raw ?? '').trim();
  if (trimmed.isEmpty) return true;
  return _genericAccountPlaceholderRe.hasMatch(trimmed);
}

/// Priority chain aligned 1:1 with desktop `account-display.ts`:
/// `accountName` (non-placeholder) > `accountLabel` > `default("主账号"/"Primary")` / `accountId`.
String resolveBaseRecruitingAccountDisplayName({
  String? accountId,
  String? accountName,
  String? accountLabel,
  bool zh = true,
}) {
  final cleanName = (accountName ?? '').trim();
  if (cleanName.isNotEmpty && !isGenericRecruitingAccountNamePlaceholder(cleanName)) {
    return cleanName;
  }
  final cleanLabel = (accountLabel ?? '').trim();
  if (cleanLabel.isNotEmpty) return cleanLabel;
  final normId = normalizeRecruitingAccountId(accountId);
  if (normId == kDefaultRecruitingAccountId) {
    return zh ? '主账号' : 'Primary';
  }
  return normId;
}

String formatPlatformAccountCompact(String platform, String displayName, {bool zh = true}) {
  final platLabel = platformDisplayLabel(platform, zh: zh);
  final clean = displayName.trim();
  return clean.isEmpty ? platLabel : '$platLabel·$clean';
}

/// Configured account slot projected by desktop `GET /__dsh_bots/recruiting/batches` (`configuredAccounts`).
class ConfiguredAccountProjection {
  const ConfiguredAccountProjection({
    required this.platform,
    required this.accountId,
    this.accountLabel,
    this.accountName,
    this.displayName = '',
    this.isDefault = true,
    this.state = 'ready',
    this.isLoggedOut = false,
  });

  final String platform;
  final String accountId;
  final String? accountLabel;
  final String? accountName;
  final String displayName;
  final bool isDefault;
  final String state;
  final bool isLoggedOut;

  String effectiveDisplayName({bool zh = true}) {
    final trimmed = displayName.trim();
    if (trimmed.isNotEmpty && !isGenericRecruitingAccountNamePlaceholder(trimmed)) {
      return trimmed;
    }
    return resolveBaseRecruitingAccountDisplayName(
      accountId: accountId,
      accountName: accountName,
      accountLabel: accountLabel,
      zh: zh,
    );
  }

  ConfiguredAccountProjection copyWith({String? displayName}) => ConfiguredAccountProjection(
        platform: platform,
        accountId: accountId,
        accountLabel: accountLabel,
        accountName: accountName,
        displayName: displayName ?? this.displayName,
        isDefault: isDefault,
        state: state,
        isLoggedOut: isLoggedOut,
      );

  Map<String, Object?> toCacheJson() => {
        'platform': platform,
        'accountId': accountId,
        if (accountLabel != null) 'accountLabel': accountLabel,
        if (accountName != null) 'accountName': accountName,
        if (displayName.isNotEmpty) 'displayName': displayName,
        'isDefault': isDefault,
        'state': state,
        if (isLoggedOut) 'isLoggedOut': true,
      };

  static ConfiguredAccountProjection? parse(Object? raw, {String? fallbackPlatform}) {
    final m = jMap(raw);
    if (m.isEmpty) return null;
    final plat = jStr(m['platform']).trim().isNotEmpty
        ? jStr(m['platform']).trim().toLowerCase()
        : (fallbackPlatform ?? '').trim().toLowerCase();
    if (plat.isEmpty) return null;
    final accId = normalizeRecruitingAccountId(jStr(m['accountId']));
    final labelRaw = jStr(m['accountLabel']).trim();
    final nameRaw = jStr(m['accountName']).trim();
    final displayRaw = jStr(m['displayName']).trim();
    final stateRaw = jStr(m['state']).trim();
    final effectiveState = stateRaw.isEmpty ? 'ready' : stateRaw;
    final loggedOut = jTrue(m['isLoggedOut']) || effectiveState == 'logged_out';
    final isDef = m.containsKey('isDefault') ? jTrue(m['isDefault']) : accId == kDefaultRecruitingAccountId;
    final resolvedDisplay = displayRaw.isNotEmpty && !isGenericRecruitingAccountNamePlaceholder(displayRaw)
        ? displayRaw
        : resolveBaseRecruitingAccountDisplayName(
            accountId: accId,
            accountName: nameRaw,
            accountLabel: labelRaw,
          );
    return ConfiguredAccountProjection(
      platform: plat,
      accountId: accId,
      accountLabel: labelRaw.isEmpty ? null : labelRaw,
      accountName: nameRaw.isEmpty ? null : nameRaw,
      displayName: resolvedDisplay,
      isDefault: isDef,
      state: effectiveState,
      isLoggedOut: loggedOut,
    );
  }
}

/// Applies same-platform homonym disambiguation when two slots share the same display name.
Map<String, List<ConfiguredAccountProjection>> parseConfiguredAccountsMap(Object? raw) {
  final m = jMap(raw);
  if (m.isEmpty) return const {};
  final out = <String, List<ConfiguredAccountProjection>>{};
  for (final entry in m.entries) {
    final plat = entry.key.trim().toLowerCase();
    if (plat.isEmpty) continue;
    final list = <ConfiguredAccountProjection>[];
    final seenIds = <String>{};
    for (final item in jList(entry.value)) {
      final parsed = ConfiguredAccountProjection.parse(item, fallbackPlatform: plat);
      if (parsed == null) continue;
      if (seenIds.add(parsed.accountId)) {
        list.add(parsed);
      }
    }
    if (list.isEmpty) continue;
    // Disambiguate homonyms on the same platform (`陈帆(主号)` vs `陈帆(副号2)`).
    final nameCounts = <String, int>{};
    for (final slot in list) {
      final key = slot.effectiveDisplayName().toLowerCase();
      nameCounts[key] = (nameCounts[key] ?? 0) + 1;
    }
    final disambiguated = <ConfiguredAccountProjection>[
      for (final slot in list)
        if ((nameCounts[slot.effectiveDisplayName().toLowerCase()] ?? 0) > 1)
          slot.copyWith(
            displayName: '${slot.effectiveDisplayName()}(${(slot.accountLabel ?? '').trim().isNotEmpty ? slot.accountLabel!.trim() : slot.accountId})',
          )
        else
          slot,
    ];
    out[plat] = disambiguated;
  }
  return out;
}

bool isMultiAccountPlatformMobile(
  String platform,
  Map<String, List<ConfiguredAccountProjection>> configuredAccounts, [
  Iterable<String?> observedAccountIds = const [],
]) {
  final plat = platform.trim().toLowerCase();
  final slots = configuredAccounts[plat];
  if (slots != null && slots.length >= 2) return true;
  final distinct = <String>{};
  for (final raw in observedAccountIds) {
    final norm = normalizeRecruitingAccountId(raw);
    distinct.add(norm);
    if (norm != kDefaultRecruitingAccountId) return true;
  }
  return distinct.length >= 2;
}

String resolveEffectiveRecruitingAccountDisplayName({
  required String platform,
  String? accountId,
  String? accountName,
  String? accountLabel,
  String? accountDisplayName,
  Map<String, List<ConfiguredAccountProjection>> configuredAccounts = const {},
  bool zh = true,
}) {
  final plat = platform.trim().toLowerCase();
  final normId = normalizeRecruitingAccountId(accountId);
  final slots = configuredAccounts[plat];
  if (slots != null) {
    for (final slot in slots) {
      if (slot.accountId == normId) {
        return slot.effectiveDisplayName(zh: zh);
      }
    }
  }
  final cleanDisp = (accountDisplayName ?? '').trim();
  if (cleanDisp.isNotEmpty && !isGenericRecruitingAccountNamePlaceholder(cleanDisp)) {
    return cleanDisp;
  }
  return resolveBaseRecruitingAccountDisplayName(
    accountId: normId,
    accountName: accountName,
    accountLabel: accountLabel,
    zh: zh,
  );
}

String sourcingChannelLabel(String? channel, {bool zh = true}) => switch ((channel ?? '').toLowerCase()) {
      'recommend' => zh ? '推荐池' : 'Recommend',
      'search' => zh ? '搜索' : 'Search',
      'im' => zh ? '主动沟通' : 'IM',
      _ => '',
    };

String formatBytesLabel(int? bytes) {
  if (bytes == null || bytes <= 0) return '';
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(0)} KB';
  return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
}

/// Citation evidence item backing an AI screening claim.
class CandidateEvidence {
  const CandidateEvidence({required this.claim, required this.sourceQuote});

  final String claim;
  final String sourceQuote;

  static CandidateEvidence? parse(Object? raw) {
    final m = jMap(raw);
    final claim = jStr(m['claim']).trim();
    final quote = jStr(m['sourceQuote']).isNotEmpty ? jStr(m['sourceQuote']).trim() : jStr(m['quote']).trim();
    if (claim.isEmpty && quote.isEmpty) return null;
    return CandidateEvidence(claim: claim, sourceQuote: quote);
  }
}

enum AttachmentDisplayKind { pdf, image, word, none }

/// Verified original attachment metadata for Strategy 2 compliance.
class CandidateAttachmentInfo {
  const CandidateAttachmentInfo({
    this.kind = 'none',
    this.verified = false,
    this.filename,
    this.mimeType,
    this.sizeBytes,
    this.sizeLabel,
    this.sha256,
    this.reason,
  });

  final String kind;
  final bool verified;
  final String? filename;
  final String? mimeType;
  final int? sizeBytes;
  final String? sizeLabel;
  final String? sha256;
  final String? reason;

  bool get hasVerifiedOriginal => verified && kind != 'none' && (sha256 ?? '').isNotEmpty;

  AttachmentDisplayKind get displayKind {
    if (!verified || kind == 'none') return AttachmentDisplayKind.none;
    final mime = (mimeType ?? '').toLowerCase();
    final name = (filename ?? '').toLowerCase();
    if (mime == 'application/pdf' || name.endsWith('.pdf')) return AttachmentDisplayKind.pdf;
    if (mime.startsWith('image/') ||
        name.endsWith('.png') ||
        name.endsWith('.jpg') ||
        name.endsWith('.jpeg') ||
        name.endsWith('.webp')) {
      return AttachmentDisplayKind.image;
    }
    if (mime.contains('word') ||
        mime.contains('officedocument') ||
        name.endsWith('.doc') ||
        name.endsWith('.docx')) {
      return AttachmentDisplayKind.word;
    }
    // Default verified original attachment to PDF when mime/filename is ambiguous.
    return AttachmentDisplayKind.pdf;
  }

  String get formattedSize {
    if ((sizeLabel ?? '').isNotEmpty) return sizeLabel!;
    return formatBytesLabel(sizeBytes);
  }

  String get shortSha {
    final s = sha256 ?? '';
    if (s.length <= 8) return s;
    return s.substring(0, 8);
  }

  Map<String, Object?> toCacheJson() => {
        'kind': kind,
        'verified': verified,
        if (filename != null) 'filename': filename,
        if (mimeType != null) 'mimeType': mimeType,
        if (sizeBytes != null) 'sizeBytes': sizeBytes,
        if (sizeLabel != null) 'sizeLabel': sizeLabel,
        if (sha256 != null) 'sha256': sha256,
        if (reason != null) 'reason': reason,
      };

  static CandidateAttachmentInfo parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return const CandidateAttachmentInfo();
    final rawSize = m['sizeBytes'];
    final sizeBytes = rawSize is num && rawSize.isFinite ? rawSize.toInt() : null;
    final filename = jStr(m['filename']).trim();
    final mimeType = jStr(m['mimeType']).trim();
    final sha = jStr(m['sha256']).trim();
    final sizeLabel = jStr(m['sizeLabel']).trim();
    final reason = jStr(m['reason']).trim();
    final kind = jStr(m['kind']).trim();
    return CandidateAttachmentInfo(
      kind: kind.isEmpty ? (jTrue(m['verified']) ? 'original_attachment' : 'none') : kind,
      verified: jTrue(m['verified']),
      filename: filename.isEmpty ? null : filename,
      mimeType: mimeType.isEmpty ? null : mimeType,
      sizeBytes: sizeBytes,
      sizeLabel: sizeLabel.isEmpty ? null : sizeLabel,
      sha256: sha.isEmpty ? null : sha,
      reason: reason.isEmpty ? null : reason,
    );
  }
}

/// Strategy 2 push transaction state (`not_pushed` | `pushing` | `succeeded` | `unknown` | `failed`).
class CandidatePushStateInfo {
  const CandidatePushStateInfo({
    this.status = 'not_pushed',
    this.requestId,
    this.batchId,
    this.reconciledAt,
    this.lastError,
    this.pushMode,
    this.autoPushedAt,
    this.autoPushError,
    this.autoPushErrorCode,
  });

  final String status;
  final String? requestId;
  final String? batchId;
  final String? reconciledAt;
  final String? lastError;
  final String? pushMode;
  final String? autoPushedAt;
  final String? autoPushError;
  final String? autoPushErrorCode;

  bool get isSucceeded => status == 'succeeded';
  bool get isUnknownLocked => status == 'unknown';
  bool get isPushing => status == 'pushing';
  bool get isAutoPushed => isSucceeded && pushMode == 'auto';
  bool get isAutoPushFailed => status == 'failed' && pushMode == 'auto';

  CandidatePushStateInfo copyWith({
    String? status,
    String? requestId,
    String? batchId,
    String? reconciledAt,
    String? lastError,
    String? pushMode,
    String? autoPushedAt,
    String? autoPushError,
    String? autoPushErrorCode,
  }) =>
      CandidatePushStateInfo(
        status: status ?? this.status,
        requestId: requestId ?? this.requestId,
        batchId: batchId ?? this.batchId,
        reconciledAt: reconciledAt ?? this.reconciledAt,
        lastError: lastError ?? this.lastError,
        pushMode: pushMode ?? this.pushMode,
        autoPushedAt: autoPushedAt ?? this.autoPushedAt,
        autoPushError: autoPushError ?? this.autoPushError,
        autoPushErrorCode: autoPushErrorCode ?? this.autoPushErrorCode,
      );

  Map<String, Object?> toCacheJson() => {
        'status': status,
        if (requestId != null) 'requestId': requestId,
        if (batchId != null) 'batchId': batchId,
        if (reconciledAt != null) 'reconciledAt': reconciledAt,
        if (lastError != null) 'lastError': lastError,
        if (pushMode != null) 'pushMode': pushMode,
        if (autoPushedAt != null) 'autoPushedAt': autoPushedAt,
        if (autoPushError != null) 'autoPushError': autoPushError,
        if (autoPushErrorCode != null) 'autoPushErrorCode': autoPushErrorCode,
      };

  static CandidatePushStateInfo parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return const CandidatePushStateInfo();
    final status = jStr(m['status']).trim();
    final requestId = jStr(m['requestId']).trim();
    final batchId = jStr(m['batchId']).trim();
    final reconciledAt = jStr(m['reconciledAt']).trim();
    final lastError = jStr(m['lastError']).trim();
    final pushMode = jStr(m['pushMode']).trim();
    final autoPushedAt = jStr(m['autoPushedAt']).trim();
    final autoPushError = jStr(m['autoPushError']).trim();
    final autoPushErrorCode = jStr(m['autoPushErrorCode']).trim();
    return CandidatePushStateInfo(
      status: status.isEmpty ? 'not_pushed' : status,
      requestId: requestId.isEmpty ? null : requestId,
      batchId: batchId.isEmpty ? null : batchId,
      reconciledAt: reconciledAt.isEmpty ? null : reconciledAt,
      lastError: lastError.isEmpty ? null : lastError,
      pushMode: pushMode.isEmpty ? null : pushMode,
      autoPushedAt: autoPushedAt.isEmpty ? null : autoPushedAt,
      autoPushError: autoPushError.isEmpty ? null : autoPushError,
      autoPushErrorCode: autoPushErrorCode.isEmpty ? null : autoPushErrorCode,
    );
  }
}

/// Individual Zhiyu business reviewer evaluation (Item #358 read-only snapshot).
class ZhiyuReviewerFeedback {
  const ZhiyuReviewerFeedback({
    required this.reviewerName,
    required this.status,
    this.reviewerId,
    this.role,
    this.note,
    this.updatedAt,
  });

  final String? reviewerId;
  final String reviewerName;

  /// `interview` | `hold` | `reject` | `pending`.
  final String status;
  final String? role;
  final String? note;
  final String? updatedAt;

  static ZhiyuReviewerFeedback? parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return null;
    final name = jStr(m['reviewerName']).trim();
    if (name.isEmpty) return null;
    final rawStatus = jStr(m['status']).trim().toLowerCase();
    final normalizedStatus = switch (rawStatus) {
      'interview' || 'pass' || 'approved' => 'interview',
      'hold' || 'maybe' => 'hold',
      'reject' || 'rejected' || 'eliminated' => 'reject',
      _ => 'pending',
    };
    final rawNote = jStr(m['note']).trim();
    final safeNote = rawNote.isEmpty ? null : maskMobilePhoneText(rawNote);
    final role = jStr(m['role']).trim();
    final updatedAt = jStr(m['updatedAt']).trim();
    final reviewerId = jStr(m['reviewerId']).trim();
    return ZhiyuReviewerFeedback(
      reviewerId: reviewerId.isEmpty ? null : reviewerId,
      reviewerName: name,
      status: normalizedStatus,
      role: role.isEmpty ? null : role,
      note: safeNote,
      updatedAt: updatedAt.isEmpty ? null : updatedAt,
    );
  }
}

/// Aggregated read-only Zhiyu screening feedback attached to a pushed candidate (Item #358).
class CandidateZhiyuScreening {
  const CandidateZhiyuScreening({
    required this.batchId,
    required this.aggregatedStatus,
    this.reviewerCount = 0,
    this.primaryReviewerName,
    this.primaryNote,
    this.latestUpdatedAt,
    this.reviewers = const [],
    this.syncedAt,
  });

  final String batchId;

  /// `interview` | `hold` | `reject` | `pending`.
  final String aggregatedStatus;
  final int reviewerCount;
  final String? primaryReviewerName;
  final String? primaryNote;
  final String? latestUpdatedAt;
  final List<ZhiyuReviewerFeedback> reviewers;
  final String? syncedAt;

  Map<String, Object?> toCacheJson() => {
        'batchId': batchId,
        'aggregatedStatus': aggregatedStatus,
        'reviewerCount': reviewerCount,
        if (primaryReviewerName != null) 'primaryReviewerName': primaryReviewerName,
        if (primaryNote != null) 'primaryNote': primaryNote,
        if (latestUpdatedAt != null) 'latestUpdatedAt': latestUpdatedAt,
        if (syncedAt != null) 'syncedAt': syncedAt,
      };

  static CandidateZhiyuScreening? parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return null;
    final statusRaw = jStr(m['aggregatedStatus']).trim().toLowerCase();
    if (statusRaw.isEmpty) return null;
    final aggregatedStatus = switch (statusRaw) {
      'interview' || 'hold' || 'reject' || 'pending' => statusRaw,
      _ => 'pending',
    };
    final reviewers = <ZhiyuReviewerFeedback>[
      for (final item in jList(m['reviewers'])) ?ZhiyuReviewerFeedback.parse(item),
    ];
    final rawNote = jStr(m['primaryNote']).trim();
    final safeNote = rawNote.isEmpty ? null : maskMobilePhoneText(rawNote);
    final reviewerName = jStr(m['primaryReviewerName']).trim();
    final latestUpdatedAt = jStr(m['latestUpdatedAt']).trim();
    final syncedAt = jStr(m['syncedAt']).trim();
    final countRaw = m['reviewerCount'];
    final reviewerCount = countRaw is num && countRaw.isFinite ? countRaw.toInt() : reviewers.length;
    return CandidateZhiyuScreening(
      batchId: jStr(m['batchId']).trim(),
      aggregatedStatus: aggregatedStatus,
      reviewerCount: reviewerCount,
      primaryReviewerName: reviewerName.isEmpty ? null : reviewerName,
      primaryNote: safeNote,
      latestUpdatedAt: latestUpdatedAt.isEmpty ? null : latestUpdatedAt,
      reviewers: reviewers,
      syncedAt: syncedAt.isEmpty ? null : syncedAt,
    );
  }
}

/// Response of `POST /__dsh_bots/recruiting/zhiyu/sync-results`.
class ZhiyuSyncResultsResponse {
  const ZhiyuSyncResultsResponse({
    this.synced = false,
    this.skippedByTtl = false,
    this.degraded = false,
    this.unsupported = false,
    this.degradedCode,
    this.degradedMessage,
    this.lastSyncAt,
    this.updatedCandidates = 0,
  });

  final bool synced;
  final bool skippedByTtl;
  final bool degraded;
  final bool unsupported;
  final String? degradedCode;
  final String? degradedMessage;
  final String? lastSyncAt;
  final int updatedCandidates;

  static ZhiyuSyncResultsResponse parse(Object? raw) {
    final top = jMap(raw);
    final data = top['data'] is Map ? jMap(top['data']) : top;
    final errMap = jMap(data['degradedError']);
    final degradedCode = jStr(errMap['code']).trim();
    final degradedMsg = jStr(errMap['message']).trim();
    final lastSync = jStr(data['lastSyncAt']).trim();
    return ZhiyuSyncResultsResponse(
      synced: jTrue(data['synced']),
      skippedByTtl: jTrue(data['skippedByTtl']),
      degraded: jTrue(data['degraded']),
      degradedCode: degradedCode.isEmpty ? null : degradedCode,
      degradedMessage: degradedMsg.isEmpty ? null : degradedMsg,
      lastSyncAt: lastSync.isEmpty ? null : lastSync,
      updatedCandidates: jInt(data['updatedCandidates']),
    );
  }
}

/// Unified 3-state human judgment bucket mirroring TypeScript `classifyHumanJudgment()`.
enum HumanJudgmentCategory { suitable, unsuitable, unreviewed }

/// Candidate summary card shown in calibration batch lists.
class RecruitingCandidateCard {
  const RecruitingCandidateCard({
    required this.uid,
    required this.name,
    required this.platform,
    this.accountId,
    this.accountLabel,
    this.accountName,
    this.accountDisplayName,
    this.jobKey,
    this.jobTitle,
    this.roundId,
    this.batchId,
    this.batchNumber,
    this.sourcingChannel,
    this.decision,
    this.aiDecision,
    this.score,
    this.summary = '',
    this.evidence = const [],
    this.gaps = const [],
    this.draftReason = '',
    this.humanVerdict = 'unreviewed',
    this.calibrationNote = '',
    this.attachment = const CandidateAttachmentInfo(),
    this.pushState = const CandidatePushStateInfo(),
    this.zhiyuScreening,
    this.currentTitle,
    this.company,
    this.salary,
    this.experienceYears,
    this.education,
    this.city,
    this.hasArchivedOriginalResume = false,
    this.capturedAt,
    this.greetedAt,
    this.sourceEvidence,
  });

  final String uid;
  final String name;
  final String platform;
  final String? accountId;
  final String? accountLabel;
  final String? accountName;
  final String? accountDisplayName;
  final String? jobKey;
  final String? jobTitle;
  final String? roundId;
  final String? batchId;
  final int? batchNumber;
  final String? sourcingChannel;

  /// `recommend` | `review` | `reject` | null (unrated).
  final String? decision;
  final String? aiDecision;

  /// Null when candidate has not been scored yet (never render a fake 0 score).
  final int? score;
  final String summary;
  final List<CandidateEvidence> evidence;
  final List<String> gaps;
  final String draftReason;

  /// `unreviewed` | `aligned` | `false_positive` | `false_negative`.
  final String humanVerdict;
  final String calibrationNote;
  final CandidateAttachmentInfo attachment;
  final CandidatePushStateInfo pushState;
  final CandidateZhiyuScreening? zhiyuScreening;
  final String? currentTitle;
  final String? company;
  final String? salary;
  final String? experienceYears;
  final String? education;
  final String? city;
  final bool hasArchivedOriginalResume;
  final String? capturedAt;
  final String? greetedAt;
  final String? sourceEvidence;

  String get normalizedAccountId => normalizeRecruitingAccountId(accountId);
  String get accountKey => recruitingCandidateAccountKey(platform, uid, accountId);
  bool get isDefaultAccount => isDefaultRecruitingAccountId(accountId);

  String get effectiveAiDecision => (aiDecision ?? decision ?? '').trim();
  bool get isUnrated => (score == null || score! <= 0) && evidence.isEmpty;
  bool get isAiRejected => !isUnrated && effectiveAiDecision == 'reject';
  bool get isUnreviewed => humanVerdict == 'unreviewed' || humanVerdict.isEmpty;
  bool get isAligned => humanVerdict == 'aligned';
  bool get isRejectedByHuman => humanVerdict == 'false_positive';
  bool get isRescued => humanVerdict == 'false_negative';

  /// Unified 1:1 mirror of `classifyHumanJudgment()` in `calibration-semantics.ts`:
  /// - `suitable`: `false_negative` OR (`aligned` when unrated OR AI origin != 'reject')
  /// - `unsuitable`: `false_positive` OR (`aligned` when AI-rated AND AI origin == 'reject')
  /// - `unreviewed`: `unreviewed` / empty
  HumanJudgmentCategory get humanJudgment {
    if (isUnreviewed) return HumanJudgmentCategory.unreviewed;
    if (isRescued) return HumanJudgmentCategory.suitable;
    if (isRejectedByHuman) return HumanJudgmentCategory.unsuitable;
    if (isUnrated) return HumanJudgmentCategory.suitable;
    return effectiveAiDecision == 'reject'
        ? HumanJudgmentCategory.unsuitable
        : HumanJudgmentCategory.suitable;
  }

  /// Whether Strategy 2 allows initiating push to Zhiyu.
  bool get canPushToZhiyu =>
      attachment.hasVerifiedOriginal &&
      !pushState.isSucceeded &&
      !pushState.isPushing &&
      !pushState.isUnknownLocked;

  Map<String, Object?> toCacheJson() => {
        'uid': uid,
        'name': name,
        'platform': platform,
        if (accountId != null) 'accountId': accountId,
        if (accountLabel != null) 'accountLabel': accountLabel,
        if (accountName != null) 'accountName': accountName,
        if (accountDisplayName != null) 'accountDisplayName': accountDisplayName,
        if (jobKey != null) 'jobKey': jobKey,
        if (jobTitle != null) 'jobTitle': jobTitle,
        if (roundId != null) 'roundId': roundId,
        if (batchId != null) 'batchId': batchId,
        if (batchNumber != null) 'batchNumber': batchNumber,
        if (sourcingChannel != null) 'sourcingChannel': sourcingChannel,
        if (decision != null) 'decision': decision,
        if (aiDecision != null) 'aiDecision': aiDecision,
        if (score != null) 'score': score,
        if (summary.isNotEmpty) 'summary': summary,
        if ((score == null || score! <= 0) && evidence.isNotEmpty)
          'evidence': [
            {'claim': evidence.first.claim, 'sourceQuote': ''}
          ],
        'humanVerdict': humanVerdict,
        if (calibrationNote.isNotEmpty) 'calibrationNote': calibrationNote,
        'attachment': attachment.toCacheJson(),
        'pushState': pushState.toCacheJson(),
        if (zhiyuScreening != null) 'zhiyuScreening': zhiyuScreening!.toCacheJson(),
        if (currentTitle != null) 'currentTitle': currentTitle,
        if (company != null) 'company': company,
        if (salary != null) 'salary': salary,
        if (experienceYears != null) 'experienceYears': experienceYears,
        if (education != null) 'education': education,
        if (city != null) 'city': city,
        if (hasArchivedOriginalResume) 'hasArchivedOriginalResume': true,
        if (capturedAt != null) 'capturedAt': capturedAt,
        if (greetedAt != null) 'greetedAt': greetedAt,
      };

  RecruitingCandidateCard copyWith({
    String? decision,
    String? aiDecision,
    int? score,
    String? humanVerdict,
    String? calibrationNote,
    CandidatePushStateInfo? pushState,
    CandidateAttachmentInfo? attachment,
    CandidateZhiyuScreening? zhiyuScreening,
    String? roundId,
  }) =>
      RecruitingCandidateCard(
        uid: uid,
        name: name,
        platform: platform,
        accountId: accountId,
        accountLabel: accountLabel,
        accountName: accountName,
        accountDisplayName: accountDisplayName,
        jobKey: jobKey,
        jobTitle: jobTitle,
        roundId: roundId ?? this.roundId,
        batchId: batchId,
        batchNumber: batchNumber,
        sourcingChannel: sourcingChannel,
        decision: decision ?? this.decision,
        aiDecision: aiDecision ?? this.aiDecision,
        score: score ?? this.score,
        summary: summary,
        evidence: evidence,
        gaps: gaps,
        draftReason: draftReason,
        humanVerdict: humanVerdict ?? this.humanVerdict,
        calibrationNote: calibrationNote ?? this.calibrationNote,
        attachment: attachment ?? this.attachment,
        pushState: pushState ?? this.pushState,
        zhiyuScreening: zhiyuScreening ?? this.zhiyuScreening,
        currentTitle: currentTitle,
        company: company,
        salary: salary,
        experienceYears: experienceYears,
        education: education,
        city: city,
        hasArchivedOriginalResume: hasArchivedOriginalResume,
        capturedAt: capturedAt,
        greetedAt: greetedAt,
        sourceEvidence: sourceEvidence,
      );

  static RecruitingCandidateCard? parse(
    Object? raw, {
    String? fallbackPlatform,
    String? fallbackAccountId,
    String? fallbackAccountLabel,
    String? fallbackAccountName,
    String? fallbackAccountDisplayName,
    String? fallbackBatchId,
    int? fallbackBatchNumber,
    String? fallbackJobTitle,
    String? fallbackRoundId,
  }) {
    final m = jMap(raw);
    final uid = jStr(m['uid']).trim();
    if (uid.isEmpty) return null;
    final name = jStr(m['name']).trim();
    final platform = jStr(m['platform']).trim().isNotEmpty ? jStr(m['platform']).trim() : (fallbackPlatform ?? 'liepin');
    final decisionRaw = jStr(m['decision']).isNotEmpty ? jStr(m['decision']) : jStr(m['latestDecision']);
    final aiDecisionRaw = jStr(m['aiDecision']).isNotEmpty ? jStr(m['aiDecision']) : jStr(m['latestAiDecision']);
    final rawScore = m['score'] ?? m['latestScore'];
    final evalCount = m['evaluationCount'] is num ? (m['evaluationCount'] as num).toInt() : null;
    int? score;
    if (rawScore is num && rawScore.isFinite) {
      final s = rawScore.round();
      // Do not treat 0 as a real score when candidate is unrated (no decision & no evaluations).
      if (s > 0 || decisionRaw.isNotEmpty || (evalCount != null && evalCount > 0)) {
        score = s;
      }
    }
    final verdictRaw = jStr(m['humanVerdict']).isNotEmpty
        ? jStr(m['humanVerdict'])
        : jStr(m['latestHumanVerdict']);
    final noteRaw = jStr(m['calibrationNote']).isNotEmpty
        ? jStr(m['calibrationNote'])
        : jStr(m['latestCalibrationNote']);
    final hasExplicitRoundKey = m.containsKey('roundId') || m.containsKey('latestRoundId');
    final roundRaw = jStr(m['roundId']).isNotEmpty ? jStr(m['roundId']) : jStr(m['latestRoundId']);
    final resolvedRoundId = roundRaw.isNotEmpty ? roundRaw : (hasExplicitRoundKey ? null : fallbackRoundId);
    final jobRaw = jStr(m['jobTitle']).isNotEmpty ? jStr(m['jobTitle']) : jStr(m['latestJobTitle']);
    final srcRaw = jStr(m['sourcingChannel']).trim();
    final summaryRaw = jStr(m['summary']).isNotEmpty ? jStr(m['summary']) : jStr(m['latestSummary']);
    final draftRaw = jStr(m['draftReason']).isNotEmpty ? jStr(m['draftReason']) : jStr(m['latestDraftReason']);

    // Attachment may be nested object or flattened fields on TalentPoolIndexEntry.
    CandidateAttachmentInfo att;
    if (m['attachment'] is Map) {
      att = CandidateAttachmentInfo.parse(m['attachment']);
    } else if (jTrue(m['attachmentVerified'])) {
      att = CandidateAttachmentInfo(
        kind: 'original_attachment',
        verified: true,
        filename: jStr(m['attachmentFilename']).isEmpty ? null : jStr(m['attachmentFilename']),
        sha256: jStr(m['attachmentSha256']).isEmpty ? null : jStr(m['attachmentSha256']),
        sizeBytes: m['attachmentSizeBytes'] is num ? (m['attachmentSizeBytes'] as num).toInt() : null,
        reason: jStr(m['attachmentReason']).isEmpty ? null : jStr(m['attachmentReason']),
      );
    } else {
      att = const CandidateAttachmentInfo();
    }

    CandidatePushStateInfo pushState;
    if (m['pushState'] is Map) {
      pushState = CandidatePushStateInfo.parse(m['pushState']);
    } else if (m['latestPushState'] is Map) {
      pushState = CandidatePushStateInfo.parse(m['latestPushState']);
    } else if (jStr(m['latestPushStatus']).isNotEmpty) {
      pushState = CandidatePushStateInfo(status: jStr(m['latestPushStatus']));
    } else {
      pushState = const CandidatePushStateInfo();
    }

    String? optStr(String key) {
      final v = jStr(m[key]).trim();
      return v.isEmpty ? null : v;
    }

    return RecruitingCandidateCard(
      uid: uid,
      name: name.isEmpty ? uid : name,
      platform: platform,
      accountId: optStr('accountId') ?? fallbackAccountId,
      accountLabel: optStr('accountLabel') ?? fallbackAccountLabel,
      accountName: optStr('accountName') ?? fallbackAccountName,
      accountDisplayName: optStr('accountDisplayName') ?? fallbackAccountDisplayName,
      jobKey: optStr('jobKey') ?? optStr('latestJobKey'),
      jobTitle: jobRaw.isNotEmpty ? jobRaw : fallbackJobTitle,
      roundId: resolvedRoundId,
      batchId: optStr('batchId') ?? fallbackBatchId,
      batchNumber: m['batchNumber'] is num ? (m['batchNumber'] as num).toInt() : fallbackBatchNumber,
      sourcingChannel: srcRaw.isEmpty ? null : srcRaw,
      decision: decisionRaw.isEmpty ? null : decisionRaw,
      aiDecision: aiDecisionRaw.isEmpty ? null : aiDecisionRaw,
      score: score,
      summary: summaryRaw,
      evidence: [
        for (final e in jList(m['evidence'] ?? m['latestEvidence'])) ?CandidateEvidence.parse(e),
      ],
      gaps: jStrings(m['gaps'] ?? m['latestGaps']),
      draftReason: draftRaw,
      humanVerdict: verdictRaw.isEmpty ? 'unreviewed' : verdictRaw,
      calibrationNote: noteRaw,
      attachment: att,
      pushState: pushState,
      zhiyuScreening: CandidateZhiyuScreening.parse(m['zhiyuScreening']),
      currentTitle: optStr('currentTitle'),
      company: optStr('company'),
      salary: optStr('salary'),
      experienceYears: optStr('experienceYears'),
      education: optStr('education'),
      city: optStr('city'),
      hasArchivedOriginalResume: jTrue(m['hasArchivedOriginalResume']) || jTrue(m['hasOriginalResume']),
      capturedAt: optStr('capturedAt') ?? optStr('updatedAt'),
      greetedAt: optStr('greetedAt'),
      sourceEvidence: optStr('sourceEvidence'),
    );
  }
}

/// Capture batch grouping candidates in reverse chronological order.
class RecruitingBatch {
  const RecruitingBatch({
    required this.batchId,
    required this.batchNumber,
    required this.platform,
    this.accountId,
    this.accountLabel,
    this.accountName,
    this.accountDisplayName,
    this.jobTitle,
    this.roundId,
    this.source = 'ai_turn',
    this.createdAt = '',
    this.updatedAt = '',
    this.candidateCount = 0,
    this.isLatest = false,
    this.status = 'completed',
    this.activityStage,
    this.activityLabel,
    this.candidates = const [],
  });

  final String batchId;
  final int batchNumber;
  final String platform;
  final String? accountId;
  final String? accountLabel;
  final String? accountName;
  final String? accountDisplayName;
  final String? jobTitle;
  final String? roundId;
  final String source;
  final String createdAt;
  final String updatedAt;
  final int candidateCount;
  final bool isLatest;
  final String status;
  final String? activityStage;
  final String? activityLabel;
  final List<RecruitingCandidateCard> candidates;

  String get normalizedAccountId => normalizeRecruitingAccountId(accountId);

  RecruitingBatch copyWith({List<RecruitingCandidateCard>? candidates}) => RecruitingBatch(
        batchId: batchId,
        batchNumber: batchNumber,
        platform: platform,
        accountId: accountId,
        accountLabel: accountLabel,
        accountName: accountName,
        accountDisplayName: accountDisplayName,
        jobTitle: jobTitle,
        roundId: roundId,
        source: source,
        createdAt: createdAt,
        updatedAt: updatedAt,
        candidateCount: candidates?.length ?? candidateCount,
        isLatest: isLatest,
        status: status,
        activityStage: activityStage,
        activityLabel: activityLabel,
        candidates: candidates ?? this.candidates,
      );

  Map<String, Object?> toCacheJson() => {
        'batchId': batchId,
        'batchNumber': batchNumber,
        'platform': platform,
        if (accountId != null) 'accountId': accountId,
        if (accountLabel != null) 'accountLabel': accountLabel,
        if (accountName != null) 'accountName': accountName,
        if (accountDisplayName != null) 'accountDisplayName': accountDisplayName,
        if (jobTitle != null) 'jobTitle': jobTitle,
        if (roundId != null) 'roundId': roundId,
        'source': source,
        if (createdAt.isNotEmpty) 'createdAt': createdAt,
        if (updatedAt.isNotEmpty) 'updatedAt': updatedAt,
        'candidateCount': candidateCount,
        if (isLatest) 'isLatest': true,
        'status': status,
        if (activityStage != null) 'activityStage': activityStage,
        if (activityLabel != null) 'activityLabel': activityLabel,
        'candidates': [for (final c in candidates) c.toCacheJson()],
      };

  static RecruitingBatch? parse(Object? raw) {
    final m = jMap(raw);
    final batchId = jStr(m['batchId']).trim();
    if (batchId.isEmpty) return null;
    final platform = jStr(m['platform']).trim().isEmpty ? 'liepin' : jStr(m['platform']).trim();
    final batchNum = jInt(m['batchNumber']);
    final jobTitle = jStr(m['jobTitle']).trim();
    final roundId = jStr(m['roundId']).trim();
    final accountId = jStr(m['accountId']).trim();
    final accountLabel = jStr(m['accountLabel']).trim();
    final accountName = jStr(m['accountName']).trim();
    final accountDisplayName = jStr(m['accountDisplayName']).trim();
    final candidates = <RecruitingCandidateCard>[
      for (final c in jList(m['candidates']))
        ?RecruitingCandidateCard.parse(
          c,
          fallbackPlatform: platform,
          fallbackAccountId: accountId.isEmpty ? null : accountId,
          fallbackAccountLabel: accountLabel.isEmpty ? null : accountLabel,
          fallbackAccountName: accountName.isEmpty ? null : accountName,
          fallbackAccountDisplayName: accountDisplayName.isEmpty ? null : accountDisplayName,
          fallbackBatchId: batchId,
          fallbackBatchNumber: batchNum,
          fallbackJobTitle: jobTitle.isEmpty ? null : jobTitle,
          fallbackRoundId: roundId.isEmpty ? null : roundId,
        ),
    ];
    return RecruitingBatch(
      batchId: batchId,
      batchNumber: batchNum,
      platform: platform,
      accountId: accountId.isEmpty ? null : accountId,
      accountLabel: accountLabel.isEmpty ? null : accountLabel,
      accountName: accountName.isEmpty ? null : accountName,
      accountDisplayName: accountDisplayName.isEmpty ? null : accountDisplayName,
      jobTitle: jobTitle.isEmpty ? null : jobTitle,
      roundId: roundId.isEmpty ? null : roundId,
      source: jStr(m['source']).isEmpty ? 'ai_turn' : jStr(m['source']),
      createdAt: jStr(m['createdAt']),
      updatedAt: jStr(m['updatedAt']),
      candidateCount: m['candidateCount'] is num ? (m['candidateCount'] as num).toInt() : candidates.length,
      isLatest: jTrue(m['isLatest']),
      status: jStr(m['status']).isEmpty ? 'completed' : jStr(m['status']),
      activityStage: jStr(m['activityStage']).isEmpty ? null : jStr(m['activityStage']),
      activityLabel: jStr(m['activityLabel']).isEmpty ? null : jStr(m['activityLabel']),
      candidates: candidates,
    );
  }
}

/// Autocomplete job option returned by `GET /__dsh_bots/recruiting/batches` (`recommendedJobOptions`).
class RecommendedJobOption {
  const RecommendedJobOption({
    required this.jobTitle,
    this.jobKey,
    this.jobStatus = 'unknown',
    this.hasPrompt = false,
    this.source = '',
  });

  final String jobTitle;
  final String? jobKey;
  final String jobStatus;
  final bool hasPrompt;
  final String source;

  bool get isActive => jobStatus == 'active';

  Map<String, Object?> toCacheJson() => {
        'jobTitle': jobTitle,
        if (jobKey != null) 'jobKey': jobKey,
        'jobStatus': jobStatus,
        if (hasPrompt) 'hasPrompt': true,
        if (source.isNotEmpty) 'source': source,
      };

  static RecommendedJobOption? parse(Object? raw) {
    final m = jMap(raw);
    final title = jStr(m['jobTitle']).trim();
    if (title.isEmpty) return null;
    final key = jStr(m['jobKey']).trim();
    final status = jStr(m['jobStatus']).trim();
    return RecommendedJobOption(
      jobTitle: title,
      jobKey: key.isEmpty ? null : key,
      jobStatus: status.isEmpty ? 'unknown' : status,
      hasPrompt: jTrue(m['hasPrompt']),
      source: jStr(m['source']).trim(),
    );
  }
}

/// Server-side pagination metadata returned by desktop `GET /__dsh_bots/recruiting/batches` (Item #856).
class RecruitingBatchesPagination {
  const RecruitingBatchesPagination({
    this.limit,
    this.offset = 0,
    this.totalBatches = 0,
    this.returnedBatches = 0,
    this.hasMore = false,
  });

  final int? limit;
  final int offset;
  final int totalBatches;
  final int returnedBatches;
  final bool hasMore;

  Map<String, Object?> toCacheJson() => {
        if (limit != null) 'limit': limit,
        'offset': offset,
        'totalBatches': totalBatches,
        'returnedBatches': returnedBatches,
        'hasMore': hasMore,
      };

  static RecruitingBatchesPagination? parse(Object? raw) {
    if (raw is! Map) return null;
    final m = jMap(raw);
    if (m.isEmpty) return null;
    final limitRaw = m['limit'];
    return RecruitingBatchesPagination(
      limit: limitRaw is num ? limitRaw.toInt() : null,
      offset: jInt(m['offset']),
      totalBatches: jInt(m['totalBatches']),
      returnedBatches: jInt(m['returnedBatches']),
      hasMore: jTrue(m['hasMore']),
    );
  }
}

/// Top-level response of `GET /__dsh_bots/recruiting/batches`.
class RecruitingBatchesResponse {
  const RecruitingBatchesResponse({
    required this.batches,
    this.totalUniqueCandidates = 0,
    this.totalBatchEntries = 0,
    this.unreviewedCount = 0,
    this.jobs = const [],
    this.recommendedJobOptions = const [],
    this.configuredAccounts = const {},
    this.observedAccountIdsByPlatform = const {},
    this.accountSlotCounts = const {},
    this.pagination,
    this.zhiyuLastSyncAt,
    this.zhiyuDegradedCode,
    this.zhiyuDegradedMessage,
  });

  final List<RecruitingBatch> batches;
  final int totalUniqueCandidates;
  final int totalBatchEntries;
  final int unreviewedCount;
  final List<String> jobs;
  final List<RecommendedJobOption> recommendedJobOptions;
  final Map<String, List<ConfiguredAccountProjection>> configuredAccounts;
  final Map<String, Set<String>> observedAccountIdsByPlatform;
  final Map<String, int> accountSlotCounts;
  final RecruitingBatchesPagination? pagination;
  final String? zhiyuLastSyncAt;
  final String? zhiyuDegradedCode;
  final String? zhiyuDegradedMessage;

  RecruitingBatchesResponse copyWith({
    List<RecruitingBatch>? batches,
    int? unreviewedCount,
    List<String>? jobs,
    List<RecommendedJobOption>? recommendedJobOptions,
    Map<String, List<ConfiguredAccountProjection>>? configuredAccounts,
    Map<String, Set<String>>? observedAccountIdsByPlatform,
    Map<String, int>? accountSlotCounts,
    RecruitingBatchesPagination? pagination,
    String? zhiyuLastSyncAt,
    String? zhiyuDegradedCode,
    String? zhiyuDegradedMessage,
  }) =>
      RecruitingBatchesResponse(
        batches: batches ?? this.batches,
        totalUniqueCandidates: totalUniqueCandidates,
        totalBatchEntries: totalBatchEntries,
        unreviewedCount: unreviewedCount ?? this.unreviewedCount,
        jobs: jobs ?? this.jobs,
        recommendedJobOptions: recommendedJobOptions ?? this.recommendedJobOptions,
        configuredAccounts: configuredAccounts ?? this.configuredAccounts,
        observedAccountIdsByPlatform: observedAccountIdsByPlatform ?? this.observedAccountIdsByPlatform,
        accountSlotCounts: accountSlotCounts ?? this.accountSlotCounts,
        pagination: pagination ?? this.pagination,
        zhiyuLastSyncAt: zhiyuLastSyncAt ?? this.zhiyuLastSyncAt,
        zhiyuDegradedCode: zhiyuDegradedCode ?? this.zhiyuDegradedCode,
        zhiyuDegradedMessage: zhiyuDegradedMessage ?? this.zhiyuDegradedMessage,
      );

  Map<String, Object?> toCacheJson() => {
        'batches': [for (final b in batches) b.toCacheJson()],
        'totalUniqueCandidates': totalUniqueCandidates,
        'totalBatchEntries': totalBatchEntries,
        'unreviewedCount': unreviewedCount,
        'totalUnreviewedCount': unreviewedCount,
        'jobs': jobs,
        'recommendedJobOptions': [for (final r in recommendedJobOptions) r.toCacheJson()],
        'configuredAccounts': {
          for (final entry in configuredAccounts.entries)
            entry.key: [for (final s in entry.value) s.toCacheJson()],
        },
        if (observedAccountIdsByPlatform.isNotEmpty)
          'observedAccountIdsByPlatform': {
            for (final entry in observedAccountIdsByPlatform.entries)
              entry.key: entry.value.toList(growable: false),
          },
        if (accountSlotCounts.isNotEmpty) 'accountSlotCounts': accountSlotCounts,
        if (pagination != null) 'pagination': pagination!.toCacheJson(),
        if (zhiyuLastSyncAt != null) 'zhiyuLastSyncAt': zhiyuLastSyncAt,
      };

  static RecruitingBatchesResponse parse(Object? raw) {
    final top = jMap(raw);
    final data = top['data'] is Map ? jMap(top['data']) : top;
    final batches = <RecruitingBatch>[
      for (final b in jList(data['batches'])) ?RecruitingBatch.parse(b),
    ];
    final configuredAccounts = parseConfiguredAccountsMap(data['configuredAccounts']);
    final seenAccountKeys = <String>{};
    var computedUnreviewed = 0;
    final derivedJobs = <String>{};
    for (final b in batches) {
      if ((b.jobTitle ?? '').isNotEmpty) derivedJobs.add(b.jobTitle!);
      for (final c in b.candidates) {
        if ((c.jobTitle ?? '').isNotEmpty) derivedJobs.add(c.jobTitle!);
        if (seenAccountKeys.add(c.accountKey) && c.isUnreviewed) {
          computedUnreviewed++;
        }
      }
    }
    final rawJobs = jStrings(data['jobs']).where((j) => j.trim().isNotEmpty).toList();
    final jobs = rawJobs.isNotEmpty ? rawJobs : (derivedJobs.toList()..sort());
    final parsedOptions = <RecommendedJobOption>[
      for (final item in jList(data['recommendedJobOptions'])) ?RecommendedJobOption.parse(item),
    ];
    final effectiveRecommendedOptions = parsedOptions.isNotEmpty
        ? parsedOptions
        : [for (final j in jobs) RecommendedJobOption(jobTitle: j, source: 'batches')];
    final totalUnreviewedRaw = data['totalUnreviewedCount'] ?? data['unreviewedCount'];
    final unreviewed = totalUnreviewedRaw is num ? totalUnreviewedRaw.toInt() : computedUnreviewed;
    final observedRaw = jMap(data['observedAccountIdsByPlatform']);
    final observedAccounts = <String, Set<String>>{};
    for (final entry in observedRaw.entries) {
      final plat = entry.key.trim().toLowerCase();
      if (plat.isEmpty) continue;
      final ids = <String>{
        for (final v in jList(entry.value))
          if (v is String && v.trim().isNotEmpty) normalizeRecruitingAccountId(v),
      };
      if (ids.isNotEmpty) observedAccounts[plat] = ids;
    }
    final slotCountsRaw = jMap(data['accountSlotCounts']);
    final slotCounts = <String, int>{};
    for (final entry in slotCountsRaw.entries) {
      final v = entry.value;
      if (v is num) slotCounts[entry.key] = v.toInt();
    }
    final pagination = RecruitingBatchesPagination.parse(data['pagination']);
    final zhiyuLastSync = jStr(data['zhiyuLastSyncAt']).trim();
    final zhiyuErrMap = jMap(data['zhiyuDegradedError']);
    final zhiyuDegradedCode = jStr(zhiyuErrMap['code']).trim();
    final zhiyuDegradedMsg = jStr(zhiyuErrMap['message']).trim();
    return RecruitingBatchesResponse(
      batches: batches,
      totalUniqueCandidates: data['totalUniqueCandidates'] is num
          ? (data['totalUniqueCandidates'] as num).toInt()
          : seenAccountKeys.length,
      totalBatchEntries: data['totalBatchEntries'] is num ? (data['totalBatchEntries'] as num).toInt() : batches.fold(0, (s, b) => s + b.candidates.length),
      unreviewedCount: unreviewed,
      jobs: jobs,
      recommendedJobOptions: effectiveRecommendedOptions,
      configuredAccounts: configuredAccounts,
      observedAccountIdsByPlatform: observedAccounts,
      accountSlotCounts: slotCounts,
      pagination: pagination,
      zhiyuLastSyncAt: zhiyuLastSync.isEmpty ? null : zhiyuLastSync,
      zhiyuDegradedCode: zhiyuDegradedCode.isEmpty ? null : zhiyuDegradedCode,
      zhiyuDegradedMessage: zhiyuDegradedMsg.isEmpty ? null : zhiyuDegradedMsg,
    );
  }
}

// =============================================================================
// Full Structured Online Resume (ArchivedOriginalResume) & Candidate Detail
// =============================================================================

class OriginalResumeBaseInfo {
  const OriginalResumeBaseInfo({
    this.name,
    this.sex,
    this.age,
    this.city,
    this.company,
    this.title,
    this.industry,
    this.salary,
    this.workYears,
    this.workStatus,
    this.refreshDate,
  });

  final String? name;
  final String? sex;
  final String? age;
  final String? city;
  final String? company;
  final String? title;
  final String? industry;
  final String? salary;
  final String? workYears;
  final String? workStatus;
  final String? refreshDate;

  static OriginalResumeBaseInfo parse(Object? raw) {
    final m = jMap(raw);
    String? s(String k) {
      final v = m[k];
      if (v == null) return null;
      final str = '$v'.trim();
      return str.isEmpty ? null : str;
    }

    return OriginalResumeBaseInfo(
      name: s('name'),
      sex: s('sex'),
      age: s('age'),
      city: s('city'),
      company: s('company'),
      title: s('title'),
      industry: s('industry'),
      salary: s('salary'),
      workYears: s('workYears'),
      workStatus: s('workStatus'),
      refreshDate: s('refreshDate'),
    );
  }
}

class OriginalResumeJobWant {
  const OriginalResumeJobWant({
    this.titles = const [],
    this.industries = const [],
    this.cities = const [],
    this.salary,
    this.labels = const [],
  });

  final List<String> titles;
  final List<String> industries;
  final List<String> cities;
  final String? salary;
  final List<String> labels;

  String get formattedLine {
    final parts = <String>[
      if (titles.isNotEmpty) titles.join(' / '),
      if (cities.isNotEmpty) cities.join('、'),
      if ((salary ?? '').isNotEmpty) salary!,
      if (industries.isNotEmpty) industries.join(' / '),
    ];
    return parts.join(' · ');
  }

  static OriginalResumeJobWant parse(Object? raw) {
    final m = jMap(raw);
    final salary = jStr(m['salary']).trim();
    return OriginalResumeJobWant(
      titles: jStrings(m['titles']),
      industries: jStrings(m['industries']),
      cities: jStrings(m['cities']),
      salary: salary.isEmpty ? null : salary,
      labels: jStrings(m['labels']),
    );
  }
}

class OriginalResumeEduItem {
  const OriginalResumeEduItem({
    required this.school,
    this.major,
    this.degree,
    this.period,
    this.duration,
    this.tags = const [],
    this.tips,
    this.isFullTime,
  });

  final String school;
  final String? major;
  final String? degree;
  final String? period;
  final String? duration;
  final List<String> tags;
  final String? tips;
  final bool? isFullTime;

  static OriginalResumeEduItem? parse(Object? raw) {
    final m = jMap(raw);
    final school = jStr(m['school']).trim();
    if (school.isEmpty) return null;
    String? s(String k) {
      final v = jStr(m[k]).trim();
      return v.isEmpty ? null : v;
    }

    return OriginalResumeEduItem(
      school: school,
      major: s('major'),
      degree: s('degree'),
      period: s('period'),
      duration: s('duration'),
      tags: jStrings(m['tags']),
      tips: s('tips'),
      isFullTime: m['isFullTime'] is bool ? m['isFullTime'] as bool : null,
    );
  }
}

class OriginalResumeWorkItem {
  const OriginalResumeWorkItem({
    required this.company,
    this.title,
    this.period,
    this.duration,
    this.industry,
    this.companyScale,
    this.companyKind,
    this.workType,
    this.subordinate,
    this.duty = '',
    this.tips,
  });

  final String company;
  final String? title;
  final String? period;
  final String? duration;
  final String? industry;
  final String? companyScale;
  final String? companyKind;
  final String? workType;
  final String? subordinate;
  final String duty;
  final String? tips;

  static OriginalResumeWorkItem? parse(Object? raw) {
    final m = jMap(raw);
    final company = jStr(m['company']).trim();
    final duty = jStr(m['duty']).trim();
    if (company.isEmpty && duty.isEmpty) return null;
    String? s(String k) {
      final v = jStr(m[k]).trim();
      return v.isEmpty ? null : v;
    }

    return OriginalResumeWorkItem(
      company: company.isEmpty ? (s('title') ?? '工作经历') : company,
      title: s('title'),
      period: s('period'),
      duration: s('duration'),
      industry: s('industry'),
      companyScale: s('companyScale'),
      companyKind: s('companyKind'),
      workType: s('workType'),
      subordinate: s('subordinate'),
      duty: duty,
      tips: s('tips'),
    );
  }
}

class OriginalResumeProjectItem {
  const OriginalResumeProjectItem({
    required this.name,
    this.role,
    this.company,
    this.period,
    this.duration,
    this.descr = '',
    this.duty,
    this.achievement,
    this.tips,
  });

  final String name;
  final String? role;
  final String? company;
  final String? period;
  final String? duration;
  final String descr;
  final String? duty;
  final String? achievement;
  final String? tips;

  static OriginalResumeProjectItem? parse(Object? raw) {
    final m = jMap(raw);
    final name = jStr(m['name']).trim();
    final descr = jStr(m['descr']).trim();
    if (name.isEmpty && descr.isEmpty) return null;
    String? s(String k) {
      final v = jStr(m[k]).trim();
      return v.isEmpty ? null : v;
    }

    return OriginalResumeProjectItem(
      name: name.isEmpty ? '项目经历' : name,
      role: s('role'),
      company: s('company'),
      period: s('period'),
      duration: s('duration'),
      descr: descr,
      duty: s('duty'),
      achievement: s('achievement'),
      tips: s('tips'),
    );
  }
}

class OriginalResumeStructured {
  const OriginalResumeStructured({
    this.baseInfo = const OriginalResumeBaseInfo(),
    this.jobWants = const [],
    this.eduExperiences = const [],
    this.workExperiences = const [],
    this.projectExperiences = const [],
    this.languages = const [],
    this.tags = const [],
    this.selfDescr,
    this.additionalInfo,
    this.credentialNames = const [],
    this.researchExperiences = const [],
    this.paperAchievements = const [],
    this.brights = const [],
    this.risks = const [],
    this.intentionSummary,
  });

  final OriginalResumeBaseInfo baseInfo;
  final List<OriginalResumeJobWant> jobWants;
  final List<OriginalResumeEduItem> eduExperiences;
  final List<OriginalResumeWorkItem> workExperiences;
  final List<OriginalResumeProjectItem> projectExperiences;
  final List<String> languages;
  final List<String> tags;
  final String? selfDescr;
  final String? additionalInfo;
  final List<String> credentialNames;
  final List<String> researchExperiences;
  final List<String> paperAchievements;
  final List<String> brights;
  final List<String> risks;
  final String? intentionSummary;

  bool get hasStructuredSections =>
      eduExperiences.isNotEmpty ||
      workExperiences.isNotEmpty ||
      projectExperiences.isNotEmpty ||
      jobWants.isNotEmpty ||
      tags.isNotEmpty ||
      (selfDescr ?? '').isNotEmpty;

  static OriginalResumeStructured parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return const OriginalResumeStructured();
    String? s(String k) {
      final v = jStr(m[k]).trim();
      return v.isEmpty ? null : v;
    }

    return OriginalResumeStructured(
      baseInfo: OriginalResumeBaseInfo.parse(m['baseInfo']),
      jobWants: [for (final x in jList(m['jobWants'])) OriginalResumeJobWant.parse(x)],
      eduExperiences: [
        for (final x in jList(m['eduExperiences'])) ?OriginalResumeEduItem.parse(x),
      ],
      workExperiences: [
        for (final x in jList(m['workExperiences'])) ?OriginalResumeWorkItem.parse(x),
      ],
      projectExperiences: [
        for (final x in jList(m['projectExperiences'])) ?OriginalResumeProjectItem.parse(x),
      ],
      languages: jStrings(m['languages']),
      tags: jStrings(m['tags']),
      selfDescr: s('selfDescr'),
      additionalInfo: s('additionalInfo'),
      credentialNames: jStrings(m['credentialNames']),
      researchExperiences: jStrings(m['researchExperiences']),
      paperAchievements: jStrings(m['paperAchievements']),
      brights: jStrings(m['brights']),
      risks: jStrings(m['risks']),
      intentionSummary: s('intentionSummary'),
    );
  }
}

class OriginalResumeSection {
  const OriginalResumeSection({required this.id, required this.title, required this.text});

  final String id;
  final String title;
  final String text;

  static OriginalResumeSection? parse(Object? raw) {
    final m = jMap(raw);
    final title = jStr(m['title']).trim();
    final text = jStr(m['text']).trim();
    if (title.isEmpty && text.isEmpty) return null;
    return OriginalResumeSection(id: jStr(m['id']), title: title, text: text);
  }
}

class ArchivedOriginalResume {
  const ArchivedOriginalResume({
    required this.uid,
    required this.platform,
    this.archivedAt = '',
    this.source = '',
    this.charCount = 0,
    this.fullText = '',
    this.sections = const [],
    this.structured = const OriginalResumeStructured(),
  });

  final String uid;
  final String platform;
  final String archivedAt;
  final String source;
  final int charCount;
  final String fullText;
  final List<OriginalResumeSection> sections;
  final OriginalResumeStructured structured;

  static ArchivedOriginalResume? parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return null;
    final uid = jStr(m['uid']).trim();
    final fullText = jStr(m['fullText']).trim();
    final structured = OriginalResumeStructured.parse(m['structured']);
    final sections = [
      for (final x in jList(m['sections'])) ?OriginalResumeSection.parse(x),
    ];
    if (uid.isEmpty && fullText.isEmpty && !structured.hasStructuredSections && sections.isEmpty) {
      return null;
    }
    return ArchivedOriginalResume(
      uid: uid,
      platform: jStr(m['platform']),
      archivedAt: jStr(m['archivedAt']),
      source: jStr(m['source']),
      charCount: jInt(m['charCount']) > 0 ? jInt(m['charCount']) : fullText.length,
      fullText: fullText,
      sections: sections,
      structured: structured,
    );
  }
}

class CandidateEvaluationRecord {
  const CandidateEvaluationRecord({
    required this.roundId,
    required this.platform,
    this.jobTitle = '',
    this.decision = '',
    this.aiDecision,
    this.score,
    this.summary = '',
    this.evidence = const [],
    this.gaps = const [],
    this.draftReason = '',
    this.humanVerdict,
    this.calibrationNote,
    this.evaluatedAt = '',
  });

  final String roundId;
  final String platform;
  final String jobTitle;
  final String decision;
  final String? aiDecision;
  final int? score;
  final String summary;
  final List<CandidateEvidence> evidence;
  final List<String> gaps;
  final String draftReason;
  final String? humanVerdict;
  final String? calibrationNote;
  final String evaluatedAt;

  static CandidateEvaluationRecord? parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return null;
    final rawScore = m['score'];
    return CandidateEvaluationRecord(
      roundId: jStr(m['roundId']),
      platform: jStr(m['platform']),
      jobTitle: jStr(m['jobTitle']),
      decision: jStr(m['decision']),
      aiDecision: jStr(m['aiDecision']).isEmpty ? null : jStr(m['aiDecision']),
      score: rawScore is num && rawScore.isFinite ? rawScore.round() : null,
      summary: jStr(m['summary']),
      evidence: [
        for (final e in jList(m['evidence'])) ?CandidateEvidence.parse(e),
      ],
      gaps: jStrings(m['gaps']),
      draftReason: jStr(m['draftReason']),
      humanVerdict: jStr(m['humanVerdict']).isEmpty ? null : jStr(m['humanVerdict']),
      calibrationNote: jStr(m['calibrationNote']).isEmpty ? null : jStr(m['calibrationNote']),
      evaluatedAt: jStr(m['evaluatedAt']),
    );
  }
}

/// Complete candidate detail returned by `GET /__dsh_bots/recruiting/talent-pool/:uid`.
class RecruitingCandidateDetail {
  const RecruitingCandidateDetail({
    required this.candidate,
    this.originalResume,
    this.evaluations = const [],
    this.rawResumeText = '',
  });

  final RecruitingCandidateCard candidate;
  final ArchivedOriginalResume? originalResume;
  final List<CandidateEvaluationRecord> evaluations;
  final String rawResumeText;

  RecruitingCandidateDetail copyWith({
    RecruitingCandidateCard? candidate,
  }) =>
      RecruitingCandidateDetail(
        candidate: candidate ?? this.candidate,
        originalResume: originalResume,
        evaluations: evaluations,
        rawResumeText: rawResumeText,
      );

  static RecruitingCandidateDetail? parse(Object? raw, {RecruitingCandidateCard? fallback}) {
    final top = jMap(raw);
    final data = top['data'] is Map ? jMap(top['data']) : top;
    final profileMap = data['profile'] is Map ? jMap(data['profile']) : data;
    final evaluations = [
      for (final e in jList(profileMap['evaluations'])) ?CandidateEvaluationRecord.parse(e),
    ];
    final latestEval = evaluations.isNotEmpty ? evaluations.first : null;

    // Merge latest evaluation evidence/gaps into profile map if absent on top level.
    final mergedProfile = <String, Object?>{
      ...profileMap,
      if (profileMap['evidence'] == null && latestEval != null)
        'evidence': [
          for (final ev in latestEval.evidence) {'claim': ev.claim, 'sourceQuote': ev.sourceQuote},
        ],
      if (profileMap['gaps'] == null && latestEval != null) 'gaps': latestEval.gaps,
      if (jStr(profileMap['latestSummary']).isEmpty && jStr(profileMap['summary']).isEmpty && latestEval != null)
        'summary': latestEval.summary,
      if (profileMap['zhiyuScreening'] == null && data['zhiyuScreening'] is Map)
        'zhiyuScreening': data['zhiyuScreening'],
    };

    final parsedCard = RecruitingCandidateCard.parse(
          mergedProfile,
          fallbackPlatform: fallback?.platform,
          fallbackAccountId: fallback?.accountId,
          fallbackAccountLabel: fallback?.accountLabel,
          fallbackAccountName: fallback?.accountName,
          fallbackAccountDisplayName: fallback?.accountDisplayName,
          fallbackBatchId: fallback?.batchId,
          fallbackBatchNumber: fallback?.batchNumber,
          fallbackJobTitle: fallback?.jobTitle,
          fallbackRoundId: fallback?.roundId,
        ) ??
        fallback;
    if (parsedCard == null) return null;

    final orig = ArchivedOriginalResume.parse(data['originalResume']);
    final rawText = jStr(data['rawResumeText']).isNotEmpty
        ? jStr(data['rawResumeText'])
        : (orig?.fullText ?? '');

    return RecruitingCandidateDetail(
      candidate: parsedCard,
      originalResume: orig,
      evaluations: evaluations,
      rawResumeText: rawText,
    );
  }
}

// =============================================================================
// Calibration & Push to Zhiyu DTOs
// =============================================================================

class CalibrationUpdateRequest {
  const CalibrationUpdateRequest({
    required this.humanVerdict,
    this.calibrationNote = '',
    this.decision,
    this.aiDecision,
    this.platform,
    this.accountId,
    this.batchId,
  });

  /// `aligned` | `false_positive` | `false_negative` | `unreviewed`.
  final String humanVerdict;
  final String calibrationNote;
  final String? decision;
  final String? aiDecision;
  final String? platform;
  final String? accountId;
  final String? batchId;

  Map<String, Object?> toJson() => {
        'humanVerdict': humanVerdict,
        'calibrationNote': calibrationNote,
        if (decision != null && decision!.isNotEmpty) 'decision': decision,
        if (aiDecision != null && aiDecision!.isNotEmpty) 'aiDecision': aiDecision,
        if (platform != null && platform!.isNotEmpty) 'platform': platform,
        if (accountId != null && accountId!.trim().isNotEmpty) 'accountId': accountId!.trim(),
        if (batchId != null && batchId!.isNotEmpty) 'batchId': batchId,
      };
}

class CalibrationUpdateResult {
  const CalibrationUpdateResult({
    required this.ok,
    required this.humanVerdict,
    required this.calibrationNote,
    this.decision,
  });

  final bool ok;
  final String humanVerdict;
  final String calibrationNote;
  final String? decision;
}

class ZhiyuReviewer {
  const ZhiyuReviewer({
    required this.userId,
    required this.name,
    this.department = '',
    this.title = '',
    this.employeeNo = '',
    this.status = 'active',
  });

  final String userId;
  final String name;
  final String department;
  final String title;
  final String employeeNo;
  final String status;

  static ZhiyuReviewer? parse(Object? raw) {
    final m = jMap(raw);
    final userId = jStr(m['userId']).isNotEmpty ? jStr(m['userId']).trim() : jStr(m['id']).trim();
    final name = jStr(m['name']).trim();
    if (userId.isEmpty || name.isEmpty) return null;
    return ZhiyuReviewer(
      userId: userId,
      name: name,
      department: jStr(m['department']).isNotEmpty ? jStr(m['department']) : jStr(m['dept']),
      title: jStr(m['title']),
      employeeNo: jStr(m['employeeNo']).isNotEmpty ? jStr(m['employeeNo']) : jStr(m['empNo']),
      status: jStr(m['status']).isEmpty ? 'active' : jStr(m['status']),
    );
  }
}

class ZhiyuReviewersResponse {
  const ZhiyuReviewersResponse({
    required this.reviewers,
    this.source = 'search',
  });

  final List<ZhiyuReviewer> reviewers;
  final String source;

  bool get isRecent => source == 'recent';
}

class ZhiyuPushRequest {
  const ZhiyuPushRequest({
    this.roundId,
    required this.platform,
    required this.candidateUids,
    required this.reviewerIds,
    this.reviewerProfiles = const [],
    required this.confirmedByUser,
    required this.requestId,
    this.title,
    this.jobTitle,
    this.recommendedJobTitle,
    this.recommendedJobKey,
    this.reportMarkdown,
    this.account,
    this.accountId,
    this.accountLabel,
  });

  final String? roundId;
  final String platform;
  final List<String> candidateUids;
  final List<String> reviewerIds;
  final List<ZhiyuReviewer> reviewerProfiles;
  final bool confirmedByUser;
  final String requestId;
  final String? title;
  final String? jobTitle;
  final String? recommendedJobTitle;
  final String? recommendedJobKey;
  final String? reportMarkdown;
  final String? account;
  final String? accountId;
  final String? accountLabel;

  Map<String, Object?> toJson() => {
        'roundId': (roundId != null && roundId!.trim().isNotEmpty) ? roundId!.trim() : null,
        'platform': platform,
        'candidateUids': candidateUids,
        'reviewerIds': reviewerIds,
        if (reviewerProfiles.isNotEmpty)
          'reviewerProfiles': [
            for (final r in reviewerProfiles)
              {
                'userId': r.userId,
                'name': r.name,
                'department': r.department,
                'title': r.title,
                'employeeNo': r.employeeNo,
              },
          ],
        'confirmedByUser': confirmedByUser,
        'requestId': requestId,
        if (title != null && title!.trim().isNotEmpty) 'title': title!.trim(),
        if (jobTitle != null && jobTitle!.trim().isNotEmpty) 'jobTitle': jobTitle!.trim(),
        if (recommendedJobTitle != null && recommendedJobTitle!.trim().isNotEmpty)
          'recommendedJobTitle': recommendedJobTitle!.trim(),
        if (recommendedJobKey != null && recommendedJobKey!.trim().isNotEmpty)
          'recommendedJobKey': recommendedJobKey!.trim(),
        if (reportMarkdown != null && reportMarkdown!.trim().isNotEmpty) 'reportMarkdown': reportMarkdown!.trim(),
        if (account != null && account!.trim().isNotEmpty) 'account': account!.trim(),
        if (accountId != null && accountId!.trim().isNotEmpty) 'accountId': accountId!.trim(),
        if (accountLabel != null && accountLabel!.trim().isNotEmpty) 'accountLabel': accountLabel!.trim(),
      };
}

class ZhiyuPushResult {
  const ZhiyuPushResult({
    required this.status,
    required this.requestId,
    this.batchId,
    this.title,
    this.locked = false,
    this.exitCode,
    this.message = '',
  });

  final String status;
  final String requestId;
  final String? batchId;
  final String? title;
  final bool locked;
  final int? exitCode;
  final String message;

  bool get isSucceeded => status == 'succeeded' && (batchId ?? '').isNotEmpty;
  bool get isUnknownLocked => status == 'unknown' || exitCode == 4 || locked;

  static ZhiyuPushResult parse(Object? raw, {required String fallbackRequestId}) {
    final top = jMap(raw);
    final data = top['data'] is Map ? jMap(top['data']) : top;
    final tx = data['transaction'] is Map ? jMap(data['transaction']) : data;
    final batchId = jStr(data['batchId']).isNotEmpty ? jStr(data['batchId']) : jStr(tx['batchId']);
    final reqId = jStr(data['requestId']).isNotEmpty
        ? jStr(data['requestId'])
        : (jStr(tx['requestId']).isNotEmpty ? jStr(tx['requestId']) : fallbackRequestId);
    final status = jStr(data['status']).isNotEmpty
        ? jStr(data['status'])
        : (jStr(tx['status']).isNotEmpty ? jStr(tx['status']) : (batchId.isNotEmpty ? 'succeeded' : 'unknown'));
    final exitRaw = data['exitCode'] ?? tx['exitCode'];
    return ZhiyuPushResult(
      status: status,
      requestId: reqId,
      batchId: batchId.isEmpty ? null : batchId,
      title: jStr(tx['title']).isEmpty ? null : jStr(tx['title']),
      locked: jTrue(data['locked']) || jTrue(tx['locked']) || status == 'unknown',
      exitCode: exitRaw is num ? exitRaw.toInt() : null,
      message: jStr(data['message']).isNotEmpty ? jStr(data['message']) : jStr(tx['lastError']),
    );
  }
}

// ============================================================================
// Item #347: Beisen Mavens+ AI Phone Read-Only Models (Mobile)
// ============================================================================

final RegExp _cnMobileRawRe = RegExp(r'(?<!\d)(1[3-9]\d)(\d{4})(\d{4})(?!\d)');

/// Masks any raw 11-digit Chinese mobile number (`15712342171` -> `157****2171`) to prevent PII leaks.
String maskMobilePhoneText(String input) {
  if (input.isEmpty) return input;
  return input.replaceAllMapped(_cnMobileRawRe, (m) => '${m.group(1)}****${m.group(3)}');
}

class BeisenPhoneTimeSlot {
  const BeisenPhoneTimeSlot({required this.startTime, required this.endTime});

  final String startTime;
  final String endTime;

  static BeisenPhoneTimeSlot? parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return null;
    final start = jStr(m['startTime']).trim();
    final end = jStr(m['endTime']).trim();
    if (start.isEmpty || end.isEmpty) return null;
    return BeisenPhoneTimeSlot(startTime: start, endTime: end);
  }
}

class BeisenPhoneSlotVerification {
  const BeisenPhoneSlotVerification({
    this.status = 'not_applicable',
    this.selectedSlotRaw,
    this.offeredSlots = const [],
    this.reason,
  });

  /// `matched` | `mismatch` | `unverifiable` | `not_applicable`
  final String status;
  final String? selectedSlotRaw;
  final List<BeisenPhoneTimeSlot> offeredSlots;
  final String? reason;

  static BeisenPhoneSlotVerification parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return const BeisenPhoneSlotVerification();
    final st = jStr(m['status']).trim();
    final sel = jStr(m['selectedSlotRaw']).trim();
    final rsn = jStr(m['reason']).trim();
    return BeisenPhoneSlotVerification(
      status: st.isEmpty ? 'not_applicable' : st,
      selectedSlotRaw: sel.isEmpty ? null : maskMobilePhoneText(sel),
      offeredSlots: [
        for (final s in jList(m['offeredSlots'])) ?BeisenPhoneTimeSlot.parse(s),
      ],
      reason: rsn.isEmpty ? null : maskMobilePhoneText(rsn),
    );
  }
}

class BeisenPhoneCitationItem {
  const BeisenPhoneCitationItem({
    required this.id,
    required this.source,
    required this.quote,
  });

  final int id;
  final String source;
  final String quote;

  static BeisenPhoneCitationItem? parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return null;
    final quote = jStr(m['quote']).trim();
    if (quote.isEmpty) return null;
    final id = jInt(m['id']);
    return BeisenPhoneCitationItem(
      id: id > 0 ? id : 1,
      source: jStr(m['source']).trim(),
      quote: maskMobilePhoneText(quote),
    );
  }
}

class BeisenPhoneCounts {
  const BeisenPhoneCounts({
    this.all = 0,
    this.calling = 0,
    this.connected = 0,
    this.unreached = 0,
    this.unknown = 0,
  });

  final int all;
  final int calling;
  final int connected;
  final int unreached;
  final int unknown;

  int get unreachedOrUnknown => unreached + unknown;

  static BeisenPhoneCounts parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return const BeisenPhoneCounts();
    return BeisenPhoneCounts(
      all: jInt(m['all']),
      calling: jInt(m['calling']),
      connected: jInt(m['connected']),
      unreached: jInt(m['unreached']),
      unknown: jInt(m['unknown']),
    );
  }
}

class BeisenPhoneAuditTrace {
  const BeisenPhoneAuditTrace({
    this.operationId,
    this.taskId,
    this.asyncTaskId,
    this.writesPerformed = 0,
    this.pollerAttempts = 0,
    this.notifiedAt,
    this.notifiedChannel,
  });

  final String? operationId;
  final String? taskId;
  final String? asyncTaskId;
  final int writesPerformed;
  final int pollerAttempts;
  final String? notifiedAt;
  final String? notifiedChannel;

  static BeisenPhoneAuditTrace parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return const BeisenPhoneAuditTrace();
    String? optStr(String key) {
      final v = jStr(m[key]).trim();
      return v.isEmpty ? null : v;
    }

    return BeisenPhoneAuditTrace(
      operationId: optStr('operationId'),
      taskId: optStr('taskId'),
      asyncTaskId: optStr('asyncTaskId'),
      writesPerformed: jInt(m['writesPerformed']),
      pollerAttempts: jInt(m['pollerAttempts']),
      notifiedAt: optStr('notifiedAt'),
      notifiedChannel: optStr('notifiedChannel'),
    );
  }
}

class BeisenPhoneCallItem {
  const BeisenPhoneCallItem({
    required this.id,
    this.operationId,
    this.taskId,
    this.asyncTaskId,
    this.applyId,
    required this.candidateName,
    this.phoneMasked,
    this.jobTitle,
    this.scenario = 'self_reservation_call',
    this.scenarioLabel = '自助约面',
    this.templateName,
    this.interviewerName,
    this.uiStatus = 'calling',
    this.logicalStatus,
    this.calledAt = '',
    this.durationLabel,
    this.shortConclusion = '',
    this.selectedSlot,
    this.slotMismatch = false,
    this.slotVerification = const BeisenPhoneSlotVerification(),
    this.summaryText,
    this.citations = const [],
    this.readbackSource,
    this.cacheHit = false,
    this.pushedToBeisenAt,
    this.totalDials = 1,
    this.errorMessage,
  });

  final String id;
  final String? operationId;
  final String? taskId;
  final String? asyncTaskId;
  final String? applyId;
  final String candidateName;
  final String? phoneMasked;
  final String? jobTitle;
  final String scenario;
  final String scenarioLabel;
  final String? templateName;
  final String? interviewerName;

  /// `calling` | `connected` | `unreached` | `unknown` | `failed`
  final String uiStatus;
  final String? logicalStatus;
  final String calledAt;
  final String? durationLabel;
  final String shortConclusion;
  final String? selectedSlot;
  final bool slotMismatch;
  final BeisenPhoneSlotVerification slotVerification;
  final String? summaryText;
  final List<BeisenPhoneCitationItem> citations;
  final String? readbackSource;
  final bool cacheHit;
  final String? pushedToBeisenAt;
  final int totalDials;
  final String? errorMessage;

  String get shortApplyId {
    final a = (applyId ?? '').trim();
    if (a.length <= 12) return a;
    return '${a.substring(0, 8)}…${a.substring(a.length - 4)}';
  }

  /// Builds strictly masked Chinese follow-up prefill text for `@beisen` chat (NEVER auto-sent!).
  String buildBeisenFollowUpPrefill() {
    final parts = <String>[
      '帮我跟进候选人「${maskMobilePhoneText(candidateName)}」',
      if (phoneMasked != null && phoneMasked!.isNotEmpty) '（${maskMobilePhoneText(phoneMasked!)}）',
      if (jobTitle != null && jobTitle!.isNotEmpty) '，应聘职位「${maskMobilePhoneText(jobTitle!)}」',
      if (applyId != null && applyId!.isNotEmpty) '（applyId: $applyId）',
      '。上次 AI 电话（$scenarioLabel）',
      switch (uiStatus) {
        'connected' => '已接通',
        'calling' => '正在拨打中',
        'unreached' => '未接通',
        'unknown' => '状态待核实（已防重锁死）',
        'failed' => '外呼异常',
        _ => '状态：$uiStatus',
      },
      if (selectedSlot != null && selectedSlot!.isNotEmpty)
        '，回读选定时段：${maskMobilePhoneText(selectedSlot!)}${slotMismatch ? '（与预检时段不一致，需核实）' : ''}',
      if (shortConclusion.isNotEmpty) '，摘要：${maskMobilePhoneText(shortConclusion)}',
      '。请先帮我核对最新进展并给出下一步建议（如需重新外呼或写北森，请先给我中文确认卡，不要直接执行）。',
    ];
    return maskMobilePhoneText(parts.join());
  }

  static BeisenPhoneCallItem? parse(Object? raw) {
    final m = jMap(raw);
    if (m.isEmpty) return null;
    final id = jStr(m['id']).trim();
    if (id.isEmpty) return null;

    String? optStr(String key) {
      final v = jStr(m[key]).trim();
      return v.isEmpty ? null : maskMobilePhoneText(v);
    }

    final rawName = jStr(m['candidateName']).trim();
    final uiStatus = jStr(m['uiStatus']).trim();
    final scenario = jStr(m['scenario']).trim();
    final scenarioLabel = jStr(m['scenarioLabel']).trim();
    final totalDialsRaw = jInt(m['totalDials']);

    return BeisenPhoneCallItem(
      id: id,
      operationId: optStr('operationId'),
      taskId: optStr('taskId'),
      asyncTaskId: optStr('asyncTaskId'),
      applyId: optStr('applyId'),
      candidateName: rawName.isEmpty ? '北森候选人' : maskMobilePhoneText(rawName),
      phoneMasked: optStr('phoneMasked'),
      jobTitle: optStr('jobTitle'),
      scenario: scenario.isEmpty ? 'self_reservation_call' : scenario,
      scenarioLabel: scenarioLabel.isEmpty
          ? (scenario == 'intention_call' ? '人才激活' : '自助约面')
          : scenarioLabel,
      templateName: optStr('templateName'),
      interviewerName: optStr('interviewerName'),
      uiStatus: uiStatus.isEmpty ? 'calling' : uiStatus,
      logicalStatus: optStr('logicalStatus'),
      calledAt: jStr(m['calledAt']).trim(),
      durationLabel: optStr('durationLabel'),
      shortConclusion: maskMobilePhoneText(jStr(m['shortConclusion']).trim()),
      selectedSlot: optStr('selectedSlot'),
      slotMismatch: jTrue(m['slotMismatch']),
      slotVerification: BeisenPhoneSlotVerification.parse(m['slotVerification']),
      summaryText: optStr('summaryText'),
      citations: [
        for (final c in jList(m['citations'])) ?BeisenPhoneCitationItem.parse(c),
      ],
      readbackSource: optStr('readbackSource'),
      cacheHit: jTrue(m['cacheHit']),
      pushedToBeisenAt: optStr('pushedToBeisenAt'),
      totalDials: totalDialsRaw > 0 ? totalDialsRaw : 1,
      errorMessage: optStr('errorMessage'),
    );
  }
}

class BeisenPhoneCallsResponse {
  const BeisenPhoneCallsResponse({
    this.items = const [],
    this.counts = const BeisenPhoneCounts(),
    this.withinCallingWindow = true,
    this.currentAsiaShanghaiTime = '',
    this.beisenLoggedIn = true,
    this.syncedAt = '',
    this.degradedReason,
  });

  final List<BeisenPhoneCallItem> items;
  final BeisenPhoneCounts counts;
  final bool withinCallingWindow;
  final String currentAsiaShanghaiTime;
  final bool beisenLoggedIn;
  final String syncedAt;
  final String? degradedReason;

  static BeisenPhoneCallsResponse parse(Object? raw) {
    final top = jMap(raw);
    final data = top['data'] is Map ? jMap(top['data']) : top;
    final degraded = jStr(data['degradedReason']).trim();
    return BeisenPhoneCallsResponse(
      items: [
        for (final row in jList(data['items'])) ?BeisenPhoneCallItem.parse(row),
      ],
      counts: BeisenPhoneCounts.parse(data['counts']),
      withinCallingWindow: data['withinCallingWindow'] != false,
      currentAsiaShanghaiTime: jStr(data['currentAsiaShanghaiTime']).trim(),
      beisenLoggedIn: data['beisenLoggedIn'] != false,
      syncedAt: jStr(data['syncedAt']).trim(),
      degradedReason: degraded.isEmpty ? null : maskMobilePhoneText(degraded),
    );
  }
}

class BeisenPhoneCallDetailResponse {
  const BeisenPhoneCallDetailResponse({
    required this.item,
    this.auditTrace = const BeisenPhoneAuditTrace(),
  });

  final BeisenPhoneCallItem item;
  final BeisenPhoneAuditTrace auditTrace;

  static BeisenPhoneCallDetailResponse? parse(Object? raw) {
    final top = jMap(raw);
    final data = top['data'] is Map ? jMap(top['data']) : top;
    final item = BeisenPhoneCallItem.parse(data['item'] ?? data['call']);
    if (item == null) return null;
    return BeisenPhoneCallDetailResponse(
      item: item,
      auditTrace: BeisenPhoneAuditTrace.parse(data['auditTrace']),
    );
  }
}

class BeisenPhoneReadbackResponse {
  const BeisenPhoneReadbackResponse({
    required this.item,
    this.source = 'history_cache',
    this.writesPerformed = 0,
    this.slotMismatch = false,
    this.notifiedNow = false,
  });

  final BeisenPhoneCallItem item;
  final String source;
  final int writesPerformed;
  final bool slotMismatch;
  final bool notifiedNow;

  static BeisenPhoneReadbackResponse? parse(Object? raw) {
    final top = jMap(raw);
    final data = top['data'] is Map ? jMap(top['data']) : top;
    final item = BeisenPhoneCallItem.parse(data['item'] ?? data['call']);
    if (item == null) return null;
    final src = jStr(data['source']).trim();
    return BeisenPhoneReadbackResponse(
      item: item,
      source: src.isEmpty ? 'history_cache' : src,
      writesPerformed: jInt(data['writesPerformed']),
      slotMismatch: jTrue(data['slotMismatch']) || item.slotMismatch,
      notifiedNow: jTrue(data['notifiedNow']),
    );
  }
}

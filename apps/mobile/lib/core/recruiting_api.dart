import 'dart:async';

import '../auth/oneid_auth.dart' show OneIdRefreshOutcome;
import 'api.dart';
import 'job_prompt_models.dart';
import 'json.dart';
import 'recruiting_models.dart';
import 'resume_cache_manager.dart';

enum RecruitingErrorKind {
  oneIdSessionRequired,
  deviceUnauthorized,
  forbidden,
  bridgeUnavailable,
  jobPromptsUnsupported,
  zhiyuAuthRequired,
  attachmentRequired,
  pushUnknownLocked,
  attachmentTooLarge,
  promptShortOverwriteBlocked,
  promptIncomplete,
  promptVersionConflict,
  feedbackScopeMismatch,
  platformDisabled,
  llmUnavailable,
  llmTimeout,
  llmFailed,
  notFound,
  validation,
  unreachable,
  other,
}

class RecruitingApiException implements Exception {
  const RecruitingApiException({
    required this.kind,
    this.code = '',
    this.message = '',
    this.status = 0,
    this.exitCode,
    this.requestId,
    this.details,
  });

  final RecruitingErrorKind kind;
  final String code;
  final String message;
  final int status;
  final int? exitCode;
  final String? requestId;
  final Map<String, Object?>? details;

  @override
  String toString() => 'RecruitingApiException(${kind.name}, code=$code, status=$status, message=$message)';
}

/// Client for `/__dsh_bots/recruiting/*` mobile calibration routes (Tech Spec §2.1 & §2.3).
///
/// Automatically injects `X-OneID-Access` when signed in via OneID, retries once via refresh token on
/// `401 ONEID_SESSION_REQUIRED`, and purges sandbox resume cache immediately on 401/403 revocation.
class RecruitingApi {
  RecruitingApi({
    required this.api,
    required this.cacheManager,
    this.readOneIdAccessToken,
    this.refreshOneIdSession,
    this.refreshOneIdSessionWithOutcome,
    this.onOneIdSessionExpired,
    this.onDeviceUnauthorized,
  });

  final BotsApi api;
  final ResumeCacheManager cacheManager;
  final Future<String?> Function()? readOneIdAccessToken;
  final Future<bool> Function()? refreshOneIdSession;
  final Future<OneIdRefreshOutcome> Function({String? failedAccessToken})? refreshOneIdSessionWithOutcome;
  final Future<void> Function()? onOneIdSessionExpired;
  final Future<void> Function()? onDeviceUnauthorized;

  static const String _prefix = 'recruiting';

  Future<Map<String, String>> _authHeaders() async {
    final token = (await readOneIdAccessToken?.call())?.trim() ?? '';
    if (token.isEmpty) return const {};
    return {'x-oneid-access': token};
  }

  Future<T> _withOneIdRetry<T>(Future<T> Function(Map<String, String> headers) action) async {
    final headers = await _authHeaders();
    final usedAccessToken = headers['x-oneid-access'];
    try {
      return await action(headers);
    } on ApiException catch (e) {
      return _handleApiException(e, action, retried: false, failedAccessToken: usedAccessToken);
    } on RecruitingApiException catch (e) {
      if (e.kind == RecruitingErrorKind.oneIdSessionRequired) {
        return _retryOneIdOrExpire(action, e, failedAccessToken: usedAccessToken);
      }
      rethrow;
    }
  }

  Future<T> _retryOneIdOrExpire<T>(
    Future<T> Function(Map<String, String> headers) action,
    RecruitingApiException original, {
    String? failedAccessToken,
  }) async {
    final outcome = refreshOneIdSessionWithOutcome != null
        ? await refreshOneIdSessionWithOutcome!(failedAccessToken: failedAccessToken)
        : (await (refreshOneIdSession?.call() ?? Future<bool>.value(false))
            ? OneIdRefreshOutcome.refreshed
            : OneIdRefreshOutcome.revoked);

    if (outcome == OneIdRefreshOutcome.refreshed) {
      final freshHeaders = await _authHeaders();
      try {
        return await action(freshHeaders);
      } on ApiException catch (e2) {
        return _handleApiException(e2, action, retried: true);
      } on RecruitingApiException catch (e2) {
        if (e2.kind == RecruitingErrorKind.oneIdSessionRequired) {
          await cacheManager.purgeAll();
          await onOneIdSessionExpired?.call();
        }
        rethrow;
      }
    }

    if (outcome == OneIdRefreshOutcome.transientError) {
      // Preserve local OneID tokens & resume cache on transient network / 5xx refresh failures.
      throw const RecruitingApiException(
        kind: RecruitingErrorKind.unreachable,
        code: 'ONEID_REFRESH_UNAVAILABLE',
        message: '网络波动，暂无法刷新国仪 OneID 会话，请稍后重试',
      );
    }

    await cacheManager.purgeAll();
    if (refreshOneIdSessionWithOutcome == null) {
      await onOneIdSessionExpired?.call();
    }
    throw original;
  }

  Future<T> _handleApiException<T>(
    ApiException e,
    Future<T> Function(Map<String, String> headers) action, {
    required bool retried,
    String? failedAccessToken,
  }) async {
    final codeUpper = e.detail.trim().toUpperCase();
    if (e.failure == ApiFailure.unauthorized) {
      if (codeUpper == 'ZHIYU_AUTH_REQUIRED' || codeUpper == 'ZHIYU_UNAUTHORIZED') {
        throw RecruitingApiException(
          kind: RecruitingErrorKind.zhiyuAuthRequired,
          code: codeUpper,
          message: '电脑端尚未完成知遇 OneID 授权，请先在电脑 DSH 的「知遇」页完成授权',
          status: 401,
        );
      }
      if (codeUpper == 'ONEID_SESSION_REQUIRED') {
        final err = RecruitingApiException(
          kind: RecruitingErrorKind.oneIdSessionRequired,
          code: 'ONEID_SESSION_REQUIRED',
          message: 'OneID 会话已过期或已停用，请重新登录',
          status: 401,
        );
        if (!retried) return _retryOneIdOrExpire(action, err, failedAccessToken: failedAccessToken);
        await cacheManager.purgeAll();
        await onOneIdSessionExpired?.call();
        throw err;
      }
      await cacheManager.purgeAll();
      await onDeviceUnauthorized?.call();
      throw RecruitingApiException(
        kind: RecruitingErrorKind.deviceUnauthorized,
        code: codeUpper.isEmpty ? 'DEVICE_UNAUTHORIZED' : codeUpper,
        message: '设备配对令牌已被吊销或未授权，请重新配对电脑',
        status: 401,
      );
    }
    if (e.failure == ApiFailure.forbidden) {
      // Business-layer 403 for disabled platforms MUST NOT purge resume cache or revoke device pairing!
      if (codeUpper == 'PLATFORM_DISABLED_ON_DEVICE') {
        throw const RecruitingApiException(
          kind: RecruitingErrorKind.platformDisabled,
          code: 'PLATFORM_DISABLED_ON_DEVICE',
          message: '该招聘平台已在电脑端停用或隐藏',
          status: 403,
        );
      }
      await cacheManager.purgeAll();
      await onDeviceUnauthorized?.call();
      throw RecruitingApiException(
        kind: RecruitingErrorKind.forbidden,
        code: codeUpper.isEmpty ? 'FORBIDDEN' : codeUpper,
        message: '无权访问招聘移动接口',
        status: 403,
      );
    }
    if (e.failure == ApiFailure.unreachable) {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.unreachable,
        code: 'UNREACHABLE',
        message: e.detail.isEmpty ? '无法连接电脑' : e.detail,
      );
    }
    if (e.status == 501 || codeUpper.contains('RECRUITING_MOBILE_BRIDGE_UNAVAILABLE')) {
      throw const RecruitingApiException(
        kind: RecruitingErrorKind.bridgeUnavailable,
        code: 'RECRUITING_MOBILE_BRIDGE_UNAVAILABLE',
        message: '当前电脑的知遇 DSH 版本暂不支持手机校准台，请升级电脑端 DSH',
        status: 501,
      );
    }
    if (e.status == 413) {
      throw const RecruitingApiException(
        kind: RecruitingErrorKind.attachmentTooLarge,
        code: 'ATTACHMENT_TOO_LARGE',
        message: '原件体积超过 30MB 上限',
        status: 413,
      );
    }
    if (e.status == 404) {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.notFound,
        code: 'NOT_FOUND',
        message: e.detail,
        status: 404,
      );
    }
    throw RecruitingApiException(
      kind: RecruitingErrorKind.other,
      code: e.detail,
      message: e.detail,
      status: e.status,
    );
  }

  /// Checks JSON payloads where `ok == false` and converts them to typed [RecruitingApiException]s.
  Future<Map<String, Object?>> _assertJsonOk(Object? raw) async {
    final m = jMap(raw);
    if (m.isEmpty) return m;
    if (m['ok'] != false) return m;

    final errObj = jMap(m['error']);
    final code = (jStr(m['code']).isNotEmpty
            ? jStr(m['code'])
            : (jStr(errObj['code']).isNotEmpty ? jStr(errObj['code']) : jStr(m['reason'])))
        .trim();
    final codeUpper = code.toUpperCase();
    final msg = (jStr(errObj['message']).isNotEmpty
            ? jStr(errObj['message'])
            : (jStr(m['message']).isNotEmpty ? jStr(m['message']) : jStr(m['reason'])))
        .trim();
    final exitRaw = errObj['exitCode'] ?? m['exitCode'];
    final exitCode = exitRaw is num ? exitRaw.toInt() : null;
    final reqId = jStr(errObj['requestId']).isNotEmpty ? jStr(errObj['requestId']) : jStr(m['requestId']);
    final rawDetails = errObj['details'] ?? m['details'];
    final details = rawDetails is Map ? jMap(rawDetails) : null;

    if (codeUpper == 'ONEID_SESSION_REQUIRED') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.oneIdSessionRequired,
        code: codeUpper,
        message: msg.isEmpty ? 'OneID 会话已过期，请重新登录' : msg,
        status: 401,
      );
    }
    if (codeUpper == 'DEVICE_UNAUTHORIZED') {
      await cacheManager.purgeAll();
      await onDeviceUnauthorized?.call();
      throw RecruitingApiException(
        kind: RecruitingErrorKind.deviceUnauthorized,
        code: codeUpper,
        message: msg.isEmpty ? '手机配对已被吊销，请重新配对' : msg,
        status: 401,
      );
    }
    if (codeUpper == 'RECRUITING_MOBILE_BRIDGE_UNAVAILABLE') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.bridgeUnavailable,
        code: codeUpper,
        message: msg.isEmpty ? '当前电脑的知遇 DSH 版本暂不支持手机校准台，请升级电脑端 DSH' : msg,
        status: 501,
      );
    }
    if (codeUpper == 'ZHIYU_AUTH_REQUIRED' || codeUpper == 'ZHIYU_UNAUTHORIZED') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.zhiyuAuthRequired,
        code: codeUpper,
        message: msg.isEmpty ? '电脑端尚未完成知遇 OneID 授权，请先在电脑 DSH 的「知遇」页完成授权' : msg,
        status: 401,
      );
    }
    if (exitCode == 4 || codeUpper.contains('UNKNOWN') || codeUpper == 'PUSH_TRANSACTION_LOCKED') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.pushUnknownLocked,
        code: codeUpper.isEmpty ? 'PUSH_RESULT_UNKNOWN' : codeUpper,
        message: msg.isEmpty ? '推送结果未确认（退出码 4），已锁定防重发，请先在知遇核实是否已入库' : msg,
        status: 409,
        exitCode: exitCode ?? 4,
        requestId: reqId.isEmpty ? null : reqId,
      );
    }
    if (codeUpper == 'ORIGINAL_ATTACHMENT_REQUIRED' ||
        codeUpper == 'ORIGINAL_ATTACHMENT_METADATA_INCOMPLETE' ||
        codeUpper == 'ATTACHMENT_SHA256_MISMATCH' ||
        codeUpper == 'ATTACHMENT_SIZE_INVALID' ||
        codeUpper == 'ATTACHMENT_UNREADABLE') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.attachmentRequired,
        code: codeUpper,
        message: msg.isEmpty ? '需先在电脑端下载核验本人附件原件才可推知遇' : msg,
        status: 422,
      );
    }
    if (codeUpper == 'ATTACHMENT_TOO_LARGE') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.attachmentTooLarge,
        code: codeUpper,
        message: msg.isEmpty ? '原件体积超过 30MB 上限' : msg,
        status: 413,
      );
    }
    if (codeUpper == 'PLATFORM_DISABLED_ON_DEVICE') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.platformDisabled,
        code: codeUpper,
        message: msg.isEmpty ? '该招聘平台已在电脑端停用或隐藏' : msg,
        status: 403,
        details: details,
      );
    }
    if (codeUpper == 'JOB_PROMPT_SHORT_OVERWRITE_BLOCKED') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.promptShortOverwriteBlocked,
        code: codeUpper,
        message: msg.isEmpty ? '当前岗位已有完整筛选标准，不能用过短内容直接覆盖' : msg,
        status: 409,
        details: details,
      );
    }
    if (codeUpper == 'CALIBRATED_PROMPT_INCOMPLETE') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.promptIncomplete,
        code: codeUpper,
        message: msg.isEmpty ? '筛选标准尚未达到定稿完整度要求，请补齐后再定稿' : msg,
        status: 422,
        details: details,
      );
    }
    if (codeUpper == 'JOB_PROMPT_VERSION_CONFLICT') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.promptVersionConflict,
        code: codeUpper,
        message: msg.isEmpty ? '该岗位筛选条件已在其他端更新，请核对版本后再保存' : msg,
        status: 409,
        details: details,
      );
    }
    if (codeUpper == 'FEEDBACK_JOB_MISMATCH') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.feedbackScopeMismatch,
        code: codeUpper,
        message: msg.isEmpty ? '检测到跨岗位或跨账号样本冲突，已拦截以防污染' : msg,
        status: 400,
        details: details,
      );
    }
    if (codeUpper == 'LLM_UNAVAILABLE') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.llmUnavailable,
        code: codeUpper,
        message: msg.isEmpty ? '电脑端暂未配置可用 AI 模型服务，您仍可手动编辑保存' : msg,
        status: 503,
        details: details,
      );
    }
    if (codeUpper == 'LLM_TIMEOUT') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.llmTimeout,
        code: codeUpper,
        message: msg.isEmpty ? 'AI 优化生成超时，原筛选条件未受影响，请重试' : msg,
        status: 504,
        details: details,
      );
    }
    if (codeUpper == 'LLM_EMPTY_RESPONSE' ||
        codeUpper == 'LLM_OUTPUT_INVALID' ||
        codeUpper == 'LLM_REQUEST_FAILED') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.llmFailed,
        code: codeUpper,
        message: msg.isEmpty ? 'AI 优化生成失败，原筛选条件未受影响，请重试' : msg,
        status: 502,
        details: details,
      );
    }
    if (codeUpper == 'ROUTE_NOT_FOUND') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.notFound,
        code: codeUpper,
        message: msg,
        status: 404,
        details: details,
      );
    }
    if (codeUpper == 'TALENT_NOT_FOUND' ||
        codeUpper == 'ATTACHMENT_NOT_FOUND' ||
        codeUpper == 'JOB_PROMPT_NOT_FOUND' ||
        codeUpper == 'JOB_PROMPT_REVISION_NOT_FOUND' ||
        codeUpper == 'NOT_FOUND') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.notFound,
        code: codeUpper,
        message: msg,
        status: 404,
        details: details,
      );
    }
    if (codeUpper == 'VALIDATION_ERROR' ||
        codeUpper == 'INVALID_JOB_KEY' ||
        codeUpper == 'USER_CONFIRMATION_REQUIRED') {
      throw RecruitingApiException(
        kind: RecruitingErrorKind.validation,
        code: codeUpper,
        message: msg,
        status: 400,
        details: details,
      );
    }
    throw RecruitingApiException(
      kind: RecruitingErrorKind.other,
      code: codeUpper,
      message: msg.isEmpty ? code : msg,
      exitCode: exitCode,
      requestId: reqId.isEmpty ? null : reqId,
      details: details,
    );
  }

  /// Negotiate before the first write. Only the read-only capability request can retry.
  Future<Map<String, Object?>> startAction(String action, Map<String, Object?> body) async {
    try {
      final info = await health();
      final features = info['features'];
      if (info['ok'] != true || info['bridgeVersion'] != 1 || features is! List) {
        return {'ok': false, 'reason': '无法确认电脑端版本，未发起任务。请刷新连接。'};
      }
      final guarded = features.contains('guarded_start');
      if (!guarded && action == 'schedules/run') {
        // Older desktops run by ID only. Require an idle, current task of the selected Bot.
        final id = jStr(body['botId']);
        if (id.isEmpty) return {'ok': false, 'reason': '未确认定时任务归属。'};
        final list = jMap(await api.get('schedules?bot=${Uri.encodeQueryComponent(id)}'));
        final rows = jList(list['items']).map(jMap).where((row) => row['id'] == body['id']).toList();
        if (rows.length != 1 || rows.single['botId'] != id || rows.single['executionActive'] == true) {
          return {'ok': false, 'reason': '任务归属已变化或正在运行，未重复触发。'};
        }
      }
      final payload = !guarded && action == 'schedules/run' ? <String, Object?>{'id': body['id']} : body;
      final headers = guarded ? await _authHeaders() : const <String, String>{};
      final reply = await api.post(guarded ? '$_prefix/$action' : action, payload, extraHeaders: headers);
      if (reply['ok'] != true && jStr(reply['reason']).isEmpty) {
        return {'ok': false, 'reason': '电脑端未确认操作。请先查看原会话并核对桌面版本。'};
      }
      return reply;
    } on RecruitingApiException catch (error) {
      return {'ok': false, 'reason': error.message.isEmpty ? '无法确认电脑端能力，未发起任务。' : error.message};
    } on ApiException catch (error) {
      return {'ok': false, 'reason': error.status == 404
          ? '电脑端接口版本不匹配，请更新桌面端。未自动重试。'
          : '未确认操作结果，请先检查原会话。'};
    }
  }

  /// 1. `GET /__dsh_bots/recruiting/health`
  Future<Map<String, Object?>> health() => _withOneIdRetry((headers) async {
        final raw = await api.get('$_prefix/health', extraHeaders: headers);
        return _assertJsonOk(raw);
      });

  /// 1b. Typed capabilities & tenant policy snapshot from `GET /__dsh_bots/recruiting/health`.
  Future<RecruitingHealthCapabilities> getHealthCapabilities() async {
    final map = await health();
    return RecruitingHealthCapabilities.parse(map);
  }

  /// 2. `GET /__dsh_bots/recruiting/batches`
  Future<RecruitingBatchesResponse> listBatches({
    String? platform,
    String? accountId,
    String? jobTitle,
    String? sourceChannel,
    bool? hasOriginal,
    String? humanFilter,
    String? calibration,
    String? zhiyuStatus,
    String? q,
    int? limit,
    int? offset,
  }) =>
      _withOneIdRetry((headers) async {
        final params = <String, String>{
          if (platform != null && platform.isNotEmpty) 'platform': platform,
          if (accountId != null && accountId.trim().isNotEmpty) 'accountId': accountId.trim(),
          if (jobTitle != null && jobTitle.isNotEmpty) 'jobTitle': jobTitle,
          if (sourceChannel != null && sourceChannel.isNotEmpty) 'sourceChannel': sourceChannel,
          if (hasOriginal == true) 'hasOriginal': '1',
          if (humanFilter != null && humanFilter.isNotEmpty) 'humanFilter': humanFilter,
          if (calibration != null && calibration.isNotEmpty) 'calibration': calibration,
          if (zhiyuStatus != null && zhiyuStatus.isNotEmpty) 'zhiyuStatus': zhiyuStatus,
          if (q != null && q.trim().isNotEmpty) 'q': q.trim(),
          if (limit != null && limit > 0) 'limit': '$limit',
          if (offset != null && offset > 0) 'offset': '$offset',
        };
        final qs = params.isEmpty ? '' : '?${Uri(queryParameters: params).query}';
        final raw = await api.get('$_prefix/batches$qs', extraHeaders: headers);
        final okMap = await _assertJsonOk(raw);
        return RecruitingBatchesResponse.parse(okMap);
      });

  /// 3. `GET /__dsh_bots/recruiting/talent-pool`
  Future<List<RecruitingCandidateCard>> listTalentPool({
    String? q,
    String? platform,
    String? jobTitle,
    bool onlyWithAttachment = false,
  }) =>
      _withOneIdRetry((headers) async {
        final params = <String, String>{
          if (q != null && q.trim().isNotEmpty) 'q': q.trim(),
          if (platform != null && platform.isNotEmpty) 'platform': platform,
          if (jobTitle != null && jobTitle.isNotEmpty) 'jobTitle': jobTitle,
          if (onlyWithAttachment) 'onlyWithAttachment': '1',
        };
        final qs = params.isEmpty ? '' : '?${Uri(queryParameters: params).query}';
        final raw = await api.get('$_prefix/talent-pool$qs', extraHeaders: headers);
        final okMap = await _assertJsonOk(raw);
        final data = okMap['data'] is Map ? jMap(okMap['data']) : okMap;
        return [
          for (final item in jList(data['items'])) ?RecruitingCandidateCard.parse(item),
        ];
      });

  /// 4. `GET /__dsh_bots/recruiting/talent-pool/:uid`
  Future<RecruitingCandidateDetail> getCandidateDetail(
    String uid, {
    String? platform,
    String? accountId,
    RecruitingCandidateCard? fallback,
  }) =>
      _withOneIdRetry((headers) async {
        final encodedUid = Uri.encodeComponent(uid);
        final params = <String, String>{
          if (platform != null && platform.trim().isNotEmpty) 'platform': platform.trim(),
          if (accountId != null && accountId.trim().isNotEmpty) 'accountId': accountId.trim(),
        };
        final qs = params.isEmpty ? '' : '?${Uri(queryParameters: params).query}';
        final raw = await api.get('$_prefix/talent-pool/$encodedUid$qs', extraHeaders: headers);
        final okMap = await _assertJsonOk(raw);
        final detail = RecruitingCandidateDetail.parse(okMap, fallback: fallback);
        if (detail == null) {
          throw const RecruitingApiException(
            kind: RecruitingErrorKind.notFound,
            code: 'TALENT_NOT_FOUND',
            message: '未找到该候选人的详细信息',
            status: 404,
          );
        }
        return detail;
      });

  /// 5. `GET /__dsh_bots/recruiting/talent-pool/:uid/attachment` (streaming + ETag/304 + 30MB cap).
  Future<CachedResumeFile> downloadAttachment({
    required String actorSub,
    required String computerId,
    required String uid,
    required String fileSha256,
    String? platform,
    String? accountId,
    void Function(int received, int? total)? onProgress,
    Future<void>? abort,
  }) =>
      _withOneIdRetry((headers) async {
        final encodedUid = Uri.encodeComponent(uid);
        final params = <String, String>{
          if (platform != null && platform.trim().isNotEmpty) 'platform': platform.trim(),
          if (accountId != null && accountId.trim().isNotEmpty) 'accountId': accountId.trim(),
        };
        final qs = params.isEmpty ? '' : '?${Uri(queryParameters: params).query}';
        final scopedCacheUid = isDefaultRecruitingAccountId(accountId)
            ? uid
            : '$uid@${normalizeRecruitingAccountId(accountId)}';
        try {
          return await cacheManager.fetchOrUseCached(
            actorSub: actorSub,
            computerId: computerId,
            uid: scopedCacheUid,
            fileSha256: fileSha256,
            onProgress: onProgress,
            abort: abort,
            openStream: (ifNoneMatch, streamAbort) {
              final extra = <String, String>{
                ...headers,
                if (ifNoneMatch != null && ifNoneMatch.isNotEmpty) 'if-none-match': ifNoneMatch,
              };
              return api.open(
                '$_prefix/talent-pool/$encodedUid/attachment$qs',
                abort: streamAbort,
                accept: 'application/pdf, image/*, application/octet-stream, */*',
                extra: extra,
              );
            },
          );
        } on ResumeCacheTooLargeException {
          throw const RecruitingApiException(
            kind: RecruitingErrorKind.attachmentTooLarge,
            code: 'ATTACHMENT_TOO_LARGE',
            message: '该原件体积超过 30MB 安全上限，请在电脑端查阅',
            status: 413,
          );
        }
      });

  /// 6. `PATCH /__dsh_bots/recruiting/talent-pool/:uid/calibration` (`roundId == null`).
  Future<CalibrationUpdateResult> calibrateTalentPool(String uid, CalibrationUpdateRequest req) =>
      _withOneIdRetry((headers) async {
        final encodedUid = Uri.encodeComponent(uid);
        final raw = await api.patch(
          '$_prefix/talent-pool/$encodedUid/calibration',
          req.toJson(),
          extraHeaders: headers,
        );
        await _assertJsonOk(raw);
        return CalibrationUpdateResult(
          ok: true,
          humanVerdict: req.humanVerdict,
          calibrationNote: req.calibrationNote,
          decision: req.decision,
        );
      });

  /// 7. `PATCH /__dsh_bots/recruiting/rounds/:roundId/candidates/:uid` (`roundId != null`).
  Future<CalibrationUpdateResult> calibrateRoundCandidate(
    String roundId,
    String uid,
    CalibrationUpdateRequest req,
  ) =>
      _withOneIdRetry((headers) async {
        final encodedRound = Uri.encodeComponent(roundId);
        final encodedUid = Uri.encodeComponent(uid);
        final raw = await api.patch(
          '$_prefix/rounds/$encodedRound/candidates/$encodedUid',
          req.toJson(),
          extraHeaders: headers,
        );
        await _assertJsonOk(raw);
        return CalibrationUpdateResult(
          ok: true,
          humanVerdict: req.humanVerdict,
          calibrationNote: req.calibrationNote,
          decision: req.decision,
        );
      });

  /// Routes calibration write cleanly to round endpoint when `roundId != null`, or talent-pool ledger when `roundId == null`.
  Future<CalibrationUpdateResult> calibrateCandidate({
    required String uid,
    required String? roundId,
    required CalibrationUpdateRequest req,
  }) {
    final trimmedRound = (roundId ?? '').trim();
    if (trimmedRound.isNotEmpty) {
      return calibrateRoundCandidate(trimmedRound, uid, req);
    }
    return calibrateTalentPool(uid, req);
  }

  /// 8. `GET /__dsh_bots/recruiting/zhiyu/reviewers?q=&page=`
  Future<ZhiyuReviewersResponse> searchZhiyuReviewersWithMeta({String q = '', int page = 1}) =>
      _withOneIdRetry((headers) async {
        final params = <String, String>{
          if (q.trim().isNotEmpty) 'q': q.trim(),
          'page': '$page',
        };
        final qs = '?${Uri(queryParameters: params).query}';
        final raw = await api.get('$_prefix/zhiyu/reviewers$qs', extraHeaders: headers);
        final okMap = await _assertJsonOk(raw);
        final data = okMap['data'] is Map ? jMap(okMap['data']) : okMap;
        final listRaw = data['reviewers'] ?? data['items'];
        final rawSource = jStr(data['source']).trim();
        final source = rawSource.isNotEmpty ? rawSource : (q.trim().isEmpty ? 'recent' : 'search');
        return ZhiyuReviewersResponse(
          reviewers: [
            for (final item in jList(listRaw)) ?ZhiyuReviewer.parse(item),
          ],
          source: source,
        );
      });

  Future<List<ZhiyuReviewer>> searchZhiyuReviewers({String q = '', int page = 1}) async {
    final res = await searchZhiyuReviewersWithMeta(q: q, page: page);
    return res.reviewers;
  }

  /// 9. `POST /__dsh_bots/recruiting/zhiyu/push`
  Future<ZhiyuPushResult> pushToZhiyu(ZhiyuPushRequest req) =>
      _withOneIdRetry((headers) async {
        final raw = await api.post(
          '$_prefix/zhiyu/push',
          req.toJson(),
          timeout: const Duration(seconds: 60),
          extraHeaders: headers,
        );
        final okMap = await _assertJsonOk(raw);
        return ZhiyuPushResult.parse(okMap, fallbackRequestId: req.requestId);
      });

  /// 9b. `POST /__dsh_bots/recruiting/zhiyu/sync-results` (read-only Zhiyu feedback pull; graceful 404 fallback for legacy desktop)
  Future<ZhiyuSyncResultsResponse> syncZhiyuResults({
    bool force = true,
    String? jobTitle,
    List<String>? batchIds,
  }) =>
      _withOneIdRetry((headers) async {
        try {
          final body = <String, Object?>{
            'force': force,
            if (jobTitle != null && jobTitle.trim().isNotEmpty) 'jobTitle': jobTitle.trim(),
            if (batchIds != null && batchIds.isNotEmpty) 'batchIds': batchIds,
          };
          final raw = await api.post(
            '$_prefix/zhiyu/sync-results',
            body,
            timeout: const Duration(seconds: 30),
            extraHeaders: headers,
          );
          final okMap = await _assertJsonOk(raw);
          return ZhiyuSyncResultsResponse.parse(okMap);
        } on RecruitingApiException catch (e) {
          if (e.kind == RecruitingErrorKind.notFound || e.status == 404) {
            return const ZhiyuSyncResultsResponse(unsupported: true);
          }
          rethrow;
        }
      });

  // ==========================================================================
  // Item #347: Beisen AI Phone Read-Only & Idempotent Readback Routes ONLY
  // (ZERO mobile execute/dial/preview/continue/cancel calls!)
  // ==========================================================================

  /// 10. `GET /__dsh_bots/recruiting/beisen/phone/calls` (read-only ledger)
  Future<BeisenPhoneCallsResponse> listBeisenPhoneCalls({
    String? status,
    String? q,
    bool sync = true,
    bool forceSync = false,
    int limit = 60,
  }) =>
      _withOneIdRetry((headers) async {
        final params = <String, String>{
          if (status != null && status.trim().isNotEmpty && status.trim() != 'all') 'status': status.trim(),
          if (q != null && q.trim().isNotEmpty) 'q': q.trim(),
          if (!sync) 'sync': '0',
          if (sync && forceSync) 'forceSync': '1',
          'limit': '$limit',
        };
        final qs = params.isEmpty ? '' : '?${Uri(queryParameters: params).query}';
        final raw = await api.get('$_prefix/beisen/phone/calls$qs', extraHeaders: headers);
        final okMap = await _assertJsonOk(raw);
        return BeisenPhoneCallsResponse.parse(okMap);
      });

  /// 11. `GET /__dsh_bots/recruiting/beisen/phone/calls/:id` (read-only detail + audit trace)
  Future<BeisenPhoneCallDetailResponse?> getBeisenPhoneCallDetail(String id) =>
      _withOneIdRetry((headers) async {
        final encodedId = Uri.encodeComponent(id);
        final raw = await api.get('$_prefix/beisen/phone/calls/$encodedId', extraHeaders: headers);
        final okMap = await _assertJsonOk(raw);
        return BeisenPhoneCallDetailResponse.parse(okMap);
      });

  /// 12. `POST /__dsh_bots/recruiting/beisen/phone/calls/:id/readback` (idempotent readback, 0 redials)
  Future<BeisenPhoneReadbackResponse> readbackBeisenPhoneCall(
    String id, {
    bool allowFetchResult = true,
  }) =>
      _withOneIdRetry((headers) async {
        final encodedId = Uri.encodeComponent(id);
        final raw = await api.post(
          '$_prefix/beisen/phone/calls/$encodedId/readback',
          {'allowFetchResult': allowFetchResult},
          timeout: const Duration(seconds: 45),
          extraHeaders: headers,
        );
        final okMap = await _assertJsonOk(raw);
        final parsed = BeisenPhoneReadbackResponse.parse(okMap);
        if (parsed == null) {
          throw const RecruitingApiException(
            kind: RecruitingErrorKind.other,
            code: 'INVALID_READBACK_RESPONSE',
            message: '回读返回数据为空，请稍后重试',
          );
        }
        return parsed;
      });

  // ==========================================================================
  // Item #810: Mobile Job Prompts View / Edit / HITL AI Calibrate / Rollback
  // ==========================================================================

  /// 13. `GET /__dsh_bots/recruiting/job-prompts`
  Future<MobileJobPromptsResponse> listJobPrompts({
    String? platform,
    String? accountId,
    bool summaryOnly = false,
    String? jobKey,
    String? entryKey,
  }) async {
    try {
      return await _withOneIdRetry((headers) async {
        final params = <String, String>{
          if (platform != null && platform.trim().isNotEmpty) 'platform': platform.trim(),
          if (accountId != null && accountId.trim().isNotEmpty) 'accountId': accountId.trim(),
          if (summaryOnly) 'mode': 'summary',
          if (jobKey != null && jobKey.trim().isNotEmpty) 'jobKey': jobKey.trim(),
          if (entryKey != null && entryKey.trim().isNotEmpty) 'entryKey': entryKey.trim(),
        };
        final qs = params.isEmpty ? '' : '?${Uri(queryParameters: params).query}';
        final raw = await api.get('$_prefix/job-prompts$qs', extraHeaders: headers);
        final okMap = await _assertJsonOk(raw);
        return MobileJobPromptsResponse.parse(okMap);
      });
    } on RecruitingApiException catch (e) {
      if (e.status == 404 ||
          e.status == 501 ||
          e.kind == RecruitingErrorKind.notFound ||
          e.kind == RecruitingErrorKind.bridgeUnavailable) {
        throw const RecruitingApiException(
          kind: RecruitingErrorKind.jobPromptsUnsupported,
          code: 'JOB_PROMPTS_UNSUPPORTED',
          message: '当前电脑插件尚未支持手机端岗位筛选条件管理，请升级电脑端插件',
          status: 404,
        );
      }
      rethrow;
    }
  }

  /// 14. `PUT /__dsh_bots/recruiting/job-prompts/:jobKey`
  Future<MobileJobPromptSaveResult> saveJobPrompt(
    String jobKey,
    MobileJobPromptSaveRequest req,
  ) =>
      _withOneIdRetry((headers) async {
        final encodedKey = Uri.encodeComponent(jobKey);
        final raw = await api.put(
          '$_prefix/job-prompts/$encodedKey',
          req.toJson(),
          timeout: const Duration(seconds: 30),
          extraHeaders: headers,
        );
        final okMap = await _assertJsonOk(raw);
        return MobileJobPromptSaveResult.parse(okMap);
      });

  /// 15. `POST /__dsh_bots/recruiting/job-prompts/calibrate` (HITL preview only; 105s timeout > 90s server LLM timeout)
  Future<MobileJobPromptCalibrateResponse> calibrateJobPrompt(
    MobileJobPromptCalibrateRequest req,
  ) =>
      _withOneIdRetry((headers) async {
        final raw = await api.post(
          '$_prefix/job-prompts/calibrate',
          req.toJson(),
          timeout: const Duration(seconds: 105),
          extraHeaders: headers,
        );
        final okMap = await _assertJsonOk(raw);
        final parsed = MobileJobPromptCalibrateResponse.parse(okMap);
        if (parsed == null) {
          throw const RecruitingApiException(
            kind: RecruitingErrorKind.llmFailed,
            code: 'LLM_EMPTY_RESPONSE',
            message: 'AI 未返回有效的修订正文，原筛选条件未受影响，请重试',
            status: 502,
          );
        }
        return parsed;
      });

  /// 16. `POST /__dsh_bots/recruiting/job-prompts/:jobKey/rollback`
  Future<MobileJobPromptSaveResult> rollbackJobPrompt(
    String jobKey, {
    required int version,
    int? expectedVersion,
  }) =>
      _withOneIdRetry((headers) async {
        final encodedKey = Uri.encodeComponent(jobKey);
        final raw = await api.post(
          '$_prefix/job-prompts/$encodedKey/rollback',
          {
            'version': version,
            'expectedVersion': ?expectedVersion,
          },
          timeout: const Duration(seconds: 30),
          extraHeaders: headers,
        );
        final okMap = await _assertJsonOk(raw);
        return MobileJobPromptSaveResult.parse(okMap);
      });
}

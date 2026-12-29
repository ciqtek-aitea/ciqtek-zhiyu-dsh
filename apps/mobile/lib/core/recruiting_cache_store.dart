import 'dart:convert';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../state/providers.dart';
import 'json.dart';
import 'recruiting_models.dart';
import 'stores.dart';

/// Persistent SWR cache store bound to `(computerId, oneIdSub, sessionEpoch)`.
final recruitingBatchesCacheStoreProvider = Provider<RecruitingBatchesCacheStore>((ref) {
  return RecruitingBatchesCacheStore(ref.watch(prefsProvider));
});

/// Maximum number of batches persisted in the local SWR first-screen cache.
const int kRecruitingSwrCacheMaxBatches = 30;

/// Read-only SWR snapshot persisted per `(computerId, actorSub, authEpoch)`.
class CachedRecruitingBatchesSnapshot {
  const CachedRecruitingBatchesSnapshot({
    required this.computerId,
    required this.actorSub,
    required this.authEpoch,
    required this.savedAt,
    required this.response,
  });

  final String computerId;
  final String actorSub;
  final int authEpoch;
  final String savedAt;
  final RecruitingBatchesResponse response;
}

/// Strictly scoped persistent SWR cache for Mobile Calibration Workbench first screen.
///
/// Security & isolation invariants:
/// - Bound strictly to `(computerId, oneIdSub, sessionEpoch)` via a single active slot so
///   switching computers, logging out, or changing sessionEpoch NEVER leaks cross-account data.
/// - Stores only slimmed Screen-1 batch cards (max 30 batches) and aggregate counters.
/// - Immediately cleared via [clear] on logout, computer switch, or 401/403 revocation.
class RecruitingBatchesCacheStore {
  RecruitingBatchesCacheStore(this._prefs);

  final Prefs _prefs;

  static const String _storageKey = 'recruiting.batches.swr.v1';

  static String _scopeKey({
    required String computerId,
    required String actorSub,
    required int authEpoch,
  }) =>
      '${computerId.trim()}|${actorSub.trim()}|$authEpoch';

  Future<CachedRecruitingBatchesSnapshot?> read({
    required String computerId,
    required String actorSub,
    required int authEpoch,
  }) async {
    if (computerId.trim().isEmpty) return null;
    String? raw;
    try {
      raw = await _prefs.read(_storageKey);
    } catch (_) {
      return null;
    }
    if (raw == null || raw.trim().isEmpty) return null;
    try {
      final decoded = jMap(jsonDecode(raw));
      final expectedScope = _scopeKey(
        computerId: computerId,
        actorSub: actorSub,
        authEpoch: authEpoch,
      );
      if (jStr(decoded['scopeKey']) != expectedScope) return null;
      final savedAt = jStr(decoded['savedAt']).trim();
      final payload = decoded['payload'];
      if (payload is! Map) return null;
      final response = RecruitingBatchesResponse.parse(payload);
      return CachedRecruitingBatchesSnapshot(
        computerId: computerId,
        actorSub: actorSub,
        authEpoch: authEpoch,
        savedAt: savedAt.isEmpty ? DateTime.now().toIso8601String() : savedAt,
        response: response,
      );
    } catch (_) {
      return null;
    }
  }

  Future<void> write({
    required String computerId,
    required String actorSub,
    required int authEpoch,
    required RecruitingBatchesResponse response,
    required String savedAt,
  }) async {
    if (computerId.trim().isEmpty) return;
    final trimmedBatches = response.batches.length > kRecruitingSwrCacheMaxBatches
        ? response.batches.sublist(0, kRecruitingSwrCacheMaxBatches)
        : response.batches;
    final slimResponse = response.copyWith(batches: trimmedBatches);
    final envelope = <String, Object?>{
      'version': 1,
      'scopeKey': _scopeKey(
        computerId: computerId,
        actorSub: actorSub,
        authEpoch: authEpoch,
      ),
      'savedAt': savedAt,
      'payload': slimResponse.toCacheJson(),
    };
    try {
      await _prefs.write(_storageKey, jsonEncode(envelope));
    } catch (_) {
      // Best-effort local cache; never block UI or fail requests when Prefs is unavailable.
    }
  }

  Future<void> clear() async {
    try {
      await _prefs.write(_storageKey, null);
    } catch (_) {
      // Ignore storage cleanup errors in restricted/test environments.
    }
  }
}

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api.dart';
import '../core/clock.dart';
import '../core/manage.dart';
import '../core/models.dart';
import 'providers.dart';

/// `GET catalog` of the computer in use: apps that can be added, abilities, models, installed skills, its time zone.
/// Read once per connection; null while there is none.
final catalogProvider = FutureProvider<Catalog?>((ref) async {
  final link = ref.watch(currentLinkProvider);
  if (link == null) return null;
  try {
    return Catalog.parse(await link.api.get('catalog'));
  } catch (e) {
    reportCallFailure(ref, link, e);
    rethrow;
  }
});

/// A GET a management page reads (`memory?bot=team`, `usage?range=7d`, `schedules?bot=…`), as it came. Read again with
/// `ref.invalidate(readProvider(path))` after a change.
final readProvider = FutureProvider.autoDispose.family<Object?, String>((ref, path) async {
  final link = ref.watch(currentLinkProvider);
  if (link == null) throw const ApiException(ApiFailure.unreachable);
  try {
    final r = await link.api.get(path);
    if (r is Map && r['ok'] == false) throw ApiException(ApiFailure.badResponse, r['reason'] is String ? r['reason'] as String : '');
    return r;
  } catch (e) {
    reportCallFailure(ref, link, e);
    rethrow;
  }
});

/// A bot's profile, from the state the app keeps fresh; null when it is gone.
final profileProvider = Provider.autoDispose.family<BotProfile?, String>((ref, id) {
  final raw = ref.watch(botsProvider.select((v) => v.state?.raw[id]));
  return raw == null ? null : BotProfile(raw: raw);
});

/// The team's apps, keys masked.
final teamAppsProvider = Provider.autoDispose<List<TeamApp>>((ref) {
  final apps = ref.watch(botsProvider.select((v) => v.state?.apps));
  return [for (final a in apps ?? const <Map<String, Object?>>[]) TeamApp(raw: a)];
});

/// Saves part of a bot (`POST save { bot }`): null when it went through, else why not.
Future<String?> saveBot(WidgetRef ref, String id, Map<String, Object?> fields) => ref.read(botsProvider.notifier).act('save', {
      'bot': {'id': id, ...fields},
    });

/// The time zone as `minutes east of UTC`, as `usage` and `memory` take it.
String tzQuery() => 'tz=${appNow().timeZoneOffset.inMinutes}';

/// A short language code for routes that take one (`teams/hire`).
String langCode(String lang) => lang == 'zh' ? 'zh' : 'en';

/// The bots a list names, in the roster's order.
List<Bot> botsIn(BotsState? s, Iterable<String> ids) {
  if (s == null) return const [];
  final want = ids.toSet();
  return [for (final b in s.bots) if (want.contains(b.id)) b];
}

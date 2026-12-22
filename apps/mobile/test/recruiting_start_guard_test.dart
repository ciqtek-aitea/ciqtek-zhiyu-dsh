import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/models.dart';
import 'package:dsh_bots/core/recruiting_api.dart';
import 'package:dsh_bots/core/resume_cache_manager.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support.dart';

void main() {
  const actions = {
    'send': <String, Object?>{'to': 'b', 'text': 'synthetic'},
    'topic/new': <String, Object?>{'id': 'b'},
    'schedules/run': <String, Object?>{'id': 's', 'botId': 'b'},
  };
  late FakeApi transport;
  late RecruitingApi api;

  setUp(() {
    transport = FakeApi({});
    api = RecruitingApi(api: transport, cacheManager: ResumeCacheManager());
    transport.gets['recruiting/health'] = () => {
          'ok': true,
          'bridgeVersion': 1,
          'features': ['calibration', 'zhiyu_push', 'pdf_stream'],
        };
  });

  test('legacy Bridge chooses the old routes before writing and checks the schedule owner', () async {
    transport.gets['schedules?bot=b'] = () => {
          'items': [
            {'id': 's', 'botId': 'b', 'executionActive': false},
          ],
        };
    for (final entry in actions.entries) {
      expect((await api.startAction(entry.key, entry.value))['ok'], true);
    }
    expect(transport.posts.map((p) => p.$1), actions.keys);
    expect(transport.posts.last.$2, {'id': 's'});
    transport.gets['schedules?bot=b'] = () => {
          'items': [
            {'id': 's', 'botId': 'other'},
          ],
        };
    expect((await api.startAction('schedules/run', actions['schedules/run']!))['ok'], false);
    expect(transport.posts, hasLength(3));
  });

  test('guarded Bridge never retries or switches routes after 404, timeout or an uncertain response', () async {
    transport.gets['recruiting/health'] = () => {
          'ok': true,
          'bridgeVersion': 1,
          'features': ['guarded_start'],
        };
    transport.answers['recruiting/send'] = (_) => throw const ApiException(ApiFailure.unreachable, 'timed out');
    transport.answers['recruiting/topic/new'] = (_) => throw const ApiException(ApiFailure.badResponse, 'missing', 404);
    transport.answers['recruiting/schedules/run'] = (_) => {'ok': false};
    for (final entry in actions.entries) {
      final reply = await api.startAction(entry.key, entry.value);
      expect(reply['ok'], false);
      expect(reply['reason'], isNotEmpty);
    }
    expect(transport.posts.map((p) => p.$1), actions.keys.map((key) => 'recruiting/$key'));
    expect(transport.posts.last.$2, actions['schedules/run']);
    expect(Bot.parse({'id': 'b', 'handle': 'boss-secondary'})!.needsRecruitingStartGuard, true);
    expect(Bot.parse({'id': 'other', 'handle': 'xs'})!.needsRecruitingStartGuard, false);
  });
}

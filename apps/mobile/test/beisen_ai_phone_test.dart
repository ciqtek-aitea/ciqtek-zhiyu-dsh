import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/recruiting_models.dart';
import 'package:dsh_bots/state/providers.dart';
import 'package:dsh_bots/state/recruiting_state.dart';
import 'package:dsh_bots/ui/app.dart';
import 'package:dsh_bots/ui/chat_page.dart';
import 'package:dsh_bots/ui/zhiyu_embed_view.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

import 'support.dart';

Map<String, Object?> _botsStateWithBeisen() => {
      'bots': [
        {
          'id': 'bot-zp',
          'name': '知遇总控',
          'handle': 'zp',
          'role': 'primary',
          'avatar': {'kind': 'initials', 'color': '#4d6bfe'},
        },
        {
          'id': 'bot-beisen',
          'name': '北森专员',
          'handle': 'beisen',
          'team': 'recruiting',
          'avatar': {'kind': 'initials', 'color': '#0f766e'},
        },
      ],
      'primaryId': 'bot-zp',
      'teams': [
        {
          'id': 'recruiting',
          'name': {'en': 'Recruiting', 'zh': '招聘团队'},
          'color': '#4d6bfe',
        },
      ],
      'asks': const [],
      'attention': const [],
    };

Map<String, Object?> _samplePhoneCallsPayload({int callingCount = 1}) => {
      'ok': true,
      'data': {
        'withinCallingWindow': true,
        'currentAsiaShanghaiTime': '2026-12-16 14:30',
        'beisenLoggedIn': true,
        'syncedAt': '2026-12-16T06:30:00.000Z',
        'degradedReason': null,
        'counts': {
          'all': 3,
          'calling': callingCount,
          'connected': 1,
          'unreached': 1,
          'unknown': 0,
        },
        'items': [
          {
            'id': 'op_mob_calling_1',
            'operationId': 'op_mob_calling_1',
            'taskId': '33333333-aaaa-4bbb-8ccc-333333333331',
            'applyId': '11111111-aaaa-4bbb-8ccc-111111111111',
            'candidateName': '赵雨晴',
            'phoneMasked': '157****2171',
            'jobTitle': '高级产品经理',
            'scenario': 'self_reservation_call',
            'scenarioLabel': '自助约面',
            'uiStatus': 'calling',
            'calledAt': '2026-12-16T06:29:00.000Z',
            'shortConclusion': '后台只读轮询中 · 12s',
            'totalDials': 1,
          },
          {
            'id': 'op_mob_mismatch_1',
            'operationId': 'op_mob_mismatch_1',
            'taskId': '33333333-aaaa-4bbb-8ccc-333333333332',
            'applyId': '22222222-aaaa-4bbb-8ccc-222222222222',
            'candidateName': '张静怡',
            // Intentionally inject raw phone here to verify client defensive masking!
            'phoneMasked': '15712342171',
            'jobTitle': '高级前端工程师',
            'scenario': 'self_reservation_call',
            'scenarioLabel': '自助约面',
            'interviewerName': '朱鹏',
            'uiStatus': 'connected',
            'calledAt': '2026-12-16T06:10:00.000Z',
            'durationLabel': '1分42秒',
            'shortConclusion': '已选 12/20(周日) 09:30',
            'selectedSlot': '2026年12月20日（周日）09:30-10:30',
            'slotMismatch': true,
            'slotVerification': {
              'status': 'mismatch',
              'selectedSlotRaw': '2026年12月20日（周日）09:30-10:30',
              'offeredSlots': [
                {'startTime': '2026-12-18 14:30', 'endTime': '2026-12-18 15:30'},
              ],
            },
            'summaryText': '候选人张静怡（15712342171）表示对岗位非常有兴趣，希望改约周日上午面试。',
            'citations': [
              {'id': 1, 'source': '通话原文', 'quote': '我周五下午有评审，周日上午九点半比较方便。'},
            ],
            'readbackSource': 'history_cache',
            'cacheHit': true,
            'pushedToBeisenAt': '2026-12-16T06:12:00.000Z',
            'totalDials': 1,
          },
          {
            'id': 'op_mob_unreached_1',
            'operationId': 'op_mob_unreached_1',
            'taskId': '33333333-aaaa-4bbb-8ccc-333333333333',
            'applyId': '33333333-aaaa-4bbb-8ccc-333333333333',
            'candidateName': '陈思远',
            'phoneMasked': '139****6688',
            'jobTitle': '嵌入式驱动工程师',
            'scenario': 'intention_call',
            'scenarioLabel': '人才激活',
            'uiStatus': 'unreached',
            'calledAt': '2026-12-16T05:45:00.000Z',
            'shortConclusion': '未接通 · 0 自动重拨',
            'totalDials': 1,
          },
        ],
      },
    };

class _NoopZhiyuHostController implements ZhiyuWebHostController {
  @override
  Future<bool> canGoBack() async => false;

  @override
  Future<void> clearSession() async {}

  @override
  Future<void> goBack() async {}

  @override
  Future<void> loadUrl(Uri uri) async {}

  @override
  Future<void> reload() async {}
}

void main() {
  test('masks raw 11-digit Chinese mobile numbers defensively in models & prefill text', () {
    expect(maskMobilePhoneText('联系 15712342171 确认'), '联系 157****2171 确认');
    final item = BeisenPhoneCallItem.parse({
      'id': 'op_mask_1',
      'candidateName': '测试人 15712342171',
      'phoneMasked': '15712342171',
      'jobTitle': '算法工程师',
      'uiStatus': 'connected',
      'summaryText': '手机号 13800138000 已核实',
    })!;
    expect(item.phoneMasked, '157****2171');
    expect(item.summaryText, contains('138****8000'));
    expect(item.summaryText, isNot(contains('13800138000')));
    final prefill = item.buildBeisenFollowUpPrefill();
    expect(prefill, contains('157****2171'));
    expect(prefill, isNot(contains('15712342171')));
  });

  testWidgets(
    '360x800 narrow screen 3-segment top pill renders with 0 RenderFlex overflow at textScale 1.0 and 1.15 (with 99+ badges)',
    (tester) async {
      const comp = Computer(
        id: 'c1',
        name: 'HR-MacBook-Pro',
        kind: ComputerKind.tailscale,
        host: 'gw.example.com',
        port: 443,
      );
      final store = await storeWith([comp]);
      final api = FakeApi(_botsStateWithBeisen());
      api.gets['recruiting/batches'] = () => {
            'ok': true,
            'data': {'unreviewedCount': 128, 'batches': const []},
          };
      api.gets['recruiting/beisen/phone/calls'] = () => _samplePhoneCallsPayload(callingCount: 12);

      // Exact 360x800 logical viewport
      tester.view.physicalSize = const Size(360 * 3, 800 * 3);
      tester.view.devicePixelRatio = 3;
      addTearDown(tester.view.reset);

      final overflowErrors = <FlutterErrorDetails>[];
      final oldHandler = FlutterError.onError;
      FlutterError.onError = (details) {
        if (details.exceptionAsString().contains('overflowed')) {
          overflowErrors.add(details);
        } else {
          oldHandler?.call(details);
        }
      };
      addTearDown(() => FlutterError.onError = oldHandler);

      addTearDown(tester.platformDispatcher.clearLocaleTestValue);
      addTearDown(tester.platformDispatcher.clearLocalesTestValue);

      for (final scale in [1.0, 1.15]) {
        for (final locale in const [Locale('zh'), Locale('en')]) {
          await tester.pumpWidget(const SizedBox());
          await tester.pump();
          tester.platformDispatcher.localeTestValue = locale;
          tester.platformDispatcher.localesTestValue = [locale];
          await tester.pumpWidget(
            ProviderScope(
              retry: (_, _) => null,
              overrides: [
                prefsProvider.overrideWithValue(store),
                secretsProvider.overrideWithValue(store),
                connectorProvider.overrideWithValue((c, s) async => FakeLink(api)),
                zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
              ],
              child: MediaQuery(
                data: MediaQueryData(
                  size: const Size(360, 800),
                  textScaler: TextScaler.linear(scale),
                ),
                child: const DshBotsApp(),
              ),
            ),
          );
          await settle(tester);

          // Open Tab 2 (Calibration / Recruiting Hub)
          await tester.tap(find.byIcon(Icons.how_to_reg_outlined));
          await settle(tester);

          expect(find.byKey(const Key('recruiting_three_segment_pill')), findsOneWidget);
          expect(find.byKey(const Key('recruiting_seg_calibration')), findsOneWidget);
          expect(find.byKey(const Key('recruiting_seg_zhiyu')), findsOneWidget);
          expect(find.byKey(const Key('recruiting_seg_ai_phone')), findsOneWidget);
          expect(find.text('99+'), findsOneWidget);

          // Switch to AI Phone segment and confirm zero overflow on 360px
          await tester.tap(find.byKey(const Key('recruiting_seg_ai_phone')));
          await settle(tester);
          expect(find.byKey(const Key('beisen_phone_list_view')), findsOneWidget);
        }
      }

      expect(overflowErrors, isEmpty, reason: 'Expected 0 RenderFlex overflows on 360x800 at 1.0x & 1.15x');
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'AI Phone offline degradation card shows cached timestamp and switches cleanly to 24x7 Zhiyu when computer is offline',
    (tester) async {
      const comp = Computer(
        id: 'c-offline',
        name: 'HR Office Mac',
        kind: ComputerKind.tailscale,
        host: 'gw.example.com',
        port: 443,
      );
      final store = await storeWith([comp]);
      var zhiyuMounted = false;

      tester.view.physicalSize = const Size(390 * 3, 844 * 3);
      tester.view.devicePixelRatio = 3;
      tester.platformDispatcher.localeTestValue = const Locale('zh');
      tester.platformDispatcher.localesTestValue = const [Locale('zh')];
      addTearDown(tester.view.reset);
      addTearDown(tester.platformDispatcher.clearLocaleTestValue);
      addTearDown(tester.platformDispatcher.clearLocalesTestValue);

      await tester.pumpWidget(
        ProviderScope(
          retry: (_, _) => null,
          overrides: [
            prefsProvider.overrideWithValue(store),
            secretsProvider.overrideWithValue(store),
            connectorProvider.overrideWithValue(
              (c, s) async => throw const ApiException(ApiFailure.unreachable, 'host offline'),
            ),
            zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
            zhiyuWebHostBuilderProvider.overrideWithValue(
              (
                context, {
                required initialUri,
                required configuredBase,
                required onControllerReady,
                required onUrlChanged,
                required onProgressChanged,
                required onBlockedNavigation,
                required onLoadError,
              }) {
                zhiyuMounted = true;
                onControllerReady(_NoopZhiyuHostController());
                return const Center(child: Text('ZHIYU_24X7_LIVE'));
              },
            ),
          ],
          child: const DshBotsApp(),
        ),
      );
      await settle(tester);

      // Navigate to Tab 2 (RecruitingHubTab is OUTSIDE ConnectedTab!)
      await tester.tap(find.byIcon(Icons.how_to_reg_outlined));
      await settle(tester);

      // Tap AI Phone segment -> offline degradation card renders
      await tester.tap(find.byKey(const Key('recruiting_seg_ai_phone')));
      await settle(tester);

      expect(find.byKey(const Key('beisen_phone_offline_card')), findsOneWidget);
      expect(find.textContaining('配对电脑「HR Office Mac」当前离线'), findsOneWidget);
      expect(find.textContaining('上次同步'), findsOneWidget);
      expect(find.byKey(const Key('beisen_phone_offline_go_zhiyu_btn')), findsOneWidget);
      expect(find.byKey(const Key('beisen_phone_offline_retry_btn')), findsOneWidget);

      // Tap primary CTA -> switches directly to Zhiyu 24x7 unaffected by offline computer!
      await tester.tap(find.byKey(const Key('beisen_phone_offline_go_zhiyu_btn')));
      await settle(tester);

      expect(zhiyuMounted, isTrue);
      expect(find.text('ZHIYU_24X7_LIVE'), findsOneWidget);
      expect(find.byKey(const Key('zhiyu_direct_status_dot')), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'KPI filtering, read-only readback refresh (0 dial calls), detail hides 5-tab bar, slotMismatch alert, and jump to @beisen with masked prefill (0 auto-send)',
    (tester) async {
      const comp = Computer(
        id: 'c1',
        name: 'HR Mac',
        kind: ComputerKind.tailscale,
        host: 'gw.example.com',
        port: 443,
      );
      final store = await storeWith([comp]);
      final api = FakeApi(_botsStateWithBeisen());
      api.gets['recruiting/batches'] = () => {
            'ok': true,
            'data': {'unreviewedCount': 2, 'batches': const []},
          };
      api.gets['recruiting/beisen/phone/calls'] = () => _samplePhoneCallsPayload();
      api.gets['recruiting/beisen/phone/calls/op_mob_mismatch_1'] = () => {
            'ok': true,
            'data': {
              'item': (_samplePhoneCallsPayload()['data'] as Map)['items'] is List
                  ? ((_samplePhoneCallsPayload()['data'] as Map)['items'] as List)[1]
                  : null,
              'auditTrace': {
                'operationId': 'op_mob_mismatch_1',
                'taskId': '33333333-aaaa-4bbb-8ccc-333333333332',
                'writesPerformed': 0,
              },
            },
          };
      api.gets['bots/bot-beisen/chat'] = () => sampleChat();

      var readbackHits = 0;
      api.answers['recruiting/beisen/phone/calls/op_mob_mismatch_1/readback'] = (_) {
        readbackHits++;
        return {
          'ok': true,
          'data': {
            'item': ((_samplePhoneCallsPayload()['data'] as Map)['items'] as List)[1],
            'source': 'history_cache',
            'writesPerformed': 0,
            'slotMismatch': true,
            'notifiedNow': false,
          },
        };
      };

      tester.view.physicalSize = const Size(390 * 3, 844 * 3);
      tester.view.devicePixelRatio = 3;
      tester.platformDispatcher.localeTestValue = const Locale('zh');
      tester.platformDispatcher.localesTestValue = const [Locale('zh')];
      addTearDown(tester.view.reset);
      addTearDown(tester.platformDispatcher.clearLocaleTestValue);
      addTearDown(tester.platformDispatcher.clearLocalesTestValue);

      await tester.pumpWidget(
        ProviderScope(
          retry: (_, _) => null,
          overrides: [
            prefsProvider.overrideWithValue(store),
            secretsProvider.overrideWithValue(store),
            connectorProvider.overrideWithValue((c, s) async => FakeLink(api)),
            zhiyuWebUrlProvider.overrideWithValue('https://zhiyu.example.com/m/'),
          ],
          child: const DshBotsApp(),
        ),
      );
      await settle(tester);

      // Go to Tab 2 -> AI Phone
      await tester.tap(find.byIcon(Icons.how_to_reg_outlined));
      await settle(tester);
      await tester.tap(find.byKey(const Key('recruiting_seg_ai_phone')));
      await settle(tester);

      // Verify all 3 candidates appear & raw phone is masked
      expect(find.text('赵雨晴'), findsOneWidget);
      expect(find.text('张静怡'), findsOneWidget);
      expect(find.text('陈思远'), findsOneWidget);
      expect(find.textContaining('15712342171'), findsNothing);
      expect(find.text('157****2171'), findsWidgets);

      // Tap KPI "已接通" -> filters to only 张静怡
      await tester.tap(find.byKey(const Key('beisen_phone_kpi_connected')));
      await settle(tester);
      expect(find.text('张静怡'), findsOneWidget);
      expect(find.text('赵雨晴'), findsNothing);
      expect(find.text('陈思远'), findsNothing);

      // Open detail page for 张静怡
      await tester.tap(find.byKey(const Key('beisen_phone_row_op_mob_mismatch_1')));
      await settle(tester);

      // Detail page naturally hides bottom 5-tab bar (Navigator push covers HomeShell)
      expect(find.byKey(const Key('beisen_phone_detail_page')), findsOneWidget);
      expect(find.byKey(const Key('home_bottom_nav_bar')), findsNothing);
      expect(find.byKey(const Key('beisen_phone_outcome_slot_mismatch')), findsOneWidget);
      // Confirm ZERO direct dial button exists anywhere in detail view
      expect(find.textContaining('发起外呼'), findsNothing);
      expect(find.textContaining('立即拨打'), findsNothing);
      expect(find.textContaining('15712342171'), findsNothing);

      // Tap "刷新回读" -> readback endpoint hit once, ZERO write/execute routes called
      await tester.tap(find.byKey(const Key('beisen_phone_detail_readback_btn')));
      await settle(tester);
      expect(readbackHits, 1);
      expect(
        api.posts.where((p) => p.$1.contains('/execute') || p.$1.contains('/preview') || p.$1.contains('/continue')),
        isEmpty,
      );

      // Tap "去 @beisen 跟进" -> pops detail, opens Tab 0 @beisen ChatPage with masked prefill, 0 auto-send!
      final postsBeforeJump = api.posts.length;
      await tester.tap(find.byKey(const Key('beisen_phone_detail_follow_up_btn')));
      await settle(tester);

      expect(find.byType(ChatPage), findsOneWidget);
      final chatPage = tester.widget<ChatPage>(find.byType(ChatPage));
      expect(chatPage.botId, 'bot-beisen');
      expect(chatPage.initialText, isNotNull);
      expect(chatPage.initialText, contains('张静怡'));
      expect(chatPage.initialText, contains('157****2171'));
      expect(chatPage.initialText, isNot(contains('15712342171')));
      // Strictly ZERO auto-send POSTs triggered!
      expect(api.posts.length, postsBeforeJump);

      await tester.pumpWidget(const SizedBox());
    },
  );
}

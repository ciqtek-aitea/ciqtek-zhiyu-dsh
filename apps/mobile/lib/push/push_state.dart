import 'dart:async';
import 'dart:io';
import 'dart:ui';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api.dart';
import '../state/providers.dart';
import 'native_push.dart';
import 'push.dart';

/// This platform's notifications (null: none here). Overridden in tests.
final nativePushProvider = Provider<NativePush?>((ref) => platformPush());

/// Overridden in tests.
final pushRegistrarProvider = Provider<PushRegistrar?>((ref) {
  final native = ref.watch(nativePushProvider);
  return native == null ? null : PushRegistrar(native: native, secrets: ref.watch(secretsProvider));
});

/// One computer's notifications on this phone: whether they are on, which kinds, and how turning them on went.
class PushState {
  const PushState({this.on = true, this.kinds = kPushKinds, this.outcome = ''});
  final bool on;
  final List<String> kinds;

  /// `on`, `off`, `later` (on at the next connection), `permission`, `token`, `relay`, `computer`, `unsupported`,
  /// `error`, or '' (not tried yet).
  final String outcome;

  PushState copyWith({bool? on, List<String>? kinds, String? outcome}) => PushState(on: on ?? this.on, kinds: kinds ?? this.kinds, outcome: outcome ?? this.outcome);
}

String _offKey(String id) => 'push.off.$id';
String _kindsKey(String id) => 'push.kinds.$id';

/// Notifications per computer id: subscribed after each connection unless turned off, and forgotten with the computer.
class PushNotifier extends Notifier<Map<String, PushState>> {
  @override
  Map<String, PushState> build() => const {};

  PushRegistrar? get _registrar => ref.read(pushRegistrarProvider);

  void _note(String id, PushState s) => state = {...state, id: s};

  Future<PushState> load(String id) async {
    final prefs = ref.read(prefsProvider);
    final off = await prefs.read(_offKey(id)) == '1';
    final kinds = (await prefs.read(_kindsKey(id)))?.split(',').where(kPushKinds.contains).toList();
    final s = (state[id] ?? const PushState()).copyWith(on: !off, kinds: kinds ?? kPushKinds);
    if (ref.mounted) _note(id, s);
    return s;
  }

  /// After a connection to [id]: registers with the relay and subscribes on the computer (asking for permission the
  /// first time), unless turned off. Failures are noted, never thrown: the connection is what matters.
  Future<void> sync(String id, BotsApi api) async {
    final registrar = _registrar;
    if (registrar == null) return;
    final s = await load(id);
    if (!s.on) return;
    String outcome;
    try {
      final reg = await registrar.enable(
        id,
        api,
        name: Platform.isIOS ? 'iPhone' : 'Android',
        lang: PlatformDispatcher.instance.locale.languageCode == 'zh' ? 'zh' : 'en',
        kinds: s.kinds,
        ask: true,
      );
      outcome = reg == null ? 'unsupported' : 'on';
    } on PushException catch (e) {
      outcome = e.code;
    } catch (_) {
      outcome = 'error';
    }
    if (ref.mounted) _note(id, (state[id] ?? s).copyWith(outcome: outcome));
  }

  /// The API of [id] when it is the computer connected now.
  BotsApi? _apiOf(String id) {
    if (ref.read(computersProvider).value?.active?.id != id) return null;
    return ref.read(connectionProvider).value?.api;
  }

  Future<void> setOn(String id, bool on) async {
    await ref.read(prefsProvider).write(_offKey(id), on ? null : '1');
    final s = await load(id);
    final api = _apiOf(id);
    if (!on) {
      await _registrar?.disable(id, api: api);
      _note(id, s.copyWith(outcome: 'off'));
    } else if (api != null) {
      await sync(id, api);
    } else {
      _note(id, s.copyWith(outcome: 'later'));
    }
  }

  Future<void> setKinds(String id, List<String> kinds) async {
    await ref.read(prefsProvider).write(_kindsKey(id), kinds.join(','));
    final s = await load(id);
    final api = _apiOf(id);
    if (s.on && api != null) await sync(id, api);
  }

  /// Asks [id] to send this phone a test notification; whether it went out.
  Future<bool> test(String id) async {
    final api = _apiOf(id);
    final reg = await _registrar?.registration(id);
    if (api == null || reg == null) return false;
    try {
      final r = await api.post('mobile/push/test', {'endpoint': reg.endpoint});
      return r['ok'] == true;
    } catch (_) {
      return false;
    }
  }

  /// The computer is being removed: no more notifications from it.
  Future<void> forget(String id) async {
    try {
      await _registrar?.disable(id, api: _apiOf(id));
    } catch (_) {}
    await ref.read(prefsProvider).write(_offKey(id), null);
    await ref.read(prefsProvider).write(_kindsKey(id), null);
    final rest = {...state}..remove(id);
    state = rest;
  }

  Future<void> openSettings() async => ref.read(nativePushProvider)?.openSettings();
}

final pushProvider = NotifierProvider<PushNotifier, Map<String, PushState>>(PushNotifier.new);

/// Keeps the platform told which computer the app is showing (watched by the app's root).
final pushShowingProvider = Provider<void>((ref) {
  final foreground = ref.watch(foregroundProvider);
  final id = ref.watch(computersProvider.select((c) => c.value?.active?.id));
  final connected = ref.watch(connectionProvider.select((c) => c.value != null));
  final native = ref.read(nativePushProvider);
  if (native != null) unawaited(native.showing(foreground && connected ? id : null).catchError((_) {}));
});

/// Where a tapped notification leads, as the app's pages take it.
sealed class PushTarget {
  const PushTarget();

  /// [route] as the platform gives it; null when it leads nowhere in particular (a test notification).
  static PushTarget? of(Map<String, String> route) {
    final bot = route['bot'] ?? '';
    return switch (route['kind']) {
      'ask' => const WaitingTarget(),
      'task' when (route['task'] ?? '').isNotEmpty => TaskTarget(route['task']!),
      'message' when bot.isNotEmpty => ChatTarget(bot),
      _ => null,
    };
  }
}

/// The Waiting tab, where questions and approvals are answered.
class WaitingTarget extends PushTarget {
  const WaitingTarget();
}

class TaskTarget extends PushTarget {
  const TaskTarget(this.ticketId);
  final String ticketId;
}

class ChatTarget extends PushTarget {
  const ChatTarget(this.botId);
  final String botId;
}

import 'dart:async';
import 'dart:convert';
import 'dart:ui' show PlatformDispatcher;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api.dart';
import '../core/clock.dart';
import '../core/computer.dart';
import '../core/json.dart';
import '../core/models.dart';
import '../core/sse.dart';
import '../core/stores.dart';
import '../demo/demo_api.dart';
import '../transport/link.dart';
import '../transport/ssh_link.dart';
import '../transport/tailscale_link.dart';
import '../push/push_state.dart';
import 'event_stream.dart';

export 'event_stream.dart' show LiveMode;

final prefsProvider = Provider<Prefs>((ref) => PlatformPrefs());
final secretsProvider = Provider<Secrets>((ref) => PlatformSecrets());
final computerStoreProvider = Provider<ComputerStore>((ref) => ComputerStore(ref.watch(prefsProvider), ref.watch(secretsProvider)));

class ComputersNotifier extends AsyncNotifier<Computers> {
  ComputerStore get _store => ref.read(computerStoreProvider);

  @override
  Future<Computers> build() => ref.watch(computerStoreProvider).load();

  Future<Computers> _current() async => state.value ?? await future;

  Future<void> _set(Computers c) async {
    await _store.save(c);
    state = AsyncValue.data(c);
  }

  /// Adds [c] (or replaces the one with its id, in place) with its secrets, and makes it the one in use.
  Future<void> add(Computer c, {Map<String, String?> secrets = const {}}) async {
    for (final e in secrets.entries) {
      await _store.setSecret(c.id, e.key, e.value);
    }
    final now = await _current();
    final known = now.list.any((x) => x.id == c.id);
    await _set(Computers(known ? [for (final x in now.list) x.id == c.id ? c : x] : [...now.list, c], c.id));
  }

  Future<void> replace(Computer c) async {
    final now = await _current();
    await _set(Computers([for (final x in now.list) x.id == c.id ? c : x], now.activeId));
  }

  Future<void> remove(String id) async {
    final now = await _current();
    await ref.read(pushProvider.notifier).forget(id);
    await _store.forgetSecrets(id);
    final rest = now.list.where((x) => x.id != id).toList();
    await _set(Computers(rest, now.activeId == id ? (rest.firstOrNull?.id ?? '') : now.activeId));
  }

  Future<void> use(String id) async {
    final now = await _current();
    await _set(Computers(now.list, id));
  }
}

final computersProvider = AsyncNotifierProvider<ComputersNotifier, Computers>(ComputersNotifier.new);

/// Whether the app is in the foreground: polling and reconnecting happen only then.
class ForegroundNotifier extends Notifier<bool> {
  @override
  bool build() => true;

  void set(bool value) => state = value;
}

final foregroundProvider = NotifierProvider<ForegroundNotifier, bool>(ForegroundNotifier.new);

/// Opens a link to a computer, reading its secrets. Overridden in tests.
typedef Connector = Future<Link> Function(Computer c, ComputerStore store);

/// A computer's secrets, by name (`privateKey`, `passphrase`, `password`, `token`).
Future<Map<String, String?>> secretsOf(Computer c, ComputerStore store) async => {
      for (final w in ComputerStore.secretNames) w: await store.secret(c.id, w),
    };

/// Opens a link to [c] with the [secrets] given (a form's, before they are stored).
Future<Link> openLink(Computer c, Map<String, String?> secrets) async {
  String? s(String k) {
    final v = secrets[k];
    return v == null || v.isEmpty ? null : v;
  }

  if (c.kind == ComputerKind.demo) return DemoLink.open(zh: PlatformDispatcher.instance.locale.languageCode == 'zh');
  if (c.kind == ComputerKind.tailscale) {
    final token = s('token');
    if (token == null) throw const ConnectError(ConnectStep.unauthorizedDevice);
    return TailscaleLink.connect(host: c.host, port: c.port, token: token, explicitBaseUrl: c.baseUrl);
  }
  return SshLink.connect(SshTarget(
    host: c.host,
    port: c.port,
    user: c.user,
    dataFolder: c.dataFolder,
    privateKeyPem: c.auth == SshAuth.password ? null : s('privateKey'),
    passphrase: c.auth == SshAuth.imported ? s('passphrase') : null,
    password: c.auth == SshAuth.password ? s('password') : null,
    knownFingerprint: c.fingerprint,
  ));
}

Future<Link> connectComputer(Computer c, ComputerStore store) async => openLink(c, await secretsOf(c, store));

final connectorProvider = Provider<Connector>((ref) => connectComputer);

/// Opens a link with a form's secrets, to check a computer before it is saved. Overridden in tests.
final linkOpenerProvider = Provider<Future<Link> Function(Computer, Map<String, String?>)>((ref) => openLink);

/// What makes a connection different: everything about the computer but the fingerprint it learns.
String? _connectionKey(Computers c) {
  final a = c.active;
  if (a == null) return null;
  return jsonEncode(a.toJson()..remove('fingerprint'));
}

/// The link to the computer in use; null when there is none. Errors are [ConnectError]s.
class ConnectionNotifier extends AsyncNotifier<Link?> {
  Link? _link;

  @override
  Future<Link?> build() async {
    final key = await ref.watch(computersProvider.selectAsync(_connectionKey));
    ref.onDispose(() {
      final l = _link;
      _link = null;
      unawaited(l?.close());
    });
    if (key == null) return null;
    final c = (await ref.read(computersProvider.future)).active!;
    final link = await ref.read(connectorProvider)(c, ref.read(computerStoreProvider));
    if (!ref.mounted) {
      unawaited(link.close());
      return null;
    }
    _link = link;
    // Notifications from this computer (lib/push): registered and subscribed after each connection. The demo has none.
    if (c.kind != ComputerKind.demo) unawaited(ref.read(pushProvider.notifier).sync(c.id, link.api));
    // Trust on first use: remember the host key seen the first time.
    if (link is SshLink && c.fingerprint.isEmpty && link.fingerprint.isNotEmpty) {
      unawaited(ref.read(computersProvider.notifier).replace(c.copyWith(fingerprint: link.fingerprint)));
    }
    unawaited(link.done.then((_) {
      if (ref.mounted && identical(_link, link)) failed(const ConnectError(ConnectStep.dropped));
    }));
    return link;
  }

  DateTime? _quietRetryAt;

  /// A request on [link] failed in a way that ends it (a failure of a link already replaced is ignored). Over SSH the
  /// first such failure in a while is retried quietly: a Harness started again has a new token (and maybe port) in
  /// `mobile.json`, which connecting again reads.
  void failed(ConnectError e, {Link? link}) {
    if (!ref.mounted || (link != null && !identical(link, _link))) return;
    final l = _link;
    _link = null;
    unawaited(l?.close());
    final now = appNow();
    const quiet = {ConnectStep.dropped, ConnectStep.unauthorizedSsh, ConnectStep.other};
    if (l is SshLink && quiet.contains(e.step) && (_quietRetryAt == null || now.difference(_quietRetryAt!) > const Duration(seconds: 30))) {
      _quietRetryAt = now;
      ref.invalidateSelf();
      return;
    }
    state = AsyncValue.error(e, StackTrace.current);
  }

  Future<void> reconnect() async {
    ref.invalidateSelf();
    try {
      await future;
    } catch (_) {
      // Shown by whoever watches.
    }
  }

  /// Back in the foreground: connect again if the link dropped or failed.
  void ensureAlive() {
    if (state.isLoading) return;
    if (state.hasError || (_link != null && _link!.isClosed)) unawaited(reconnect());
  }
}

final connectionProvider = AsyncNotifierProvider<ConnectionNotifier, Link?>(ConnectionNotifier.new);

/// The link in use while it is good: null while connecting again or failed (the old link's value lingers then).
final currentLinkProvider = Provider<Link?>((ref) {
  final conn = ref.watch(connectionProvider);
  return conn.isLoading || conn.hasError ? null : conn.value;
});

/// What the event stream tells the screens that read on their own: a message was logged or changed, the state changed.
sealed class BusEvent {
  const BusEvent();
}

/// `message { id, bots, topic?, movedTo? }`: refetch a chat that shows it, or the thread it is in.
class MessageEvent extends BusEvent {
  const MessageEvent({required this.id, required this.bots, this.topic = '', this.movedTo = ''});

  final String id;
  final List<String> bots;
  final String topic;
  final String movedTo;

  /// It belongs to thread [root] (its root, a reply in it, or put there).
  bool inThread(String root) => id == root || topic == root || movedTo == root;
}

/// The state changed (a task moved on, a question came or went): pages of tasks read again.
class StateEvent extends BusEvent {
  const StateEvent();
}

/// A bot started or stopped answering in one of its panel threads (`activity.answering`, Bots 0.24): its chat and that
/// thread read again, with no polling meanwhile.
class AnsweringEvent extends BusEvent {
  const AnsweringEvent({required this.botId, required this.root});

  final String botId;
  final String root;
}

final busProvider = Provider<StreamController<BusEvent>>((ref) {
  final c = StreamController<BusEvent>.broadcast();
  ref.onDispose(c.close);
  return c;
});

/// The bots of the computer in use, kept fresh. With the event stream (Bots 0.24): `activity` as it changes, `state`
/// fetched when its stamp changes, each message told to the screens. Without it, as the panel polls: `state` every
/// 5 s, `activity` every 1.5 s while something runs, and `state` again when a bot starts or stops, a task stops or an
/// avatar is drawn.
class BotsView {
  const BotsView({this.state, this.live, this.mode = LiveMode.connecting, this.skew = 0});

  final BotsState? state;
  final LiveSnapshot? live;
  final LiveMode mode;

  /// The Host's clock minus this phone's (ms), to time what runs.
  final int skew;

  BotsState? get shown => state?.withLive(live);
  bool get streaming => mode == LiveMode.streaming;

  /// The Host's clock now, as far as the phone can tell.
  int get hostNow => appNow().millisecondsSinceEpoch + skew;

  BotsView copyWith({BotsState? state, LiveSnapshot? live, bool dropLive = false, LiveMode? mode, int? skew}) =>
      BotsView(state: state ?? this.state, live: dropLive ? null : (live ?? this.live), mode: mode ?? this.mode, skew: skew ?? this.skew);
}

const statePoll = Duration(seconds: 5);
const livePoll = Duration(milliseconds: 1500);

/// Opens the event stream of a link. Overridden in tests.
typedef StreamOpener = EventStream Function(
  Link link, {
  required void Function(SseEvent e) onEvent,
  required void Function(LiveMode mode) onMode,
  required void Function(ApiException e) onFatal,
});

EventStream openEvents(
  Link link, {
  required void Function(SseEvent e) onEvent,
  required void Function(LiveMode mode) onMode,
  required void Function(ApiException e) onFatal,
}) =>
    EventStream(
      open: (abort) => link.api.open('events', abort: abort, accept: 'text/event-stream'),
      onEvent: onEvent,
      onMode: onMode,
      onFatal: onFatal,
    );

final streamOpenerProvider = Provider<StreamOpener>((ref) => openEvents);

class BotsNotifier extends Notifier<BotsView> {
  Timer? _stateTimer;
  Timer? _liveTimer;
  EventStream? _events;
  Link? _for;
  BotsView _last = const BotsView();
  bool _stateInflight = false;
  bool _stateAgain = false;
  bool _liveInflight = false;
  int _failures = 0;
  String _stamp = '';

  @override
  BotsView build() {
    final link = ref.watch(currentLinkProvider);
    final foreground = ref.watch(foregroundProvider);
    ref.onDispose(_stop);
    if (!identical(link, _for)) {
      _for = link;
      _last = const BotsView();
      _failures = 0;
      _stamp = '';
    }
    if (link == null) return _last;
    if (foreground) {
      _last = _last.copyWith(mode: LiveMode.connecting);
      final events = _events = ref.read(streamOpenerProvider)(
        link,
        onEvent: (e) => _onEvent(link, e),
        onMode: (m) => _onMode(link, m),
        onFatal: (e) => _fail(link, e),
      );
      events.start();
      scheduleMicrotask(() => refreshState());
    }
    return _last;
  }

  void _stop() {
    _events?.stop();
    _events = null;
    _stopPolling();
  }

  void _stopPolling() {
    _stateTimer?.cancel();
    _liveTimer?.cancel();
    _stateTimer = null;
    _liveTimer = null;
  }

  void _onMode(Link link, LiveMode m) {
    if (!identical(link, _for) || !ref.mounted) return;
    _emit(_last.copyWith(mode: m));
    if (m == LiveMode.polling) {
      _stateTimer ??= Timer.periodic(statePoll, (_) => refreshState());
      _liveTimer ??= Timer.periodic(livePoll, (_) {
        if (_last.live?.busy ?? _last.state?.busy ?? false) unawaited(refreshLive());
      });
      unawaited(refreshState());
    } else if (m == LiveMode.streaming) {
      _stopPolling();
    }
  }

  void _onEvent(Link link, SseEvent e) {
    if (!identical(link, _for) || !ref.mounted) return;
    switch (e.event) {
      case 'activity':
        final live = LiveSnapshot.parse(e.json);
        if (live != null) _applyLive(live);
      case 'state':
        final stamp = jStr(jMap(e.json)['stamp']);
        if (stamp.isEmpty || stamp != _stamp) {
          _stamp = stamp;
          unawaited(refreshState().then((_) {
            if (ref.mounted) ref.read(busProvider).add(const StateEvent());
          }));
        }
      case 'message':
        final m = jMap(e.json);
        final id = jStr(m['id']);
        if (id.isNotEmpty) {
          ref.read(busProvider).add(MessageEvent(id: id, bots: jStrings(m['bots']), topic: jStr(m['topic']), movedTo: jStr(m['movedTo'])));
        }
    }
  }

  void _emit(BotsView v) {
    _last = v;
    if (ref.mounted) state = v;
  }

  int _skewOf(int at) => at > 0 ? at - appNow().millisecondsSinceEpoch : _last.skew;

  void _fail(Link link, Object e) {
    if (!identical(link, _for)) return;
    final err = linkFailure(e, paired: link is TailscaleLink);
    // A blip is forgiven once while the link itself holds (the next call tells); a refused token, never. Over SSH a
    // single request can fail without the connection failing (the computer closed the connection the request used),
    // and connecting again for it would cost the person a spinner.
    _failures++;
    if (err.step == ConnectStep.dropped && !link.isClosed && _failures < 2) return;
    ref.read(connectionProvider.notifier).failed(err, link: link);
  }

  Future<void> refreshState() async {
    final link = _for;
    if (link == null) return;
    if (_stateInflight) {
      // Changed again while asking: ask once more after.
      _stateAgain = true;
      return;
    }
    _stateInflight = true;
    try {
      final s = await link.api.state();
      if (!identical(link, _for)) return;
      _failures = 0;
      // The full state carries the live part too: a newer state replaces an older activity answer.
      _emit(_last.copyWith(state: s, dropLive: true, skew: _skewOf(s.at)));
    } on ApiException catch (e) {
      _fail(link, e);
    } finally {
      _stateInflight = false;
      if (_stateAgain && identical(link, _for)) {
        _stateAgain = false;
        unawaited(refreshState());
      }
    }
  }

  void _applyLive(LiveSnapshot live) {
    final was = _last.live;
    final before = was ?? _liveOf(_last.state);
    _emit(_last.copyWith(live: live, skew: _skewOf(live.at)));
    if (before != null && live.endsSomethingOf(before)) unawaited(refreshState());
    for (final (bot, root) in live.answeringChangesFrom(was)) {
      ref.read(busProvider).add(AnsweringEvent(botId: bot, root: root));
    }
  }

  /// Whether the Host says which threads its bots answer in (Bots 0.24): then a chat need not poll for them.
  bool get tellsAnswering => _last.live?.answering != null;

  Future<void> refreshLive() async {
    final link = _for;
    if (link == null || _liveInflight) return;
    _liveInflight = true;
    try {
      final live = await link.api.activity();
      if (live == null || !identical(link, _for)) return;
      _failures = 0;
      _applyLive(live);
    } on ApiException catch (e) {
      _fail(link, e);
    } finally {
      _liveInflight = false;
    }
  }

  /// The link in use, while it is good.
  Link? get link => _for;

  /// POSTs [path] on the link in use (an answer to a question, an action on a task); null when it went through, else
  /// why not (empty when the Host gave no reason). The state is read again after.
  Future<String?> act(String path, Map<String, Object?> body) async => (await post(path, body)).$2;

  /// POSTs [path] on the link in use and gives its answer too: (the answer, null) when it went through, else (what came
  /// back, why not; empty when the Host gave no reason). [timeout] for a slow one (hiring a team, drawing an avatar).
  /// The state is read again after one that went through.
  Future<(Map<String, Object?>, String?)> post(String path, Map<String, Object?> body, {Duration? timeout}) async {
    final link = _for;
    if (link == null) return (const <String, Object?>{}, '');
    try {
      final r = await link.api.post(path, body, timeout: timeout);
      if (r['ok'] == false) return (r, r['reason'] is String ? r['reason'] as String : '');
      unawaited(refreshState().then((_) {
        if (ref.mounted) ref.read(busProvider).add(const StateEvent());
      }));
      return (r, null);
    } on ApiException catch (e) {
      if (e.failure == ApiFailure.unauthorized || e.failure == ApiFailure.forbidden) _fail(link, e);
      return (const <String, Object?>{}, '');
    }
  }

  static LiveSnapshot? _liveOf(BotsState? s) => s == null
      ? null
      : LiveSnapshot(bots: {for (final b in s.bots) b.id: LiveBot(status: b.status, activity: b.activity, avatarPending: b.avatarPending)}, tasks: s.taskLive, at: s.at);
}

final botsProvider = NotifierProvider<BotsNotifier, BotsView>(BotsNotifier.new);

/// Reports a failed call on [link] from a screen: a refused token or a browser-looking request ends the link (the
/// connection screen says why); anything else is the screen's to show.
void reportCallFailure(Ref ref, Link link, Object e) {
  if (e is ApiException && (e.failure == ApiFailure.unauthorized || e.failure == ApiFailure.forbidden)) {
    ref.read(connectionProvider.notifier).failed(linkFailure(e, paired: link is TailscaleLink), link: link);
  }
}

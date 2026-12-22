import 'dart:async';
import 'dart:math';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../core/api.dart';
import '../core/chat_logic.dart';
import '../core/clock.dart';
import '../core/tasks.dart';
import '../core/timeline.dart';
import '../transport/link.dart';
import 'providers.dart';
import 'recruiting_state.dart';

/// Reading a page of the Host on and on: at once, again when the event stream says something changed there
/// ([wants]), on its own pace without the stream ([pollEvery]), and with the stream only while it waits on something
/// the stream does not tell ([watching], every [watchEvery]). Nothing in the background.
mixin Reading<T> on Notifier<T> {
  Link? _link;
  Timer? _tick;
  Timer? _soon;
  StreamSubscription<BusEvent>? _sub;
  bool _busy = false;
  bool _again = false;
  int _loadedAt = 0;

  Duration get pollEvery;
  Duration get watchEvery => const Duration(seconds: 10);
  bool get watching => false;
  bool wants(BusEvent e);
  Future<void> fetch(Link link);

  Link? get link => _link;

  /// Call from `build`.
  void startReading(Link? link) {
    _link = link;
    ref.onDispose(() {
      _tick?.cancel();
      _soon?.cancel();
      unawaited(_sub?.cancel());
      _link = null;
    });
    if (link == null) return;
    _sub = ref.read(busProvider).stream.listen((e) {
      if (wants(e)) reloadSoon();
    });
    _tick = Timer.periodic(const Duration(seconds: 1), (_) => _onTick());
    scheduleMicrotask(reload);
  }

  void _onTick() {
    if (!ref.mounted || !ref.read(foregroundProvider)) return;
    final streaming = ref.read(botsProvider).streaming;
    final every = streaming ? (watching ? watchEvery : null) : pollEvery;
    if (every != null && appNow().millisecondsSinceEpoch - _loadedAt >= every.inMilliseconds) unawaited(reload());
  }

  /// Read again in a moment (several events at once make one read).
  void reloadSoon() {
    _soon?.cancel();
    _soon = Timer(const Duration(milliseconds: 250), () => unawaited(reload()));
  }

  Future<void> reload() async {
    final link = _link;
    if (link == null || !ref.mounted) return;
    if (_busy) {
      _again = true;
      return;
    }
    _busy = true;
    _loadedAt = appNow().millisecondsSinceEpoch;
    try {
      await fetch(link);
    } finally {
      _busy = false;
      if (_again && ref.mounted && identical(link, _link)) {
        _again = false;
        unawaited(reload());
      }
    }
  }
}

/// The chat poll's pace without the event stream (the panel's `CHAT_POLL_MS`).
const chatPoll = Duration(seconds: 3);

String _enc(String s) => Uri.encodeQueryComponent(s);

/// What a list of messages looks like, to skip a re-render when nothing changed.
String _signature(List<Message> items, Map<String, ThreadSummary> threads) {
  final b = StringBuffer();
  for (final m in items) {
    b
      ..write(m.id)
      ..write(m.pending ? '~' : '')
      ..write(m.movedTo.isNotEmpty ? '>${m.movedTo}' : '')
      ..write(':${m.text.length}:${m.delivered.where((d) => d.missing).length}:${m.error.isNotEmpty},');
  }
  for (final e in threads.entries) {
    final t = e.value;
    b.write('|${e.key}:${t.count}:${t.lastAt}:${t.unread}:${t.running}:${t.answering}:${t.tickets.map((r) => '${r.id}${r.stage}${r.asking}').join()}');
  }
  return b.toString();
}

class ChatData {
  const ChatData({this.listed, this.threads = const {}, this.failed = false, this.local = const [], this.sig = ''});

  /// What the Host listed; null until it answers.
  final List<Message>? listed;
  final Map<String, ThreadSummary> threads;
  final bool failed;

  /// Messages sent from here: shown at once, then the Host's copy; a failed one stays to be sent again.
  final List<Message> local;
  final String sig;

  List<Message>? get items => listed == null ? null : mergeLocal(listed!, local);

  ChatData copyWith({List<Message>? listed, Map<String, ThreadSummary>? threads, bool? failed, List<Message>? local, String? sig}) =>
      ChatData(listed: listed ?? this.listed, threads: threads ?? this.threads, failed: failed ?? this.failed, local: local ?? this.local, sig: sig ?? this.sig);
}

class SendResult {
  const SendResult({required this.ok, this.topic = '', this.reason = ''});

  final bool ok;

  /// The thread it went into, '' for the chat.
  final String topic;
  final String reason;
}

/// One bot's chat, as it was said, and what is being sent to it from here.
class ChatNotifier extends Notifier<ChatData> with Reading<ChatData> {
  ChatNotifier(this.botId);

  final String botId;

  @override
  ChatData build() {
    startReading(ref.watch(currentLinkProvider));
    return const ChatData();
  }

  @override
  Duration get pollEvery => chatPoll;

  @override
  bool get watching => (_threadsBusy && !ref.read(botsProvider.notifier).tellsAnswering) || _pending;

  bool get _threadsBusy => state.threads.values.any((t) => t.running || t.answering);
  bool get _pending => (state.listed?.any((m) => m.pending) ?? false) || state.local.any((m) => !m.failed);

  @override
  bool wants(BusEvent e) =>
      (e is MessageEvent && e.bots.contains(botId)) || (e is AnsweringEvent && e.botId == botId) || (e is StateEvent && (_threadsBusy || _pending));

  @override
  Future<void> fetch(Link link) async {
    try {
      final page = MessagesPage.parse(await link.api.get('messages?limit=200&bot=${_enc(botId)}'));
      if (!ref.mounted || !identical(link, this.link)) return;
      if (page == null) {
        state = state.copyWith(failed: true);
        return;
      }
      final sig = _signature(page.items, page.threads);
      // Unchanged: nothing to show anew. A chat with nothing in it yet has the empty signature it started with, and is
      // listed all the same.
      if (sig == state.sig && !state.failed && state.listed != null) return;
      state = state.copyWith(listed: page.items, threads: page.threads, failed: false, local: _withoutListed(page.items), sig: sig);
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      if (ref.mounted) state = state.copyWith(failed: true);
    }
  }

  List<Message> _withoutListed(List<Message> list) {
    final ids = {for (final m in list) m.id};
    return [for (final m in state.local) if (m.failed || !ids.contains(m.id)) m];
  }

  /// The Host listed these (the chat, or a thread of it): its copies take over from what was sent from here.
  void dropListed(List<Message> list) {
    if (!ref.mounted || !state.local.any((m) => !m.failed)) return;
    final next = _withoutListed(list);
    if (next.length != state.local.length) state = state.copyWith(local: next);
  }

  Future<Map<String, Object?>> _start(Link link, String action, Map<String, Object?> body) async {
    final bot = ref.read(botsProvider).state?.bot(botId);
    if (bot != null && !bot.needsRecruitingStartGuard) return link.api.post(action, body);
    final guarded = ref.read(recruitingApiProvider);
    if (guarded == null || bot == null) return {'ok': false};
    return guarded.startAction(action, body);
  }

  /// Sends [text] to the chat, or with [replyTo] into a thread ([root]: the thread's root, when known). It shows at
  /// once as queued, the Host's copy replaces it, and a failure stays with a way to send it again.
  Future<SendResult> send(String text, {String replyTo = '', String root = '', List<ChatImage> images = const [], List<String> files = const [], String again = ''}) async {
    final link = this.link;
    final now = appNow().millisecondsSinceEpoch;
    final id = again.isNotEmpty ? again : 'local-${now.toRadixString(36)}${Random().nextInt(1 << 20).toRadixString(36)}';
    final index = threadIndex(state.items ?? const [], state.threads);
    final target = replyTo.isNotEmpty ? index.byId[replyTo] : null;
    final topic = replyTo.isEmpty ? '' : (root.isNotEmpty ? root : (target == null ? replyTo : (threadOf(target).isNotEmpty ? threadOf(target) : target.id)));
    final row = Message(
      id: id,
      local: true,
      pending: true,
      from: 'user',
      to: botId,
      chat: botId,
      kind: 'user',
      text: text,
      at: now,
      topic: topic,
      replyTo: replyTo.isNotEmpty && replyTo != topic ? replyTo : '',
      quote: target == null ? null : Quote(id: target.id, from: target.from, text: target.text, who: target.who),
      images: images,
      files: [for (final f in files) FileRef(name: f)],
    );
    state = state.copyWith(local: [...state.local.where((m) => m.id != id), row]);
    if (link == null) return _sendFailed(id, topic, '');
    try {
      final r = await _start(link, 'send', {
        'to': botId,
        'text': text,
        if (replyTo.isNotEmpty) 'replyTo': replyTo,
        if (images.isNotEmpty) 'images': [for (final i in images) i.id],
        if (files.isNotEmpty) 'files': files,
      });
      if (!ref.mounted) return const SendResult(ok: false);
      if (r['ok'] == true) {
        final raw = r['message'];
        final msg = Message.parse(raw);
        state = state.copyWith(local: [
          for (final m in state.local)
            if (m.id != id)
              m
            else if (msg != null)
              msg.copyWith(pending: raw is Map && raw['pending'] == false ? false : true, chat: msg.chat.isEmpty ? botId : msg.chat),
        ]);
        unawaited(reload());
        unawaited(ref.read(botsProvider.notifier).refreshState());
        return SendResult(ok: true, topic: msg != null && msg.topic.isNotEmpty ? msg.topic : topic);
      }
      return _sendFailed(id, topic, r['reason'] is String ? r['reason'] as String : '');
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      return _sendFailed(id, topic, '');
    }
  }

  SendResult _sendFailed(String id, String topic, String reason) {
    if (ref.mounted) state = state.copyWith(local: [for (final m in state.local) m.id == id ? m.copyWith(pending: false, failed: true) : m]);
    return SendResult(ok: false, topic: topic, reason: reason);
  }

  /// Sends a message that failed again, as it was.
  Future<SendResult> retry(Message m) {
    final root = threadOf(m);
    return send(m.text, replyTo: root.isEmpty ? '' : (m.replyTo.isNotEmpty ? m.replyTo : root), root: root, again: m.id, images: m.images, files: [for (final f in m.files) f.name]);
  }

  /// `topic/new`: the bot starts a fresh conversation. Null when it did, else why not.
  Future<String?> newTopic() async {
    final link = this.link;
    if (link == null) return '';
    try {
      final r = await _start(link, 'topic/new', {'id': botId});
      if (r['ok'] == true) {
        unawaited(reload());
        unawaited(ref.read(botsProvider.notifier).refreshState());
        return null;
      }
      return r['reason'] is String ? r['reason'] as String : '';
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      return '';
    }
  }
}

final chatProvider = NotifierProvider.autoDispose.family<ChatNotifier, ChatData, String>(ChatNotifier.new);

class ThreadData {
  const ThreadData({this.listed, this.summary, this.failed = false});

  /// The root and its replies as the Host lists them; null until it answers.
  final List<Message>? listed;
  final ThreadSummary? summary;
  final bool failed;
}

/// One thread of a bot's chat: its root and replies (`messages?topic=`), and telling the Host they have been read.
class ThreadNotifier extends Notifier<ThreadData> with Reading<ThreadData> {
  ThreadNotifier(this.key);

  final (String, String) key;
  String get botId => key.$1;
  String get rootId => key.$2;
  String _seenKey = '';

  @override
  ThreadData build() {
    startReading(ref.watch(currentLinkProvider));
    return const ThreadData();
  }

  @override
  Duration get pollEvery => chatPoll;

  @override
  bool get watching => (_answering && !ref.read(botsProvider.notifier).tellsAnswering) || _pending;

  bool get _answering => (state.summary?.running ?? false) || (state.summary?.answering ?? false);
  bool get _pending => state.listed?.any((m) => m.pending) ?? false;

  @override
  bool wants(BusEvent e) =>
      (e is MessageEvent && e.inThread(rootId)) || (e is AnsweringEvent && e.botId == botId && e.root == rootId) || (e is StateEvent && (_answering || _pending));

  @override
  Future<void> fetch(Link link) async {
    try {
      final page = MessagesPage.parse(await link.api.get('messages?limit=500&bot=${_enc(botId)}&topic=${_enc(rootId)}'));
      if (!ref.mounted || !identical(link, this.link)) return;
      if (page == null) {
        state = ThreadData(listed: state.listed, summary: state.summary, failed: true);
        return;
      }
      state = ThreadData(listed: page.items, summary: page.threads[rootId]);
      ref.read(chatProvider(botId).notifier).dropListed(page.items);
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      if (ref.mounted) state = ThreadData(listed: state.listed, summary: state.summary, failed: true);
    }
  }

  /// Open, on screen and loaded: its new replies are read (once per state of the thread).
  Future<void> markSeen() async {
    final s = state.summary;
    final link = this.link;
    if (link == null || s == null || s.unread <= 0) return;
    final key = '${s.lastAt}:${s.unread}';
    if (key == _seenKey) return;
    _seenKey = key;
    try {
      await link.api.post('threads/seen', {'bot': botId, 'root': rootId});
      if (!ref.mounted) return;
      unawaited(reload());
      unawaited(ref.read(chatProvider(botId).notifier).reload());
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
    }
  }
}

final threadProvider = NotifierProvider.autoDispose.family<ThreadNotifier, ThreadData, (String, String)>(ThreadNotifier.new);

class TicketData {
  const TicketData({this.view, this.failed = false, this.loaded = false});

  final TicketView? view;
  final bool failed;
  final bool loaded;
}

/// One task (`tickets/<id>`): read again when the state changes, and what the person can do to it.
class TicketNotifier extends Notifier<TicketData> with Reading<TicketData> {
  TicketNotifier(this.id);

  final String id;

  @override
  TicketData build() {
    startReading(ref.watch(currentLinkProvider));
    return const TicketData();
  }

  @override
  Duration get pollEvery => const Duration(seconds: 5);

  @override
  bool wants(BusEvent e) => e is StateEvent;

  @override
  Future<void> fetch(Link link) async {
    try {
      final v = TicketView.parse(await link.api.get('tickets/${Uri.encodeComponent(id)}'));
      if (!ref.mounted || !identical(link, this.link)) return;
      state = TicketData(view: v ?? state.view, failed: v == null, loaded: true);
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      if (ref.mounted) state = TicketData(view: state.view, failed: true, loaded: true);
    }
  }

  /// `tickets/<id>/<action>` (`retry`, `stop`, `close`). Null when done, else why not.
  Future<String?> act(String action) => _post(action, const {});

  /// The person's message into the task's conversation.
  Future<String?> message(String text, {List<ChatImage> images = const [], List<String> files = const []}) =>
      _post('message', {'text': text, if (images.isNotEmpty) 'images': [for (final i in images) i.id], if (files.isNotEmpty) 'files': files});

  Future<String?> _post(String action, Map<String, Object?> body) async {
    final link = this.link;
    if (link == null) return '';
    try {
      final r = await link.api.post('tickets/${Uri.encodeComponent(id)}/$action', body);
      if (!ref.mounted) return null;
      if (r['ok'] == false) return r['reason'] is String ? r['reason'] as String : '';
      final v = TicketView.parse(r);
      if (v != null) state = TicketData(view: v, loaded: true);
      unawaited(reload());
      unawaited(ref.read(botsProvider.notifier).refreshState());
      return null;
    } on ApiException catch (e) {
      reportCallFailure(ref, link, e);
      return '';
    }
  }
}

final ticketProvider = NotifierProvider.autoDispose.family<TicketNotifier, TicketData, String>(TicketNotifier.new);

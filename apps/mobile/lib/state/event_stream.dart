import 'dart:async';
import 'dart:math';

import '../core/api.dart';
import '../core/sse.dart';

/// How the phone hears of changes: the event stream, or polling while there is none.
enum LiveMode {
  /// Opening the stream; nothing heard yet.
  connecting,

  /// The stream said hello: no polling.
  streaming,

  /// No stream (it failed twice in a row, or Bots predates it): poll as the panel does.
  polling,
}

/// The wait before opening the stream again after [failures] failures in a row: 1 s, 2 s, 4 s, … at most a minute.
Duration streamBackoff(int failures) => Duration(milliseconds: min(60000, 1000 * pow(2, max(0, failures - 1)).toInt()));

/// Keeps one `GET events` stream open on a link. A stream that ends or fails is opened again after [backoff]; after
/// [maxFailures] failures in a row the phone polls meanwhile ([LiveMode.polling]) until a stream says hello again.
/// A stream counts as healthy, and the failures as forgiven, once it has stayed open [healthyAfter]. A 404 (a Bots
/// without the route) polls for good; a 401 or 403 is the link's failure ([onFatal]).
class EventStream {
  EventStream({
    required this.open,
    required this.onEvent,
    required this.onMode,
    required this.onFatal,
    this.backoff = streamBackoff,
    this.healthyAfter = const Duration(seconds: 30),
    this.maxFailures = 2,
  });

  /// Opens the stream; completing the future it is given ends it.
  final Future<StreamedAnswer> Function(Future<void> abort) open;
  final void Function(SseEvent e) onEvent;
  final void Function(LiveMode mode) onMode;
  final void Function(ApiException e) onFatal;
  final Duration Function(int failures) backoff;
  final Duration healthyAfter;
  final int maxFailures;

  LiveMode _mode = LiveMode.connecting;
  int _failures = 0;
  bool _stopped = false;
  bool _gaveUp = false;
  Completer<void>? _abort;
  StreamSubscription<SseEvent>? _sub;
  Timer? _retry;
  Timer? _healthy;

  LiveMode get mode => _mode;
  int get failures => _failures;

  void start() {
    if (_stopped) return;
    unawaited(_connect());
  }

  void stop() {
    _stopped = true;
    _end();
    _retry?.cancel();
  }

  void _end() {
    _healthy?.cancel();
    final abort = _abort;
    _abort = null;
    if (abort != null && !abort.isCompleted) abort.complete();
    unawaited(_sub?.cancel());
    _sub = null;
  }

  void _setMode(LiveMode m) {
    if (_mode == m) return;
    _mode = m;
    onMode(m);
  }

  Future<void> _connect() async {
    if (_stopped) return;
    final abort = _abort = Completer<void>();
    StreamedAnswer answer;
    try {
      answer = await open(abort.future);
    } on ApiException catch (e) {
      if (_stopped || !identical(abort, _abort)) return;
      if (e.failure == ApiFailure.unauthorized || e.failure == ApiFailure.forbidden) {
        stop();
        onFatal(e);
        return;
      }
      return _failed();
    } catch (_) {
      if (_stopped || !identical(abort, _abort)) return;
      return _failed();
    }
    if (_stopped || !identical(abort, _abort)) {
      if (!abort.isCompleted) abort.complete();
      return;
    }
    if (answer.status != 200) {
      unawaited(answer.body.drain<void>().then((_) {}, onError: (Object _) {}));
      if (answer.status == 404) {
        // A Bots before 0.24: no stream to wait for.
        _gaveUp = true;
        _end();
        _setMode(LiveMode.polling);
        return;
      }
      return _failed();
    }
    var ended = false;
    void onEnd() {
      if (ended) return;
      ended = true;
      if (_stopped || !identical(abort, _abort)) return;
      _failed();
    }

    _sub = answer.body.transform(const SseDecoder()).listen(
      (e) {
        if (_stopped || !identical(abort, _abort)) return;
        if (e.event == 'hello') {
          _setMode(LiveMode.streaming);
          _healthy?.cancel();
          _healthy = Timer(healthyAfter, () => _failures = 0);
        }
        onEvent(e);
      },
      onError: (Object _) => onEnd(),
      onDone: onEnd,
      cancelOnError: true,
    );
  }

  void _failed() {
    if (_stopped || _gaveUp) return;
    _end();
    _failures++;
    if (_failures >= maxFailures) _setMode(LiveMode.polling);
    _retry?.cancel();
    _retry = Timer(backoff(_failures), () => unawaited(_connect()));
  }
}

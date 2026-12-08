import 'dart:async';
import 'dart:convert';

/// One server-sent event: its type (`message` when the stream names none) and its data lines joined.
class SseEvent {
  const SseEvent(this.event, this.data, {this.id = ''});

  final String event;
  final String data;
  final String id;

  /// The data as JSON, or null when it is not.
  Object? get json {
    try {
      return jsonDecode(data);
    } on FormatException {
      return null;
    }
  }

  @override
  String toString() => 'SseEvent($event, $data)';
}

/// Bytes of a `text/event-stream` body into events, as the HTML spec reads them: UTF-8 across chunk boundaries, lines
/// ended by CRLF, LF or CR, `event:`, `data:` (several joined by a line break) and `id:` fields with one leading space
/// dropped, comments (`: ping`) and unknown fields left out, an event dispatched at a blank line (none without data),
/// and an event cut off by the end of the stream dropped.
class SseDecoder extends StreamTransformerBase<List<int>, SseEvent> {
  const SseDecoder();

  @override
  Stream<SseEvent> bind(Stream<List<int>> stream) =>
      Stream<SseEvent>.eventTransformed(stream.transform(utf8.decoder), (EventSink<SseEvent> sink) => _SseSink(sink));
}

class _SseSink implements EventSink<String> {
  _SseSink(this._out);

  final EventSink<SseEvent> _out;
  final StringBuffer _line = StringBuffer();
  bool _afterCr = false;
  String _event = '';
  final List<String> _data = [];
  String _id = '';
  bool _hasData = false;

  @override
  void add(String chunk) {
    for (var i = 0; i < chunk.length; i++) {
      final c = chunk.codeUnitAt(i);
      if (_afterCr) {
        _afterCr = false;
        // The LF of a CRLF ends nothing more.
        if (c == 0x0A) continue;
      }
      if (c == 0x0D) {
        _afterCr = true;
        _endLine();
      } else if (c == 0x0A) {
        _endLine();
      } else {
        _line.writeCharCode(c);
      }
    }
  }

  void _endLine() {
    final line = _line.toString();
    _line.clear();
    if (line.isEmpty) {
      _dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    final colon = line.indexOf(':');
    final field = colon < 0 ? line : line.substring(0, colon);
    var value = colon < 0 ? '' : line.substring(colon + 1);
    if (value.startsWith(' ')) value = value.substring(1);
    switch (field) {
      case 'event':
        _event = value;
      case 'data':
        _data.add(value);
        _hasData = true;
      case 'id':
        if (!value.contains('\u0000')) _id = value;
    }
  }

  void _dispatch() {
    if (_hasData) _out.add(SseEvent(_event.isEmpty ? 'message' : _event, _data.join('\n'), id: _id));
    _event = '';
    _data.clear();
    _hasData = false;
  }

  @override
  void addError(Object error, [StackTrace? stackTrace]) => _out.addError(error, stackTrace);

  @override
  void close() => _out.close();
}

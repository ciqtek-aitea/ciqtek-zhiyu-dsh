import 'dart:async';
import 'dart:io';

import 'package:dartssh2/dartssh2.dart';

/// Opens one forwarded connection to the computer's phone port (an SSH `direct-tcpip` channel).
typedef Dial = Future<SSHSocket> Function();

/// A port on this phone's 127.0.0.1: every connection to it is carried to the computer through its own forwarded
/// channel, so the rest of the app uses a plain HTTP client (and `Image.network`) against `http://127.0.0.1:<port>`.
class LocalForwarder {
  LocalForwarder._(this._server, this._dial);

  static Future<LocalForwarder> start(Dial dial) async {
    final server = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
    final f = LocalForwarder._(server, dial);
    server.listen(f._accept, onError: (Object _) {});
    return f;
  }

  final ServerSocket _server;
  final Dial _dial;
  final Set<Socket> _sockets = {};
  final Set<SSHSocket> _channels = {};
  bool _closed = false;

  /// Why the latest forwarded channel could not be opened (an [SSHChannelOpenError], say), for the error shown.
  Object? lastError;

  int get port => _server.port;

  Future<void> _accept(Socket socket) async {
    if (_closed) {
      socket.destroy();
      return;
    }
    _sockets.add(socket);
    unawaited(socket.done.then((_) {}, onError: (Object _) {}).whenComplete(() => _sockets.remove(socket)));
    SSHSocket channel;
    try {
      channel = await _dial();
    } catch (e) {
      lastError = e;
      socket.destroy();
      return;
    }
    if (_closed) {
      channel.destroy();
      socket.destroy();
      return;
    }
    lastError = null;
    _channels.add(channel);
    unawaited(channel.done.then((_) {}, onError: (Object _) {}).whenComplete(() => _channels.remove(channel)));
    // Both ways with flow control (`addStream`, not `add`): a side that is not draining pauses the one feeding it.
    // Computer → phone: the socket pauses the channel while its writes wait, and a paused channel grants the
    // computer no more SSH window, so a large file waits on the computer instead of piling up here.
    unawaited(socket.addStream(channel.stream).then(
      (_) => socket.close().then((_) {}, onError: (Object _) {}),
      onError: (Object _) {
        socket.destroy();
        channel.destroy();
      },
    ));
    // Phone → computer: the channel reads on only as the SSH window allows, which pauses the socket meanwhile, so an
    // upload goes at the pace the computer takes it.
    unawaited(channel.sink.addStream(socket).then(
      (_) => channel.sink.close().then((_) {}, onError: (Object _) {}),
      onError: (Object _) {
        channel.destroy();
        socket.destroy();
      },
    ));
  }

  Future<void> close() async {
    _closed = true;
    await _server.close();
    for (final s in [..._sockets]) {
      s.destroy();
    }
    for (final c in [..._channels]) {
      c.destroy();
    }
  }
}

import 'dart:async';

import '../core/api.dart';
import '../core/discovery.dart';
import '../core/models.dart';
import '../core/pair_link.dart';
import 'link.dart';

/// Straight to the computer's Tailscale address, with this phone's device token from pairing.
class TailscaleLink implements Link {
  TailscaleLink._(this.api, this.hello);

  @override
  final BotsApi api;
  @override
  final Hello hello;
  final _closed = Completer<void>();

  /// Plain HTTP has no session to drop: failed polls tell instead.
  @override
  Future<void> get done => _closed.future;

  @override
  bool get isClosed => _closed.isCompleted;

  @override
  Future<void> close() async {
    if (_closed.isCompleted) return;
    api.close();
    _closed.complete();
  }

  static Uri baseUrl(String host, int port, {String explicitBaseUrl = ''}) {
    if (explicitBaseUrl.trim().isNotEmpty) {
      return Uri.parse(explicitBaseUrl.trim().replaceAll(RegExp(r'/+$'), ''));
    }
    return port == 443 ? Uri.parse('https://$host') : Uri.parse('http://${hostPort(host, port)}');
  }

  static Future<TailscaleLink> connect({required String host, required int port, required String token, String explicitBaseUrl = '', BotsApi? api}) async {
    final a = api ?? HttpBotsApi(baseUrl: baseUrl(host, port, explicitBaseUrl: explicitBaseUrl), token: token);
    try {
      final hello = await a.hello();
      if (hello.apiVersion < kMinApiVersion) {
        throw ConnectError(ConnectStep.botsTooOld, {'have': '${hello.apiVersion}', 'need': '$kMinApiVersion'});
      }
      return TailscaleLink._(a, hello);
    } catch (e) {
      a.close();
      if (e is ApiException && e.failure == ApiFailure.unreachable) {
        throw ConnectError(ConnectStep.tailscaleUnreachable, {'host': host, 'port': '$port'}, e);
      }
      throw linkFailure(e, paired: true);
    }
  }
}

import '../core/api.dart';
import '../core/models.dart';

/// The step a connection failed at; each has its own message.
enum ConnectStep {
  sshUnreachable,
  sshAuth,
  hostKeyChanged,
  noDiscovery,
  phoneOff,
  portRefused,
  forwardProhibited,
  unauthorizedSsh,
  unauthorizedDevice,
  forbidden,
  botsTooOld,
  tailscaleUnreachable,
  dropped,
  other,
}

class ConnectError implements Exception {
  const ConnectError(this.step, [this.args = const {}, this.cause]);

  final ConnectStep step;

  /// Values the message names: `host`, `port`, `old`, `now`, `path`, `have`, `need`, `detail`.
  final Map<String, String> args;
  final Object? cause;

  @override
  String toString() => 'ConnectError(${step.name}, $args${cause == null ? '' : ', $cause'})';
}

/// A live connection to one computer's Bots.
abstract class Link {
  BotsApi get api;
  Hello get hello;

  /// Completes when the connection drops (an SSH session ends); a Tailscale link never drops by itself.
  Future<void> get done;
  bool get isClosed;
  Future<void> close();
}

/// What a failed call on an open link means, as a [ConnectError].
ConnectError linkFailure(Object error, {required bool paired}) {
  if (error is ConnectError) return error;
  if (error is ApiException) {
    switch (error.failure) {
      case ApiFailure.unauthorized:
        return ConnectError(paired ? ConnectStep.unauthorizedDevice : ConnectStep.unauthorizedSsh);
      case ApiFailure.forbidden:
        return const ConnectError(ConnectStep.forbidden);
      case ApiFailure.unreachable:
        return ConnectError(ConnectStep.dropped, const {}, error);
      case ApiFailure.badResponse:
        return ConnectError(ConnectStep.other, {'detail': error.detail}, error);
    }
  }
  return ConnectError(ConnectStep.other, {'detail': '$error'}, error);
}

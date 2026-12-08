import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:dartssh2/dartssh2.dart';

import '../core/api.dart';
import '../core/discovery.dart';
import '../core/models.dart';
import '../core/pair_link.dart';
import 'link.dart';
import 'local_forward.dart';

/// How to reach and sign in to a computer over SSH.
class SshTarget {
  const SshTarget({
    required this.host,
    required this.port,
    required this.user,
    this.dataFolder = kDefaultDataFolder,
    this.privateKeyPem,
    this.passphrase,
    this.password,
    this.knownFingerprint = '',
  });

  final String host;
  final int port;
  final String user;
  final String dataFolder;
  final String? privateKeyPem;
  final String? passphrase;
  final String? password;

  /// The host key fingerprint remembered from the first connection; empty to trust the first one seen.
  final String knownFingerprint;
}

/// What a command run over SSH gave: its exit code (null when the server did not say), stdout and stderr.
typedef ExecResult = ({int? code, String out, String err});

/// Finds the discovery file: first by running `cat <path>` (a restricted key's forced command prints it whatever
/// is asked, and has no SFTP), then over SFTP (Windows has no `cat`). When `cat` itself says the file is not there,
/// SFTP is not tried: it would find nothing either, and a restricted key would only wait for it to time out.
Future<Discovery> discover({
  required String dataFolder,
  required Future<ExecResult> Function(String command) exec,
  required Future<String?> Function(String path) sftpRead,
}) async {
  final path = discoveryPath(dataFolder);
  Discovery? found(Discovery? d) {
    if (d != null && d.off) throw ConnectError(ConnectStep.phoneOff, {'path': path});
    return d;
  }

  try {
    final r = await exec('cat $path');
    if ((r.code ?? 0) == 0) {
      final d = found(Discovery.parse(r.out));
      if (d != null) return d;
    } else if (RegExp('no such file', caseSensitive: false).hasMatch(r.err)) {
      throw ConnectError(ConnectStep.noDiscovery, {'path': path});
    }
  } on ConnectError {
    rethrow;
  } catch (_) {
    // Try SFTP.
  }
  try {
    final text = await sftpRead(path.startsWith('~/') ? path.substring(2) : path);
    final d = text == null ? null : found(Discovery.parse(text));
    if (d != null) return d;
  } on ConnectError {
    rethrow;
  } catch (_) {
    // Not there either.
  }
  throw ConnectError(ConnectStep.noDiscovery, {'path': path});
}

/// What a failed forwarded channel means: the key may not forward there, or nothing listens.
ConnectError forwardFailure(Object? dialError, int port) {
  if (dialError is SSHChannelOpenError && dialError.code == 1) {
    return ConnectError(ConnectStep.forwardProhibited, {'port': '$port'}, dialError);
  }
  return ConnectError(ConnectStep.portRefused, {'port': '$port'}, dialError);
}

class SshLink implements Link {
  SshLink._(this._client, this._forwarder, this.api, this.hello, this.discovery, this.fingerprint);

  final SSHClient _client;
  final LocalForwarder _forwarder;
  @override
  final BotsApi api;
  @override
  final Hello hello;
  final Discovery discovery;

  /// The host key fingerprint of this connection (`SHA256:…`).
  final String fingerprint;
  bool _closed = false;

  @override
  Future<void> get done => _client.done.then((_) {}, onError: (Object _) {});

  @override
  bool get isClosed => _closed || _client.isClosed;

  @override
  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _forwarder.close();
    api.close();
    _client.close();
  }

  static Future<SshLink> connect(SshTarget t) async {
    SSHSocket socket;
    try {
      socket = await SSHSocket.connect(t.host, t.port, timeout: const Duration(seconds: 12));
    } catch (e) {
      throw ConnectError(ConnectStep.sshUnreachable, {'host': t.host, 'port': '${t.port}'}, e);
    }
    var seen = '';
    var mismatch = false;
    List<SSHKeyPair>? identities;
    if (t.privateKeyPem != null && t.privateKeyPem!.trim().isNotEmpty) {
      try {
        identities = SSHKeyPair.fromPem(t.privateKeyPem!.trim(), t.passphrase == null || t.passphrase!.isEmpty ? null : t.passphrase);
      } catch (e) {
        socket.destroy();
        throw ConnectError(ConnectStep.sshAuth, const {}, e);
      }
    }
    final password = t.password != null && t.password!.isNotEmpty ? t.password : null;
    final client = SSHClient(
      socket,
      username: t.user,
      identities: identities,
      onVerifyHostKey: (type, fp) {
        seen = utf8.decode(fp, allowMalformed: true);
        if (t.knownFingerprint.isNotEmpty && t.knownFingerprint != seen) {
          mismatch = true;
          return false;
        }
        return true;
      },
      onPasswordRequest: password == null ? null : () => password,
      // Keyboard-interactive: every hidden prompt gets the password (macOS asks this way when passwords are allowed).
      onUserInfoRequest: password == null ? null : (req) => [for (final p in req.prompts) p.echo ? '' : password],
      keepAliveInterval: const Duration(seconds: 15),
      handshakeTimeout: const Duration(seconds: 15),
      authTimeout: const Duration(seconds: 20),
    );
    try {
      await client.authenticated;
    } catch (e) {
      client.close();
      if (mismatch || e is SSHHostkeyError) {
        throw ConnectError(ConnectStep.hostKeyChanged, {'old': t.knownFingerprint, 'now': seen}, e);
      }
      if (e is SSHAuthError) throw ConnectError(ConnectStep.sshAuth, const {}, e);
      throw ConnectError(ConnectStep.sshUnreachable, {'host': t.host, 'port': '${t.port}'}, e);
    }

    LocalForwarder? forwarder;
    BotsApi? api;
    try {
      final d = await discover(
        dataFolder: t.dataFolder,
        exec: (command) async {
          final r = await client.runWithResult(command).timeout(const Duration(seconds: 15));
          return (code: r.exitCode, out: utf8.decode(r.stdout, allowMalformed: true), err: utf8.decode(r.stderr, allowMalformed: true));
        },
        sftpRead: (path) async {
          // A restricted key answers the SFTP subsystem with its forced command, so give up quickly.
          final sftp = await client.sftp().timeout(const Duration(seconds: 8));
          try {
            final f = await sftp.open(path).timeout(const Duration(seconds: 8));
            try {
              return utf8.decode(await f.readBytes().timeout(const Duration(seconds: 8)), allowMalformed: true);
            } finally {
              await f.close().then((_) {}, onError: (Object _) {});
            }
          } finally {
            await sftp.close().then((_) {}, onError: (Object _) {});
          }
        },
      );
      if (d.apiVersion < kMinApiVersion) {
        throw ConnectError(ConnectStep.botsTooOld, {'have': '${d.apiVersion}', 'need': '$kMinApiVersion'});
      }
      // Exactly 127.0.0.1: a restricted key's permitopen compares the string.
      forwarder = await LocalForwarder.start(() => client.forwardLocal('127.0.0.1', d.port));
      api = HttpBotsApi(baseUrl: Uri.parse('http://${hostPort(InternetAddress.loopbackIPv4.address, forwarder.port)}'), token: d.token);
      Hello hello;
      try {
        hello = await api.hello();
      } on ApiException catch (e) {
        if (e.failure == ApiFailure.unreachable) throw forwardFailure(forwarder.lastError, d.port);
        if (e.failure == ApiFailure.badResponse && forwarder.lastError != null) throw forwardFailure(forwarder.lastError, d.port);
        throw linkFailure(e, paired: false);
      }
      if (hello.apiVersion < kMinApiVersion) {
        throw ConnectError(ConnectStep.botsTooOld, {'have': '${hello.apiVersion}', 'need': '$kMinApiVersion'});
      }
      return SshLink._(client, forwarder, api, hello, d, seen);
    } catch (e) {
      await forwarder?.close();
      api?.close();
      client.close();
      if (e is ConnectError) rethrow;
      throw ConnectError(ConnectStep.other, {'detail': '$e'}, e);
    }
  }
}

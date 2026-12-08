// SshLink against a real OpenSSH server: a throwaway, unprivileged sshd on 127.0.0.1 with its own host key and
// authorized_keys in a temp folder (your own ~/.ssh and the system sshd are not touched). Opt-in:
//
//   DSH_BOTS_SSHD=1 flutter test test/ssh_e2e_test.dart
@TestOn('mac-os || linux')
library;

import 'dart:io';

import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/discovery.dart';
import 'package:dsh_bots/core/ssh_keys.dart';
import 'package:dsh_bots/transport/link.dart';
import 'package:dsh_bots/transport/ssh_link.dart';
import 'package:flutter_test/flutter_test.dart';

import 'fake_harness.dart';

const _sshd = '/usr/sbin/sshd';
final _enabled = Platform.environment['DSH_BOTS_SSHD'] == '1' && File(_sshd).existsSync();

Future<int> _freePort() async {
  final s = await ServerSocket.bind(InternetAddress.loopbackIPv4, 0);
  final p = s.port;
  await s.close();
  return p;
}

void main() {
  late Directory dir;
  late Process sshd;
  late int sshPort;
  late FakeHarness harness;
  late String dataFolder;
  late File authorized;
  final user = Platform.environment['USER'] ?? '';
  final pem = generateEd25519Pem('DSH Bots (e2e)');
  final pub = publicKeyLine(readKeyPairs(pem).single, 'DSH Bots (e2e)');

  setUpAll(() async {
    if (!_enabled) return;
    dir = await Directory.systemTemp.createTemp('dshbots-sshd-');
    dataFolder = '${dir.resolveSymbolicLinksSync()}/dsh';
    await Process.run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', '${dir.path}/host']);
    authorized = File('${dir.path}/authorized_keys');
    await authorized.writeAsString('');
    sshPort = await _freePort();
    final cfg = File('${dir.path}/sshd_config')
      ..writeAsStringSync([
        'Port $sshPort',
        'ListenAddress 127.0.0.1',
        'HostKey ${dir.path}/host',
        'AuthorizedKeysFile ${authorized.path}',
        'PidFile ${dir.path}/sshd.pid',
        'UsePAM no',
        'StrictModes no',
        'PasswordAuthentication no',
        'KbdInteractiveAuthentication no',
        'PubkeyAuthentication yes',
        'AllowTcpForwarding yes',
        'Subsystem sftp /usr/libexec/sftp-server',
      ].join('\n'));
    sshd = await Process.start(_sshd, ['-D', '-e', '-f', cfg.path]);
    for (var i = 0; i < 50; i++) {
      try {
        (await Socket.connect(InternetAddress.loopbackIPv4, sshPort)).destroy();
        break;
      } on SocketException {
        await Future<void>.delayed(const Duration(milliseconds: 100));
      }
    }
  });

  tearDownAll(() async {
    if (!_enabled) return;
    sshd.kill();
    await dir.delete(recursive: true);
  });

  setUp(() async {
    if (!_enabled) return;
    harness = await FakeHarness.start();
    final f = File(discoveryPath(dataFolder));
    await f.parent.create(recursive: true);
    await f.writeAsString('{"v":1,"apiVersion":1,"port":${harness.port},"token":"tok","botsVersion":"0.24.0","pid":1,"startedAt":1}');
  });

  tearDown(() async {
    if (_enabled) await harness.close();
  });

  SshTarget target({String known = ''}) => SshTarget(host: '127.0.0.1', port: sshPort, user: user, dataFolder: dataFolder, privateKeyPem: pem, knownFingerprint: known);

  group('a throwaway sshd', skip: _enabled ? false : 'set DSH_BOTS_SSHD=1 to run against a local sshd', () {
    test('the restricted key: finds the port by its forced command, forwards, reads state', () async {
      await authorized.writeAsString('${restrictedAuthorizedKeysLine(publicKey: pub, phonePort: harness.port, dataFolder: dataFolder)}\n');
      final link = await SshLink.connect(target());
      expect(link.fingerprint, startsWith('SHA256:'));
      expect(link.hello.hostName, 'mac-mini');
      expect(link.discovery.port, harness.port);
      final s = await link.api.state();
      expect(s.bots, hasLength(3));
      expect(harness.seenHeaders.every((h) => h['authorization'] == 'Bearer tok' && !h.containsKey('origin')), isTrue);
      await link.close();
      expect(link.isClosed, isTrue);
    });

    test('a key that may forward elsewhere only: forwardProhibited', () async {
      await authorized.writeAsString('${restrictedAuthorizedKeysLine(publicKey: pub, phonePort: harness.port + 1, dataFolder: dataFolder)}\n');
      await expectLater(SshLink.connect(target()), throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.forwardProhibited)));
    });

    test('a changed host key is stopped', () async {
      await authorized.writeAsString('${restrictedAuthorizedKeysLine(publicKey: pub, phonePort: harness.port, dataFolder: dataFolder)}\n');
      await expectLater(
        SshLink.connect(target(known: 'SHA256:somethingElse')),
        throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.hostKeyChanged).having((e) => e.args['now'], 'now', startsWith('SHA256:'))),
      );
    });

    test('a key not on the computer: sshAuth', () async {
      await authorized.writeAsString('');
      await expectLater(SshLink.connect(target()), throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.sshAuth)));
    });

    test('an unrestricted key works too; no file means noDiscovery; a closed port means portRefused', () async {
      await authorized.writeAsString('$pub\n');
      final link = await SshLink.connect(target());
      expect((await link.api.state()).bots, hasLength(3));
      await link.close();

      await harness.close();
      await expectLater(SshLink.connect(target()), throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.portRefused)));
      harness = await FakeHarness.start();

      await File(discoveryPath(dataFolder)).delete();
      await expectLater(SshLink.connect(target()), throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.noDiscovery)));
    });
  });
}

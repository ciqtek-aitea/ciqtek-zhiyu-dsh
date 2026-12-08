import 'package:dartssh2/dartssh2.dart';
import 'package:dsh_bots/core/discovery.dart';
import 'package:dsh_bots/core/pair_link.dart';
import 'package:dsh_bots/core/ssh_keys.dart';
import 'package:dsh_bots/transport/link.dart';
import 'package:dsh_bots/transport/ssh_link.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('PairLink', () {
    test('reads a link from the panel', () {
      final l = PairLink.parse('dshbots://pair?h=100.101.102.103&p=7878&c=AbC-123&n=Mac%20mini%20%E5%AE%B6')!;
      expect(l.host, '100.101.102.103');
      expect(l.port, 7878);
      expect(l.code, 'AbC-123');
      expect(l.name, 'Mac mini 家');
    });

    test('takes IPv6, with or without brackets', () {
      expect(PairLink.parse('dshbots://pair?h=fd7a:115c:a1e0::1&p=7878&c=x')!.host, 'fd7a:115c:a1e0::1');
      expect(PairLink.parse('dshbots://pair?h=%5Bfd7a:115c:a1e0::1%5D&p=7878&c=x')!.host, 'fd7a:115c:a1e0::1');
      expect(hostPort('fd7a:115c:a1e0::1', 7878), '[fd7a:115c:a1e0::1]:7878');
    });

    test('names the computer by its address when the link has no name', () {
      expect(PairLink.parse(' dshbots://pair?h=100.1.2.3&p=7878&c=x ')!.name, '100.1.2.3');
    });

    test('refuses what is not a pairing link', () {
      for (final bad in [
        '',
        'https://pair?h=100.1.2.3&p=7878&c=x',
        'dshbots://other?h=100.1.2.3&p=7878&c=x',
        'dshbots://pair?h=mac.local&p=7878&c=x', // only an IP literal
        'dshbots://pair?h=300.1.2.3&p=7878&c=x',
        'dshbots://pair?h=100.1.2.3&p=0&c=x',
        'dshbots://pair?h=100.1.2.3&p=70000&c=x',
        'dshbots://pair?h=100.1.2.3&c=x',
        'dshbots://pair?h=100.1.2.3&p=7878',
        'dshbots://pair?h=100.1.2.3&p=7878&c=',
      ]) {
        expect(PairLink.parse(bad), isNull, reason: bad);
      }
    });
  });

  group('Discovery', () {
    test('reads mobile.json', () {
      final d = Discovery.parse('{"v":1,"apiVersion":1,"port":7878,"token":"tok_-1","botsVersion":"0.24.0","pid":123,"startedAt":1}\n')!;
      expect(d.port, 7878);
      expect(d.token, 'tok_-1');
      expect(d.apiVersion, 1);
      expect(d.botsVersion, '0.24.0');
    });

    test('refuses a file that is not one', () {
      for (final bad in ['', 'cat: x: No such file or directory', '[]', '{"v":1,"port":7878}', '{"v":1,"token":"t"}', '{"port":7878,"token":"t"}', '{"v":1,"port":"7878","token":"t"}']) {
        expect(Discovery.parse(bad), isNull, reason: bad);
      }
    });

    test('path and data folder', () {
      expect(discoveryPath('.dsh'), '.dsh/cache/bots/mobile.json');
      expect(discoveryPath(''), '.dsh/cache/bots/mobile.json');
      expect(discoveryPath('/srv/dsh/'), '/srv/dsh/cache/bots/mobile.json');
      expect(isSafeDataFolder('~/work/.dsh-test_2'), isTrue);
      expect(isSafeDataFolder('my folder'), isFalse);
      expect(isSafeDataFolder(r'.dsh;rm -rf ~'), isFalse);
      expect(isSafeDataFolder("it's"), isFalse);
    });

    const json = '{"v":1,"apiVersion":1,"port":7900,"token":"t"}';

    test('asks with cat first (a restricted key prints the file whatever is sent)', () async {
      final commands = <String>[];
      var sftp = 0;
      final d = await discover(
        dataFolder: '.dsh',
        exec: (c) async {
          commands.add(c);
          return (code: 0, out: json, err: '');
        },
        sftpRead: (_) async {
          sftp++;
          return null;
        },
      );
      expect(d.port, 7900);
      expect(commands, ['cat .dsh/cache/bots/mobile.json']);
      expect(sftp, 0);
    });

    test('falls back to SFTP when cat fails or prints something else', () async {
      final paths = <String>[];
      final d = await discover(
        dataFolder: '~/alt',
        exec: (_) async => (code: 1, out: '', err: "'cat' is not recognized as an internal or external command"), // Windows
        sftpRead: (p) async {
          paths.add(p);
          return json;
        },
      );
      expect(d.token, 't');
      expect(paths, ['alt/cache/bots/mobile.json'], reason: 'SFTP paths are relative to the home folder');
      final d2 = await discover(dataFolder: '.dsh', exec: (_) async => (code: 0, out: 'hello from a login banner', err: ''), sftpRead: (_) async => json);
      expect(d2.port, 7900);
      final d3 = await discover(dataFolder: '.dsh', exec: (_) async => throw StateError('exec refused'), sftpRead: (_) async => json);
      expect(d3.port, 7900);
    });

    test('says where it looked when neither finds it', () async {
      await expectLater(
        discover(dataFolder: '.dsh', exec: (_) async => (code: 1, out: '', err: ''), sftpRead: (_) async => throw StateError('no such file')),
        throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.noDiscovery).having((e) => e.args['path'], 'path', '.dsh/cache/bots/mobile.json')),
      );
    });

    test('cat saying the file is not there settles it: no SFTP (a restricted key would only time out)', () async {
      var sftp = 0;
      await expectLater(
        discover(
          dataFolder: '.dsh',
          exec: (_) async => (code: 1, out: '', err: 'cat: .dsh/cache/bots/mobile.json: No such file or directory\n'),
          sftpRead: (_) async {
            sftp++;
            return json;
          },
        ),
        throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.noDiscovery)),
      );
      expect(sftp, 0);
    });

    test('phone access switched off in the panel is its own answer', () async {
      const off = '{"v":1,"off":true,"apiVersion":1,"botsVersion":"0.24.0","pid":12}';
      expect(Discovery.parse(off)!.off, isTrue);
      await expectLater(
        discover(dataFolder: '.dsh', exec: (_) async => (code: 0, out: off, err: ''), sftpRead: (_) async => json),
        throwsA(isA<ConnectError>().having((e) => e.step, 'step', ConnectStep.phoneOff)),
      );
    });
  });

  group('keys', () {
    test('a key made here reads back, and its line is restricted to the phone port', () {
      final pem = generateEd25519Pem('DSH Bots (test)');
      expect(pem, startsWith('-----BEGIN OPENSSH PRIVATE KEY-----'));
      final pair = readKeyPairs(pem).single;
      expect(pair.type, 'ssh-ed25519');
      final pub = publicKeyLine(pair, 'DSH Bots (iPhone)');
      expect(pub, matches(RegExp(r'^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/=]+ DSH Bots \(iPhone\)$')));
      final line = restrictedAuthorizedKeysLine(publicKey: pub, phonePort: 7878, dataFolder: '.dsh');
      expect(line, 'restrict,port-forwarding,permitopen="127.0.0.1:7878",command="cat .dsh/cache/bots/mobile.json" $pub');
      expect(restrictedAuthorizedKeysLine(publicKey: pub, phonePort: 7900, dataFolder: '~/x'), startsWith('restrict,port-forwarding,permitopen="127.0.0.1:7900",command="cat ~/x/cache/bots/mobile.json" ssh-ed25519 '));
    });

    test('each key is new', () {
      expect(generateEd25519Pem('a'), isNot(generateEd25519Pem('a')));
    });

    test('the Terminal command appends the line, quoted', () {
      final cmd = appendToAuthorizedKeysCommand('restrict,command="cat x" ssh-ed25519 AAAA it\'s me');
      expect(cmd, contains(r"echo 'restrict,command=" '"cat x" ssh-ed25519 AAAA it' r"'\''s me' >> ~/.ssh/authorized_keys"));
      expect(cmd, startsWith('mkdir -p ~/.ssh'));
    });

    test('a key the app cannot read is refused', () {
      expect(() => readKeyPairs('not a key'), throwsA(anything));
    });
  });

  group('forward failures', () {
    test('a key that may not forward there, or nothing listening', () {
      expect(forwardFailure(SSHChannelOpenError(1, 'administratively prohibited: open failed'), 7878).step, ConnectStep.forwardProhibited);
      expect(forwardFailure(SSHChannelOpenError(2, 'connect failed'), 7878).step, ConnectStep.portRefused);
      expect(forwardFailure(null, 7878).args['port'], '7878');
    });
  });
}

import 'package:dsh_bots/core/api.dart';
import 'package:dsh_bots/core/computer.dart';
import 'package:dsh_bots/core/pair_link.dart';
import 'package:dsh_bots/transport/tailscale_link.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('Multi-HR gateway pairing & subpath routing (M01)', () {
    test('parses multi-HR HTTPS gateway URL with subpath', () {
      const gw = 'https://gw.example.com/dshbots-gw/h/hr-alice';
      final link = PairLink.parse('dshbots://pair?u=${Uri.encodeComponent(gw)}&c=abc123&n=AliceMac');
      expect(link, isNotNull);
      expect(link!.host, 'gw.example.com');
      expect(link.port, 443);
      expect(link.baseUrl, gw);
      expect(link.code, 'abc123');
      expect(link.name, 'AliceMac');
      expect(TailscaleLink.baseUrl(link.host, link.port, explicitBaseUrl: link.baseUrl).toString(), gw);
    });

    test('preserves backward compatibility with legacy Tailscale IP pairing links', () {
      final link = PairLink.parse('dshbots://pair?h=100.64.0.10&p=7878&c=xyz789&n=BobMac');
      expect(link, isNotNull);
      expect(link!.host, '100.64.0.10');
      expect(link.port, 7878);
      expect(link.baseUrl, '');
      expect(TailscaleLink.baseUrl(link.host, link.port, explicitBaseUrl: link.baseUrl).toString(), 'http://100.64.0.10:7878');
    });

    test('preserves subpath when resolving /__dsh_bots/ routes and avatars', () {
      final api = HttpBotsApi(baseUrl: Uri.parse('https://gw.example.com/dshbots-gw/h/hr-alice'), token: 't');
      expect(api.resolve('/__dsh_bots/avatars/a.png').toString(), 'https://gw.example.com/dshbots-gw/h/hr-alice/__dsh_bots/avatars/a.png');
      api.close();
    });

    test('persists baseUrl on Computer JSON roundtrip', () {
      const c = Computer(
        id: 'c1',
        name: 'AliceMac',
        kind: ComputerKind.tailscale,
        host: 'gw.example.com',
        port: 443,
        deviceId: 'dev-1',
        baseUrl: 'https://gw.example.com/dshbots-gw/h/hr-alice',
      );
      final restored = Computer.fromJson(c.toJson());
      expect(restored, isNotNull);
      expect(restored!.baseUrl, 'https://gw.example.com/dshbots-gw/h/hr-alice');
    });
  });
}

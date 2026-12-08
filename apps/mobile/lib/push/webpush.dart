// The phone's side of Web Push (RFC 8291): its own P-256 key and 16-byte secret, given to a computer with the
// relay's endpoint; and the decryption of what arrives (aes128gcm, one record). The computer (Bots' lib/push.mjs)
// encrypts each notification for this key, so the relay, Apple and Google see only ciphertext.
import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:pointycastle/export.dart';

final _curve = ECDomainParameters('prime256v1');

String b64u(List<int> bytes) => base64Url.encode(bytes).replaceAll('=', '');

Uint8List unb64u(String s) {
  final t = s.replaceAll('=', '').trim();
  return base64Url.decode(t.padRight((t.length + 3) ~/ 4 * 4, '='));
}

Uint8List _bigBytes(BigInt n, int length) {
  final out = Uint8List(length);
  var v = n;
  for (var i = length - 1; i >= 0; i--) {
    out[i] = (v & BigInt.from(0xff)).toInt();
    v = v >> 8;
  }
  return out;
}

BigInt _bytesBig(List<int> bytes) => bytes.fold(BigInt.zero, (a, b) => (a << 8) | BigInt.from(b));

SecureRandom _random() {
  final r = Random.secure();
  return FortunaRandom()..seed(KeyParameter(Uint8List.fromList(List.generate(32, (_) => r.nextInt(256)))));
}

class PushKeys {
  PushKeys({required this.privateKey, required this.auth}) : publicKey = _publicOf(privateKey);

  /// The private scalar, 32 bytes big-endian.
  final Uint8List privateKey;

  /// The public point, uncompressed (65 bytes).
  final Uint8List publicKey;
  final Uint8List auth;

  static Uint8List _publicOf(Uint8List d) => (_curve.G * _bytesBig(d))!.getEncoded(false);

  static PushKeys generate() {
    final random = _random();
    final gen = ECKeyGenerator()..init(ParametersWithRandom(ECKeyGeneratorParameters(_curve), random));
    final pair = gen.generateKeyPair();
    final d = pair.privateKey.d!;
    return PushKeys(privateKey: _bigBytes(d, 32), auth: random.nextBytes(16));
  }

  /// What the computer is given (`keys` of `mobile/push/subscribe`).
  Map<String, String> get subscription => {'p256dh': b64u(publicKey), 'auth': b64u(auth)};

  Map<String, String> toJson() => {'d': b64u(privateKey), 'auth': b64u(auth)};

  static PushKeys? fromJson(Object? v) {
    if (v is! Map) return null;
    try {
      final d = unb64u(v['d'] as String);
      final auth = unb64u(v['auth'] as String);
      if (d.length != 32 || auth.length != 16) return null;
      return PushKeys(privateKey: d, auth: auth);
    } catch (_) {
      return null;
    }
  }
}

class WebPushException implements Exception {
  const WebPushException(this.message);
  final String message;
  @override
  String toString() => 'WebPushException: $message';
}

Uint8List _hkdf(Uint8List salt, Uint8List ikm, Uint8List info, int length) {
  final h = HKDFKeyDerivator(SHA256Digest())..init(HkdfParameters(ikm, length, salt, info));
  final out = Uint8List(length);
  h.deriveKey(null, 0, out, 0);
  return out;
}

/// Opens an aes128gcm body (RFC 8188, one record) sent to [keys]; returns the plaintext without its delimiter.
Uint8List decryptWebPush(Uint8List body, PushKeys keys) {
  if (body.length < 21 + 65 + 17 || body[20] != 65) throw const WebPushException('not an aes128gcm message');
  final salt = body.sublist(0, 16);
  final serverPublic = body.sublist(21, 86);
  final sealed = body.sublist(86);
  ECPoint? q;
  try {
    q = _curve.curve.decodePoint(serverPublic);
  } catch (_) {
    q = null;
  }
  if (q == null) throw const WebPushException('bad server key');
  final agreement = ECDHBasicAgreement()..init(ECPrivateKey(_bytesBig(keys.privateKey), _curve));
  final shared = _bigBytes(agreement.calculateAgreement(ECPublicKey(q, _curve)), 32);
  final info = Uint8List.fromList([...utf8.encode('WebPush: info'), 0, ...keys.publicKey, ...serverPublic]);
  final ikm = _hkdf(keys.auth, shared, info, 32);
  final cek = _hkdf(salt, ikm, Uint8List.fromList([...utf8.encode('Content-Encoding: aes128gcm'), 0]), 16);
  final nonce = _hkdf(salt, ikm, Uint8List.fromList([...utf8.encode('Content-Encoding: nonce'), 0]), 12);
  final gcm = GCMBlockCipher(AESEngine())..init(false, AEADParameters(KeyParameter(cek), 128, nonce, Uint8List(0)));
  Uint8List plain;
  try {
    plain = gcm.process(sealed);
  } catch (_) {
    throw const WebPushException('could not decrypt');
  }
  var end = plain.length - 1;
  while (end >= 0 && plain[end] == 0) {
    end--;
  }
  if (end < 0 || plain[end] != 2) throw const WebPushException('no padding delimiter');
  return plain.sublist(0, end);
}

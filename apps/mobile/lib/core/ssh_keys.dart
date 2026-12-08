import 'dart:convert';
import 'dart:typed_data';

import 'package:dartssh2/dartssh2.dart';
import 'package:pinenacl/ed25519.dart' as ed25519;

import 'discovery.dart';

/// A new Ed25519 key made on this phone, as an OpenSSH private key PEM. The private key never leaves the phone.
String generateEd25519Pem(String comment) {
  final signing = ed25519.SigningKey.generate();
  final pair = OpenSSHEd25519KeyPair(
    Uint8List.fromList(signing.verifyKey.asTypedList),
    Uint8List.fromList(signing.asTypedList),
    comment,
  );
  return pair.toPem();
}

/// The key pairs in [pem]; throws [SSHKeyDecodeError] (or [UnsupportedError]) when it is not one this app reads.
List<SSHKeyPair> readKeyPairs(String pem, [String? passphrase]) =>
    SSHKeyPair.fromPem(pem.trim(), passphrase == null || passphrase.isEmpty ? null : passphrase);

/// `ssh-ed25519 AAAA… <comment>` for a key pair.
String publicKeyLine(SSHKeyPair pair, String comment) {
  final pub = pair.toPublicKey();
  final c = comment.replaceAll(RegExp(r'[\r\n]'), ' ').trim();
  return '${pair.type} ${base64.encode(pub.encode())}${c.isEmpty ? '' : ' $c'}';
}

/// The authorized_keys line for a key made here: it may only forward to the phone port and only prints the
/// discovery file, whatever command is sent (so SFTP and shells are refused).
String restrictedAuthorizedKeysLine({required String publicKey, required int phonePort, required String dataFolder}) {
  final path = discoveryPath(dataFolder);
  return 'restrict,port-forwarding,permitopen="127.0.0.1:$phonePort",command="cat $path" $publicKey';
}

/// The line as a command to paste into Terminal on the computer.
String appendToAuthorizedKeysCommand(String line) {
  final quoted = line.replaceAll("'", r"'\''");
  return "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '$quoted' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys";
}

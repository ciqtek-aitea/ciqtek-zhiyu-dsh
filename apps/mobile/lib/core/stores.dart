import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'computer.dart';

/// Plain settings: the computers (no secrets) and which one is in use.
abstract class Prefs {
  Future<String?> read(String key);
  Future<void> write(String key, String? value);
}

/// Private keys, passwords and device tokens: the Keychain on iOS, the Keystore on Android.
abstract class Secrets {
  Future<String?> read(String key);
  Future<void> write(String key, String? value);
}

class PlatformPrefs implements Prefs {
  final _p = SharedPreferencesAsync();

  @override
  Future<String?> read(String key) => _p.getString(key);

  @override
  Future<void> write(String key, String? value) => value == null ? _p.remove(key) : _p.setString(key, value);
}

class PlatformSecrets implements Secrets {
  static const _s = FlutterSecureStorage(
    // Readable after the first unlock (a reconnect in the background works), never copied to another device.
    iOptions: IOSOptions(accessibility: KeychainAccessibility.first_unlock_this_device),
  );

  @override
  Future<String?> read(String key) => _s.read(key: key);

  @override
  Future<void> write(String key, String? value) => value == null ? _s.delete(key: key) : _s.write(key: key, value: value);
}

/// For tests.
class MemoryStore implements Prefs, Secrets {
  final Map<String, String> values = {};

  @override
  Future<String?> read(String key) async => values[key];

  @override
  Future<void> write(String key, String? value) async => value == null ? values.remove(key) : values[key] = value;
}

/// The computers and the one in use.
class Computers {
  const Computers(this.list, this.activeId);

  final List<Computer> list;
  final String activeId;

  Computer? get active => list.where((c) => c.id == activeId).firstOrNull ?? list.firstOrNull;
}

class ComputerStore {
  ComputerStore(this.prefs, this.secrets);

  final Prefs prefs;
  final Secrets secrets;

  static const _listKey = 'computers';
  static const _activeKey = 'computers.active';

  Future<Computers> load() async {
    final raw = await prefs.read(_listKey);
    var list = <Computer>[];
    if (raw != null) {
      try {
        final json = jsonDecode(raw);
        if (json is List) list = json.map(Computer.fromJson).whereType<Computer>().toList();
      } on FormatException {
        list = [];
      }
    }
    return Computers(list, await prefs.read(_activeKey) ?? '');
  }

  Future<void> save(Computers c) async {
    await prefs.write(_listKey, jsonEncode([for (final x in c.list) x.toJson()]));
    await prefs.write(_activeKey, c.activeId);
  }

  Future<String?> secret(String id, String what) => secrets.read(Computer.secretKey(id, what));

  Future<void> setSecret(String id, String what, String? value) => secrets.write(Computer.secretKey(id, what), value == null || value.isEmpty ? null : value);

  /// Every secret a computer may have.
  static const secretNames = ['privateKey', 'passphrase', 'password', 'token'];

  Future<void> forgetSecrets(String id) async {
    for (final w in secretNames) {
      await secrets.write(Computer.secretKey(id, w), null);
    }
  }
}

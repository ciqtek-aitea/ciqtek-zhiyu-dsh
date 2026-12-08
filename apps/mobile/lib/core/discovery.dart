import 'dart:convert';

/// The phone API version this app is built for; a computer that serves an older one is asked to update Bots.
const int kMinApiVersion = 1;

/// The phone port the plugin listens on unless the panel says otherwise.
const int kDefaultPhonePort = 7878;

/// The Harness data folder relative to the SSH home, unless Harness runs with DSH_HOME.
const String kDefaultDataFolder = '.dsh';

/// Where the discovery file is, relative to the SSH home (or absolute, or starting with `~/`).
String discoveryPath(String dataFolder) {
  var folder = dataFolder.trim();
  if (folder.isEmpty) folder = kDefaultDataFolder;
  while (folder.length > 1 && folder.endsWith('/')) {
    folder = folder.substring(0, folder.length - 1);
  }
  return '$folder/cache/bots/mobile.json';
}

/// A data folder the app accepts: it goes into a shell command and an authorized_keys line unquoted.
bool isSafeDataFolder(String folder) => RegExp(r'^[A-Za-z0-9._/~-]+$').hasMatch(folder.trim());

/// `<data folder>/cache/bots/mobile.json`, written by the plugin while Harness runs:
/// `{ v, apiVersion, port, token, botsVersion, pid, startedAt }`, or `{ v, off: true, … }` while phone access over SSH
/// is switched off in the panel.
class Discovery {
  const Discovery({required this.apiVersion, required this.port, required this.token, required this.botsVersion, this.off = false});

  /// Phone access over SSH is switched off in the panel (no port, no token).
  final bool off;

  final int apiVersion;

  /// The phone port on 127.0.0.1 of the computer.
  final int port;

  /// The bearer token for that port (new on every Harness start).
  final String token;
  final String botsVersion;

  /// Reads the file's text; null when it is not a discovery file.
  static Discovery? parse(String text) {
    Object? json;
    try {
      json = jsonDecode(text.trim());
    } on FormatException {
      return null;
    }
    if (json is! Map) return null;
    final v = json['v'];
    if (v is int && v >= 1 && json['off'] == true) {
      final bots = json['botsVersion'];
      return Discovery(apiVersion: json['apiVersion'] is int ? json['apiVersion'] as int : 1, port: 0, token: '', botsVersion: bots is String ? bots : '', off: true);
    }
    final port = json['port'];
    final token = json['token'];
    if (v is! int || v < 1 || port is! int || port < 1 || port > 65535 || token is! String || token.isEmpty) return null;
    final api = json['apiVersion'];
    final bots = json['botsVersion'];
    return Discovery(apiVersion: api is int ? api : 1, port: port, token: token, botsVersion: bots is String ? bots : '');
  }
}

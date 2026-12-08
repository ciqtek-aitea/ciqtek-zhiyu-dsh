import 'discovery.dart';

/// `demo`: the made-up computer the app answers itself (lib/demo), to try the app without one.
enum ComputerKind { ssh, tailscale, demo }

/// How an SSH computer is signed in to.
enum SshAuth {
  /// A key made on this phone, put on the computer as a restricted authorized_keys line (recommended).
  generated,

  /// The person's own private key: full account access.
  imported,

  /// A password (also answers keyboard-interactive prompts): full account access.
  password,
}

/// A computer this phone connects to. Secrets (private key, passphrase, password, device token) are not here:
/// they live in the secure store under [Computer.secretKey].
class Computer {
  const Computer({
    required this.id,
    required this.name,
    required this.kind,
    this.host = '',
    this.port = 22,
    this.user = '',
    this.auth = SshAuth.generated,
    this.dataFolder = kDefaultDataFolder,
    this.phonePort = kDefaultPhonePort,
    this.fingerprint = '',
    this.deviceId = '',
    this.baseUrl = '',
  });

  final String id;
  final String name;
  final ComputerKind kind;

  /// SSH: the address and SSH port. Tailscale: the computer's Tailscale IP and phone port.
  final String host;
  final int port;

  // SSH only.
  final String user;
  final SshAuth auth;
  final String dataFolder;

  /// The phone port the restricted key line permits (the discovery file has the port actually used).
  final int phonePort;

  /// The SSH host key fingerprint seen first (`SHA256:…`), empty until the first connection.
  final String fingerprint;

  // Tailscale / HTTPS gateway only: the id the panel lists this phone under, and optional full gateway base URL.
  final String deviceId;
  final String baseUrl;

  static String secretKey(String id, String what) => 'computer.$id.$what';

  Computer copyWith({String? name, String? host, int? port, String? user, SshAuth? auth, String? dataFolder, int? phonePort, String? fingerprint, String? deviceId, String? baseUrl}) => Computer(
        id: id,
        name: name ?? this.name,
        kind: kind,
        host: host ?? this.host,
        port: port ?? this.port,
        user: user ?? this.user,
        auth: auth ?? this.auth,
        dataFolder: dataFolder ?? this.dataFolder,
        phonePort: phonePort ?? this.phonePort,
        fingerprint: fingerprint ?? this.fingerprint,
        deviceId: deviceId ?? this.deviceId,
        baseUrl: baseUrl ?? this.baseUrl,
      );

  Map<String, Object?> toJson() => {
        'id': id,
        'name': name,
        'kind': kind.name,
        'host': host,
        'port': port,
        if (kind == ComputerKind.ssh) ...{'user': user, 'auth': auth.name, 'dataFolder': dataFolder, 'phonePort': phonePort, 'fingerprint': fingerprint},
        if (kind == ComputerKind.tailscale) ...{'deviceId': deviceId, if (baseUrl.isNotEmpty) 'baseUrl': baseUrl},
      };

  static Computer? fromJson(Object? v) {
    if (v is! Map) return null;
    final id = v['id'];
    final kind = ComputerKind.values.where((k) => k.name == v['kind']).firstOrNull;
    if (id is! String || id.isEmpty || kind == null) return null;
    String s(String k, [String d = '']) => v[k] is String ? v[k] as String : d;
    int n(String k, int d) => v[k] is int ? v[k] as int : d;
    return Computer(
      id: id,
      name: s('name', id),
      kind: kind,
      host: s('host'),
      port: n('port', kind == ComputerKind.ssh ? 22 : kDefaultPhonePort),
      user: s('user'),
      auth: SshAuth.values.where((a) => a.name == v['auth']).firstOrNull ?? SshAuth.generated,
      dataFolder: s('dataFolder', kDefaultDataFolder),
      phonePort: n('phonePort', kDefaultPhonePort),
      fingerprint: s('fingerprint'),
      deviceId: s('deviceId'),
      baseUrl: s('baseUrl'),
    );
  }
}

/// A pairing link from the panel or a multi-HR relay gateway, shown as a QR code or pasted:
/// - Gateway URL format: `dshbots://pair?u=https%3A%2F%2Fgw.example.com%2Fdshbots-gw%2Fh%2Fhr-alice&c=<code>&n=<name>`
/// - Legacy Tailscale IP format: `dshbots://pair?h=<ip>&p=<port>&c=<code>&n=<name>`
class PairLink {
  const PairLink({required this.host, required this.port, required this.code, required this.name, this.baseUrl = ''});

  /// The computer's address (Tailscale IP or HTTPS gateway hostname).
  final String host;
  final int port;

  /// Optional full HTTPS base URL including any multi-HR subpath (e.g. `https://gw.example.com/dshbots-gw/h/hr-alice`).
  final String baseUrl;

  /// The one-time code, valid for 5 minutes.
  final String code;

  /// The computer's name, to label it on this phone.
  final String name;

  /// Display target shown in the pairing confirmation UI.
  String get targetLabel => baseUrl.isNotEmpty ? baseUrl : hostPort(host, port);

  /// Reads a pasted or scanned link; null when it is not one.
  static PairLink? parse(String text) {
    final uri = Uri.tryParse(text.trim());
    if (uri == null || uri.scheme != 'dshbots' || uri.host != 'pair') return null;
    final q = uri.queryParameters;
    final code = (q['c'] ?? '').trim();
    if (code.isEmpty) return null;
    final name = (q['n'] ?? '').trim();

    // Multi-HR HTTPS gateway format: `dshbots://pair?u=https://.../h/<hostId>&c=<code>&n=<name>`
    final rawUrl = (q['u'] ?? '').trim();
    if (rawUrl.isNotEmpty) {
      final parsed = Uri.tryParse(rawUrl);
      if (parsed == null || (parsed.scheme != 'https' && parsed.scheme != 'http') || parsed.host.isEmpty) return null;
      final normalized = rawUrl.replaceAll(RegExp(r'/+$'), '');
      final port = parsed.hasPort ? parsed.port : (parsed.scheme == 'https' ? 443 : 80);
      return PairLink(host: parsed.host, port: port, code: code, name: name.isEmpty ? parsed.host : name, baseUrl: normalized);
    }

    // Legacy Tailscale IP format: `dshbots://pair?h=<ip>&p=<port>&c=<code>&n=<name>`
    var host = (q['h'] ?? '').trim();
    if (host.startsWith('[') && host.endsWith(']')) host = host.substring(1, host.length - 1);
    final port = int.tryParse(q['p'] ?? '');
    if (host.isEmpty || !isIpLiteral(host) || port == null || port < 1 || port > 65535) return null;
    return PairLink(host: host, port: port, code: code, name: name.isEmpty ? host : name);
  }
}

/// Whether [host] is an IPv4 or IPv6 literal (the Tailscale listener only answers to its IP).
bool isIpLiteral(String host) {
  final v4 = RegExp(r'^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$').firstMatch(host);
  if (v4 != null) return [1, 2, 3, 4].every((i) => int.parse(v4.group(i)!) <= 255);
  if (!host.contains(':')) return false;
  try {
    Uri.parseIPv6Address(host);
    return true;
  } on FormatException {
    return false;
  }
}

/// `host:port` with an IPv6 literal in brackets, for URLs.
String hostPort(String host, int port) => host.contains(':') ? '[$host]:$port' : '$host:$port';

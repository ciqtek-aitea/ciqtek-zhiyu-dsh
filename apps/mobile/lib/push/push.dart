// Notifications: this phone registers with the push relay for each computer (the relay gives an endpoint), and
// subscribes on the computer with that endpoint and its own keys (API.md: Notifications). The platform part, a
// device token and where the keys are kept for decryption, is [NativePush].
import 'dart:convert';

import 'package:http/http.dart' as http;

import '../core/api.dart';
import '../core/stores.dart';
import 'webpush.dart';

/// What each platform does: notification permission, the device token, and the keys kept where the code that
/// decrypts reads them (iOS: the Keychain group the Notification Service Extension shares; Android: secure storage).
abstract class NativePush {
  /// `ios` or `android`.
  String get platform;

  /// `granted`, `denied` (only the system settings can change it) or `default` (not asked yet).
  Future<String> permission();

  /// Asks for notification permission; whether it is granted.
  Future<bool> requestPermission();

  /// The device token, and for iOS `production` or `sandbox`; null when the platform cannot give one.
  Future<({String token, String env})?> token();

  /// Keeps [keys] for notifications from relay endpoint [id] (the `s` of a push), on [computerId].
  Future<void> saveKeys(String id, String computerId, PushKeys keys);

  Future<void> deleteKeys(String id);

  /// Opens this app's notification settings in the system's Settings.
  Future<void> openSettings();

  /// The computer the app is open on and connected to (null: none): its bots' replies arrive in the app, so they
  /// do not also pop up as notifications.
  Future<void> showing(String? computerId);

  /// The app icon's badge.
  Future<void> setBadge(int count);

  /// Where a tapped notification leads (`computer`, `kind`, `bot`, `ask`, `task`, `msg`, `topic`): the one that
  /// opened the app first, then each tap while it runs.
  Stream<Map<String, String>> taps();
}

/// What a computer said about notifications (`GET mobile/push`).
class PushInfo {
  const PushInfo({required this.vapid, required this.relay});
  final String vapid;
  final String relay;

  static PushInfo? parse(Object? v) {
    if (v is! Map || v['ok'] != true) return null;
    final vapid = v['vapid'];
    final relay = v['relay'];
    if (vapid is! String || relay is! String || vapid.isEmpty || !relay.startsWith('http')) return null;
    return PushInfo(vapid: vapid, relay: relay.replaceAll(RegExp(r'/+$'), ''));
  }
}

/// This phone's registration with the relay for one computer.
class PushRegistration {
  const PushRegistration({
    required this.computerId,
    required this.id,
    required this.secret,
    required this.endpoint,
    required this.relay,
    required this.vapid,
    required this.token,
    required this.env,
    required this.platform,
    required this.keys,
  });

  final String computerId;
  final String id;
  final String secret;
  final String endpoint;
  final String relay;
  final String vapid;
  final String token;
  final String env;
  final String platform;
  final PushKeys keys;

  PushRegistration copyWith({String? token, String? env, String? vapid}) => PushRegistration(
    computerId: computerId,
    id: id,
    secret: secret,
    endpoint: endpoint,
    relay: relay,
    vapid: vapid ?? this.vapid,
    token: token ?? this.token,
    env: env ?? this.env,
    platform: platform,
    keys: keys,
  );

  Map<String, Object?> toJson() => {
    'computerId': computerId,
    'id': id,
    'secret': secret,
    'endpoint': endpoint,
    'relay': relay,
    'vapid': vapid,
    'token': token,
    'env': env,
    'platform': platform,
    'keys': keys.toJson(),
  };

  static PushRegistration? fromJson(Object? v) {
    if (v is! Map) return null;
    final keys = PushKeys.fromJson(v['keys']);
    String s(String k) => v[k] is String ? v[k] as String : '';
    if (keys == null || s('id').isEmpty || s('secret').isEmpty || s('endpoint').isEmpty) return null;
    return PushRegistration(
      computerId: s('computerId'),
      id: s('id'),
      secret: s('secret'),
      endpoint: s('endpoint'),
      relay: s('relay'),
      vapid: s('vapid'),
      token: s('token'),
      env: s('env'),
      platform: s('platform'),
      keys: keys,
    );
  }
}

class PushException implements Exception {
  const PushException(this.code, [this.detail = '']);

  /// `permission`, `token`, `nogms` (Android without Google Play services), `relay`, `computer`.
  final String code;
  final String detail;

  @override
  String toString() => 'PushException($code${detail.isEmpty ? '' : ': $detail'})';
}

/// What notifications a phone wants from a computer.
const kPushKinds = ['asks', 'tasks', 'messages'];

class PushRegistrar {
  PushRegistrar({required this.native, required this.secrets, http.Client? client}) : _client = client ?? http.Client();

  final NativePush native;
  final Secrets secrets;
  final http.Client _client;

  static String _key(String computerId) => 'push:$computerId';

  Future<PushRegistration?> registration(String computerId) async {
    final text = await secrets.read(_key(computerId));
    if (text == null) return null;
    try {
      return PushRegistration.fromJson(jsonDecode(text));
    } catch (_) {
      return null;
    }
  }

  Future<void> _save(PushRegistration r) => secrets.write(_key(r.computerId), jsonEncode(r.toJson()));

  Future<(int, Map<String, Object?>)> _relay(String method, String url, {String? secret, Map<String, Object?>? body}) async {
    final req = http.Request(method, Uri.parse(url));
    if (body != null) {
      req.headers['content-type'] = 'application/json';
      req.body = jsonEncode(body);
    }
    if (secret != null) req.headers['authorization'] = 'Bearer $secret';
    try {
      final res = await http.Response.fromStream(await _client.send(req).timeout(const Duration(seconds: 20)));
      Map<String, Object?> json = const {};
      try {
        final v = jsonDecode(utf8.decode(res.bodyBytes));
        if (v is Map) json = v.cast<String, Object?>();
      } catch (_) {}
      return (res.statusCode, json);
    } catch (e) {
      throw PushException('relay', '$e');
    }
  }

  /// Notifications from [computerId], over [api]: registers or refreshes this phone with the relay the computer names,
  /// then subscribes on the computer (again on every connection: it carries the name, language and kinds). Returns null
  /// when the computer's Bots has no notifications (older than 0.24); throws [PushException] otherwise.
  Future<PushRegistration?> enable(String computerId, BotsApi api, {required String name, required String lang, List<String> kinds = kPushKinds, bool ask = false}) async {
    PushInfo? info;
    try {
      info = PushInfo.parse(await api.get('mobile/push'));
    } on ApiException catch (e) {
      // Bots before 0.24 has no such route.
      if (e.failure == ApiFailure.badResponse && e.detail.startsWith('HTTP 404')) return null;
      rethrow;
    }
    if (info == null) return null;
    var granted = await native.permission() == 'granted';
    if (!granted && ask) granted = await native.requestPermission();
    if (!granted) throw const PushException('permission');
    final t = await native.token();
    if (t == null) throw const PushException('token');
    final env = native.platform == 'ios' ? t.env : 'fcm';

    var reg = await registration(computerId);
    if (reg != null && reg.relay != info.relay) {
      await _forget(reg);
      reg = null;
    }
    if (reg != null && (reg.token != t.token || reg.vapid != info.vapid || reg.env != env)) {
      final (status, json) = await _relay('PUT', '${reg.relay}/v1/endpoints/${reg.id}', secret: reg.secret, body: {
        'token': t.token,
        if (native.platform == 'ios') 'env': env,
        'vapid': info.vapid,
      });
      if (status == 200) {
        reg = reg.copyWith(token: t.token, env: env, vapid: info.vapid);
        await _save(reg);
      } else if (status == 404 || status == 401) {
        await native.deleteKeys(reg.id);
        reg = null;
      } else {
        throw PushException('relay', '$status ${json['detail'] ?? ''}'.trim());
      }
    }
    if (reg == null) {
      final (status, json) = await _relay('POST', '${info.relay}/v1/endpoints', body: {
        'platform': native.platform,
        'token': t.token,
        if (native.platform == 'ios') 'env': env,
        'vapid': info.vapid,
      });
      final id = json['id'], secret = json['secret'], endpoint = json['endpoint'];
      if (status != 201 || id is! String || secret is! String || endpoint is! String) {
        throw PushException('relay', '$status ${json['detail'] ?? ''}'.trim());
      }
      final keys = PushKeys.generate();
      reg = PushRegistration(computerId: computerId, id: id, secret: secret, endpoint: endpoint, relay: info.relay, vapid: info.vapid, token: t.token, env: env, platform: native.platform, keys: keys);
      await native.saveKeys(id, computerId, keys);
      await _save(reg);
    }
    final r = await api.post('mobile/push/subscribe', {'endpoint': reg.endpoint, 'keys': reg.keys.subscription, 'name': name, 'lang': lang, 'kinds': kinds});
    if (r['ok'] != true) throw PushException('computer', '${r['reason'] ?? ''}');
    return reg;
  }

  /// No more notifications from [computerId]: unsubscribed there (when [api] reaches it) and forgotten by the relay.
  Future<void> disable(String computerId, {BotsApi? api}) async {
    final reg = await registration(computerId);
    if (reg == null) return;
    if (api != null) {
      try {
        await api.post('mobile/push/unsubscribe', {'endpoint': reg.endpoint});
      } catch (_) {
        // The relay forgets the endpoint below: the computer drops this phone at its next push.
      }
    }
    await _forget(reg);
  }

  Future<void> _forget(PushRegistration reg) async {
    await native.deleteKeys(reg.id);
    await secrets.write(_key(reg.computerId), null);
    try {
      await _relay('DELETE', '${reg.relay}/v1/endpoints/${reg.id}', secret: reg.secret);
    } catch (_) {}
  }
}

/// A notification as Bots sends it (decrypted): what it says and where tapping it leads.
class PushMessage {
  const PushMessage({required this.title, required this.body, required this.kind, this.bot = '', this.ask = '', this.task = '', this.msg = '', this.topic = '', this.badge});

  final String title;
  final String body;

  /// `ask`, `task`, `message` or `test`.
  final String kind;
  final String bot;
  final String ask;
  final String task;
  final String msg;
  final String topic;
  final int? badge;

  static PushMessage? parse(List<int> plain) {
    Object? v;
    try {
      v = jsonDecode(utf8.decode(plain));
    } catch (_) {
      return null;
    }
    if (v is! Map) return null;
    final Map m = v;
    String s(String k, [int max = 400]) {
      final x = m[k];
      if (x is! String) return '';
      return x.length > max ? x.substring(0, max) : x;
    }

    final badge = m['badge'];
    return PushMessage(title: s('title', 120), body: s('body'), kind: s('kind', 20), bot: s('bot', 80), ask: s('ask', 80), task: s('task', 80), msg: s('msg', 80), topic: s('topic', 80), badge: badge is int ? badge : null);
  }

  Map<String, String> get route => {
    'kind': kind,
    if (bot.isNotEmpty) 'bot': bot,
    if (ask.isNotEmpty) 'ask': ask,
    if (task.isNotEmpty) 'task': task,
    if (msg.isNotEmpty) 'msg': msg,
    if (topic.isNotEmpty) 'topic': topic,
  };
}

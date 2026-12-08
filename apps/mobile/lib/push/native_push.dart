import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';

import 'push.dart';
import 'webpush.dart';

/// The `dshbots/push` channel: ios/Runner/PushPlugin.swift (the keys go to the Keychain group the Notification
/// Service Extension shares, which decrypts each notification before it is shown) and, on Android, MainActivity.kt
/// (the keys go to the app's private storage, where PushService.kt decrypts what FCM delivers).
class ChannelNativePush implements NativePush {
  ChannelNativePush(this.platform) {
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'tap' && call.arguments is Map) _taps.add((call.arguments as Map).map((k, v) => MapEntry('$k', '$v')));
    });
  }

  static const _channel = MethodChannel('dshbots/push');
  final _taps = StreamController<Map<String, String>>.broadcast();

  @override
  final String platform;

  @override
  Future<String> permission() async => await _channel.invokeMethod<String>('permission') ?? 'default';

  @override
  Future<bool> requestPermission() async =>
      await _channel.invokeMethod<bool>('requestPermission', {'provisional': const bool.fromEnvironment('PUSH_PROVISIONAL')}) ?? false;

  @override
  Future<({String token, String env})?> token() async {
    try {
      final r = await _channel.invokeMapMethod<String, Object?>('token');
      // An Android phone without Google Play services: no notifications can reach it.
      if (r?['missing'] == 'gms') throw const PushException('nogms');
      final t = r?['token'], env = r?['env'];
      return t is String && env is String ? (token: t, env: env) : null;
    } on PlatformException {
      return null;
    }
  }

  @override
  Future<void> saveKeys(String id, String computerId, PushKeys keys) =>
      _channel.invokeMethod('saveKeys', {'id': id, 'computerId': computerId, 'd': b64u(keys.privateKey), 'p': b64u(keys.publicKey), 'auth': b64u(keys.auth)});

  @override
  Future<void> deleteKeys(String id) => _channel.invokeMethod('deleteKeys', {'id': id});

  @override
  Future<void> openSettings() => _channel.invokeMethod('openSettings');

  @override
  Future<void> showing(String? computerId) => _channel.invokeMethod('showing', {'computer': computerId});

  @override
  Future<void> setBadge(int count) => _channel.invokeMethod('setBadge', {'count': count});

  /// Where a tapped notification leads (`computer`, `kind`, `bot`, `ask`, `task`, `msg`, `topic`): the one that opened
  /// the app first, then each tap while it runs.
  @override
  Stream<Map<String, String>> taps() async* {
    final launch = await _channel.invokeMapMethod<String, String>('takeLaunchRoute');
    if (launch != null) yield launch;
    yield* _taps.stream;
  }
}

/// This platform's notifications (on Android, `token` is null until a Firebase project is configured).
ChannelNativePush? platformPush() => Platform.isIOS ? ChannelNativePush('ios') : Platform.isAndroid ? ChannelNativePush('android') : null;

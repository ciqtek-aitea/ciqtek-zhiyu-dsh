import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';

/// Delivers `dshbots://oneid?...` OAuth callback deep links from native iOS/Android to Dart.
abstract class AuthLinkSource {
  Stream<Uri> links();
}

/// Platform channel `dshbots/auth_link` backed by `ios/Runner/AppDelegate.swift` + `SceneDelegate.swift`
/// and `android/app/src/main/kotlin/com/kadaliao/dshbots/MainActivity.kt`.
class ChannelAuthLinkSource implements AuthLinkSource {
  ChannelAuthLinkSource() {
    _channel.setMethodCallHandler((call) async {
      if (call.method == 'link' && call.arguments is String) {
        final uri = Uri.tryParse(call.arguments as String);
        if (uri != null) _links.add(uri);
      }
    });
  }

  static const _channel = MethodChannel('dshbots/auth_link');
  final _links = StreamController<Uri>.broadcast();

  @override
  Stream<Uri> links() async* {
    try {
      final raw = await _channel.invokeMethod<String>('takeLaunchLink');
      if (raw != null && raw.isNotEmpty) {
        final uri = Uri.tryParse(raw);
        if (uri != null) yield uri;
      }
    } on MissingPluginException {
      // Ignore in tests or unsupported platforms.
    } on PlatformException {
      // Ignore transient platform channel errors; resume polling acts as fallback.
    }
    yield* _links.stream;
  }
}

AuthLinkSource? platformAuthLink() => Platform.isIOS || Platform.isAndroid ? ChannelAuthLinkSource() : null;

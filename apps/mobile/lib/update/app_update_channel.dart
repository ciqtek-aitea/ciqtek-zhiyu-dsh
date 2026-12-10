import 'package:flutter/services.dart';

import 'app_update_models.dart';

/// Platform bridge for native version inspection and Android APK installation (`dshbots/app_update`).
abstract class AppUpdatePlatformBridge {
  Future<InstalledAppVersion?> getInstalledVersion();
  Future<bool> canRequestPackageInstalls();
  Future<void> openInstallPermissionSettings();
  Future<bool> installApk(String filePath);
}

/// Default `MethodChannel('dshbots/app_update')` implementation backed by `AppDelegate.swift` and `MainActivity.kt`.
class MethodChannelAppUpdateBridge implements AppUpdatePlatformBridge {
  const MethodChannelAppUpdateBridge();

  static const MethodChannel _channel = MethodChannel('dshbots/app_update');

  @override
  Future<InstalledAppVersion?> getInstalledVersion() async {
    try {
      final raw = await _channel.invokeMethod<Map<Object?, Object?>>('getInstalledVersion');
      return InstalledAppVersion.fromMap(raw);
    } on MissingPluginException {
      return null;
    } on PlatformException {
      return null;
    }
  }

  @override
  Future<bool> canRequestPackageInstalls() async {
    try {
      final allowed = await _channel.invokeMethod<bool>('canRequestPackageInstalls');
      return allowed ?? true;
    } on MissingPluginException {
      return true;
    } on PlatformException {
      return false;
    }
  }

  @override
  Future<void> openInstallPermissionSettings() async {
    try {
      await _channel.invokeMethod<void>('openInstallPermissionSettings');
    } on MissingPluginException {
      // Ignored on unsupported platforms / unit tests.
    } on PlatformException {
      // Best-effort system settings jump.
    }
  }

  @override
  Future<bool> installApk(String filePath) async {
    if (filePath.trim().isEmpty) return false;
    try {
      final started = await _channel.invokeMethod<bool>('installApk', <String, Object?>{'path': filePath});
      return started ?? false;
    } on MissingPluginException {
      return false;
    } on PlatformException {
      return false;
    }
  }
}

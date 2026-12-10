import '../core/json.dart';

/// Metadata of the currently installed native mobile application.
class InstalledAppVersion {
  const InstalledAppVersion({
    required this.versionName,
    required this.buildNumber,
    required this.bundleId,
    required this.platform,
  });

  final String versionName;
  final int buildNumber;
  final String bundleId;

  /// `'android'` or `'ios'`.
  final String platform;

  String get displayLabel {
    final v = versionName.trim();
    if (v.isEmpty) return buildNumber > 0 ? 'build $buildNumber' : '';
    return buildNumber > 0 ? 'v$v ($buildNumber)' : 'v$v';
  }

  static InstalledAppVersion? fromMap(Map<Object?, Object?>? raw) {
    if (raw == null || raw.isEmpty) return null;
    final platform = jStr(raw['platform']).trim().toLowerCase();
    final versionName = jStr(raw['versionName']).trim();
    final buildNumber = jInt(raw['buildNumber']);
    final bundleId = jStr(raw['bundleId']).trim();
    if (platform.isEmpty && versionName.isEmpty && buildNumber <= 0) return null;
    return InstalledAppVersion(
      versionName: versionName,
      buildNumber: buildNumber,
      bundleId: bundleId,
      platform: platform,
    );
  }
}

/// Release metadata returned by `GET /app/version?platform=<android|ios>`.
class AppReleaseInfo {
  const AppReleaseInfo({
    required this.available,
    required this.platform,
    this.latestVersion = '',
    this.latestBuild = 0,
    this.minSupportedBuild = 0,
    this.changelog = '',
    this.publishedAt = '',
    this.sizeBytes = 0,
    this.sha256 = '',
    this.iosInstallMode = '',
    this.hasDownload = false,
  });

  final bool available;
  final String platform;
  final String latestVersion;
  final int latestBuild;
  final int minSupportedBuild;
  final String changelog;
  final String publishedAt;
  final int sizeBytes;
  final String sha256;
  final String iosInstallMode;
  final bool hasDownload;

  String get displayLabel {
    final v = latestVersion.trim();
    if (v.isEmpty) return latestBuild > 0 ? 'build $latestBuild' : '';
    return latestBuild > 0 ? 'v$v ($latestBuild)' : 'v$v';
  }

  factory AppReleaseInfo.fromJson(Map<String, Object?> json) {
    return AppReleaseInfo(
      available: jTrue(json['available']),
      platform: jStr(json['platform']).trim().toLowerCase(),
      latestVersion: jStr(json['latestVersion']).trim(),
      latestBuild: jInt(json['latestBuild']),
      minSupportedBuild: jInt(json['minSupportedBuild']),
      changelog: jStr(json['changelog']).trim(),
      publishedAt: jStr(json['publishedAt']).trim(),
      sizeBytes: jInt(json['sizeBytes']),
      sha256: jStr(json['sha256']).trim().toLowerCase(),
      iosInstallMode: jStr(json['iosInstallMode']).trim().toLowerCase(),
      hasDownload: jTrue(json['hasDownload']),
    );
  }
}

/// Short-lived signed update ticket returned by `POST /app/update-ticket`.
class AppUpdateTicket {
  const AppUpdateTicket({
    required this.mode,
    this.downloadUrl = '',
    this.filename = '',
    this.sha256 = '',
    this.sizeBytes = 0,
    this.manifestUrl = '',
    this.itmsUrl = '',
    this.fallbackPageUrl = '',
    this.externalUrl = '',
    this.build = 0,
    this.version = '',
    this.expiresAt = 0,
  });

  /// `'apk'`, `'ota'`, or `'testflight'`.
  final String mode;
  final String downloadUrl;
  final String filename;
  final String sha256;
  final int sizeBytes;
  final String manifestUrl;
  final String itmsUrl;
  final String fallbackPageUrl;
  final String externalUrl;
  final int build;
  final String version;
  final int expiresAt;

  factory AppUpdateTicket.fromJson(Map<String, Object?> json) {
    return AppUpdateTicket(
      mode: jStr(json['mode']).trim().toLowerCase(),
      downloadUrl: jStr(json['downloadUrl']).trim(),
      filename: jStr(json['filename']).trim(),
      sha256: jStr(json['sha256']).trim().toLowerCase(),
      sizeBytes: jInt(json['sizeBytes']),
      manifestUrl: jStr(json['manifestUrl']).trim(),
      itmsUrl: jStr(json['itmsUrl']).trim(),
      fallbackPageUrl: jStr(json['fallbackPageUrl']).trim(),
      externalUrl: jStr(json['externalUrl']).trim(),
      build: jInt(json['build']),
      version: jStr(json['version']).trim(),
      expiresAt: jMs(json['expiresAt']),
    );
  }
}

/// State machine phases for the in-app updater.
enum AppUpdatePhase {
  idle,
  checking,
  upToDate,
  available,
  downloading,
  verifying,
  readyToInstall,
  launching,
  error,
}

/// Typed error categories for localized UI presentation.
enum AppUpdateErrorCode {
  none,
  network,
  checksumMismatch,
  installFailed,
  launchFailed,
  unknown,
}

/// Outcome of a `checkForUpdates` invocation.
enum AppUpdateCheckOutcome {
  disabled,
  skipped,
  throttled,
  upToDate,
  updateAvailable,
  failed,
}

/// Formats byte sizes concisely for UI display (e.g. `41.7 MB`, `512 KB`).
String formatUpdateBytes(int bytes) {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(0)} KB';
  return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
}

import 'dart:async';
import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:path_provider/path_provider.dart';
import 'package:url_launcher/url_launcher.dart';

import '../auth/oneid_auth.dart';
import '../core/clock.dart';
import '../core/stores.dart';
import '../state/providers.dart';
import 'app_update_api.dart';
import 'app_update_channel.dart';
import 'app_update_models.dart';

const String kAppUpdateLastCheckKey = 'app_update.last_check_ms';
const String kAppUpdateDismissedBuildKey = 'app_update.dismissed_build';
const Duration kAppUpdateCheckThrottle = Duration(hours: 6);
const String kAppUpdatesDirName = 'app_updates';

typedef AppUpdateUrlLauncher = Future<bool> Function(Uri url);
typedef AppUpdateCacheDirProvider = Future<Directory> Function();
typedef AppUpdateClock = DateTime Function();

/// Base URL for in-app updates (shares `AUTH_BASE_URL`; empty in open-source mode).
final appUpdateBaseUrlProvider = Provider<String>((ref) => ref.watch(oneIdAuthBaseUrlProvider).trim());

final appUpdateBridgeProvider = Provider<AppUpdatePlatformBridge>((ref) => const MethodChannelAppUpdateBridge());

final appUpdateUrlLauncherProvider = Provider<AppUpdateUrlLauncher>(
  (ref) => (uri) => launchUrl(uri, mode: LaunchMode.externalApplication),
);

final appUpdateCacheDirProvider = Provider<AppUpdateCacheDirProvider>((ref) => getTemporaryDirectory);

final appUpdateClockProvider = Provider<AppUpdateClock>((ref) => appNow);

final appUpdateApiProvider = Provider<AppUpdateApi?>((ref) {
  final base = ref.watch(appUpdateBaseUrlProvider);
  if (base.isEmpty) return null;
  return HttpAppUpdateApi(
    base,
    readOneIdAccessToken: () => ref.read(oneIdAuthProvider.notifier).readAccessToken(),
    refreshOneIdSession: () => ref.read(oneIdAuthProvider.notifier).refreshIfNeeded(),
    refreshOneIdSessionForToken: ({String? failedAccessToken}) =>
        ref.read(oneIdAuthProvider.notifier).refreshIfNeeded(failedAccessToken: failedAccessToken),
  );
});

class AppUpdateState {
  const AppUpdateState({
    required this.isEnabled,
    this.phase = AppUpdatePhase.idle,
    this.installed,
    this.release,
    this.ticket,
    this.dismissedBuild = 0,
    this.downloadedBytes = 0,
    this.totalBytes,
    this.downloadedApkPath,
    this.needsInstallPermission = false,
    this.iosFallbackUrl,
    this.errorCode = AppUpdateErrorCode.none,
    this.errorMessage = '',
    this.lastCheckManual = false,
  });

  final bool isEnabled;
  final AppUpdatePhase phase;
  final InstalledAppVersion? installed;
  final AppReleaseInfo? release;
  final AppUpdateTicket? ticket;
  final int dismissedBuild;
  final int downloadedBytes;
  final int? totalBytes;
  final String? downloadedApkPath;
  final bool needsInstallPermission;
  final String? iosFallbackUrl;
  final AppUpdateErrorCode errorCode;
  final String errorMessage;
  final bool lastCheckManual;

  bool get isForceUpdate =>
      isEnabled &&
      installed != null &&
      release != null &&
      release!.available &&
      release!.hasDownload &&
      release!.minSupportedBuild > installed!.buildNumber;

  bool get hasUpdate =>
      isEnabled &&
      installed != null &&
      release != null &&
      release!.available &&
      release!.hasDownload &&
      release!.latestBuild > installed!.buildNumber;

  bool get shouldAutoPrompt => isForceUpdate || (hasUpdate && release!.latestBuild > dismissedBuild);

  double? get downloadProgress {
    final total = totalBytes;
    if (total == null || total <= 0) return null;
    return (downloadedBytes / total).clamp(0.0, 1.0);
  }

  AppUpdateState copyWith({
    bool? isEnabled,
    AppUpdatePhase? phase,
    InstalledAppVersion? installed,
    AppReleaseInfo? release,
    bool clearRelease = false,
    AppUpdateTicket? ticket,
    bool clearTicket = false,
    int? dismissedBuild,
    int? downloadedBytes,
    int? totalBytes,
    bool clearTotalBytes = false,
    String? downloadedApkPath,
    bool clearDownloadedApkPath = false,
    bool? needsInstallPermission,
    String? iosFallbackUrl,
    bool clearIosFallbackUrl = false,
    AppUpdateErrorCode? errorCode,
    String? errorMessage,
    bool clearError = false,
    bool? lastCheckManual,
  }) {
    return AppUpdateState(
      isEnabled: isEnabled ?? this.isEnabled,
      phase: phase ?? this.phase,
      installed: installed ?? this.installed,
      release: clearRelease ? null : (release ?? this.release),
      ticket: clearTicket ? null : (ticket ?? this.ticket),
      dismissedBuild: dismissedBuild ?? this.dismissedBuild,
      downloadedBytes: downloadedBytes ?? this.downloadedBytes,
      totalBytes: clearTotalBytes ? null : (totalBytes ?? this.totalBytes),
      downloadedApkPath: clearDownloadedApkPath ? null : (downloadedApkPath ?? this.downloadedApkPath),
      needsInstallPermission: needsInstallPermission ?? this.needsInstallPermission,
      iosFallbackUrl: clearIosFallbackUrl ? null : (iosFallbackUrl ?? this.iosFallbackUrl),
      errorCode: clearError ? AppUpdateErrorCode.none : (errorCode ?? this.errorCode),
      errorMessage: clearError ? '' : (errorMessage ?? this.errorMessage),
      lastCheckManual: lastCheckManual ?? this.lastCheckManual,
    );
  }
}

/// Manages version checks, 6-hour silent throttling, optional dismissal, Android APK streaming + SHA-256 verification,
/// Android unknown-sources permission guidance, and iOS OTA / TestFlight launch.
class AppUpdateController extends Notifier<AppUpdateState> {
  Future<void>? _initFuture;
  bool _checkInflight = false;
  bool _downloadCancelled = false;

  Prefs get _prefs => ref.read(prefsProvider);
  AppUpdatePlatformBridge get _bridge => ref.read(appUpdateBridgeProvider);
  AppUpdateApi? get _api => ref.read(appUpdateApiProvider);
  AppUpdateUrlLauncher get _launcher => ref.read(appUpdateUrlLauncherProvider);
  AppUpdateCacheDirProvider get _cacheDirProvider => ref.read(appUpdateCacheDirProvider);
  AppUpdateClock get _clock => ref.read(appUpdateClockProvider);

  @override
  AppUpdateState build() {
    final base = ref.watch(appUpdateBaseUrlProvider);
    _initFuture = null;
    _checkInflight = false;
    _downloadCancelled = false;
    if (base.isEmpty) {
      return const AppUpdateState(isEnabled: false);
    }
    scheduleMicrotask(() => unawaited(_ensureInitialized()));
    return const AppUpdateState(isEnabled: true);
  }

  Future<void> _ensureInitialized() {
    return _initFuture ??= _initialize();
  }

  Future<void> _initialize() async {
    InstalledAppVersion? installed;
    try {
      installed = await _bridge.getInstalledVersion();
    } catch (_) {
      installed = null;
    }

    int dismissed = 0;
    try {
      final rawDismissed = await _prefs.read(kAppUpdateDismissedBuildKey);
      dismissed = int.tryParse((rawDismissed ?? '').trim()) ?? 0;
    } catch (_) {
      dismissed = 0;
    }

    // Silently purge leftover `.apk` / `.part` files from previous update attempts.
    await _cleanupStaleUpdateFiles();

    if (!ref.mounted) return;
    state = state.copyWith(
      installed: installed,
      dismissedBuild: dismissed,
    );
  }

  Future<void> _cleanupStaleUpdateFiles() async {
    try {
      final base = await _cacheDirProvider();
      final dir = Directory('${base.path}${Platform.pathSeparator}$kAppUpdatesDirName');
      if (!dir.existsSync()) return;
      for (final entity in dir.listSync(followLinks: false)) {
        if (entity is! File) continue;
        final lower = entity.path.toLowerCase();
        if (lower.endsWith('.apk') || lower.endsWith('.part')) {
          try {
            entity.deleteSync();
          } catch (_) {}
        }
      }
    } catch (_) {
      // Best-effort cleanup; ignore missing plugin / sandbox errors in tests.
    }
  }

  /// Checks for updates against `/app/version`.
  ///
  /// When `manual == false`, obeys the 6-hour throttle and swallows all errors silently.
  /// When `manual == true`, bypasses throttling and reports errors cleanly in state.
  Future<AppUpdateCheckOutcome> checkForUpdates({bool manual = false}) async {
    if (!state.isEnabled) return AppUpdateCheckOutcome.disabled;
    if (_checkInflight) return AppUpdateCheckOutcome.skipped;
    if (state.phase == AppUpdatePhase.downloading ||
        state.phase == AppUpdatePhase.verifying ||
        state.phase == AppUpdatePhase.readyToInstall) {
      return AppUpdateCheckOutcome.skipped;
    }

    _checkInflight = true;
    try {
      await _ensureInitialized();
      if (!ref.mounted) return AppUpdateCheckOutcome.skipped;

      final api = _api;
      final installed = state.installed;
      if (api == null || installed == null || installed.platform.isEmpty) {
        if (manual) {
          state = state.copyWith(
            phase: AppUpdatePhase.error,
            errorCode: AppUpdateErrorCode.unknown,
            errorMessage: 'unavailable',
            lastCheckManual: true,
          );
          return AppUpdateCheckOutcome.failed;
        }
        return AppUpdateCheckOutcome.skipped;
      }

      final nowMs = _clock().millisecondsSinceEpoch;
      if (!manual) {
        final lastRaw = await _prefs.read(kAppUpdateLastCheckKey);
        final lastMs = int.tryParse((lastRaw ?? '').trim()) ?? 0;
        if (lastMs > 0 && nowMs - lastMs < kAppUpdateCheckThrottle.inMilliseconds) {
          return AppUpdateCheckOutcome.throttled;
        }
      }

      if (manual) {
        state = state.copyWith(
          phase: AppUpdatePhase.checking,
          clearError: true,
          lastCheckManual: true,
        );
      }

      final release = await api.fetchLatestVersion(platform: installed.platform);
      if (!ref.mounted) return AppUpdateCheckOutcome.skipped;

      await _prefs.write(kAppUpdateLastCheckKey, '$nowMs');

      final isForce = release.available && release.hasDownload && release.minSupportedBuild > installed.buildNumber;
      final hasUpd = release.available && release.hasDownload && release.latestBuild > installed.buildNumber;
      final nextPhase = (isForce || hasUpd) ? AppUpdatePhase.available : AppUpdatePhase.upToDate;

      state = state.copyWith(
        release: release,
        phase: nextPhase,
        clearError: true,
        needsInstallPermission: false,
        lastCheckManual: manual,
      );
      return (isForce || hasUpd) ? AppUpdateCheckOutcome.updateAvailable : AppUpdateCheckOutcome.upToDate;
    } catch (e) {
      if (!ref.mounted) return AppUpdateCheckOutcome.failed;
      if (!manual) {
        // Silent check must never disturb the user on weak network or gateway errors.
        return AppUpdateCheckOutcome.failed;
      }
      state = state.copyWith(
        phase: AppUpdatePhase.error,
        errorCode: AppUpdateErrorCode.network,
        errorMessage: e is AppUpdateApiException ? (e.message.isNotEmpty ? e.message : e.code) : '$e',
        lastCheckManual: true,
      );
      return AppUpdateCheckOutcome.failed;
    } finally {
      _checkInflight = false;
    }
  }

  /// Remembers that the user tapped "Later" for the current optional `latestBuild`.
  /// Ignored when a force update is active.
  Future<void> dismissOptionalUpdate() async {
    if (!state.isEnabled || state.isForceUpdate) return;
    final targetBuild = state.release?.latestBuild ?? 0;
    if (targetBuild <= 0) return;
    await _prefs.write(kAppUpdateDismissedBuildKey, '$targetBuild');
    if (!ref.mounted) return;
    state = state.copyWith(dismissedBuild: targetBuild);
  }

  /// Starts or resumes the platform-specific update flow.
  Future<void> startUpdate() async {
    if (!state.isEnabled) return;
    if (state.phase == AppUpdatePhase.downloading || state.phase == AppUpdatePhase.verifying) return;

    await _ensureInitialized();
    if (!ref.mounted) return;

    final api = _api;
    final installed = state.installed;
    if (api == null || installed == null || installed.platform.isEmpty) return;

    // If Android APK was already downloaded and verified (e.g. user returned from settings), install directly.
    final cachedApk = state.downloadedApkPath;
    if (installed.platform == 'android' && cachedApk != null && cachedApk.isNotEmpty && File(cachedApk).existsSync()) {
      await _attemptAndroidInstall(cachedApk);
      return;
    }

    _downloadCancelled = false;
    final expectedTotal = (state.release?.sizeBytes ?? 0) > 0 ? state.release!.sizeBytes : null;
    state = state.copyWith(
      phase: installed.platform == 'android' ? AppUpdatePhase.downloading : AppUpdatePhase.launching,
      downloadedBytes: 0,
      totalBytes: expectedTotal,
      clearTotalBytes: expectedTotal == null,
      clearDownloadedApkPath: true,
      needsInstallPermission: false,
      clearIosFallbackUrl: true,
      clearError: true,
    );

    try {
      final ticket = await api.requestUpdateTicket(platform: installed.platform);
      if (!ref.mounted) return;
      state = state.copyWith(ticket: ticket);

      if (installed.platform == 'android' || ticket.mode == 'apk') {
        await _runAndroidDownloadAndInstall(api, ticket);
      } else {
        await _runIosUpdateLaunch(ticket);
      }
    } on AppUpdateCancelledException {
      if (!ref.mounted) return;
      state = state.copyWith(
        phase: (state.hasUpdate || state.isForceUpdate) ? AppUpdatePhase.available : AppUpdatePhase.idle,
        downloadedBytes: 0,
        clearTotalBytes: true,
        clearError: true,
      );
    } on AppUpdateChecksumException catch (e) {
      if (!ref.mounted) return;
      state = state.copyWith(
        phase: AppUpdatePhase.error,
        clearDownloadedApkPath: true,
        errorCode: AppUpdateErrorCode.checksumMismatch,
        errorMessage: 'expected=${e.expected}, actual=${e.actual}',
      );
    } on AppUpdateApiException catch (e) {
      if (!ref.mounted) return;
      state = state.copyWith(
        phase: AppUpdatePhase.error,
        errorCode: AppUpdateErrorCode.network,
        errorMessage: e.message.isNotEmpty ? e.message : e.code,
      );
    } catch (e) {
      if (!ref.mounted) return;
      state = state.copyWith(
        phase: AppUpdatePhase.error,
        errorCode: AppUpdateErrorCode.unknown,
        errorMessage: '$e',
      );
    }
  }

  Future<void> _runAndroidDownloadAndInstall(AppUpdateApi api, AppUpdateTicket ticket) async {
    if (ticket.downloadUrl.isEmpty) {
      throw const AppUpdateApiException('missing_download_url', message: 'Empty APK download URL');
    }
    final expectedSha = ticket.sha256.isNotEmpty ? ticket.sha256 : (state.release?.sha256 ?? '');
    final baseCache = await _cacheDirProvider();
    final updatesDir = Directory('${baseCache.path}${Platform.pathSeparator}$kAppUpdatesDirName');
    if (!updatesDir.existsSync()) {
      updatesDir.createSync(recursive: true);
    }
    final safeName = _sanitizeApkFilename(ticket.filename, ticket.build);
    final targetFile = File('${updatesDir.path}${Platform.pathSeparator}$safeName');

    final ticketSize = ticket.sizeBytes > 0 ? ticket.sizeBytes : (state.release?.sizeBytes ?? 0);
    if (ticketSize > 0 && ref.mounted) {
      state = state.copyWith(totalBytes: ticketSize);
    }

    final file = await api.downloadApkWithSha256(
      downloadUrl: ticket.downloadUrl,
      targetFile: targetFile,
      expectedSha256: expectedSha,
      isCancelled: () => _downloadCancelled,
      onProgress: (received, total) {
        if (!ref.mounted || _downloadCancelled) return;
        final resolvedTotal = (total != null && total > 0) ? total : (ticketSize > 0 ? ticketSize : null);
        state = state.copyWith(
          phase: AppUpdatePhase.downloading,
          downloadedBytes: received,
          totalBytes: resolvedTotal,
          clearTotalBytes: resolvedTotal == null,
        );
      },
      onVerifying: () {
        if (!ref.mounted || _downloadCancelled) return;
        state = state.copyWith(phase: AppUpdatePhase.verifying);
      },
    );

    if (!ref.mounted) return;
    state = state.copyWith(
      phase: AppUpdatePhase.readyToInstall,
      downloadedApkPath: file.path,
    );
    await _attemptAndroidInstall(file.path);
  }

  Future<bool> _attemptAndroidInstall(String apkPath) async {
    final canInstall = await _bridge.canRequestPackageInstalls();
    if (!ref.mounted) return false;
    if (!canInstall) {
      state = state.copyWith(
        phase: AppUpdatePhase.readyToInstall,
        downloadedApkPath: apkPath,
        needsInstallPermission: true,
        clearError: true,
      );
      return false;
    }

    state = state.copyWith(
      phase: AppUpdatePhase.launching,
      downloadedApkPath: apkPath,
      needsInstallPermission: false,
      clearError: true,
    );
    final started = await _bridge.installApk(apkPath);
    if (!ref.mounted) return false;
    if (!started) {
      state = state.copyWith(
        phase: AppUpdatePhase.error,
        errorCode: AppUpdateErrorCode.installFailed,
        errorMessage: 'installApk returned false',
      );
      return false;
    }
    return true;
  }

  Future<void> _runIosUpdateLaunch(AppUpdateTicket ticket) async {
    if (ticket.mode == 'testflight') {
      final uri = Uri.tryParse(ticket.externalUrl);
      if (uri == null || ticket.externalUrl.isEmpty) {
        state = state.copyWith(
          phase: AppUpdatePhase.error,
          errorCode: AppUpdateErrorCode.launchFailed,
          errorMessage: 'Invalid TestFlight URL',
        );
        return;
      }
      final launched = await _launcher(uri);
      if (!ref.mounted) return;
      if (!launched) {
        state = state.copyWith(
          phase: AppUpdatePhase.error,
          errorCode: AppUpdateErrorCode.launchFailed,
          iosFallbackUrl: ticket.externalUrl,
        );
        return;
      }
      state = state.copyWith(
        phase: AppUpdatePhase.launching,
        iosFallbackUrl: ticket.externalUrl,
        clearError: true,
      );
      return;
    }

    // Default iOS mode: OTA (`itms-services://...`) with Safari fallback page.
    final itmsUri = Uri.tryParse(ticket.itmsUrl);
    final fallbackUrl = ticket.fallbackPageUrl.isNotEmpty ? ticket.fallbackPageUrl : null;
    if (itmsUri == null || ticket.itmsUrl.isEmpty) {
      state = state.copyWith(
        phase: AppUpdatePhase.error,
        errorCode: AppUpdateErrorCode.launchFailed,
        iosFallbackUrl: fallbackUrl,
      );
      return;
    }

    final launched = await _launcher(itmsUri);
    if (!ref.mounted) return;
    if (!launched) {
      state = state.copyWith(
        phase: AppUpdatePhase.error,
        errorCode: AppUpdateErrorCode.launchFailed,
        iosFallbackUrl: fallbackUrl,
      );
      return;
    }
    state = state.copyWith(
      phase: AppUpdatePhase.launching,
      iosFallbackUrl: fallbackUrl,
      clearError: true,
    );
  }

  /// Opens Android system settings for "Install unknown apps".
  Future<void> openInstallPermissionSettings() async {
    await _bridge.openInstallPermissionSettings();
  }

  /// Resumes Android installation after permission grant without re-downloading the verified APK.
  Future<void> continueAndroidInstall() async {
    final path = state.downloadedApkPath;
    if (path != null && path.isNotEmpty && File(path).existsSync()) {
      await _attemptAndroidInstall(path);
      return;
    }
    await startUpdate();
  }

  /// Opens the iOS Safari fallback installation page (or TestFlight URL).
  Future<bool> openIosFallbackPage() async {
    final raw = (state.iosFallbackUrl ?? state.ticket?.fallbackPageUrl ?? '').trim();
    final uri = Uri.tryParse(raw);
    if (uri == null || raw.isEmpty) return false;
    return _launcher(uri);
  }

  /// Cancels an active Android APK download and cleans up temporary `.part` files.
  void cancelDownload() {
    _downloadCancelled = true;
    if (!ref.mounted) return;
    state = state.copyWith(
      phase: (state.hasUpdate || state.isForceUpdate) ? AppUpdatePhase.available : AppUpdatePhase.idle,
      downloadedBytes: 0,
      clearTotalBytes: true,
      clearError: true,
    );
  }

  static String _sanitizeApkFilename(String raw, int build) {
    final base = raw.split(RegExp(r'[/\\]')).last.trim();
    if (RegExp(r'^[A-Za-z0-9._-]{1,128}\.apk$').hasMatch(base)) {
      return base;
    }
    final safeBuild = build > 0 ? build : 0;
    return 'dshbots-update-b$safeBuild.apk';
  }
}

final appUpdateProvider = NotifierProvider<AppUpdateController, AppUpdateState>(AppUpdateController.new);

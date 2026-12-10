import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../auth/oneid_auth.dart';
import '../l10n/app_localizations.dart';
import '../ui/theme.dart';
import 'app_update_models.dart';
import 'app_update_state.dart';

bool _appUpdateDialogOpening = false;
int _appUpdateDialogCount = 0;

/// Whether an [AppUpdateDialog] is currently visible or about to be shown.
bool get isAppUpdateDialogOpen => _appUpdateDialogOpening || _appUpdateDialogCount > 0;

/// Displays the in-app update dialog, preventing duplicate stacked dialogs and respecting force-update semantics.
Future<void> showAppUpdateDialog(BuildContext context, WidgetRef ref) async {
  if (isAppUpdateDialogOpen || !context.mounted) return;
  _appUpdateDialogOpening = true;
  final isForce = ref.read(appUpdateProvider).isForceUpdate;
  try {
    await showDialog<void>(
      context: context,
      barrierDismissible: !isForce,
      builder: (_) => const AppUpdateDialog(),
    );
  } finally {
    _appUpdateDialogOpening = false;
  }
}

/// Native-styled update prompt supporting optional/forced updates, Android streaming download progress & permission
/// guidance, and iOS OTA/TestFlight launch with Safari fallback.
class AppUpdateDialog extends ConsumerStatefulWidget {
  const AppUpdateDialog({super.key});

  @override
  ConsumerState<AppUpdateDialog> createState() => _AppUpdateDialogState();
}

class _AppUpdateDialogState extends ConsumerState<AppUpdateDialog> {
  @override
  void initState() {
    super.initState();
    _appUpdateDialogCount++;
    _appUpdateDialogOpening = false;
  }

  @override
  void dispose() {
    if (_appUpdateDialogCount > 0) _appUpdateDialogCount--;
    super.dispose();
  }

  String _localizedError(AppLocalizations l, AppUpdateState s) {
    return switch (s.errorCode) {
      AppUpdateErrorCode.checksumMismatch => l.appUpdateErrorChecksum,
      AppUpdateErrorCode.network => l.appUpdateErrorNetwork,
      AppUpdateErrorCode.installFailed => l.appUpdateErrorInstall,
      AppUpdateErrorCode.launchFailed => l.appUpdateErrorLaunch,
      AppUpdateErrorCode.unknown => s.errorMessage.isEmpty ? l.appUpdateCheckFailed : l.appUpdateErrorGeneric(s.errorMessage),
      AppUpdateErrorCode.none => l.appUpdateCheckFailed,
    };
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final tt = Theme.of(context).textTheme;
    final state = ref.watch(appUpdateProvider);
    final controller = ref.read(appUpdateProvider.notifier);
    final oneIdState = ref.watch(oneIdAuthProvider);
    ref.listen<OneIdAuthState>(oneIdAuthProvider, (_, next) {
      if (!next.isGateOpen && mounted) {
        Navigator.of(context).pop();
      }
    });

    final isForce = state.isForceUpdate;
    final release = state.release;
    final installed = state.installed;
    final isDownloading = state.phase == AppUpdatePhase.downloading;
    final isVerifying = state.phase == AppUpdatePhase.verifying;
    final isBusy = isDownloading || isVerifying;
    final isIosOtaLaunching = state.phase == AppUpdatePhase.launching && state.ticket?.mode == 'ota';
    final isIosTestFlightLaunching = state.phase == AppUpdatePhase.launching && state.ticket?.mode == 'testflight';
    final hasFallbackUrl = (state.iosFallbackUrl ?? '').isNotEmpty;

    final currentLabel = installed?.displayLabel ?? '';
    final targetLabel = release?.displayLabel ?? '';
    final sizeBytes = (state.totalBytes ?? 0) > 0 ? state.totalBytes! : (release?.sizeBytes ?? 0);
    final changelog = (release?.changelog.isNotEmpty ?? false) ? release!.changelog : l.appUpdateDefaultChangelog;

    return PopScope(
      canPop: !isForce && !isBusy,
      child: Dialog(
        insetPadding: const EdgeInsets.symmetric(horizontal: 24, vertical: 24),
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 400),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(22, 22, 22, 18),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Container(
                      width: 44,
                      height: 44,
                      decoration: BoxDecoration(
                        color: isForce ? cs.errorContainer : cs.primaryContainer,
                        borderRadius: BorderRadius.circular(kRadius),
                      ),
                      child: Icon(
                        Icons.system_update_rounded,
                        size: 24,
                        color: isForce ? cs.onErrorContainer : cs.onPrimaryContainer,
                      ),
                    ),
                    const SizedBox(width: 14),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            isForce ? l.appUpdateForceTitle : l.appUpdateOptionalTitle,
                            style: tt.titleLarge,
                          ),
                          if (currentLabel.isNotEmpty || targetLabel.isNotEmpty) ...[
                            const SizedBox(height: 4),
                            Text(
                              currentLabel.isNotEmpty && targetLabel.isNotEmpty
                                  ? l.appUpdateVersionTransition(currentLabel, targetLabel)
                                  : (targetLabel.isNotEmpty ? targetLabel : currentLabel),
                              style: tt.labelLarge?.copyWith(color: cs.primary),
                            ),
                          ],
                          if (sizeBytes > 0) ...[
                            const SizedBox(height: 2),
                            Text(
                              l.appUpdateSizeLabel(formatUpdateBytes(sizeBytes)),
                              style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
                            ),
                          ],
                        ],
                      ),
                    ),
                  ],
                ),
                if (isForce) ...[
                  const SizedBox(height: 12),
                  Text(
                    l.appUpdateForceSubtitle,
                    style: tt.bodySmall?.copyWith(color: cs.error, fontWeight: FontWeight.w500),
                  ),
                ],
                const SizedBox(height: 14),
                Text(
                  l.appUpdateChangelogTitle,
                  style: tt.labelMedium?.copyWith(color: cs.onSurfaceVariant, fontWeight: FontWeight.w600),
                ),
                const SizedBox(height: 6),
                Container(
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: cs.surfaceContainerLow,
                    borderRadius: BorderRadius.circular(kRadius),
                    border: Border.all(color: cs.outlineVariant, width: 0.5),
                  ),
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxHeight: 168),
                    child: SingleChildScrollView(
                      child: Text(changelog, style: tt.bodyMedium),
                    ),
                  ),
                ),
                if (isDownloading || isVerifying) ...[
                  const SizedBox(height: 16),
                  ClipRRect(
                    borderRadius: BorderRadius.circular(99),
                    child: LinearProgressIndicator(
                      value: isVerifying ? null : state.downloadProgress,
                      minHeight: 7,
                    ),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: Text(
                          isVerifying ? l.appUpdateVerifying : l.appUpdateDownloading,
                          style: tt.bodySmall?.copyWith(color: cs.onSurfaceVariant),
                        ),
                      ),
                      if (!isVerifying)
                        Text(
                          _progressSummary(state),
                          style: tt.labelMedium?.copyWith(color: cs.primary, fontWeight: FontWeight.w600),
                        ),
                    ],
                  ),
                ],
                if (state.needsInstallPermission) ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: cs.primaryContainer.withValues(alpha: 0.65),
                      borderRadius: BorderRadius.circular(kRadius),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(Icons.verified_user_outlined, size: 18, color: cs.onPrimaryContainer),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            l.appUpdatePermissionHint,
                            style: tt.bodySmall?.copyWith(color: cs.onPrimaryContainer),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                if (isIosOtaLaunching) ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: cs.primaryContainer.withValues(alpha: 0.65),
                      borderRadius: BorderRadius.circular(kRadius),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(Icons.download_done_rounded, size: 18, color: cs.onPrimaryContainer),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            l.appUpdateIosOtaHint,
                            style: tt.bodySmall?.copyWith(color: cs.onPrimaryContainer),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                if (isIosTestFlightLaunching) ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: cs.primaryContainer.withValues(alpha: 0.65),
                      borderRadius: BorderRadius.circular(kRadius),
                    ),
                    child: Text(
                      l.appUpdateIosTestFlightHint,
                      style: tt.bodySmall?.copyWith(color: cs.onPrimaryContainer),
                    ),
                  ),
                ],
                if (state.phase == AppUpdatePhase.error) ...[
                  const SizedBox(height: 14),
                  Container(
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: cs.errorContainer.withValues(alpha: 0.8),
                      borderRadius: BorderRadius.circular(kRadius),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Icon(Icons.error_outline_rounded, size: 18, color: cs.onErrorContainer),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            _localizedError(l, state),
                            style: tt.bodySmall?.copyWith(color: cs.onErrorContainer),
                          ),
                        ),
                      ],
                    ),
                  ),
                ],
                const SizedBox(height: 18),
                if (isDownloading) ...[
                  OutlinedButton(
                    onPressed: controller.cancelDownload,
                    child: Text(l.appUpdateCancelDownloadBtn),
                  ),
                ] else if (isVerifying) ...[
                  FilledButton(
                    onPressed: null,
                    child: Text(l.appUpdateVerifying),
                  ),
                ] else if (state.needsInstallPermission) ...[
                  FilledButton(
                    onPressed: () => unawaited(controller.openInstallPermissionSettings()),
                    child: Text(l.appUpdateOpenSettingsBtn),
                  ),
                  const SizedBox(height: 8),
                  OutlinedButton(
                    onPressed: () => unawaited(controller.continueAndroidInstall()),
                    child: Text(l.appUpdateContinueInstallBtn),
                  ),
                ] else ...[
                  FilledButton(
                    onPressed: () => unawaited(controller.startUpdate()),
                    child: Text(state.phase == AppUpdatePhase.error ? l.appUpdateRetryBtn : l.appUpdateNowBtn),
                  ),
                  if (hasFallbackUrl && (isIosOtaLaunching || state.phase == AppUpdatePhase.error)) ...[
                    const SizedBox(height: 8),
                    OutlinedButton.icon(
                      onPressed: () => unawaited(controller.openIosFallbackPage()),
                      icon: const Icon(Icons.open_in_browser_rounded, size: 18),
                      label: Text(l.appUpdateIosOpenSafariBtn),
                    ),
                  ],
                ],
                if (!isForce && !isBusy) ...[
                  const SizedBox(height: 6),
                  TextButton(
                    onPressed: () {
                      unawaited(controller.dismissOptionalUpdate());
                      Navigator.of(context).pop();
                    },
                    child: Text(l.appUpdateLaterBtn),
                  ),
                ],
                if (isForce && oneIdState.status == OneIdAuthStatus.authenticated) ...[
                  const SizedBox(height: 6),
                  TextButton(
                    onPressed: oneIdState.busy ? null : () => unawaited(ref.read(oneIdAuthProvider.notifier).logout(global: false)),
                    style: TextButton.styleFrom(foregroundColor: cs.onSurfaceVariant),
                    child: Text(l.appUpdateSignOutEscape),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  String _progressSummary(AppUpdateState state) {
    final pct = state.downloadProgress;
    final loaded = formatUpdateBytes(state.downloadedBytes);
    final total = state.totalBytes;
    if (pct != null && total != null && total > 0) {
      return '${(pct * 100).round()}% · $loaded / ${formatUpdateBytes(total)}';
    }
    return loaded;
  }
}

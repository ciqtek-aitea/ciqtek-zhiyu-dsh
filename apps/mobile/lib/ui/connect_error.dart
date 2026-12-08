import 'package:material_ui/material_ui.dart';

import '../l10n/app_localizations.dart';
import '../transport/link.dart';

/// The message for a failed connection, one per step.
String connectErrorText(AppLocalizations l, Object error) {
  if (error is! ConnectError) return l.errOther('$error');
  final a = error.args;
  String v(String k) => a[k] ?? '';
  switch (error.step) {
    case ConnectStep.sshUnreachable:
      return l.errSshUnreachable(v('host'), v('port'));
    case ConnectStep.sshAuth:
      return l.errSshAuth;
    case ConnectStep.hostKeyChanged:
      return l.errHostKeyChanged(v('old'), v('now'));
    case ConnectStep.noDiscovery:
      return l.errNoDiscovery(v('path'));
    case ConnectStep.phoneOff:
      return l.errPhoneOff;
    case ConnectStep.portRefused:
      return l.errPortRefused(v('port'));
    case ConnectStep.forwardProhibited:
      return l.errForwardProhibited(v('port'));
    case ConnectStep.unauthorizedSsh:
      return l.errUnauthorizedSsh;
    case ConnectStep.unauthorizedDevice:
      return l.errUnauthorizedDevice;
    case ConnectStep.forbidden:
      return l.errForbidden;
    case ConnectStep.botsTooOld:
      return l.errBotsTooOld(v('have'), v('need'));
    case ConnectStep.tailscaleUnreachable:
      return l.errTailscaleUnreachable(v('host'), v('port'));
    case ConnectStep.dropped:
      return l.errDropped;
    case ConnectStep.other:
      return l.errOther(v('detail').isEmpty ? '${error.cause ?? ''}' : v('detail'));
  }
}

/// A failed connection with its message and a retry button.
class ConnectErrorView extends StatelessWidget {
  const ConnectErrorView({super.key, required this.error, required this.onRetry, this.extra});

  final Object error;
  final VoidCallback onRetry;
  final Widget? extra;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final theme = Theme.of(context);
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.link_off, size: 40, color: theme.colorScheme.error),
            const SizedBox(height: 16),
            SelectableText(connectErrorText(l, error), textAlign: TextAlign.center, style: theme.textTheme.bodyLarge),
            const SizedBox(height: 20),
            FilledButton.tonal(onPressed: onRetry, child: Text(l.retry)),
            ?extra,
          ],
        ),
      ),
    );
  }
}

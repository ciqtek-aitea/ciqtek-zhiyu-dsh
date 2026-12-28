import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../auth/oneid_auth.dart';
import '../l10n/app_localizations.dart';
import '../push/push_state.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import '../update/app_update_dialog.dart';
import '../update/app_update_models.dart';
import '../update/app_update_state.dart';
import 'apps_page.dart';
import 'board_tab.dart';
import 'bots_page.dart';
import 'chat_page.dart';
import 'computers_page.dart';
import 'connect_error.dart';
import 'manage_widgets.dart';
import 'memory_page.dart';
import 'oneid_gate_page.dart';
import 'recruiting_hub_tab.dart';
import 'schedules_page.dart';
import 'settings_page.dart';
import 'task_page.dart';
import 'teams_page.dart';
import 'theme.dart';
import 'usage_page.dart';
import 'waiting_tab.dart';

const String kAppVersion = '0.1.0';

/// Five tabs: Chat (0), Waiting (1), Calibration/Recruiting (2), Board (3), and More (4).
class HomeShell extends ConsumerStatefulWidget {
  const HomeShell({super.key});

  @override
  ConsumerState<HomeShell> createState() => _HomeShellState();
}

class _HomeShellState extends ConsumerState<HomeShell> {
  int _tab = 0;

  /// Tabs opened so far: the board reads its cards only once it has been looked at.
  final Set<int> _seen = {0};
  StreamSubscription<Map<String, String>>? _taps;
  bool _updateCheckScheduled = false;

  @override
  void initState() {
    super.initState();
    _taps = ref.read(nativePushProvider)?.taps().listen(_opened);
  }

  @override
  void dispose() {
    _taps?.cancel();
    super.dispose();
  }

  void _maybeScheduleSilentUpdateCheck(AppUpdateState update, OneIdAuthState auth) {
    if (_updateCheckScheduled || !update.isEnabled || !auth.isGateOpen) return;
    _updateCheckScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      unawaited(ref.read(appUpdateProvider.notifier).checkForUpdates(manual: false));
    });
  }

  Future<void> _openUpdateDialog() async {
    if (isAppUpdateDialogOpen || !mounted) return;
    await showAppUpdateDialog(context, ref);
  }

  /// A tapped notification: its computer becomes the one in use, then its page opens over the tabs.
  Future<void> _opened(Map<String, String> route) async {
    final computers = ref.read(computersProvider.notifier);
    final id = route['computer'] ?? '';
    final known = (await ref.read(computersProvider.future)).list.any((c) => c.id == id);
    if (!known || !mounted) return;
    if (ref.read(computersProvider).value?.activeId != id) await computers.use(id);
    final target = PushTarget.of(route);
    if (!mounted || target == null) return;
    Navigator.of(context).popUntil((r) => r.isFirst);
    ref.read(zhiyuImmersiveProvider.notifier).exitFullscreenIfActive();
    switch (target) {
      case WaitingTarget():
        setState(() => _tab = 1);
      case TaskTarget(:final ticketId):
        setState(() => _tab = 1);
        unawaited(Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => TaskPage(ticketId: ticketId))));
      case ChatTarget(:final botId):
        setState(() => _tab = 0);
        openChat(context, botId);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final appUpdate = ref.watch(appUpdateProvider);
    final oneId = ref.watch(oneIdAuthProvider);
    _maybeScheduleSilentUpdateCheck(appUpdate, oneId);
    ref.listen<AppUpdateState>(appUpdateProvider, (_, next) {
      if (next.shouldAutoPrompt && !isAppUpdateDialogOpen && mounted) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && ref.read(appUpdateProvider).shouldAutoPrompt) {
            unawaited(_openUpdateDialog());
          }
        });
      }
    });
    if (appUpdate.shouldAutoPrompt && !isAppUpdateDialogOpen) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && ref.read(appUpdateProvider).shouldAutoPrompt) {
          unawaited(_openUpdateDialog());
        }
      });
    }
    ref.listen<bool>(foregroundProvider, (prev, next) {
      if (prev == false && next && ref.read(appUpdateProvider).isEnabled && ref.read(oneIdAuthProvider).isGateOpen) {
        unawaited(ref.read(appUpdateProvider.notifier).checkForUpdates(manual: false));
      }
    });
    final computers = ref.watch(computersProvider);
    final active = computers.value?.active;
    if (computers.isLoading && active == null) return const Scaffold(body: Center(child: CircularProgressIndicator()));
    if (active == null) return const WelcomePage();
    final waiting = ref.watch(botsProvider.select((v) => v.state?.waiting ?? 0));
    final unreviewed = _seen.contains(2) ? ref.watch(recruitingUnreviewedCountProvider) : 0;
    // Deep link to a Zhiyu batch ensures the Recruiting tab is active.
    ref.listen<String?>(zhiyuTargetBatchProvider, (_, batchId) {
      if (batchId != null && batchId.isNotEmpty && mounted) {
        setState(() {
          _tab = 2;
          _seen.add(2);
        });
      }
    });
    // Cross-tab jump from AI Phone detail -> Tab 0 @beisen chat with masked prefill (NEVER auto-sent!).
    ref.listen<PendingChatNavigation?>(pendingChatNavigationProvider, (_, pending) {
      if (pending == null || !mounted) return;
      ref.read(pendingChatNavigationProvider.notifier).clear();
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        Navigator.of(context).popUntil((r) => r.isFirst);
        ref.read(zhiyuImmersiveProvider.notifier).exitFullscreenIfActive();
        setState(() {
          _tab = 0;
          _seen.add(0);
        });
        final bots = ref.read(botsProvider).shown?.bots ?? const [];
        final exact = bots.where((b) => b.handle.trim().toLowerCase() == pending.botHandle);
        final fallback = bots.where((b) => b.handle.trim().toLowerCase() == pending.fallbackHandle);
        if (exact.isNotEmpty) {
          openChat(context, exact.first.id, initialText: pending.prefillText);
        } else if (fallback.isNotEmpty) {
          ScaffoldMessenger.maybeOf(context)?.showSnackBar(
            SnackBar(content: Text(AppLocalizations.of(context).aiPhoneBotMissingFallback)),
          );
          openChat(context, fallback.first.id, initialText: pending.prefillText);
        } else {
          ScaffoldMessenger.maybeOf(context)?.showSnackBar(
            SnackBar(content: Text(pending.missingBotMessage ?? AppLocalizations.of(context).aiPhoneNoChatBotAvailable)),
          );
        }
      });
    });
    // The app icon shows what Waiting does; notifications set it while the app is closed.
    ref.listen(botsProvider.select((v) => v.state?.waiting), (_, n) {
      if (n != null) unawaited(ref.read(nativePushProvider)?.setBadge(n).catchError((_) {}));
    });
    final titles = [l.tabChat, l.tabWaiting, l.tabCalibration, l.tabBoard, l.tabMore];
    final showDefaultAppBar = _tab != 2;
    final recruitingSegment = ref.watch(recruitingSegmentProvider);
    final zhiyuImmersive = ref.watch(zhiyuImmersiveProvider);
    final hideBottomNav = _tab == 2 &&
        recruitingSegment == RecruitingSegment.zhiyu &&
        zhiyuImmersive.shouldHideBottomBar;
    return Scaffold(
      appBar: showDefaultAppBar
          ? AppBar(
              centerTitle: false,
              titleSpacing: 20,
              toolbarHeight: 58,
              title: Text(titles[_tab], style: Theme.of(context).textTheme.headlineSmall),
              actions: [
                Padding(padding: const EdgeInsets.only(right: 12), child: ComputerPill(name: active.name, onTap: () => openComputers(context))),
              ],
            )
          : null,
      body: IndexedStack(
        index: _tab,
        children: [
          const ChatTab(),
          const ConnectedTab(child: WaitingTab()),
          _seen.contains(2) ? const RecruitingHubTab() : const SizedBox.shrink(),
          _seen.contains(3) ? const ConnectedTab(child: BoardTab()) : const SizedBox.shrink(),
          const MoreTab(),
        ],
      ),
      bottomNavigationBar: hideBottomNav
          ? null
          : DecoratedBox(
              key: const Key('home_bottom_nav_bar'),
              decoration: BoxDecoration(border: Border(top: BorderSide(color: Theme.of(context).colorScheme.outlineVariant, width: 0.5))),
              child: NavigationBar(
                selectedIndex: _tab,
                onDestinationSelected: (i) {
                  if (i != 2) {
                    ref.read(zhiyuImmersiveProvider.notifier).exitFullscreenIfActive();
                  }
                  setState(() {
                    _tab = i;
                    _seen.add(i);
                  });
                },
                destinations: [
            NavigationDestination(icon: const Icon(Icons.chat_bubble_outline_rounded), selectedIcon: const Icon(Icons.chat_bubble_rounded), label: l.tabChat),
            NavigationDestination(
              icon: Badge(isLabelVisible: waiting > 0, label: Text('$waiting'), child: const Icon(Icons.inbox_outlined)),
              selectedIcon: Badge(isLabelVisible: waiting > 0, label: Text('$waiting'), child: const Icon(Icons.inbox)),
              label: l.tabWaiting,
            ),
            NavigationDestination(
              icon: Badge(
                isLabelVisible: unreviewed > 0,
                backgroundColor: Theme.of(context).colorScheme.primary,
                label: Text('$unreviewed'),
                child: const Icon(Icons.how_to_reg_outlined),
              ),
              selectedIcon: Badge(
                isLabelVisible: unreviewed > 0,
                backgroundColor: Theme.of(context).colorScheme.primary,
                label: Text('$unreviewed'),
                child: const Icon(Icons.how_to_reg_rounded),
              ),
              label: l.tabCalibration,
            ),
            NavigationDestination(icon: const Icon(Icons.view_kanban_outlined), selectedIcon: const Icon(Icons.view_kanban_rounded), label: l.tabBoard),
            NavigationDestination(
              icon: Badge(isLabelVisible: appUpdate.hasUpdate || appUpdate.isForceUpdate, child: const Icon(Icons.more_horiz_rounded)),
              selectedIcon: Badge(isLabelVisible: appUpdate.hasUpdate || appUpdate.isForceUpdate, child: const Icon(Icons.more_horiz_rounded)),
              label: l.tabMore,
            ),
          ],
        ),
      ),
    );
  }
}

/// The computer the app is on, at the top right: a dot for how the link stands (green up, amber connecting, red
/// down), its name; a tap switches computers.
class ComputerPill extends ConsumerWidget {
  const ComputerPill({super.key, required this.name, required this.onTap});

  final String name;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final cs = Theme.of(context).colorScheme;
    final conn = ref.watch(connectionProvider);
    final dot = conn.hasError && !conn.isLoading
        ? cs.error
        : (conn.isLoading || conn.value == null ? const Color(0xFFF5A524) : const Color(0xFF30B566));
    return Material(
      color: cs.surfaceContainerLowest,
      shape: StadiumBorder(side: BorderSide(color: cs.outlineVariant)),
      child: InkWell(
        customBorder: const StadiumBorder(),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.fromLTRB(8, 5, 5, 5),
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            Container(width: 7, height: 7, decoration: BoxDecoration(color: dot, shape: BoxShape.circle)),
            const SizedBox(width: 5),
            Flexible(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 140),
                child: Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w600, color: cs.onSurface)),
              ),
            ),
            Icon(Icons.unfold_more_rounded, size: 16, color: cs.onSurfaceVariant),
          ]),
        ),
      ),
    );
  }
}

/// The bot list, or where connecting stands.
class ChatTab extends ConsumerWidget {
  const ChatTab({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final link = ref.watch(currentLinkProvider);
    return ConnectedTab(child: link == null ? const SizedBox.shrink() : BotsPage(link: link));
  }
}

/// A tab that needs the link: where connecting stands until it is up, or why it failed with a retry.
class ConnectedTab extends ConsumerWidget {
  const ConnectedTab({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final conn = ref.watch(connectionProvider);
    if (conn.hasError && !conn.isLoading) {
      return ConnectErrorView(error: conn.error!, onRetry: () => ref.read(connectionProvider.notifier).reconnect());
    }
    if (conn.isLoading || conn.value == null) {
      return Center(
        child: Column(mainAxisSize: MainAxisSize.min, children: [const CircularProgressIndicator(), const SizedBox(height: 16), Text(l.connecting)]),
      );
    }
    return child;
  }
}

class MoreTab extends ConsumerWidget {
  const MoreTab({super.key});

  Future<void> _handleManualUpdateCheck(BuildContext context, WidgetRef ref) async {
    final l = AppLocalizations.of(context);
    final outcome = await ref.read(appUpdateProvider.notifier).checkForUpdates(manual: true);
    if (!context.mounted) return;
    final state = ref.read(appUpdateProvider);
    if (outcome == AppUpdateCheckOutcome.updateAvailable || state.hasUpdate || state.isForceUpdate) {
      await showAppUpdateDialog(context, ref);
      return;
    }
    if (outcome == AppUpdateCheckOutcome.upToDate) {
      final installedLabel = state.installed?.displayLabel ?? '';
      final versionText = installedLabel.isNotEmpty ? installedLabel : 'v$kAppVersion';
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(l.appUpdateUpToDate(versionText))));
      return;
    }
    if (outcome == AppUpdateCheckOutcome.failed) {
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(l.appUpdateCheckFailed)));
    }
  }

  Widget _updateTrailing(BuildContext context, AppLocalizations l, AppUpdateState update) {
    final cs = Theme.of(context).colorScheme;
    if (update.phase == AppUpdatePhase.checking) {
      return const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2));
    }
    final hasUpd = update.hasUpdate || update.isForceUpdate;
    if (hasUpd && update.release != null) {
      return Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
            decoration: BoxDecoration(color: cs.error, borderRadius: BorderRadius.circular(99)),
            child: Text(
              l.appUpdateFoundBadge(update.release!.latestVersion),
              style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: cs.onError),
            ),
          ),
          const SizedBox(width: 4),
          Icon(Icons.chevron_right_rounded, color: cs.outlineVariant),
        ],
      );
    }
    return Icon(Icons.chevron_right_rounded, color: cs.outlineVariant);
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final update = ref.watch(appUpdateProvider);
    final installedLabel = update.installed?.displayLabel ?? '';
    final footerVersion = (update.installed != null && update.installed!.versionName.isNotEmpty)
        ? '${update.installed!.versionName} (${update.installed!.buildNumber})'
        : kAppVersion;
    return ListView(
      padding: const EdgeInsets.only(top: 8, bottom: 24),
      children: [
        Group(indent: 62, children: [
          MoreRow(icon: Icons.groups_rounded, color: const Color(0xFF4D6BFE), title: l.teams, onTap: () => unawaited(push<void>(context, const TeamsPage()))),
          MoreRow(icon: Icons.widgets_rounded, color: const Color(0xFF10B981), title: l.appsTitle, onTap: () => unawaited(push<void>(context, const AppsPage()))),
          MoreRow(icon: Icons.schedule_rounded, color: const Color(0xFFF59E0B), title: l.scheduler, onTap: () => unawaited(push<void>(context, const SchedulesPage()))),
          MoreRow(icon: Icons.psychology_alt_rounded, color: const Color(0xFFEC4899), title: l.memory, onTap: () => unawaited(push<void>(context, const MemoryHomePage()))),
          MoreRow(icon: Icons.insights_rounded, color: const Color(0xFF7C5CFF), title: l.usage, onTap: () => unawaited(push<void>(context, const UsagePage()))),
        ]),
        const SizedBox(height: 20),
        Group(indent: 62, children: [
          MoreRow(icon: Icons.tune_rounded, color: const Color(0xFF64748B), title: l.settingsTitle, onTap: () => unawaited(push<void>(context, const SettingsPage()))),
          MoreRow(icon: Icons.computer_rounded, color: const Color(0xFF5B6B85), title: l.computers, onTap: () => openComputers(context)),
          if (update.isEnabled)
            MoreRow(
              icon: Icons.system_update_rounded,
              color: const Color(0xFF4D6BFE),
              title: l.appUpdateRowTitle,
              subtitle: update.phase == AppUpdatePhase.checking
                  ? l.appUpdateChecking
                  : (installedLabel.isNotEmpty ? installedLabel : null),
              trailing: _updateTrailing(context, l, update),
              onTap: update.phase == AppUpdatePhase.checking ? null : () => unawaited(_handleManualUpdateCheck(context, ref)),
            ),
        ]),
        const OneIdAccountSection(),
        Padding(
          padding: const EdgeInsets.all(24),
          child: Text(l.appVersion(footerVersion), textAlign: TextAlign.center, style: Theme.of(context).textTheme.bodySmall?.copyWith(color: Theme.of(context).colorScheme.outline)),
        ),
      ],
    );
  }
}

/// A row of the More tab: a coloured square with its icon, as iOS Settings has, the title, a chevron.
class MoreRow extends StatelessWidget {
  const MoreRow({super.key, required this.icon, required this.color, required this.title, this.subtitle, this.trailing, this.onTap});

  final IconData icon;
  final Color color;
  final String title;
  final String? subtitle;
  final Widget? trailing;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return ListTile(
      onTap: onTap,
      contentPadding: const EdgeInsets.only(left: 16, right: 12),
      leading: Container(
        width: 30,
        height: 30,
        decoration: BoxDecoration(color: color, borderRadius: BorderRadius.circular(8)),
        child: Icon(icon, size: 18, color: Colors.white),
      ),
      title: Text(title, style: const TextStyle(fontSize: 16)),
      subtitle: subtitle == null ? null : Text(subtitle!),
      trailing: trailing ?? Icon(Icons.chevron_right_rounded, color: cs.outlineVariant),
    );
  }
}

/// First start: no computer yet.
class WelcomePage extends StatelessWidget {
  const WelcomePage({super.key});

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l.appTitle)),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Text(l.noComputers, style: Theme.of(context).textTheme.bodyLarge),
          const SizedBox(height: 16),
          ...addComputerChoices(context),
          const SizedBox(height: 12),
          const OneIdAccountSection(),
        ],
      ),
    );
  }
}

import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../l10n/app_localizations.dart';
import '../state/job_prompts_state.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'beisen_ai_phone_view.dart';
import 'computers_page.dart';
import 'home.dart';
import 'recruiting_batches_view.dart';
import 'zhiyu_embed_view.dart';

/// Unified Tab 2: Compact 40px 3-segment bar (`校准台 [N] | 知遇 | AI 电话 [M]`) + right slot (`ComputerPill` on Calibration/AI Phone,
/// or compact 24×7 status dot + Back / Reload / Home / Show Bottom Bar / Focus Fullscreen icon buttons on Zhiyu).
///
/// Strictly NOT wrapped in [ConnectedTab], so the Zhiyu segment remains 24x7 usable even when the HR desktop
/// computer is offline, asleep, or disconnected.
class RecruitingHubTab extends ConsumerStatefulWidget {
  const RecruitingHubTab({super.key});

  @override
  ConsumerState<RecruitingHubTab> createState() => _RecruitingHubTabState();
}

class _RecruitingHubTabState extends ConsumerState<RecruitingHubTab> {
  final ZhiyuEmbedController _zhiyuController = ZhiyuEmbedController();
  bool _zhiyuMounted = false;
  bool _aiPhoneMounted = false;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final segment = ref.watch(recruitingSegmentProvider);
    final targetBatch = ref.watch(zhiyuTargetBatchProvider);
    final unreviewed = ref.watch(recruitingUnreviewedCountProvider);
    final callingCount = ref.watch(beisenPhoneCallingCountProvider);
    // Start lightweight `job-prompts?mode=summary` (~1.5 KB gzip) in parallel with `/batches`
    // rather than waiting for `/batches` to complete first.
    ref.watch(jobPromptsProvider.select((s) => s.loadedOnce));
    final immersive = ref.watch(zhiyuImmersiveProvider);
    final activeName = ref.watch(computersProvider.select((c) => c.value?.active?.name ?? ''));
    final isDark = Theme.of(context).brightness == Brightness.dark;

    final isCalibration = segment == RecruitingSegment.calibration;
    final isZhiyu = segment == RecruitingSegment.zhiyu;
    final isAiPhone = segment == RecruitingSegment.aiPhone;
    final isFocusFullscreen = isZhiyu && immersive.focusFullscreen;
    final bottomBarHidden = isZhiyu && immersive.shouldHideBottomBar;

    if (!_zhiyuMounted && (isZhiyu || (targetBatch != null && targetBatch.isNotEmpty))) {
      _zhiyuMounted = true;
    }
    if (!_aiPhoneMounted && isAiPhone) {
      _aiPhoneMounted = true;
    }

    final stackIndex = switch (segment) {
      RecruitingSegment.calibration => 0,
      RecruitingSegment.zhiyu => 1,
      RecruitingSegment.aiPhone => 2,
    };

    return ColoredBox(
      color: cs.surface,
      child: SafeArea(
        top: true,
        bottom: bottomBarHidden,
        child: Stack(
          children: [
            Column(
              children: [
                if (!isFocusFullscreen)
                  Container(
                    key: const Key('recruiting_compact_top_bar'),
                    height: 40,
                    padding: const EdgeInsets.symmetric(horizontal: 8),
                    decoration: BoxDecoration(
                      color: cs.surface,
                      border: Border(
                        bottom: BorderSide(color: cs.outlineVariant, width: 0.5),
                      ),
                    ),
                    child: LayoutBuilder(
                      builder: (context, constraints) {
                        final maxPillWidth = (constraints.maxWidth - 78).clamp(160.0, constraints.maxWidth);
                        return Row(
                          children: [
                            // 3-segment iOS pill switcher: 校准台 [N] | 知遇 | AI 电话 [M] (360px zero-overflow)
                            ConstrainedBox(
                              constraints: BoxConstraints(maxWidth: maxPillWidth),
                              child: FittedBox(
                                fit: BoxFit.scaleDown,
                                alignment: Alignment.centerLeft,
                                child: Container(
                                  key: const Key('recruiting_three_segment_pill'),
                                  padding: const EdgeInsets.all(2),
                                  decoration: BoxDecoration(
                                    color: cs.surfaceContainerHigh,
                                    borderRadius: BorderRadius.circular(999),
                                  ),
                                  child: Row(
                                    mainAxisSize: MainAxisSize.min,
                                    children: [
                                      _SegmentPill(
                                        key: const Key('recruiting_seg_calibration'),
                                        label: l.tabCalibration,
                                        badge: unreviewed > 0 ? unreviewed : null,
                                        active: isCalibration,
                                        onTap: () => ref
                                            .read(recruitingSegmentProvider.notifier)
                                            .select(RecruitingSegment.calibration),
                                      ),
                                      const SizedBox(width: 2),
                                      _SegmentPill(
                                        key: const Key('recruiting_seg_zhiyu'),
                                        label: l.segmentZhiyu,
                                        active: isZhiyu,
                                        onTap: () => ref
                                            .read(recruitingSegmentProvider.notifier)
                                            .select(RecruitingSegment.zhiyu),
                                      ),
                                      const SizedBox(width: 2),
                                      _SegmentPill(
                                        key: const Key('recruiting_seg_ai_phone'),
                                        label: l.segmentAiPhone,
                                        badge: callingCount > 0 ? callingCount : null,
                                        active: isAiPhone,
                                        onTap: () => ref
                                            .read(recruitingSegmentProvider.notifier)
                                            .select(RecruitingSegment.aiPhone),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                            const SizedBox(width: 6),
                            Expanded(
                              child: Align(
                                alignment: Alignment.centerRight,
                                child: FittedBox(
                                  fit: BoxFit.scaleDown,
                                  alignment: Alignment.centerRight,
                                  child: isZhiyu
                                      ? Row(
                                          mainAxisSize: MainAxisSize.min,
                                          children: [
                                            Tooltip(
                                              message: l.zhiyuDirect247,
                                              child: Semantics(
                                                label: l.zhiyuDirect247,
                                                child: Container(
                                                  key: const Key('zhiyu_direct_status_dot'),
                                                  width: 7,
                                                  height: 7,
                                                  decoration: BoxDecoration(
                                                    color: isDark
                                                        ? const Color(0xFF34D399)
                                                        : const Color(0xFF30B566),
                                                    shape: BoxShape.circle,
                                                  ),
                                                ),
                                              ),
                                            ),
                                            const SizedBox(width: 4),
                                            _CompactTopIconButton(
                                              key: const Key('zhiyu_top_back_btn'),
                                              icon: Icons.chevron_left_rounded,
                                              iconSize: 20,
                                              tooltip: l.zhiyuNavBack,
                                              onTap: () => unawaited(_zhiyuController.goBack()),
                                            ),
                                            _CompactTopIconButton(
                                              key: const Key('zhiyu_top_reload_btn'),
                                              icon: Icons.refresh_rounded,
                                              iconSize: 18,
                                              tooltip: l.zhiyuNavReload,
                                              onTap: _zhiyuController.reload,
                                            ),
                                            _CompactTopIconButton(
                                              key: const Key('zhiyu_top_home_btn'),
                                              icon: Icons.home_outlined,
                                              iconSize: 18,
                                              tooltip: l.zhiyuNavHome,
                                              onTap: _zhiyuController.goHome,
                                            ),
                                            if (immersive.isAutoImmersiveActive)
                                              _CompactTopIconButton(
                                                key: const Key('zhiyu_top_show_bottom_bar_btn'),
                                                icon: Icons.dock_rounded,
                                                iconSize: 18,
                                                tooltip: l.zhiyuShowBottomBar,
                                                highlighted: true,
                                                onTap: () => ref
                                                    .read(zhiyuImmersiveProvider.notifier)
                                                    .revealBottomBar(),
                                              ),
                                            _CompactTopIconButton(
                                              key: const Key('zhiyu_top_fullscreen_btn'),
                                              icon: Icons.fullscreen_rounded,
                                              iconSize: 20,
                                              tooltip: l.zhiyuFocusFullscreen,
                                              onTap: () => ref
                                                  .read(zhiyuImmersiveProvider.notifier)
                                                  .enterFocusFullscreen(),
                                            ),
                                          ],
                                        )
                                      : ComputerPill(
                                          name: activeName,
                                          onTap: () => openComputers(context),
                                        ),
                                ),
                              ),
                            ),
                          ],
                        );
                      },
                    ),
                  ),
                Expanded(
                  key: const ValueKey('recruiting_hub_body'),
                  child: IndexedStack(
                    index: stackIndex,
                    children: [
                      const RecruitingBatchesView(),
                      if (_zhiyuMounted)
                        ZhiyuEmbedView(
                          isVisible: isZhiyu,
                          controller: _zhiyuController,
                          isFocusFullscreen: isFocusFullscreen,
                        )
                      else
                        const SizedBox.shrink(),
                      if (_aiPhoneMounted)
                        const BeisenAiPhoneView()
                      else
                        const SizedBox.shrink(),
                    ],
                  ),
                ),
              ],
            ),
            if (isFocusFullscreen)
              Positioned(
                top: 6,
                right: 8,
                child: _ExitFullscreenPill(
                  label: l.zhiyuExitFullscreen,
                  onTap: () => ref.read(zhiyuImmersiveProvider.notifier).exitFocusFullscreen(),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class _CompactTopIconButton extends StatelessWidget {
  const _CompactTopIconButton({
    super.key,
    required this.icon,
    required this.tooltip,
    required this.onTap,
    this.iconSize = 18,
    this.highlighted = false,
  });

  final IconData icon;
  final String tooltip;
  final VoidCallback onTap;
  final double iconSize;
  final bool highlighted;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Tooltip(
      message: tooltip,
      child: Material(
        color: highlighted ? cs.primaryContainer.withValues(alpha: 0.7) : Colors.transparent,
        borderRadius: BorderRadius.circular(8),
        child: InkWell(
          borderRadius: BorderRadius.circular(8),
          onTap: onTap,
          child: SizedBox(
            width: 30,
            height: 32,
            child: Icon(
              icon,
              size: iconSize,
              color: highlighted ? cs.primary : cs.onSurfaceVariant,
            ),
          ),
        ),
      ),
    );
  }
}

class _ExitFullscreenPill extends StatelessWidget {
  const _ExitFullscreenPill({required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final bg = isDark
        ? const Color(0xFF1F232B).withValues(alpha: 0.84)
        : Colors.black.withValues(alpha: 0.62);
    final border = Colors.white.withValues(alpha: isDark ? 0.24 : 0.18);
    return Material(
      key: const Key('zhiyu_exit_fullscreen_pill'),
      color: bg,
      shape: StadiumBorder(side: BorderSide(color: border, width: 0.8)),
      elevation: 2,
      shadowColor: Colors.black38,
      child: InkWell(
        customBorder: const StadiumBorder(),
        onTap: onTap,
        child: Container(
          height: 28,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.fullscreen_exit_rounded, size: 14, color: Colors.white),
              const SizedBox(width: 4),
              Text(
                label,
                style: const TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                  color: Colors.white,
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SegmentPill extends StatelessWidget {
  const _SegmentPill({
    super.key,
    required this.label,
    required this.active,
    required this.onTap,
    this.badge,
  });

  final String label;
  final bool active;
  final VoidCallback onTap;
  final int? badge;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final badgeText = badge != null && badge! > 0 ? (badge! > 99 ? '99+' : '$badge') : null;
    return Material(
      color: active ? cs.surfaceContainerLowest : Colors.transparent,
      borderRadius: BorderRadius.circular(999),
      elevation: active ? 0.5 : 0,
      shadowColor: Colors.black26,
      child: InkWell(
        borderRadius: BorderRadius.circular(999),
        onTap: onTap,
        child: Container(
          height: 28,
          padding: const EdgeInsets.symmetric(horizontal: 7),
          alignment: Alignment.center,
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                label,
                maxLines: 1,
                softWrap: false,
                style: TextStyle(
                  fontSize: 11.5,
                  fontWeight: FontWeight.w600,
                  color: active ? cs.onSurface : cs.onSurfaceVariant,
                ),
              ),
              if (badgeText != null) ...[
                const SizedBox(width: 3.5),
                Container(
                  constraints: const BoxConstraints(minWidth: 16),
                  height: 15,
                  padding: const EdgeInsets.symmetric(horizontal: 4),
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: cs.primaryContainer,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    badgeText,
                    style: TextStyle(
                      fontSize: 10,
                      fontWeight: FontWeight.w700,
                      color: cs.onPrimaryContainer,
                      fontFeatures: const [FontFeature.tabularFigures()],
                    ),
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

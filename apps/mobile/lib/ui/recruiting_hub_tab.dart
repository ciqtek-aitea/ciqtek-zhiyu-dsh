import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../l10n/app_localizations.dart';
import '../state/providers.dart';
import '../state/recruiting_state.dart';
import 'computers_page.dart';
import 'home.dart';
import 'recruiting_batches_view.dart';
import 'zhiyu_embed_view.dart';

/// Unified Tab 2: Top 54px dual-segment bar (`校准台 [N] | 知遇`) + right slot (`ComputerPill` or `24×7 直连`).
///
/// Strictly NOT wrapped in [ConnectedTab], so the Zhiyu segment remains 24x7 usable even when the HR desktop
/// computer is offline, asleep, or disconnected.
class RecruitingHubTab extends ConsumerStatefulWidget {
  const RecruitingHubTab({super.key});

  @override
  ConsumerState<RecruitingHubTab> createState() => _RecruitingHubTabState();
}

class _RecruitingHubTabState extends ConsumerState<RecruitingHubTab> {
  bool _zhiyuMounted = false;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final segment = ref.watch(recruitingSegmentProvider);
    final targetBatch = ref.watch(zhiyuTargetBatchProvider);
    final unreviewed = ref.watch(recruitingUnreviewedCountProvider);
    final activeName = ref.watch(computersProvider.select((c) => c.value?.active?.name ?? ''));
    final isDark = Theme.of(context).brightness == Brightness.dark;

    if (!_zhiyuMounted && (segment == RecruitingSegment.zhiyu || (targetBatch != null && targetBatch.isNotEmpty))) {
      _zhiyuMounted = true;
    }

    return SafeArea(
      bottom: false,
      child: Column(
        children: [
          Container(
            height: 54,
            padding: const EdgeInsets.fromLTRB(10, 0, 10, 0),
            color: cs.surface,
            child: Row(
              children: [
                // Dual-segment iOS pill switcher: 校准台 [N] | 知遇
                Flexible(
                  flex: 0,
                  child: Container(
                    padding: const EdgeInsets.all(3),
                    decoration: BoxDecoration(
                      color: cs.surfaceContainerHigh,
                      borderRadius: BorderRadius.circular(999),
                    ),
                    child: Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        _SegmentPill(
                          label: l.tabCalibration,
                          badge: unreviewed > 0 ? unreviewed : null,
                          active: segment == RecruitingSegment.calibration,
                          onTap: () => ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.calibration),
                        ),
                        const SizedBox(width: 2),
                        _SegmentPill(
                          label: l.segmentZhiyu,
                          active: segment == RecruitingSegment.zhiyu,
                          onTap: () => ref.read(recruitingSegmentProvider.notifier).select(RecruitingSegment.zhiyu),
                        ),
                      ],
                    ),
                  ),
                ),
                const SizedBox(width: 6),
                Expanded(
                  child: Align(
                    alignment: Alignment.centerRight,
                    child: segment == RecruitingSegment.zhiyu
                        ? Container(
                            height: 28,
                            padding: const EdgeInsets.symmetric(horizontal: 9),
                            decoration: BoxDecoration(
                              color: isDark ? const Color(0x2434D399) : const Color(0xFFE7F7EE),
                              borderRadius: BorderRadius.circular(999),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                const SizedBox(
                                  width: 7,
                                  height: 7,
                                  child: DecoratedBox(
                                    decoration: BoxDecoration(color: Color(0xFF30B566), shape: BoxShape.circle),
                                  ),
                                ),
                                const SizedBox(width: 5),
                                Flexible(
                                  child: Text(
                                    l.zhiyuDirect247,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      fontWeight: FontWeight.w600,
                                      color: isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D),
                                    ),
                                  ),
                                ),
                              ],
                            ),
                          )
                        : ComputerPill(
                            name: activeName,
                            onTap: () => openComputers(context),
                          ),
                  ),
                ),
              ],
            ),
          ),
          Expanded(
            child: IndexedStack(
              index: segment == RecruitingSegment.calibration ? 0 : 1,
              children: [
                const RecruitingBatchesView(),
                if (_zhiyuMounted)
                  ZhiyuEmbedView(isVisible: segment == RecruitingSegment.zhiyu)
                else
                  const SizedBox.shrink(),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _SegmentPill extends StatelessWidget {
  const _SegmentPill({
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
    return Material(
      color: active ? cs.surfaceContainerLowest : Colors.transparent,
      borderRadius: BorderRadius.circular(999),
      elevation: active ? 0.5 : 0,
      shadowColor: Colors.black26,
      child: InkWell(
        borderRadius: BorderRadius.circular(999),
        onTap: onTap,
        child: Container(
          height: 30,
          padding: const EdgeInsets.symmetric(horizontal: 8),
          alignment: Alignment.center,
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Text(
                label,
                style: TextStyle(
                  fontSize: 12.5,
                  fontWeight: FontWeight.w600,
                  color: active ? cs.onSurface : cs.onSurfaceVariant,
                ),
              ),
              if (badge != null && badge! > 0) ...[
                const SizedBox(width: 5),
                Container(
                  constraints: const BoxConstraints(minWidth: 18),
                  height: 17,
                  padding: const EdgeInsets.symmetric(horizontal: 5),
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: cs.primaryContainer,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Text(
                    '$badge',
                    style: TextStyle(
                      fontSize: 11,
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

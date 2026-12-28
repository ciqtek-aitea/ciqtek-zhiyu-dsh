import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/job_prompt_models.dart';
import '../l10n/app_localizations.dart';
import '../state/job_prompts_state.dart';
import '../state/recruiting_state.dart';
import 'job_prompt_detail_page.dart';
import 'job_prompts_list_page.dart';
import 'theme.dart';

/// Compact 40px kRadius=14 entry bar mounted inside `RecruitingBatchesView` `_FilterHeader`.
/// Strictly never crowds the 40px top 3-segment capsule bar.
class JobPromptsEntryBar extends ConsumerWidget {
  const JobPromptsEntryBar({
    super.key,
    required this.selectedJobTitle,
    required this.selectedPlatform,
    required this.selectedAccountScope,
    required this.isOffline,
  });

  final String selectedJobTitle;
  final String selectedPlatform;
  final String selectedAccountScope;
  final bool isOffline;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l = AppLocalizations.of(context);
    final cs = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;
    final state = ref.watch(jobPromptsProvider);

    final matchedEntry = (!state.unsupportedLegacyDesktop && selectedJobTitle.trim().isNotEmpty)
        ? state.findByJobTitle(
            selectedJobTitle,
            platform: selectedPlatform,
            accountScope: selectedAccountScope,
          )
        : null;

    final warnColor = isDark ? const Color(0xFFF5A524) : const Color(0xFFC97A0A);
    final okColor = isDark ? const Color(0xFF6EE7B7) : const Color(0xFF15733D);

    final Color dotColor;
    final String summaryText;
    if (state.unsupportedLegacyDesktop) {
      dotColor = cs.outline;
      summaryText = l.jobPromptsEntryLegacyHint;
    } else if (isOffline) {
      dotColor = warnColor;
      summaryText = l.jobPromptsEntryOfflineHint;
    } else if (matchedEntry != null) {
      dotColor = matchedEntry.needsAttention ? warnColor : okColor;
      final statusStr = _shortStatus(l, matchedEntry);
      final ver = matchedEntry.version > 0 ? ' v${matchedEntry.version}' : '';
      summaryText = l.jobPromptsEntryDirectJump(matchedEntry.jobTitle, '$statusStr$ver');
    } else if (state.summary.needsAttentionCount > 0) {
      dotColor = warnColor;
      summaryText = l.jobPromptsEntryNeedsAttention(state.summary.needsAttentionCount);
    } else if (state.loadedOnce && state.entries.isNotEmpty) {
      dotColor = okColor;
      summaryText = l.jobPromptsEntryAllReady;
    } else {
      dotColor = cs.primary;
      summaryText = l.jobPromptsTitle;
    }

    void openList() {
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => const JobPromptsListPage(),
        ),
      );
    }

    void openDirect(MobileJobPromptEntry entry) {
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => JobPromptDetailPage(
            initialEntry: entry,
            isOfflineSnapshot: isOffline || ref.read(recruitingApiProvider) == null,
            snapshotSyncedAt: state.lastSyncedAt,
          ),
        ),
      );
    }

    return Material(
      key: const Key('job_prompts_entry_bar'),
      color: cs.surfaceContainerLowest,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(kRadius),
        side: BorderSide(color: cs.outlineVariant, width: 0.7),
      ),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: matchedEntry != null ? () => openDirect(matchedEntry) : openList,
        child: SizedBox(
          height: 40,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 11),
            child: Row(
              children: [
                Icon(Icons.tune_rounded, size: 16, color: cs.primary),
                const SizedBox(width: 7),
                if (matchedEntry == null)
                  Expanded(
                    child: Text.rich(
                      TextSpan(
                        children: [
                          TextSpan(
                            text: l.jobPromptsTitle,
                            style: TextStyle(
                              fontSize: 12.5,
                              fontWeight: FontWeight.w600,
                              color: cs.onSurface,
                            ),
                          ),
                          WidgetSpan(
                            alignment: PlaceholderAlignment.middle,
                            child: Padding(
                              padding: const EdgeInsets.symmetric(horizontal: 6),
                              child: Container(
                                width: 6,
                                height: 6,
                                decoration: BoxDecoration(color: dotColor, shape: BoxShape.circle),
                              ),
                            ),
                          ),
                          TextSpan(
                            text: summaryText,
                            style: TextStyle(
                              fontSize: 12,
                              fontWeight: FontWeight.w500,
                              color: (state.summary.needsAttentionCount > 0 || isOffline)
                                  ? dotColor
                                  : cs.onSurfaceVariant,
                              fontFeatures: const [FontFeature.tabularFigures()],
                            ),
                          ),
                        ],
                      ),
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  )
                else ...[
                  Container(
                    width: 6,
                    height: 6,
                    decoration: BoxDecoration(color: dotColor, shape: BoxShape.circle),
                  ),
                  const SizedBox(width: 5),
                  Expanded(
                    child: Text(
                      summaryText,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 12,
                        fontWeight: FontWeight.w600,
                        color: cs.onSurface,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ),
                ],
                if (matchedEntry != null) ...[
                  const SizedBox(width: 6),
                  InkWell(
                    key: const Key('job_prompts_entry_all_link'),
                    borderRadius: BorderRadius.circular(8),
                    onTap: openList,
                    child: Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 4),
                      child: Text(
                        l.jobPromptsEntryAllLink,
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: cs.primary,
                        ),
                      ),
                    ),
                  ),
                ] else ...[
                  const SizedBox(width: 6),
                  Text(
                    l.jobPromptsEntryManage,
                    maxLines: 1,
                    softWrap: false,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      color: cs.primary,
                    ),
                  ),
                  Icon(Icons.chevron_right_rounded, size: 16, color: cs.primary),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  String _shortStatus(AppLocalizations l, MobileJobPromptEntry e) {
    if (e.isMissingPrompt) return l.jobPromptsStatusMissing;
    return switch (e.calibrationStatus) {
      'calibrated' => l.jobPromptsStatusCalibrated,
      'calibrating' => l.jobPromptsStatusCalibrating,
      _ => l.jobPromptsStatusDraft,
    };
  }
}

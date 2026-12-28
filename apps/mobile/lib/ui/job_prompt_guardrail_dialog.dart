import 'package:material_ui/material_ui.dart';

import 'theme.dart';

enum GuardrailActionVariant {
  primary,
  secondary,
  destructiveSecondary,
  tertiary,
  destructiveTertiary,
}

class GuardrailDialogAction<T> {
  const GuardrailDialogAction({
    this.key,
    required this.label,
    required this.value,
    this.variant = GuardrailActionVariant.secondary,
  });

  final Key? key;
  final String label;
  final T value;
  final GuardrailActionVariant variant;
}

/// Unified 22px rounded guardrail modal matching Stage 1.5 UI/UX Spec §3.6:
/// - 22px rounded surface (`surfaceContainerLowest`, no M3 tint)
/// - 17px w600 natural-wrapping title
/// - Full-width vertically stacked kRadius=14px buttons with >=44px touch targets
Future<T?> showJobPromptGuardrailDialog<T>({
  required BuildContext context,
  required Key dialogKey,
  required String title,
  required Widget content,
  required List<GuardrailDialogAction<T>> actions,
}) {
  return showDialog<T>(
    context: context,
    builder: (ctx) {
      final cs = Theme.of(ctx).colorScheme;
      final tt = Theme.of(ctx).textTheme;
      final btnShape = RoundedRectangleBorder(borderRadius: BorderRadius.circular(kRadius));

      Widget buildButton(GuardrailDialogAction<T> action) {
        switch (action.variant) {
          case GuardrailActionVariant.primary:
            return SizedBox(
              height: 44,
              child: FilledButton(
                key: action.key,
                style: FilledButton.styleFrom(
                  minimumSize: const Size.fromHeight(44),
                  shape: btnShape,
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                ),
                onPressed: () => Navigator.of(ctx).pop(action.value),
                child: Text(
                  action.label,
                  textAlign: TextAlign.center,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
                ),
              ),
            );
          case GuardrailActionVariant.secondary:
          case GuardrailActionVariant.destructiveSecondary:
            final isDestructive = action.variant == GuardrailActionVariant.destructiveSecondary;
            return SizedBox(
              height: 44,
              child: OutlinedButton(
                key: action.key,
                style: OutlinedButton.styleFrom(
                  minimumSize: const Size.fromHeight(44),
                  shape: btnShape,
                  foregroundColor: isDestructive ? cs.error : cs.onSurface,
                  side: BorderSide(
                    color: isDestructive
                        ? cs.error.withValues(alpha: 0.45)
                        : cs.outlineVariant,
                  ),
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                ),
                onPressed: () => Navigator.of(ctx).pop(action.value),
                child: Text(
                  action.label,
                  textAlign: TextAlign.center,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
                ),
              ),
            );
          case GuardrailActionVariant.tertiary:
          case GuardrailActionVariant.destructiveTertiary:
            final isDestructive = action.variant == GuardrailActionVariant.destructiveTertiary;
            return SizedBox(
              height: 44,
              child: TextButton(
                key: action.key,
                style: TextButton.styleFrom(
                  minimumSize: const Size.fromHeight(44),
                  shape: btnShape,
                  foregroundColor: isDestructive ? cs.error : cs.onSurfaceVariant,
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                ),
                onPressed: () => Navigator.of(ctx).pop(action.value),
                child: Text(
                  action.label,
                  textAlign: TextAlign.center,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600),
                ),
              ),
            );
        }
      }

      return Dialog(
        key: dialogKey,
        backgroundColor: cs.surfaceContainerLowest,
        surfaceTintColor: Colors.transparent,
        insetPadding: const EdgeInsets.symmetric(horizontal: 24, vertical: 24),
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(22)),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 22, 20, 16),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                title,
                style: tt.titleMedium?.copyWith(
                  fontSize: 17,
                  fontWeight: FontWeight.w600,
                  height: 1.35,
                  color: cs.onSurface,
                ),
              ),
              const SizedBox(height: 10),
              DefaultTextStyle.merge(
                style: tt.bodyMedium?.copyWith(
                      fontSize: 14,
                      height: 1.5,
                      color: cs.onSurfaceVariant,
                    ) ??
                    TextStyle(fontSize: 14, height: 1.5, color: cs.onSurfaceVariant),
                child: content,
              ),
              const SizedBox(height: 18),
              for (var i = 0; i < actions.length; i++) ...[
                if (i > 0) const SizedBox(height: 8),
                buildButton(actions[i]),
              ],
            ],
          ),
        ),
      );
    },
  );
}

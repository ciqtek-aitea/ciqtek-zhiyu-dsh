import 'package:material_ui/material_ui.dart';

/// The app's look: Harness's blue on calm neutral greys, content on white rounded cards over a grey page (dark: lifted
/// greys over near black), as iOS groups its lists. Colours come from the scheme's roles only, so screens stay in step:
///
/// - `surface`: the page; `surfaceContainerLowest`: cards, sheets, the tab bar; `surfaceContainerHigh`: fills of chips,
///   fields and bubbles; `outlineVariant`: hairlines.
/// - `primary`: the brand, for what can be tapped and what is selected; `primaryContainer`: its light tint.
const kBrand = Color(0xFF4D6BFE);

/// Corner radius of a card, a field, a button.
const kRadius = 14.0;

ColorScheme _scheme(Brightness b) {
  final light = b == Brightness.light;
  final base = ColorScheme.fromSeed(seedColor: kBrand, brightness: b, dynamicSchemeVariant: DynamicSchemeVariant.fidelity);
  return light
      ? base.copyWith(
          primary: kBrand,
          onPrimary: Colors.white,
          primaryContainer: const Color(0xFFE9EDFF),
          onPrimaryContainer: const Color(0xFF2440C8),
          secondary: const Color(0xFF5F6673),
          secondaryContainer: const Color(0xFFE9EDFF),
          onSecondaryContainer: const Color(0xFF2440C8),
          surface: const Color(0xFFF3F4F7),
          onSurface: const Color(0xFF1A1C21),
          onSurfaceVariant: const Color(0xFF5E6470),
          surfaceContainerLowest: Colors.white,
          surfaceContainerLow: const Color(0xFFF9FAFB),
          surfaceContainer: const Color(0xFFEEF0F3),
          surfaceContainerHigh: const Color(0xFFEAECF0),
          surfaceContainerHighest: const Color(0xFFE2E5EA),
          outline: const Color(0xFF8A909B),
          outlineVariant: const Color(0xFFE3E5EA),
          error: const Color(0xFFE5484D),
          onError: Colors.white,
          errorContainer: const Color(0xFFFDECEC),
          onErrorContainer: const Color(0xFFB4232A),
          surfaceTint: Colors.transparent,
        )
      : base.copyWith(
          primary: const Color(0xFF6E86FF),
          onPrimary: Colors.white,
          primaryContainer: const Color(0xFF222C5C),
          onPrimaryContainer: const Color(0xFFD6DDFF),
          secondary: const Color(0xFFA3A8B3),
          secondaryContainer: const Color(0xFF222C5C),
          onSecondaryContainer: const Color(0xFFD6DDFF),
          surface: const Color(0xFF0F1013),
          onSurface: const Color(0xFFECEDEF),
          onSurfaceVariant: const Color(0xFFA2A7B1),
          surfaceContainerLowest: const Color(0xFF1A1C21),
          surfaceContainerLow: const Color(0xFF16171B),
          surfaceContainer: const Color(0xFF1F2126),
          surfaceContainerHigh: const Color(0xFF262930),
          surfaceContainerHighest: const Color(0xFF2F323A),
          outline: const Color(0xFF6E7480),
          outlineVariant: const Color(0xFF2B2E35),
          error: const Color(0xFFFF6369),
          onError: Colors.white,
          errorContainer: const Color(0xFF3B1719),
          onErrorContainer: const Color(0xFFFFB4B6),
          surfaceTint: Colors.transparent,
        );
}

/// Material's default type spaces letters out (0.1 to 0.5) and sizes for Android; tighter here, at iOS's sizes.
TextTheme _text(TextTheme t) {
  TextStyle? s(TextStyle? x, double size, FontWeight w, {double? height}) => x?.copyWith(fontSize: size, fontWeight: w, letterSpacing: 0, height: height);
  return t.copyWith(
    displaySmall: s(t.displaySmall, 32, FontWeight.w700),
    headlineMedium: s(t.headlineMedium, 28, FontWeight.w700),
    headlineSmall: s(t.headlineSmall, 24, FontWeight.w700),
    titleLarge: s(t.titleLarge, 20, FontWeight.w700),
    titleMedium: s(t.titleMedium, 17, FontWeight.w600),
    titleSmall: s(t.titleSmall, 15, FontWeight.w600),
    bodyLarge: s(t.bodyLarge, 16, FontWeight.w400, height: 1.4),
    bodyMedium: s(t.bodyMedium, 15, FontWeight.w400, height: 1.4),
    bodySmall: s(t.bodySmall, 13, FontWeight.w400, height: 1.35),
    labelLarge: s(t.labelLarge, 15, FontWeight.w600),
    labelMedium: s(t.labelMedium, 13, FontWeight.w500),
    labelSmall: s(t.labelSmall, 11.5, FontWeight.w500),
  );
}

ThemeData appTheme(Brightness b) {
  final cs = _scheme(b);
  final base = ThemeData(colorScheme: cs, useMaterial3: true);
  final text = _text(base.textTheme);
  final round = RoundedRectangleBorder(borderRadius: BorderRadius.circular(kRadius));
  const buttonSize = Size(0, 44);
  final noSplash = WidgetStateProperty.all(Colors.transparent);
  return base.copyWith(
    textTheme: text,
    scaffoldBackgroundColor: cs.surface,
    splashFactory: InkRipple.splashFactory,
    appBarTheme: AppBarTheme(
      backgroundColor: cs.surface,
      foregroundColor: cs.onSurface,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      scrolledUnderElevation: 0,
      centerTitle: true,
      titleTextStyle: text.titleMedium?.copyWith(color: cs.onSurface),
    ),
    navigationBarTheme: NavigationBarThemeData(
      backgroundColor: cs.surfaceContainerLowest,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      height: 60,
      indicatorColor: Colors.transparent,
      overlayColor: noSplash,
      labelBehavior: NavigationDestinationLabelBehavior.alwaysShow,
      iconTheme: WidgetStateProperty.resolveWith((s) => IconThemeData(size: 25, color: s.contains(WidgetState.selected) ? cs.primary : cs.onSurfaceVariant)),
      labelTextStyle: WidgetStateProperty.resolveWith(
        (s) => TextStyle(fontSize: 11.5, letterSpacing: 0, fontWeight: s.contains(WidgetState.selected) ? FontWeight.w600 : FontWeight.w500, color: s.contains(WidgetState.selected) ? cs.primary : cs.onSurfaceVariant),
      ),
    ),
    cardTheme: CardThemeData(color: cs.surfaceContainerLowest, surfaceTintColor: Colors.transparent, elevation: 0, margin: EdgeInsets.zero, shape: round),
    chipTheme: ChipThemeData(
      shape: const StadiumBorder(),
      side: BorderSide.none,
      showCheckmark: false,
      backgroundColor: cs.surfaceContainerLowest,
      selectedColor: cs.primary,
      secondarySelectedColor: cs.primary,
      labelStyle: text.labelMedium?.copyWith(color: cs.onSurface),
      secondaryLabelStyle: text.labelMedium?.copyWith(color: cs.onPrimary),
      padding: const EdgeInsets.symmetric(horizontal: 4),
    ),
    tabBarTheme: TabBarThemeData(
      indicator: BoxDecoration(color: cs.primary, borderRadius: BorderRadius.circular(99)),
      indicatorSize: TabBarIndicatorSize.tab,
      dividerColor: Colors.transparent,
      labelColor: cs.onPrimary,
      unselectedLabelColor: cs.onSurfaceVariant,
      labelStyle: text.labelLarge?.copyWith(fontSize: 14),
      unselectedLabelStyle: text.labelLarge?.copyWith(fontSize: 14, fontWeight: FontWeight.w500),
      labelPadding: const EdgeInsets.symmetric(horizontal: 14),
      overlayColor: noSplash,
      splashFactory: NoSplash.splashFactory,
      tabAlignment: TabAlignment.start,
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(minimumSize: buttonSize, shape: round, textStyle: text.labelLarge, padding: const EdgeInsets.symmetric(horizontal: 18)),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        minimumSize: buttonSize,
        shape: round,
        textStyle: text.labelLarge,
        foregroundColor: cs.onSurface,
        backgroundColor: cs.surfaceContainerLowest,
        side: BorderSide(color: cs.outlineVariant),
        padding: const EdgeInsets.symmetric(horizontal: 16),
      ),
    ),
    textButtonTheme: TextButtonThemeData(style: TextButton.styleFrom(shape: round, textStyle: text.labelLarge)),
    iconButtonTheme: IconButtonThemeData(style: IconButton.styleFrom(foregroundColor: cs.onSurface)),
    floatingActionButtonTheme: FloatingActionButtonThemeData(
      backgroundColor: cs.primary,
      foregroundColor: cs.onPrimary,
      elevation: 3,
      focusElevation: 3,
      hoverElevation: 4,
      highlightElevation: 2,
      shape: const StadiumBorder(),
      extendedTextStyle: text.labelLarge,
    ),
    inputDecorationTheme: InputDecorationTheme(
      filled: true,
      fillColor: cs.surfaceContainerLowest,
      contentPadding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
      border: OutlineInputBorder(borderRadius: BorderRadius.circular(kRadius), borderSide: BorderSide(color: cs.outlineVariant)),
      enabledBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(kRadius), borderSide: BorderSide(color: cs.outlineVariant)),
      focusedBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(kRadius), borderSide: BorderSide(color: cs.primary, width: 1.5)),
      errorBorder: OutlineInputBorder(borderRadius: BorderRadius.circular(kRadius), borderSide: BorderSide(color: cs.error)),
      hintStyle: TextStyle(color: cs.outline),
    ),
    snackBarTheme: SnackBarThemeData(
      behavior: SnackBarBehavior.floating,
      backgroundColor: b == Brightness.light ? const Color(0xFF22252B) : const Color(0xFF33363E),
      contentTextStyle: text.bodyMedium?.copyWith(color: Colors.white),
      shape: round,
      insetPadding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
    ),
    dialogTheme: DialogThemeData(backgroundColor: cs.surfaceContainerLowest, surfaceTintColor: Colors.transparent, shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(22))),
    bottomSheetTheme: BottomSheetThemeData(
      backgroundColor: cs.surfaceContainerLowest,
      surfaceTintColor: Colors.transparent,
      dragHandleColor: cs.outlineVariant,
      shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(22))),
    ),
    popupMenuTheme: PopupMenuThemeData(color: cs.surfaceContainerLowest, surfaceTintColor: Colors.transparent, shape: round, elevation: 6),
    dividerTheme: DividerThemeData(color: cs.outlineVariant, thickness: 1, space: 1),
    listTileTheme: ListTileThemeData(iconColor: cs.onSurfaceVariant, titleTextStyle: text.bodyLarge?.copyWith(color: cs.onSurface), subtitleTextStyle: text.bodySmall?.copyWith(color: cs.onSurfaceVariant)),
    progressIndicatorTheme: ProgressIndicatorThemeData(color: cs.primary, linearTrackColor: cs.surfaceContainerHigh),
    badgeTheme: BadgeThemeData(backgroundColor: cs.error, textColor: cs.onError),
    switchTheme: SwitchThemeData(
      trackOutlineColor: WidgetStateProperty.all(Colors.transparent),
      thumbColor: WidgetStateProperty.all(Colors.white),
      trackColor: WidgetStateProperty.resolveWith((s) => s.contains(WidgetState.selected) ? const Color(0xFF34C759) : cs.surfaceContainerHighest),
    ),
  );
}

/// A white rounded group on the grey page, as iOS groups a list: [children] one under another, hairlines between.
class Group extends StatelessWidget {
  const Group({super.key, required this.children, this.margin = const EdgeInsets.symmetric(horizontal: 16), this.dividers = true, this.indent = 16});

  final List<Widget> children;
  final EdgeInsetsGeometry margin;
  final bool dividers;

  /// Where the hairline between two rows starts.
  final double indent;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Padding(
      padding: margin,
      // A Material, so rows in it show their taps.
      child: Material(
        color: cs.surfaceContainerLowest,
        borderRadius: BorderRadius.circular(kRadius),
        clipBehavior: Clip.antiAlias,
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          for (var i = 0; i < children.length; i++) ...[
            if (i > 0 && dividers) Divider(indent: indent, height: 1),
            children[i],
          ],
        ]),
      ),
    );
  }
}

/// The small grey heading over a [Group].
class GroupHeader extends StatelessWidget {
  const GroupHeader(this.text, {super.key, this.trailing});

  final String text;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return Padding(
      padding: const EdgeInsets.fromLTRB(32, 20, 24, 6),
      child: Row(children: [
        Expanded(child: Text(text, style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: cs.onSurfaceVariant))),
        ?trailing,
      ]),
    );
  }
}

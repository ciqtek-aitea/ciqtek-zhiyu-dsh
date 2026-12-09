import 'dart:async';

import 'package:cupertino_ui/cupertino_ui.dart' show GlobalCupertinoLocalizations;
import 'package:flutter_localizations/flutter_localizations.dart' show GlobalWidgetsLocalizations;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import '../core/resume_cache_manager.dart';
import '../l10n/app_localizations.dart';
import '../push/push_state.dart';
import '../state/providers.dart';
import 'home.dart';
import 'oneid_gate_page.dart';
import 'theme.dart';

class DshBotsApp extends StatelessWidget {
  const DshBotsApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      // Off: the screenshots for the stores are taken from debug runs on the simulator.
      debugShowCheckedModeBanner: false,
      onGenerateTitle: (context) => AppLocalizations.of(context).appTitle,
      theme: appTheme(Brightness.light),
      darkTheme: appTheme(Brightness.dark),
      localizationsDelegates: const [
        AppLocalizations.delegate,
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      supportedLocales: AppLocalizations.supportedLocales,
      home: const OneIdAuthGate(child: LifecycleGate(child: HomeShell())),
    );
  }
}

/// Tells the providers when the app comes and goes: polling stops in the background, and a dropped link is opened
/// again on return.
class LifecycleGate extends ConsumerStatefulWidget {
  const LifecycleGate({super.key, required this.child});

  final Widget child;

  @override
  ConsumerState<LifecycleGate> createState() => _LifecycleGateState();
}

class _LifecycleGateState extends ConsumerState<LifecycleGate> {
  late final AppLifecycleListener _listener;

  @override
  void initState() {
    super.initState();
    _listener = AppLifecycleListener(
      onResume: () {
        ref.read(foregroundProvider.notifier).set(true);
        ref.read(connectionProvider.notifier).ensureAlive();
        unawaited(ref.read(resumeCacheManagerProvider).onAppResumed());
      },
      onHide: () {
        ref.read(foregroundProvider.notifier).set(false);
        ref.read(resumeCacheManagerProvider).onAppBackgrounded();
      },
      onPause: () {
        ref.read(foregroundProvider.notifier).set(false);
        ref.read(resumeCacheManagerProvider).onAppBackgrounded();
      },
    );
  }

  @override
  void dispose() {
    _listener.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    ref.watch(pushShowingProvider);
    return widget.child;
  }
}

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:material_ui/material_ui.dart';

import 'ui/app.dart';

void main() {
  runApp(
    // No automatic retries: a failed connection shows why, and the person (or coming back to the app) retries.
    ProviderScope(retry: (_, _) => null, child: const DshBotsApp()),
  );
}

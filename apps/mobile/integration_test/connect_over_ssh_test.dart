// Runs on a simulator or a phone against a real Harness, through the real screens:
//   flutter test integration_test/connect_over_ssh_test.dart -d <device> \
//     --dart-define=SSH_HOST=127.0.0.1 --dart-define=SSH_PORT=22 --dart-define=SSH_USER=<user> \
//     --dart-define=SSH_KEY_B64=<base64 of a private key the computer accepts>
// It adds the computer with an imported key, connects, and waits for the bot list.
import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';

import 'ssh_connect.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('add a computer over SSH and see its bots', (tester) async {
    if (!haveComputer) {
      markTestSkipped('pass SSH_HOST, SSH_USER and SSH_KEY_B64');
      return;
    }
    await connectOverSsh(tester);
    expect(find.text(expectBot), findsWidgets);
    await hold(tester, const Duration(seconds: holdSeconds));
  });
}

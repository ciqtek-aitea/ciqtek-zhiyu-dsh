/// The app's "now". `--dart-define=CLOCK=09:41` moves it to that time today, for screenshots: the simulator's status
/// bar always reads 9:41, and times in the app ("5 minutes ago", the demo's story) should agree with it.
DateTime appNow() => DateTime.now().add(_shift);

final Duration _shift = () {
  final m = RegExp(r'^(\d{1,2}):(\d{2})$').firstMatch(const String.fromEnvironment('CLOCK'));
  if (m == null) return Duration.zero;
  final now = DateTime.now();
  return DateTime(now.year, now.month, now.day, int.parse(m[1]!), int.parse(m[2]!)).difference(now);
}();

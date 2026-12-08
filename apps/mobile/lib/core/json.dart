// Lenient reading of the Host's JSON: an unknown or missing field reads as empty, never as an error.

String jStr(Object? v) => v is String ? v : '';
int jInt(Object? v) => v is int ? v : (v is num && v.isFinite ? v.toInt() : 0);
bool jTrue(Object? v) => v == true;
Map<String, Object?> jMap(Object? v) => v is Map ? v.cast<String, Object?>() : const {};
List<Object?> jList(Object? v) => v is List ? v : const [];
List<String> jStrings(Object? v) => [for (final x in jList(v)) if (x is String) x];

/// A time the Host sends as ms (or an ISO string, in old rows), as ms; 0 when unreadable.
int jMs(Object? v) {
  if (v is num && v.isFinite) return v.toInt();
  if (v is String && v.isNotEmpty) return DateTime.tryParse(v)?.millisecondsSinceEpoch ?? int.tryParse(v) ?? 0;
  return 0;
}

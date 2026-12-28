enum DiffLineType { same, add, remove }

class DiffLine {
  const DiffLine({
    required this.type,
    required this.text,
    this.oldLineNo,
    this.newLineNo,
  });

  final DiffLineType type;
  final String text;
  final int? oldLineNo;
  final int? newLineNo;
}

class DiffStats {
  const DiffStats({
    required this.added,
    required this.removed,
    required this.unchanged,
  });

  final int added;
  final int removed;
  final int unchanged;
}

/// Computes a clean single-column line diff between [beforeText] and [afterText]
/// matching desktop `computeLineDiff` (LCS with deterministic fallback on very long inputs).
List<DiffLine> computeLineDiff(String beforeText, String afterText) {
  final beforeLines = beforeText.replaceAll('\r\n', '\n').split('\n');
  final afterLines = afterText.replaceAll('\r\n', '\n').split('\n');
  final n = beforeLines.length;
  final m = afterLines.length;

  // Guard against quadratic blowup on huge inputs
  if (n * m > 120000) {
    final out = <DiffLine>[];
    for (var i = 0; i < n; i++) {
      out.add(DiffLine(type: DiffLineType.remove, text: beforeLines[i], oldLineNo: i + 1));
    }
    for (var j = 0; j < m; j++) {
      out.add(DiffLine(type: DiffLineType.add, text: afterLines[j], newLineNo: j + 1));
    }
    return out;
  }

  final dp = List<List<int>>.generate(n + 1, (_) => List<int>.filled(m + 1, 0));
  for (var i = n - 1; i >= 0; i--) {
    for (var j = m - 1; j >= 0; j--) {
      if (beforeLines[i] == afterLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  final result = <DiffLine>[];
  var i = 0;
  var j = 0;
  while (i < n && j < m) {
    if (beforeLines[i] == afterLines[j]) {
      result.add(DiffLine(type: DiffLineType.same, text: beforeLines[i], oldLineNo: i + 1, newLineNo: j + 1));
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.add(DiffLine(type: DiffLineType.remove, text: beforeLines[i], oldLineNo: i + 1));
      i++;
    } else {
      result.add(DiffLine(type: DiffLineType.add, text: afterLines[j], newLineNo: j + 1));
      j++;
    }
  }
  while (i < n) {
    result.add(DiffLine(type: DiffLineType.remove, text: beforeLines[i], oldLineNo: i + 1));
    i++;
  }
  while (j < m) {
    result.add(DiffLine(type: DiffLineType.add, text: afterLines[j], newLineNo: j + 1));
    j++;
  }
  return result;
}

DiffStats summarizeDiffStats(List<DiffLine> lines) {
  var added = 0;
  var removed = 0;
  var unchanged = 0;
  for (final l in lines) {
    switch (l.type) {
      case DiffLineType.add:
        added++;
      case DiffLineType.remove:
        removed++;
      case DiffLineType.same:
        unchanged++;
    }
  }
  return DiffStats(added: added, removed: removed, unchanged: unchanged);
}

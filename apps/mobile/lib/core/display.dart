import '../l10n/app_localizations.dart';
import 'models.dart';

final _han = RegExp(r'[一-鿿]');

/// The letters on an initials avatar, as the panel derives them (`initialsOf` in lib/store.mjs): the first letters of
/// the first two words ("Data Scout" → DS), a camelCase word's capitals ("DataBot" → DB), else its first two letters
/// ("Atlas" → AT). The panel gives Han names pinyin initials ("研究员" → YJ) through a pinyin collator Dart lacks, so
/// here they keep their first two characters ("研究").
String initialsOf(String name) {
  final text = name.trim();
  if (text.isEmpty) return '?';
  final chars = text.runes.map(String.fromCharCode).toList();
  if (_han.hasMatch(chars.first)) return chars.where(_han.hasMatch).take(2).join();
  final words = text.split(RegExp(r'[\s_\-·.]+')).where((w) => w.isNotEmpty).toList();
  if (words.isEmpty) return chars.first;
  String first(String w) => String.fromCharCode(w.runes.first).toUpperCase();
  if (words.length >= 2) return first(words[0]) + first(words[1]);
  final w = words.first.runes.map(String.fromCharCode).toList();
  if (RegExp(r'^[A-Za-z]').hasMatch(w.first)) {
    final caps = [for (var i = 1; i < w.length; i++) if (RegExp(r'[A-Z]').hasMatch(w[i])) w[i]];
    return (w.first + (caps.isNotEmpty ? caps.first : (w.length > 1 ? w[1] : ''))).toUpperCase();
  }
  return w.first;
}

/// An avatar's letters: its own text, else derived from the name.
String avatarLetters(Bot b) {
  if (b.avatar.text.trim().isNotEmpty) return b.avatar.text.trim();
  // The Host's letters (pinyin initials for Han names), else our own guess.
  if (b.initials.trim().isNotEmpty) return b.initials.trim();
  return initialsOf(b.name);
}

/// Tool names by what the panel says they do (`ACT_TOOLS` in client.js); an MCP tool counts by its last part.
const _actTools = <(String, String)>[
  (r'^(bash|pwsh|shell|sh|terminal|exec|run_command|execute_command)$', 'run'),
  (r'^(read|read_file|read_image|view|open_file|cat)$', 'read'),
  (r'^(edit|str_replace|str_replace_editor|str_replace_based_edit_tool|multi_edit|multiedit|apply_patch|patch|notebook_edit)$', 'edit'),
  (r'^(write|write_file|create_file)$', 'write'),
  (r'^(grep|glob|ls|find|search_files|list_files|list_directory|ripgrep)$', 'find'),
  (r'^bot_send_message$', 'send'),
  (r'^memory_search$', 'memory'),
  (r'^memory_(save|forget)$', 'remember'),
  (r'(^|_)search$|^websearch$', 'search'),
  (r'^(web_fetch|fetch|webfetch|browse|open_url)$', 'fetch'),
  (r'^ask_user_question$', 'ask'),
  (r'^generate_image$', 'draw'),
  (r'^(subagent|task|agent|wait_agent)$', 'helper'),
  (r'^(skill|load_skill)$', 'skill'),
  (r'^bot_reply$', 'reply'),
  (r'^bot_recall$', 'recall'),
  (r'^bot_(create|update|delete|list|ticket)$', 'team'),
  (r'^bot_schedule$', 'schedule'),
  (r'^(todo|todo_write|todowrite|plan)$', 'plan'),
  (r'^job_', 'job'),
  (r'^office_', 'office'),
];

/// What a tool call does, by the panel's word for it (`run`, `read`, … or `tool` for one it does not know).
String actOf(String tool) {
  final short = tool.toLowerCase().split('__').last;
  for (final (re, act) in _actTools) {
    if (RegExp(re).hasMatch(short)) return act;
  }
  return 'tool';
}

/// An activity in plain words, as the panel's `activityLine`.
String activityLine(AppLocalizations l, Activity a) {
  if (a.kind == 'writing') return l.actWriting;
  if (a.kind != 'tool') return l.actThinking;
  final detail = a.detail.trim();
  final act = actOf(a.tool);
  String pick(String Function(String) withDetail, String bare) => detail.isNotEmpty ? withDetail(detail) : bare;
  switch (act) {
    case 'send':
      if (detail.startsWith('@')) return l.actDelegate(detail);
      if (detail.startsWith('#')) return l.actFollowup(detail.substring(1));
      return l.actReport;
    case 'run':
      return pick(l.actRun, l.actRunBare);
    case 'read':
      return pick(l.actRead, l.actReadBare);
    case 'edit':
      return pick(l.actEdit, l.actEditBare);
    case 'write':
      return pick(l.actWrite, l.actWriteBare);
    case 'find':
      return pick(l.actFind, l.actFindBare);
    case 'search':
      return pick(l.actSearch, l.actSearchBare);
    case 'fetch':
      return pick(l.actFetch, l.actFetchBare);
    case 'helper':
      return pick(l.actHelper, l.actHelperBare);
    case 'skill':
      return pick(l.actSkill, l.actSkillBare);
    case 'memory':
      return pick(l.actMemory, l.actMemoryBare);
    case 'recall':
      return pick(l.actRecall, l.actRecallBare);
    case 'remember':
      return l.actRemember;
    case 'ask':
      return l.actAsk;
    case 'draw':
      return l.actDraw;
    case 'reply':
      return l.actReply;
    case 'team':
      return l.actTeam;
    case 'schedule':
      return l.actSchedule;
    case 'plan':
      return l.actPlan;
    case 'job':
      return l.actJob;
    case 'office':
      return l.actOffice;
    default:
      final name = a.tool.split('__').last;
      return l.actTool(name.isNotEmpty ? name : (a.tool.isNotEmpty ? a.tool : '?'));
  }
}

/// A group of the bot list: the dispatcher, a team, or the bots of no team.
class BotGroup {
  const BotGroup({required this.id, required this.bots, this.team});

  /// `desk` for the dispatcher, a team id, or empty for the bots of no team.
  final String id;
  final List<Bot> bots;
  final TeamView? team;

  bool get isDesk => id == 'desk';
  bool get isOther => id.isEmpty;
}

/// The bots grouped as the panel's rail does (`groupByTeam`): the dispatcher first, then each team in the order its
/// first bot comes (a team of your own with no bots yet after them), then the bots of no team; a team's lead first.
/// Null when nobody is in a team and there is no team of your own: then the list is flat.
List<BotGroup>? groupByTeam(BotsState s) {
  final own = s.teams.where((t) => t.custom).toList();
  if (!s.bots.any((b) => b.team.isNotEmpty) && own.isEmpty) return null;
  final ids = <String>[];
  final byId = <String, List<Bot>>{};
  for (final b in s.bots) {
    final id = b.isDispatcher ? 'desk' : b.team;
    if (!byId.containsKey(id)) ids.add(id);
    (byId[id] ??= []).add(b);
  }
  for (final t in own) {
    if (!byId.containsKey(t.id)) {
      ids.add(t.id);
      byId[t.id] = [];
    }
  }
  int rank(String id) => id == 'desk' ? 0 : (id.isEmpty ? 2 : 1);
  // Stable: teams keep their order (List.sort is not stable).
  final ordered = [for (final r in [0, 1, 2]) ...ids.where((id) => rank(id) == r)];
  final teams = {for (final t in s.teams) t.id: t};
  return [
    for (final id in ordered)
      BotGroup(
        id: id,
        bots: [...byId[id]!.where((b) => b.lead), ...byId[id]!.where((b) => !b.lead)],
        team: id.isEmpty || id == 'desk' ? null : teams[id],
      ),
  ];
}

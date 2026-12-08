// How a chat reads its timeline, as the panel does (client.js: MessageList, threadIndex, threadFacts, quoteFor,
// chatQuote, addedToTasks, isTraffic, selfTalk). Pure functions, so they are tested on their own.

import 'tasks.dart';
import 'timeline.dart';

/// A message between two bots (a delegation, a report, a DM), or a scheduled prompt: secondary traffic.
bool isTraffic(Message m) => m.kind == 'system' || ((m.kind == 'dm' || m.kind == 'report') && m.from != 'user' && m.to != 'user');

/// A bot's message to itself (work it hands itself): the chat leaves it out.
bool selfTalk(Message m) => isTraffic(m) && m.kind != 'system' && m.from.isNotEmpty && m.from == m.to;

/// The thread a message is in: the one it was put into (0.9), else the root it names, else ''.
String threadOf(Message m) => m.movedTo.isNotEmpty ? m.movedTo : (m.topic.isNotEmpty && m.topic != m.id ? m.topic : '');

/// A reply inside thread [root] (put there, or written there), not the root itself.
bool inThread(Message m, String root) => root.isNotEmpty && m.id != root && (m.topic == root || m.movedTo == root);

/// The status of a worker's report on a message, or ''.
String messageReport(Message m) => kReportStatuses.contains(m.status) ? m.status : '';

/// The stage a watchdog notice tells of (a task stuck, or failed for good), or ''.
String messageNotice(Message m) => m.kind == 'dm' && m.ticket.isNotEmpty && (m.status == 'stalled' || m.status == 'failed') ? m.status : '';

/// Markdown as one line of plain text, for a preview.
String plainPreview(String text) => text
    .replaceAll(RegExp(r'```[\s\S]*?```'), ' ')
    .replaceAllMapped(RegExp(r'!?\[([^\]]*)\]\([^)]*\)'), (m) => m[1]!)
    .replaceAll(RegExp(r'^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)', multiLine: true), '')
    .replaceAll(RegExp(r'(\*\*|__|~~|`)'), '')
    .replaceAll(RegExp(r'\s+'), ' ')
    .trim();

/// A short excerpt of a message, for a quote or a label.
String excerpt(String text, [int n = 48]) {
  final line = plainPreview(text.split('\n').firstWhere((l) => plainPreview(l).isNotEmpty, orElse: () => ''));
  final chars = line.runes.toList();
  return chars.length > n ? '${String.fromCharCodes(chars.take(n - 1)).trimRight()}…' : line;
}

/// The first non-empty line, at most 120 characters.
String firstLine(String text) {
  final l = text.split('\n').firstWhere((l) => l.trim().isNotEmpty, orElse: () => '').trim();
  return l.length > 120 ? l.substring(0, 120) : l;
}

/// The first sentence (or the first line), cut at 160 characters, for a one-line row.
String firstSentence(String text) {
  final line = text.split('\n').firstWhere((l) => l.trim().isNotEmpty, orElse: () => '').trim();
  final m = RegExp(r'^(.{12,}?[.!?。！？])(\s|$)').firstMatch(line);
  final s = (m != null ? m[1]! : line).trim();
  final chars = s.runes.toList();
  return chars.length > 160 ? '${String.fromCharCodes(chars.take(159)).trimRight()}…' : s;
}

/// The messages the Host listed, with those sent from here it has not listed yet.
List<Message> mergeLocal(List<Message> items, List<Message> local) {
  if (local.isEmpty) return items;
  final ids = {for (final m in items) m.id};
  final extra = local.where((m) => !ids.contains(m.id)).toList();
  return extra.isEmpty ? items : [...items, ...extra];
}

/// One thread of a chat: its root (when listed), its replies known here, the Host's summary.
class ThreadRoot {
  ThreadRoot(this.root, this.summary);

  final Message? root;
  final ThreadSummary? summary;
  final List<Message> replies = [];

  /// Its replies all come right under its root (bot traffic aside): it reads as the chat itself.
  bool together = false;
}

class ThreadIndex {
  const ThreadIndex(this.byId, this.roots, this.main);

  final Map<String, Message> byId;
  final Map<String, ThreadRoot> roots;

  /// Every message in order.
  final List<Message> main;
}

/// A chat and its threads: every message in order, and per root its replies here and the Host's summary.
ThreadIndex threadIndex(List<Message> items, Map<String, ThreadSummary> threads) {
  final byId = {for (final m in items) m.id: m};
  final roots = <String, ThreadRoot>{};
  ThreadRoot rootOf(String id) => roots.putIfAbsent(id, () => ThreadRoot(byId[id], threads[id]));
  final main = <Message>[];
  for (final m in items) {
    main.add(m);
    final home = threadOf(m);
    if (home.isNotEmpty && home != m.id) {
      // What bots said to each other about a thread's tasks is not a reply.
      if (!isTraffic(m)) rootOf(home).replies.add(m);
      continue;
    }
    if (threads.containsKey(m.id)) rootOf(m.id);
  }
  for (final r in roots.values) {
    r.replies.sort((a, b) => a.at.compareTo(b.at));
  }
  final pos = {for (var i = 0; i < main.length; i++) main[i].id: i};
  for (final e in roots.entries) {
    final r = e.value;
    final at = pos[e.key];
    var k = 0;
    var together = at != null;
    for (var j = (at ?? main.length) + 1; together && j < main.length && k < r.replies.length; j++) {
      if (isTraffic(main[j])) continue;
      if (main[j].id != r.replies[k].id) {
        together = false;
      } else {
        k++;
      }
    }
    r.together = together && k == r.replies.length;
  }
  return ThreadIndex(byId, roots, main);
}

/// What a thread's bar shows: the Host's summary, with the replies sent from here it has not counted yet.
class ThreadFacts {
  const ThreadFacts({this.count = 0, this.lastAt = 0, this.unread = 0, this.running = false, this.answering = false, this.tickets = const []});

  final int count;
  final int lastAt;
  final int unread;
  final bool running;
  final bool answering;
  final List<TicketRow> tickets;
}

ThreadFacts threadFacts(ThreadRoot? r) {
  final s = r?.summary ?? const ThreadSummary();
  final replies = r?.replies ?? const <Message>[];
  final latestHere = replies.isEmpty ? 0 : replies.last.at;
  return ThreadFacts(
    count: s.count > replies.length ? s.count : replies.length,
    lastAt: s.lastAt > latestHere ? s.lastAt : latestHere,
    unread: s.unread < 0 ? 0 : s.unread,
    running: s.running,
    answering: s.answering,
    tickets: s.tickets,
  );
}

/// Whether a message shows its thread's bar: it is answering there, or its replies are not all right under it.
bool threadBarShows(ThreadIndex index, String rootId) {
  final r = index.roots[rootId];
  if (r == null) return false;
  final f = threadFacts(r);
  return f.running || (f.count > 0 && !r.together);
}

Quote _quoteOf(Message m) => Quote(id: m.id, from: m.from, text: m.text, who: m.who);

/// The message a reply in a thread quotes: the Host's `quote`, else the one the person replied to, a bot's the person's
/// latest message of the thread before it, else the thread's root. Null for a message of the chat itself.
Quote? quoteFor(Message m, ThreadIndex index) {
  if (m.quote != null) return m.quote;
  final root = threadOf(m);
  if (root.isEmpty) return null;
  Message? target = m.replyTo.isNotEmpty ? index.byId[m.replyTo] : null;
  if (target == null && m.from != 'user') {
    for (final x in index.roots[root]?.replies ?? const <Message>[]) {
      if (x.id == m.id) break;
      if (x.from == 'user' && x.kind == 'user') target = x;
    }
  }
  target ??= index.byId[root];
  return target == null ? null : _quoteOf(target);
}

/// Whether a message of the chat shows its quote: a reply the person picked always does; any other message of a
/// thread does unless the message above it is of the same thread (or is its root).
Quote? chatQuote(Message m, Message? prev, ThreadIndex index) {
  final root = threadOf(m);
  if (root.isEmpty) return null;
  final picked = m.from == 'user' && (m.replyTo.isNotEmpty || (m.topic.isNotEmpty && m.topic != m.id));
  if (!picked && prev != null && (threadOf(prev).isNotEmpty ? threadOf(prev) : prev.id) == root) return null;
  return quoteFor(m, index);
}

/// In a thread the root goes without saying: a reply quotes another message of it only (the person's).
Quote? threadQuote(Message m, String rootId, List<Message> list) {
  final to = m.replyTo;
  if (to.isEmpty || to == rootId || m.from != 'user') return null;
  if (m.quote?.id == to) return m.quote;
  for (final x in list) {
    if (x.id == to) return _quoteOf(x);
  }
  return null;
}

/// The messages between bots that add to a task opened earlier: those the Host marks `added`, and in a chat logged
/// before it did, each later one of a task whose opening is above.
Set<String> addedToTasks(List<Message> items) {
  final opened = <String>{};
  final added = <String>{};
  for (final m in items) {
    final id = m.ticket;
    if (id.isEmpty || !isTraffic(m) || m.kind != 'dm' || messageReport(m).isNotEmpty || messageNotice(m).isNotEmpty) continue;
    if (m.added || opened.contains(id)) added.add(m.id);
    opened.add(id);
  }
  return added;
}

/// A row of a chat as shown, oldest first.
sealed class ChatRow {
  const ChatRow();
}

/// A new day starts: its date.
class DayRow extends ChatRow {
  const DayRow(this.at);

  final int at;
}

/// A new topic started.
class TopicRow extends ChatRow {
  const TopicRow(this.m);

  final Message m;
}

/// Consecutive messages between bots, as one quiet group.
class TrafficRow extends ChatRow {
  TrafficRow(this.items);

  /// Each with whether it adds to a task opened earlier.
  final List<(Message, bool)> items;
}

/// A message of a person or a bot speaking to the person.
class MessageRow extends ChatRow {
  const MessageRow(this.m, {this.grouped = false, this.quote, this.moved = false});

  final Message m;

  /// Under one of the same sender a moment before: no header of its own.
  final bool grouped;
  final Quote? quote;

  /// Put into this thread (0.9 rows).
  final bool moved;
}

/// The link under a message that has a thread.
class ThreadBarRow extends ChatRow {
  const ThreadBarRow(this.m, this.facts);

  final Message m;
  final ThreadFacts facts;
}

String _day(int at) {
  final d = DateTime.fromMillisecondsSinceEpoch(at);
  return '${d.year}-${d.month}-${d.day}';
}

/// Whether two moments fall on the same day here.
bool sameDay(int a, int b) => _day(a) == _day(b);

/// The rows of a list of messages, as the panel's `MessageList` lays them out. With [fold] (a chat as it was said),
/// a message with a thread gets its bar under it. [quoteOf] gives the quote shown on top of a message.
List<ChatRow> chatRows(
  List<Message> items, {
  ThreadIndex? fold,
  Quote? Function(Message m, Message? prev)? quoteOf,
  bool Function(Message m)? movedIn,
}) {
  final rows = <ChatRow>[];
  final added = addedToTasks(items);
  final shown = (fold != null ? fold.main : items).where((m) => !selfTalk(m)).toList();
  var lastDay = '';
  for (var i = 0; i < shown.length; i++) {
    final m = shown[i];
    if (m.at > 0) {
      final day = _day(m.at);
      if (day != lastDay) {
        lastDay = day;
        rows.add(DayRow(m.at));
      }
    }
    if (m.kind == 'topic') {
      rows.add(TopicRow(m));
      continue;
    }
    if (isTraffic(m)) {
      final item = (m, added.contains(m.id) || m.added);
      final last = rows.isEmpty ? null : rows.last;
      if (last is TrafficRow) {
        last.items.add(item);
      } else {
        rows.add(TrafficRow([item]));
      }
      continue;
    }
    final prev = i > 0 ? shown[i - 1] : null;
    final prevBar = fold != null && prev != null && threadBarShows(fold, prev.id);
    final quote = quoteOf?.call(m, prev);
    final grouped = quote == null &&
        !prevBar &&
        prev != null &&
        !isTraffic(prev) &&
        prev.kind != 'topic' &&
        prev.from == m.from &&
        prev.to == m.to &&
        prev.kind == m.kind &&
        prev.via == m.via &&
        prev.thread == m.thread &&
        prev.ticket == m.ticket &&
        m.at - prev.at < 5 * 60 * 1000;
    rows.add(MessageRow(m, grouped: grouped, quote: quote, moved: movedIn?.call(m) ?? false));
    if (fold != null && threadBarShows(fold, m.id)) rows.add(ThreadBarRow(m, threadFacts(fold.roots[m.id])));
  }
  return rows;
}

/// What the chat's end shows while the bot works on something the person waits for: the bot's own turn, a thread
/// answering, or a task the bot handed itself (its id), as the panel's `ChatTab` checks.
({bool answering, String ownTask}) chatWork(ThreadIndex index, String botId, Set<String> liveTasks) {
  final answering = index.roots.values.any((r) => threadFacts(r).answering);
  for (var i = index.main.length - 1; i >= 0; i--) {
    final m = index.main[i];
    if (selfTalk(m) && m.from == botId && m.kind == 'dm' && messageReport(m).isEmpty && liveTasks.contains(m.ticket)) {
      return (answering: answering, ownTask: m.ticket);
    }
  }
  return (answering: answering, ownTask: '');
}

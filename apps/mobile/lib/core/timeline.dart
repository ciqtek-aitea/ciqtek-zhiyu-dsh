// The timeline a chat reads (API.md: The timeline, The panel chat and threads, Images, File references,
// Handed-over files).

import 'json.dart';
import 'tasks.dart';

/// An image of a message: `{ id, url: '/__dsh_bots/image/<id>', width, height, name? }`.
class ChatImage {
  const ChatImage({required this.id, required this.url, this.width = 0, this.height = 0, this.name = ''});

  final String id;
  final String url;
  final int width;
  final int height;
  final String name;

  /// Width over height, 1 when unknown.
  double get aspect => width > 0 && height > 0 ? width / height : 1;

  static ChatImage? parse(Object? v) {
    final m = jMap(v);
    final id = jStr(m['id']);
    final url = jStr(m['url']);
    // Only the Host's own image route: nothing else is fetched with the token.
    if (id.isEmpty || !url.startsWith('/__dsh_bots/')) return null;
    return ChatImage(id: id, url: url, width: jInt(m['width']), height: jInt(m['height']), name: jStr(m['name']));
  }

  static List<ChatImage> list(Object? v) => [for (final x in jList(v)) ?ChatImage.parse(x)];

  Map<String, Object?> toJson() => {'id': id, 'url': url, 'width': width, 'height': height, if (name.isNotEmpty) 'name': name};
}

/// A file a person's message references: its real path, and its name for show.
class FileRef {
  const FileRef({required this.name, this.path = ''});

  final String path;
  final String name;

  static FileRef? parse(Object? v) {
    final m = jMap(v);
    final name = jStr(m['name']);
    if (name.isEmpty) return null;
    return FileRef(name: name, path: jStr(m['path']));
  }

  static List<FileRef> list(Object? v) => [for (final x in jList(v)) ?FileRef.parse(x)];
}

/// A file a bot handed over (`present`): downloaded through `delivered/<sessionId>/<seq>/<index>`.
class Delivered {
  const Delivered({required this.path, required this.name, required this.sessionId, required this.seq, required this.index, this.description = '', this.missing = false});

  final String path;
  final String name;
  final String description;
  final String sessionId;
  final int seq;
  final int index;

  /// No file there now.
  final bool missing;

  String get route => 'delivered/${Uri.encodeComponent(sessionId)}/$seq/$index';

  static Delivered? parse(Object? v) {
    final m = jMap(v);
    final path = jStr(m['path']);
    final sid = jStr(m['sessionId']);
    if (path.isEmpty || sid.isEmpty || m['seq'] is! int || m['index'] is! int) return null;
    final name = jStr(m['name']);
    return Delivered(
      path: path,
      name: name.isNotEmpty ? name : path.split('/').last,
      description: jStr(m['description']),
      sessionId: sid,
      seq: m['seq'] as int,
      index: m['index'] as int,
      missing: jTrue(m['missing']),
    );
  }

  static List<Delivered> list(Object? v) => [for (final x in jList(v)) ?Delivered.parse(x)];
}

/// The message a reply quotes: `{ id, from, text, who?, via? }`.
class Quote {
  const Quote({required this.id, required this.from, required this.text, this.who = ''});

  final String id;
  final String from;
  final String text;
  final String who;

  static Quote? parse(Object? v) {
    final m = jMap(v);
    final id = jStr(m['id']);
    if (id.isEmpty) return null;
    return Quote(id: id, from: jStr(m['from']), text: jStr(m['text']), who: jStr(m['who']));
  }
}

/// A card on the board a message started.
class CardRef {
  const CardRef(this.id, this.title, this.ref);

  final String id;
  final String title;
  final String ref;
}

/// One timeline message, as `GET messages` lists it.
class Message {
  const Message({
    required this.id,
    required this.from,
    required this.to,
    required this.text,
    required this.at,
    required this.kind,
    this.via = '',
    this.who = '',
    this.thread = '',
    this.chat = '',
    this.topic = '',
    this.replyTo = '',
    this.ticket = '',
    this.status = '',
    this.added = false,
    this.notSent = false,
    this.choices = const [],
    this.error = '',
    this.images = const [],
    this.files = const [],
    this.delivered = const [],
    this.movedTo = '',
    this.failed = false,
    this.hidden = false,
    this.quote,
    this.pending = false,
    this.card,
    this.local = false,
  });

  final String id;

  /// A bot id, `user`, `system` or `schedule`.
  final String from;
  final String to;
  final String text;
  final int at;

  /// `user`, `reply`, `dm`, `system` or `topic` (`report` in old rows).
  final String kind;
  final String via;
  final String who;
  final String thread;
  final String chat;

  /// Inside a thread: the thread's root id.
  final String topic;
  final String replyTo;
  final String ticket;

  /// `done`, `blocked`, `question`, `stalled` or `failed`.
  final String status;
  final bool added;
  final bool notSent;
  final List<String> choices;
  final String error;
  final List<ChatImage> images;
  final List<FileRef> files;
  final List<Delivered> delivered;
  final String movedTo;

  /// Not sent (a message sent from here, refused).
  final bool failed;
  final bool hidden;
  final Quote? quote;

  /// A panel message no model has taken yet.
  final bool pending;
  final CardRef? card;

  /// Sent from this phone and not listed by the Host yet.
  final bool local;

  bool get mine => from == 'user';

  Message copyWith({String? id, bool? pending, bool? failed, bool? local, String? chat}) => Message(
        id: id ?? this.id,
        from: from,
        to: to,
        text: text,
        at: at,
        kind: kind,
        via: via,
        who: who,
        thread: thread,
        chat: chat ?? this.chat,
        topic: topic,
        replyTo: replyTo,
        ticket: ticket,
        status: status,
        added: added,
        notSent: notSent,
        choices: choices,
        error: error,
        images: images,
        files: files,
        delivered: delivered,
        movedTo: movedTo,
        failed: failed ?? this.failed,
        hidden: hidden,
        quote: quote,
        pending: pending ?? this.pending,
        card: card,
        local: local ?? this.local,
      );

  static Message? parse(Object? v) {
    final m = jMap(v);
    final rawId = m['id'];
    final id = rawId is String ? rawId : (rawId is num ? '$rawId' : '');
    if (id.isEmpty) return null;
    final ticket = m['ticket'] is Map ? jStr(jMap(m['ticket'])['id']) : jStr(m['ticket'] ?? m['ticketId']);
    final card = jMap(m['card']);
    return Message(
      id: id,
      from: jStr(m['from']),
      to: jStr(m['to']),
      text: jStr(m['text']),
      at: jMs(m['at']),
      kind: jStr(m['kind']),
      via: jStr(m['via']),
      who: jStr(m['who']),
      thread: jStr(m['thread']),
      chat: jStr(m['chat']),
      topic: jStr(m['topic']),
      replyTo: jStr(m['replyTo']),
      ticket: ticket,
      status: m['report'] is Map ? jStr(jMap(m['report'])['status']) : jStr(m['report'] ?? m['status']),
      added: jTrue(m['added']),
      notSent: jTrue(m['notSent']),
      choices: jStrings(m['choices']),
      error: jStr(m['error']),
      images: ChatImage.list(m['images']),
      files: FileRef.list(m['files']),
      delivered: Delivered.list(m['delivered']),
      movedTo: jStr(m['movedTo']),
      failed: jTrue(m['failed']),
      hidden: jTrue(m['hidden']),
      quote: Quote.parse(m['quote']),
      pending: jTrue(m['pending']),
      card: card['id'] is String ? CardRef(card['id'] as String, jStr(card['title']), jStr(card['ref'])) : null,
    );
  }
}

/// `ThreadSummary`: what a thread's bar shows.
class ThreadSummary {
  const ThreadSummary({
    this.key = '',
    this.count = 0,
    this.lastAt = 0,
    this.lastFrom = '',
    this.lastText = '',
    this.unread = 0,
    this.running = false,
    this.answering = false,
    this.tickets = const [],
  });

  final String key;
  final int count;
  final int lastAt;
  final String lastFrom;
  final String lastText;

  /// Bot replies after the person last looked.
  final int unread;

  /// The discussion runs, or a task it follows is working.
  final bool running;

  /// The discussion's Session runs: the chat shows the bot at work at its end.
  final bool answering;
  final List<TicketRow> tickets;

  static ThreadSummary? parse(Object? v) {
    if (v is! Map) return null;
    final m = jMap(v);
    final last = jMap(m['last']);
    return ThreadSummary(
      key: jStr(m['key']),
      count: jInt(m['count']),
      lastAt: jMs(m['lastAt']),
      lastFrom: jStr(last['from']),
      lastText: jStr(last['text']),
      unread: jInt(m['unread']),
      running: jTrue(m['running']),
      answering: jTrue(m['answering']),
      tickets: [for (final r in jList(m['tickets'])) ?TicketRow.parse(r)],
    );
  }
}

/// `GET messages`: a chat as it was said, oldest first, and a summary per thread.
class MessagesPage {
  const MessagesPage(this.items, this.threads);

  final List<Message> items;
  final Map<String, ThreadSummary> threads;

  static MessagesPage? parse(Object? v) {
    final m = jMap(v);
    if (m['items'] is! List) return null;
    // A Host of 0.9 called them topics.
    final raw = m['threads'] is Map ? jMap(m['threads']) : jMap(m['topics']);
    return MessagesPage(
      [for (final x in jList(m['items'])) ?Message.parse(x)].where((x) => !x.hidden).toList(),
      {for (final e in raw.entries) e.key: ?ThreadSummary.parse(e.value)},
    );
  }
}

/// `GET files`: files of a folder whose path has every word searched for.
class FilesAnswer {
  const FilesAnswer({required this.root, required this.files, this.truncated = false, this.elsewhere = false});

  final String root;

  /// Paths inside [root].
  final List<String> files;
  final bool truncated;

  /// [root] is not the conversation's folder: a file is referenced by its full path.
  final bool elsewhere;

  /// What `send` takes for [file]: its path inside the conversation's folder, or its full path.
  String reference(String file) => elsewhere ? '${root.endsWith('/') ? root.substring(0, root.length - 1) : root}/$file' : file;

  static FilesAnswer? parse(Object? v) {
    final m = jMap(v);
    if (m['ok'] != true) return null;
    return FilesAnswer(root: jStr(m['root']), files: jStrings(m['files']), truncated: jTrue(m['truncated']), elsewhere: jTrue(m['elsewhere']));
  }
}
